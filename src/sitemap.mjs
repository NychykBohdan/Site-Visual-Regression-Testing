// Спільне для discover і compare-sites: HTTP-завантаження, robots.txt, обхід sitemap (індекси, .xml.gz, текстові, hreflang).
import path from 'node:path';
import zlib from 'node:zlib';

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const bareHost = h => h.toLowerCase().replace(/^www\./, '');
export const decodeSafe = s => { try { return decodeURIComponent(s); } catch { return s; } };
// ключ URL без www, кінцевого «/» і протоколу — для зіставлення URL з sitemap і hreflang
export const urlKey = u => { try { const x = new URL(u); return bareHost(x.hostname) + x.pathname.replace(/\/+$/, '') + x.search; } catch { return u; } };

/**
 * HTTP GET з повторами (3 спроби), розпаковкою gzip і Basic auth.
 * auth — "user:pass" або null; authFor(url) — чи надсилати auth на цей URL.
 * Повертає { status, finalUrl, text, error? }; status 0 — мережева помилка.
 */
export function makeFetcher({ auth = null, authFor = () => true, userAgent = 'Mozilla/5.0 (compatible; site-regression/1.0)', timeoutMs = 30000 } = {}) {
  const authHeader = auth ? 'Basic ' + Buffer.from(auth).toString('base64') : null;
  return async function get(url) {
    const headers = { 'user-agent': userAgent, ...(authHeader && authFor(url) ? { authorization: authHeader } : {}) };
    for (let a = 0; a < 3; a++) {
      try {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers });
        let buf = Buffer.from(await res.arrayBuffer());
        if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf); // sitemap.xml.gz
        return { status: res.status, finalUrl: res.url || url, text: buf.toString('utf8') };
      } catch (e) {
        if (a === 2) return { status: 0, finalUrl: url, text: '', error: String(e.message || e) };
        await sleep(1000 * (a + 1));
      }
    }
  };
}

// ---------- robots.txt ----------
export function parseRobots(text) {
  const sitemaps = [], groups = [];
  let cur = null, lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'sitemap') { if (val) sitemaps.push(val); continue; }
    if (key === 'user-agent') {
      if (!lastWasAgent || !cur) groups.push(cur = { agents: [], rules: [] });
      cur.agents.push(val.toLowerCase()); lastWasAgent = true; continue;
    }
    lastWasAgent = false;
    if ((key === 'allow' || key === 'disallow') && cur && val) cur.rules.push({ allow: key === 'allow', path: val });
  }
  return { sitemaps, groups };
}

// Правила для агента: група з точним ім'ям, інакше група "*". Найдовше співпадіння перемагає, при рівності — Allow.
export function compileRules(groups, name) {
  const n = name.toLowerCase();
  const own = groups.filter(g => g.agents.includes(n));
  const rules = (own.length ? own : groups.filter(g => g.agents.includes('*'))).flatMap(g => g.rules);
  return rules.map(r => {
    let p = r.path; const anchored = p.endsWith('$'); if (anchored) p = p.slice(0, -1);
    const re = new RegExp('^' + p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (anchored ? '$' : ''));
    return { ...r, re, len: r.path.length };
  });
}
export function isAllowed(rules, u) {
  const x = new URL(u), target = x.pathname + x.search, decoded = decodeSafe(target);
  let best = null;
  for (const r of rules) if (r.re.test(target) || r.re.test(decoded)) if (!best || r.len > best.len || (r.len === best.len && r.allow)) best = r;
  return !best || best.allow;
}

export const FALLBACK_SITEMAPS = ['/sitemap_index.xml', '/sitemap.xml', '/wp-sitemap.xml'];

// robots.txt сайту -> { robots, ok, error, start }: start — адреси sitemap з robots.txt або стандартні, якщо їх немає
export async function sitemapStart(origin, get) {
  const r = await get(`${origin}/robots.txt`);
  const robots = r.status === 200 ? parseRobots(r.text) : { sitemaps: [], groups: [] };
  const fromRobots = [...new Set(robots.sitemaps)];
  return { robots, ok: r.status === 200, error: r.error || (r.status !== 200 ? 'HTTP ' + r.status : null), fromRobots: fromRobots.length > 0,
    start: fromRobots.length ? fromRobots : FALLBACK_SITEMAPS.map(p => origin + p) };
}

// ---------- sitemap ----------
const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const blocks = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'))].map(m => m[1]);
const locOf = block => { const m = block.match(/<loc>\s*(?:<!\[CDATA\[)?\s*([\s\S]*?)\s*(?:\]\]>)?\s*<\/loc>/i); return m ? decodeXml(m[1].trim()) : null; };
const attrsOf = s => Object.fromEntries([...s.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(m => [m[1].toLowerCase(), m[2] ?? m[3]]));
// <xhtml:link rel="alternate" hreflang="en" href="..."/> усередині <url>
const alternatesOf = block => [...block.matchAll(/<(?:[\w-]+:)?link\b([^>]*)>/gi)].map(m => attrsOf(m[1]))
  .filter(a => /alternate/i.test(a.rel || '') && a.hreflang && a.href).map(a => ({ lang: a.hreflang.toLowerCase(), href: decodeXml(a.href) }));
// «тип» sitemap: ім'я файлу без цифр і розширення (post-sitemap12.xml -> post-sitemap)
export const typeOf = u => { try { return path.posix.basename(new URL(u).pathname).replace(/\.(xml|txt)(\.gz)?$/i, '').replace(/\d+/g, '').replace(/[-_.]+$/, '') || 'sitemap'; } catch { return 'sitemap'; } };

/**
 * Рекурсивно обходить sitemap-файли, починаючи зі start.
 * Повертає { found: Map<url, тип sitemap>, alt: Map<urlKey, мова з hreflang>, stats: { files, failed } }.
 */
export async function crawlSitemaps(start, get, { maxFiles = 2000, concurrency = 4, log = () => {} } = {}) {
  const found = new Map(), alt = new Map();
  const queued = new Set(start), queue = [...start];
  const stats = { files: 0, failed: [] };
  while (queue.length && stats.files < maxFiles) {
    const batch = queue.splice(0, concurrency);
    const res = await Promise.all(batch.map(get));
    batch.forEach((mapUrl, i) => {
      const r = res[i]; stats.files++;
      if (r.status !== 200) { stats.failed.push(`${mapUrl} (${r.error || 'HTTP ' + r.status})`); return; }
      const t = r.text;
      let n = 0;
      if (/<sitemapindex\b/i.test(t)) {
        for (const b of blocks(t, 'sitemap')) { const l = locOf(b); if (l && !queued.has(l)) { queued.add(l); queue.push(l); n++; } }
        log(`  індекс   +${n} sitemap  ${mapUrl}`);
      } else if (/<urlset\b/i.test(t)) {
        const type = typeOf(mapUrl);
        for (const b of blocks(t, 'url')) {
          const l = locOf(b); if (l && !found.has(l)) { found.set(l, type); n++; }
          for (const a of alternatesOf(b)) if (a.lang !== 'x-default' && !alt.has(urlKey(a.href))) alt.set(urlKey(a.href), a.lang);
        }
        log(`  sitemap  +${n} URL      ${mapUrl}`);
      } else if (!/^\s*</.test(t)) { // текстовий sitemap: один URL на рядок
        const type = typeOf(mapUrl);
        for (const l of t.split(/\r?\n/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s))) if (!found.has(l)) { found.set(l, type); n++; }
        log(`  text     +${n} URL      ${mapUrl}`);
      } else stats.failed.push(`${mapUrl} (невідомий формат)`);
    });
  }
  if (queue.length) log(`  ! досягнуто ліміт ${maxFiles} sitemap-файлів, ${queue.length} не оброблено`);
  return { found, alt, stats };
}
