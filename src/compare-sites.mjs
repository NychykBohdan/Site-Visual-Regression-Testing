// Порівняння КОНТЕНТУ сайтів/піддоменів: джерело (config.sites.sourceHost) vs ціль (config.sites.targetHost).
// Використання: [CAPTURE_AUTH=user:pass] node src/compare-sites.mjs [--out reports/sites-content] [--only a,b] [--max 300] [--conc 4] [--config config.json]
// URL-и беруться з sitemap джерела (robots.txt -> Sitemap, індекси, .xml.gz) + внутрішніх посилань головної
// (для сайтів без sitemap — BFS до --max).
// Basic auth (CAPTURE_AUTH або --auth) надсилається на бік, вказаний у config.sites.authOn: "target" | "source" | "both".
import fs from 'node:fs/promises';
import path from 'node:path';
import { root, loadConfig } from './config.mjs';
import { cli, list, num } from './args.mjs';
import { makeFetcher, sitemapStart, crawlSitemaps } from './sitemap.mjs';
import { esc, BASE_CSS, filterBar, FILTER_JS } from './html.mjs';

const USAGE = `Usage: node src/compare-sites.mjs [опції]
  --only a,b        лише ці сайти з config.sites.names
  --max N           не більше N URL на сайт (300)        --conc N   паралельних запитів (4)
  --out <тека>      куди записати звіт (reports/sites-content)
  --auth user:pass  Basic auth (або CAPTURE_AUTH); на який бік — config.sites.authOn
  --config <файл>`;
const { values: A } = cli({
  out: { type: 'string' }, only: { type: 'string' }, max: { type: 'string' }, conc: { type: 'string' }, auth: { type: 'string' },
}, { usage: USAGE });
const cfg = await loadConfig(A.config);
const outDir = path.resolve(root, A.out || 'reports/sites-content');
const only = list(A.only);
const MAX = Math.max(1, num(A.max, 300));
const CONC = Math.max(1, num(A.conc, 4));
const authOn = cfg.sites.authOn || 'target';
const SCHEME = cfg.sites.scheme || 'https';

const SITES = cfg.sites.names.filter(s => !only || only.includes(s));
if (!SITES.length) { console.error('Немає сайтів для порівняння: заповніть config.sites.names'); process.exit(2); }
const refHost = s => cfg.sites.sourceHost.replace('{site}', s);
const preHost = s => cfg.sites.targetHost.replace('{site}', s);
const preHosts = new Set(SITES.map(preHost));
const hostOf = u => { try { return new URL(u).host; } catch { return ''; } }; // з портом, якщо він є в sourceHost/targetHost

const get = makeFetcher({
  auth: A.auth || process.env.CAPTURE_AUTH || null,
  authFor: u => authOn === 'both' || (preHosts.has(hostOf(u)) ? authOn === 'target' : authOn === 'source'),
  userAgent: 'Mozilla/5.0 content-compare',
});

// URL з sitemap джерела: robots.txt -> Sitemap, інакше стандартні адреси
async function sitemapUrls(host) {
  const { start } = await sitemapStart(`${SCHEME}://${host}`, get);
  const { found } = await crawlSitemaps(start, get, { maxFiles: 50 });
  return [...found.keys()];
}

const SKIP_EXT = /\.(jpe?g|png|gif|webp|svg|pdf|zip|rar|docx?|xlsx?|mp4|mp3|css|js|ico|xml|json|woff2?)(\?|$)/i;
function internalLinks(html, base, host) {
  const out = new Set();
  for (const m of html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1].replace(/&amp;/g, '&'), base);
      if (u.host !== host || !/^https?:$/.test(u.protocol) || SKIP_EXT.test(u.pathname)) continue;
      u.hash = ''; out.add(u.href);
    } catch {}
  }
  return out;
}

// ---------- витяг контенту ----------
const decode = s => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
const pick = (html, re) => { const m = html.match(re); return m ? decode(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : ''; };

// Cloudflare email-obfuscation: <a data-cfemail="hex">[email protected]</a> -> справжня адреса
const cfDecode = h => { const k = parseInt(h.slice(0, 2), 16); let o = ''; for (let i = 2; i < h.length; i += 2) o += String.fromCharCode(parseInt(h.slice(i, i + 2), 16) ^ k); return o; };
const unCf = html => html.replace(/<(a|span)\b[^>]*data-cfemail="([0-9a-f]+)"[^>]*>[\s\S]*?<\/\1>/gi, (_, __, h) => ` ${cfDecode(h)} `);

function extract(html) {
  html = unCf(html);
  const title = pick(html, /<title[^>]*>([\s\S]*?)<\/title>/i);
  const desc = pick(html, /<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i) || pick(html, /<meta\s+content=["']([^"']*)["']\s+name=["']description["']/i);
  const h1 = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map(m => decode(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()).filter(Boolean);
  let body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [, html])[1];
  body = body.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, ' ');
  const imgs = [...new Set([...body.matchAll(/<img[^>]+?(?:data-src|src)=["']([^"']+)["']/gi)].map(m => m[1].split('?')[0].split('/').pop()).filter(f => f && !f.startsWith('data:')))].sort();
  const text = decode(body.replace(/<\/?(p|div|li|ul|ol|br|h[1-6]|section|article|header|footer|nav|main|aside|tr|td|th|table|blockquote|figure|figcaption|form|label|option|button|a)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' '));
  const lines = text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l.length > 1);
  return { title, desc, h1, imgs, lines };
}

// нормалізація: прибираємо шум, що відрізняється за визначенням (домен)
const norm = (l, s) => l.split(preHost(s)).join(refHost(s)).replace(/\s+/g, ' ').trim();

function diffLines(a, b) {
  const sb = new Set(b), sa = new Set(a);
  return { onlyRef: [...new Set(a.filter(l => !sb.has(l)))], onlyPre: [...new Set(b.filter(l => !sa.has(l)))] };
}

async function pool(items, n, fn) {
  const res = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }));
  return res;
}

// ---------- основний цикл ----------
await fs.mkdir(outDir, { recursive: true });
const all = [];
for (const s of SITES) {
  const t0 = Date.now();
  const home = `${SCHEME}://${refHost(s)}/`;
  const set = new Set([home]);
  for (const u of await sitemapUrls(refHost(s))) set.add(u);
  // головна: внутрішні посилання; для сайтів без sitemap — BFS
  const hr = await get(home);
  const queue = [...internalLinks(hr.text, hr.finalUrl, refHost(s))];
  const hasSitemap = set.size > 1;
  for (const u of queue) set.add(u);
  if (!hasSitemap) {
    for (let k = 0; k < queue.length && set.size < MAX; k++) {
      const r = await get(queue[k]);
      for (const u of internalLinks(r.text, r.finalUrl, refHost(s))) if (!set.has(u) && set.size < MAX) { set.add(u); queue.push(u); }
    }
  }
  const urls = [...set].filter(u => hostOf(u) === refHost(s)).slice(0, MAX);
  console.log(`[${s}] ${urls.length} URL (sitemap=${hasSitemap})`);

  const rows = await pool(urls, CONC, async refUrl => {
    const preUrl = refUrl.replace(refHost(s), preHost(s));
    const [a, b] = await Promise.all([get(refUrl), get(preUrl)]);
    const row = { site: s, refUrl, preUrl, refStatus: a.status, preStatus: b.status, issues: [] };
    const aFinal = new URL(a.finalUrl), bFinal = new URL(b.finalUrl);
    if (a.status !== b.status) row.issues.push(`HTTP статус: ${a.status} → ${b.status}${b.error ? ` (${b.error})` : a.error ? ` (${a.error})` : ''}`);
    if (aFinal.pathname !== bFinal.pathname) row.issues.push(`редирект на інший шлях: ${aFinal.pathname} → ${bFinal.pathname}`);
    if (a.status === 200 && b.status === 200) {
      const X = extract(a.text), Y = extract(b.text);
      const nA = X.lines.map(l => norm(l, s)), nB = Y.lines.map(l => norm(l, s));
      if (norm(X.title, s) !== norm(Y.title, s)) row.issues.push(`title: «${X.title}» → «${Y.title}»`);
      if (norm(X.desc, s) !== norm(Y.desc, s)) row.issues.push(`meta description: «${X.desc.slice(0, 120)}» → «${Y.desc.slice(0, 120)}»`);
      if (X.h1.join('|') !== Y.h1.join('|')) row.issues.push(`h1: «${X.h1.join(' | ')}» → «${Y.h1.join(' | ')}»`);
      const d = diffLines(nA, nB);
      if (d.onlyRef.length || d.onlyPre.length) {
        row.textDiff = { onlyRef: d.onlyRef.length, onlyPre: d.onlyPre.length, refLines: nA.length, preLines: nB.length, exOnlyRef: d.onlyRef.slice(0, 8), exOnlyPre: d.onlyPre.slice(0, 8) };
        row.issues.push(`текст: ${d.onlyRef.length} рядків лише на джерелі, ${d.onlyPre.length} лише на цілі`);
      }
      const ia = new Set(X.imgs), ib = new Set(Y.imgs);
      const imgOnlyRef = X.imgs.filter(x => !ib.has(x)), imgOnlyPre = Y.imgs.filter(x => !ia.has(x));
      if (imgOnlyRef.length || imgOnlyPre.length) { row.imgDiff = { onlyRef: imgOnlyRef.slice(0, 10), onlyPre: imgOnlyPre.slice(0, 10), nRef: imgOnlyRef.length, nPre: imgOnlyPre.length }; row.issues.push(`зображення: ${imgOnlyRef.length} лише на джерелі, ${imgOnlyPre.length} лише на цілі`); }
    }
    return row;
  });
  all.push(...rows);
  console.log(`[${s}] готово за ${Math.round((Date.now() - t0) / 1000)}с, відмінностей: ${rows.filter(r => r.issues.length).length}/${rows.length}`);
}

const generatedAt = new Date().toISOString();
await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify(all, null, 1));

// ---------- markdown ----------
const md = ['# Порівняння контенту: джерело → ціль', '', `Згенеровано: ${generatedAt}`, ''];
md.push('| Сайт | Сторінок | З відмінностями | Ідентичні |', '|---|---|---|---|');
for (const s of SITES) { const r = all.filter(x => x.site === s); const d = r.filter(x => x.issues.length).length; md.push(`| ${s} | ${r.length} | ${d} | ${r.length - d} |`); }
md.push('');
for (const s of SITES) {
  const diff = all.filter(x => x.site === s && x.issues.length);
  md.push(`## ${s} (${diff.length} з ${all.filter(x => x.site === s).length})`, '');
  if (!diff.length) { md.push('Відмінностей не знайдено.', ''); continue; }
  for (const r of diff) {
    md.push(`### ${new URL(r.refUrl).pathname}`, `- джерело: ${r.refUrl}`, `- ціль: ${r.preUrl}`);
    for (const i of r.issues) md.push(`- ${i}`);
    if (r.textDiff) {
      for (const l of r.textDiff.exOnlyRef) md.push(`  - − ${l.slice(0, 160)}`);
      for (const l of r.textDiff.exOnlyPre) md.push(`  - + ${l.slice(0, 160)}`);
    }
    md.push('');
  }
}
await fs.writeFile(path.join(outDir, 'report.md'), md.join('\n'));

// ---------- html ----------
function renderHtml(rows) {
  const st = r => (r.issues.length ? 'DIFF' : 'OK');
  const sum = SITES.map(s => { const r = rows.filter(x => x.site === s), d = r.filter(x => x.issues.length).length; return `<tr><td>${esc(s)}</td><td>${r.length}</td><td>${d}</td><td>${r.length - d}</td></tr>`; }).join('');
  const lines = (arr, sign) => arr.map(l => `${sign} ${l.slice(0, 200)}`).join('\n');
  const pathOf = u => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
  const body = rows.map(r => {
    const details = [
      r.textDiff ? `<details><summary>текст: −${r.textDiff.onlyRef} / +${r.textDiff.onlyPre} рядків (з ${r.textDiff.refLines} / ${r.textDiff.preLines})</summary><pre>${esc(lines(r.textDiff.exOnlyRef, '−'))}\n\n${esc(lines(r.textDiff.exOnlyPre, '+'))}</pre></details>` : '',
      r.imgDiff ? `<details><summary>зображення: −${r.imgDiff.nRef} / +${r.imgDiff.nPre}</summary><pre>${esc(lines(r.imgDiff.onlyRef, '−'))}\n\n${esc(lines(r.imgDiff.onlyPre, '+'))}</pre></details>` : '',
    ].join('');
    return `<details class="row ${st(r)}" data-status="${st(r)}" data-site="${esc(r.site)}"><summary><span class="badge ${st(r)}">${st(r) === 'DIFF' ? 'ВІДМІННОСТІ' : 'OK'}</span> <span class="tag">${esc(r.site)}</span> <b>${esc(pathOf(r.refUrl))}</b> <span class="vp">HTTP ${r.refStatus} → ${r.preStatus}</span>${r.issues.length ? ` <span class="cnt"><i class="WARN">${r.issues.length}</i></span>` : ''}</summary>
<div class="body"><div class="muted">джерело: <a href="${esc(r.refUrl)}" target="_blank">${esc(r.refUrl)}</a><br>ціль: <a href="${esc(r.preUrl)}" target="_blank">${esc(r.preUrl)}</a></div>
${r.issues.length ? r.issues.map(i => `<div class="issue WARN">${esc(i)}</div>`).join('') : '<div class="issue OK">Відмінностей не знайдено</div>'}${details}</div></details>`;
  }).join('\n');
  return `<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Порівняння контенту: джерело → ціль</title>
<style>${BASE_CSS}table{border-collapse:collapse;margin:10px 0}td,th{border:1px solid var(--bd);padding:4px 10px;text-align:left}</style>
<h1>Порівняння контенту: джерело → ціль</h1>
<div class="meta">джерело: <code>${esc(cfg.sites.sourceHost)}</code> · ціль: <code>${esc(cfg.sites.targetHost)}</code> · згенеровано ${esc(generatedAt)}</div>
<table><tr><th>Сайт</th><th>Сторінок</th><th>З відмінностями</th><th>Ідентичні</th></tr>${sum}</table>
${filterBar([{ group: 'status', values: ['DIFF', 'OK'], names: { DIFF: 'З відмінностями', OK: 'Ідентичні' } }, { group: 'site', values: SITES }])}
<div id="rows">${body}</div><script>${FILTER_JS}</script></html>`;
}
await fs.writeFile(path.join(outDir, 'report.html'), renderHtml(all), 'utf8');
console.log(`Report: ${path.join(outDir, 'report.html')}  differing=${all.filter(r => r.issues.length).length}/${all.length}`);
