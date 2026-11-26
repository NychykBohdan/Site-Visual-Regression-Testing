// Порівнює вибраний референс з вибраною копією і формує звіт.
// Використання:
//   node src/compare.mjs --ref <назва|latest> --copy <назва|latest>
//   node src/compare.mjs                      — інтерактивний вибір зі списку
//   node src/compare.mjs <тека-референсу> <тека-копії>
// Опції: див. --help
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { root, loadConfig, loadPages, hostIsFirstParty, assignLangs, pageKey, pageFilter } from './config.mjs';
import { layout, readJson, resolveSnapshot, pickSnapshot, fmtDate } from './snapshots.mjs';
import { cli, list, num } from './args.mjs';
import { PixelPool } from './pixels.mjs';
import { esc, BASE_CSS, filterBar, FILTER_JS } from './html.mjs';

const USAGE = `Usage: node src/compare.mjs --ref <назва|latest> --copy <назва|latest> [опції]
       node src/compare.mjs <тека-референсу> <тека-копії> [опції]
       node src/compare.mjs                      (інтерактивний вибір)
  --out <тека>             куди записати звіт (за замовчуванням reports/<ref>__vs__<copy>)
  --only home,en/home      лише ці сторінки        --lang uk,en           лише ці мови
  --viewports desktop,...  лише ці viewport        --no-pixels            без піксельного порівняння
  --workers N              потоків для піксельного порівняння (0 — в основному потоці)
  --config <файл>  --pages <файл>
Список знімків: node src/list.mjs`;
const { values: A, positionals: pos } = cli({
  ref: { type: 'string' }, copy: { type: 'string' }, out: { type: 'string' },
  only: { type: 'string' }, lang: { type: 'string' }, viewports: { type: 'string' },
  'no-pixels': { type: 'boolean' }, workers: { type: 'string' },
}, { positionals: true, usage: USAGE });
const cfg = await loadConfig(A.config);

async function choose(kind, value) {
  if (value) return resolveSnapshot(kind, value);
  if (!process.stdin.isTTY) throw new Error(`Не вказано --${kind}.\n${USAGE}`);
  return pickSnapshot(kind);
}
let ref, copy;
try {
  ref = await choose('ref', pos[0] || A.ref);
  copy = await choose('copy', pos[1] || A.copy);
} catch (e) { console.error(e.message); process.exit(2); }
const LB = layout(ref.dir, !!ref.index.multilang), LR = layout(copy.dir, !!copy.index.multilang);
const outDir = path.resolve(root, A.out || `reports/${ref.name}__vs__${copy.name}`);
const only = list(A.only);
const onlyVps = list(A.viewports);
const langFilter = list(A.lang?.toLowerCase());
const doPixels = !A['no-pixels'];
// pixelmatch навантажує CPU, тому паралельність — через worker-потоки
const workers = Math.max(0, Math.floor(num(A.workers, Math.min(4, Math.max(1, os.availableParallelism() - 1)))));
const CRITICAL_AD_RE = cfg.ads.criticalHostPattern ? new RegExp(cfg.ads.criticalHostPattern, 'i') : null;
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };
const isFirst = u => hostIsFirstParty(cfg, hostOf(u));
const normHost = h => cfg.hostAliases[h] || h; // напр. test.example.com ≡ example.com при порівнянні
const normUrl = u => { try { const x = new URL(u); return normHost(x.host) + x.pathname.replace(/\d{6,}/g, 'N'); } catch { return u.replace(/[?&](ver|v)=[^&]*/g, '').replace(/\d{6,}/g, 'N'); } };
const normText = t => t.replace(/https?:\/\/\S+/g, m => normUrl(m)).replace(/\d{5,}/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 160);
const LV = { OK: -1, INFO: 0, WARN: 1, FAIL: 2 };

// Пороги продуктивності: один замір на знімок дуже «шумить», тому лише WARN і лише при великій різниці.
const PERF = {
  cls: { abs: 0.1 },                 // CLS зріс більше ніж на 0.1
  lcp: { abs: 1000, ratio: 1.5 },    // LCP повільніше на 1 с і в 1.5 раза
  ttfb: { abs: 500, ratio: 2 },      // TTFB повільніше на 0.5 с і вдвічі
};

// ---------- порівняння однієї пари ----------
function setDiff(a, b) { const sa = new Set(a), sb = new Set(b); return { added: [...sb].filter(x => !sa.has(x)), removed: [...sa].filter(x => !sb.has(x)) }; }
const keyed = arr => { const m = new Map(); for (const x of arr) m.set(x.key, x); return m; };
const ratioChange = (a, b) => (a === 0 ? (b === 0 ? 0 : 1) : Math.abs(b - a) / a);
const slower = (a, b, { abs, ratio }) => a > 0 && b > 0 && b - a > abs && b > a * ratio;

async function comparePair(spec, vp, pool) {
  const issues = []; const add = (level, area, msg, detail) => issues.push({ level, area, msg, detail });
  const [B, R] = await Promise.all([readJson(LB.json(spec, vp)), readJson(LR.json(spec, vp))]);
  const entry = { slug: spec.slug, lang: spec.lang || null, name: spec.name, url: spec.url, viewport: vp, issues, status: 'OK', pixels: {} };
  if (!B) { add('FAIL', 'data', 'немає даних референсу для цієї сторінки'); return finish(entry); }
  if (!R) { add('FAIL', 'data', 'немає даних копії для цієї сторінки'); return finish(entry); }
  entry.files = { base: B.files || [], run: R.files || [] };
  entry.perf = { base: B.perf || null, run: R.perf || null };
  for (const e of R.errors || []) add('FAIL', 'capture', 'помилка під час знімка: ' + e);
  for (const e of B.errors || []) add('INFO', 'capture', 'референс мав помилку знімка: ' + e);

  // --- статус / редирект ---
  if (R.status !== B.status) add('FAIL', 'http', `HTTP-статус змінився: ${B.status} → ${R.status}`);
  else if (R.status !== R.expectedStatus) add('WARN', 'http', `статус ${R.status}, очікувався ${R.expectedStatus}`);
  if (normUrl(R.finalUrl || '') !== normUrl(B.finalUrl || '')) add('WARN', 'http', `фінальний URL змінився: ${B.finalUrl} → ${R.finalUrl}`);

  // --- помилки JS ---
  const pe = setDiff((B.pageErrors || []).map(e => normText(e.message)), (R.pageErrors || []).map(e => normText(e.message)));
  for (const m of pe.added) add('FAIL', 'js', 'нова помилка JS (pageerror): ' + m);
  for (const m of pe.removed) add('INFO', 'js', 'помилка JS зникла: ' + m);

  // --- console ---
  const ckey = c => `${c.type}|${normText(c.text)}|${normUrl(c.url || '')}`;
  const cb = new Map((B.console || []).map(c => [ckey(c), c])), cr = new Map((R.console || []).map(c => [ckey(c), c]));
  for (const [k, c] of cr) if (!cb.has(k)) {
    const first = !c.url || isFirst(c.url);
    const lvl = c.type === 'error' ? (first ? 'FAIL' : 'INFO') : (first ? 'WARN' : 'INFO'); // сторонні (рекламні sync/піксельні) — лише INFO
    add(lvl, 'console', `нове console.${c.type}${first ? '' : ' (сторонній)'}: ${c.text.slice(0, 160)}`, c.url);
  }
  const goneCons = [...cb.keys()].filter(k => !cr.has(k)).length;
  if (goneCons) add('INFO', 'console', `зникло повідомлень консолі: ${goneCons}`);

  // --- мережа ---
  const bkey = b => `${b.status}|${normUrl(b.url)}`;
  const bb = new Set((B.badResponses || []).map(bkey));
  for (const b of R.badResponses || []) if (!bb.has(bkey(b))) add(isFirst(b.url) ? 'FAIL' : 'INFO', 'network', `новий HTTP ${b.status}${isFirst(b.url) ? '' : ' (сторонній)'}: ${b.url.slice(0, 140)}`);
  const fb = new Set((B.requestsFailed || []).map(f => normUrl(f.url)));
  for (const f of R.requestsFailed || []) if (!fb.has(normUrl(f.url)) && f.failure !== 'net::ERR_ABORTED') add(isFirst(f.url) ? 'WARN' : 'INFO', 'network', `новий збій запиту (${f.failure})${isFirst(f.url) ? '' : ' (сторонній)'}: ${f.url.slice(0, 140)}`);
  // рекламні домени: зникли повністю?
  if (CRITICAL_AD_RE) for (const h of Object.keys(B.adRequests || {})) if (!(R.adRequests || {})[h] && CRITICAL_AD_RE.test(h)) add('FAIL', 'ads', `зникли запити до рекламного домену ${h}`);

  let hch = 0;
  if (B.layout && R.layout) {
    const bl = B.layout, rl = R.layout, bm = B.meta, rm = R.meta;
    // --- meta ---
    const bT = B.titleInitial ?? bm.title, rT = R.titleInitial ?? rm.title;
    if (bT !== rT) add('WARN', 'meta', `title змінився: «${bT}» → «${rT}»`);
    for (const k of ['canonical', 'robots', 'lang', 'viewport']) if ((bm[k] || null) !== (rm[k] || null)) add('WARN', 'meta', `${k} змінився: «${bm[k]}» → «${rm[k]}»`);
    if ((bm.description || '') !== (rm.description || '')) add('INFO', 'meta', `description змінився`);
    const ogd = setDiff(Object.keys(bm.og), Object.keys(rm.og)); if (ogd.added.length || ogd.removed.length) add('WARN', 'meta', `зміна og/twitter-тегів: +[${ogd.added}] −[${ogd.removed}]`);
    if (JSON.stringify(bm.ldJson) !== JSON.stringify(rm.ldJson)) add('WARN', 'meta', `JSON-LD типи: [${bm.ldJson}] → [${rm.ldJson}]`);
    if (B.headings.h1.length && !R.headings.h1.length) add('FAIL', 'meta', 'зник <h1>');
    else if (!spec.dynamic && B.headings.h1[0] !== R.headings.h1[0]) add('WARN', 'meta', `h1 змінився: «${B.headings.h1[0]}» → «${R.headings.h1[0]}»`);

    // --- layout ---
    if (rl.overflowX && !bl.overflowX) add('FAIL', 'layout', `з'явився горизонтальний overflow (scrollWidth ${rl.docWidth} > ${rl.viewportWidth ?? rl.innerWidth})`, JSON.stringify(rl.overflowOffenders.slice(0, 5)));
    else if (rl.overflowX) add('WARN', 'layout', 'горизонтальний overflow (був і в референсі)');
    if (rl.images.broken > bl.images.broken) add('FAIL', 'layout', `биті зображення: ${bl.images.broken} → ${rl.images.broken}`, rl.images.brokenSrc.join('\n'));
    hch = ratioChange(bl.docHeight, rl.docHeight);
    if (hch > 0.4) add(spec.dynamic ? 'WARN' : 'FAIL', 'layout', `висота сторінки сильно змінилась: ${bl.docHeight} → ${rl.docHeight}px (${(hch * 100).toFixed(0)}%)`);
    else if (hch > 0.12) add('WARN', 'layout', `висота сторінки: ${bl.docHeight} → ${rl.docHeight}px (${(hch * 100).toFixed(0)}%)`);
    for (const t of Object.keys(bl.landmarks)) {
      const a = bl.landmarks[t], b = rl.landmarks[t];
      if (a.count && !b.count) add('FAIL', 'layout', `зник блок <${t}>`);
      else if (a.count !== b.count) add('WARN', 'layout', `кількість <${t}>: ${a.count} → ${b.count}`);
      else if (a.box && b.box && t !== 'main' && (Math.abs(a.box.w - b.box.w) > 20 || (t !== 'aside' && Math.abs(a.box.h - b.box.h) > 20))) add('WARN', 'layout', `розмір <${t}>: ${a.box.w}×${a.box.h} → ${b.box.w}×${b.box.h}`);
    }
    const fd = setDiff(bl.fonts, rl.fonts); if (fd.added.length || fd.removed.length) add('WARN', 'layout', `шрифти змінились: +[${fd.added}] −[${fd.removed}]`);
    for (const f of rl.fontsFailed || []) if (!(bl.fontsFailed || []).includes(f)) add('FAIL', 'layout', `шрифт не завантажився: ${f}`);
    if (ratioChange(bl.links.total, rl.links.total) > 0.3) add('WARN', 'layout', `кількість посилань: ${bl.links.total} → ${rl.links.total}`);
    if (ratioChange(bl.images.total, rl.images.total) > 0.3) add('WARN', 'layout', `кількість зображень: ${bl.images.total} → ${rl.images.total}`);

    // --- продуктивність (один замір — орієнтовно) ---
    const bp = B.perf, rp = R.perf;
    if (bp && rp) {
      if (rp.cls - bp.cls > PERF.cls.abs) add('WARN', 'perf', `CLS зріс: ${bp.cls} → ${rp.cls}`);
      if (slower(bp.lcp, rp.lcp, PERF.lcp)) add('WARN', 'perf', `LCP повільніший: ${bp.lcp} → ${rp.lcp} мс`);
      if (slower(bp.ttfb, rp.ttfb, PERF.ttfb)) add('WARN', 'perf', `TTFB повільніший: ${bp.ttfb} → ${rp.ttfb} мс`);
    }

    // --- DOM ---
    if (B.dom.hash !== R.dom.hash) {
      const d = setDiff(B.dom.skeleton.map(l => l.trim() + '@' + (l.length - l.trimStart().length)), R.dom.skeleton.map(l => l.trim() + '@' + (l.length - l.trimStart().length)));
      const n = d.added.length + d.removed.length;
      add(n > 0.25 * B.dom.skeleton.length ? 'FAIL' : 'WARN', 'dom', `структура DOM змінилась (${B.dom.hash} → ${R.dom.hash}): +${d.added.length} / −${d.removed.length} вузлів`, `+ ${d.added.slice(0, 25).join('\n+ ')}\n\n− ${d.removed.slice(0, 25).join('\n− ')}`);
    }
    // --- assets ---
    const ad = a => a.map(u => u.split('?')[0]);
    for (const k of ['css', 'js']) { const d = setDiff(ad(B.assets[k]), ad(R.assets[k])); if (d.added.length || d.removed.length) add('INFO', 'assets', `${k.toUpperCase()}: +${d.added.length} / −${d.removed.length}`, `+ ${d.added.join('\n+ ')}\n− ${d.removed.join('\n− ')}`); }
    const vb = new Map(B.assets.js.concat(B.assets.css).filter(u => isFirst(u)).map(u => u.split('?'))), vr = new Map(R.assets.js.concat(R.assets.css).filter(u => isFirst(u)).map(u => u.split('?')));
    const verChanged = [...vr].filter(([u, q]) => vb.has(u) && vb.get(u) !== q);
    if (verChanged.length) add('INFO', 'assets', `змінилась версія (?ver) у ${verChanged.length} файлів`, verChanged.slice(0, 15).map(([u, q]) => `${u}: ?${vb.get(u)} → ?${q}`).join('\n'));

    // --- overlays ---
    const od = setDiff(B.overlays.map(o => o.sel), R.overlays.map(o => o.sel)); if (od.added.length || od.removed.length) add('WARN', 'layout', `fixed/sticky елементи: +[${od.added}] −[${od.removed}]`);

    // --- реклама ---
    const bs = keyed(B.ads.slots), rs = keyed(R.ads.slots);
    for (const [k, s] of bs) {
      const r = rs.get(k);
      if (!r) { add('FAIL', 'ads', `зник рекламний слот ${k} (${s.parent})`); continue; }
      if (s.filled && !r.filled) add('WARN', 'ads', `слот ${k} став порожнім (no-fill?)`);
      if (s.filled && r.filled) {
        const bw = s.iframe || s.box, rw = r.iframe || r.box;
        if (bw.w !== rw.w || bw.h !== rw.h) add('FAIL', 'ads', `розмір слота ${k}: ${bw.w}×${bw.h} → ${rw.w}×${rw.h}`);
        if (s.visible !== r.visible) add('WARN', 'ads', `видимість слота ${k}: ${s.visible} → ${r.visible}`);
        if (Math.abs(s.box.x - r.box.x) > 20) add('WARN', 'ads', `слот ${k} зсунувся по X: ${s.box.x} → ${r.box.x}`);
        if (Math.abs(s.box.y - r.box.y) > 150 && hch < 0.12) add('WARN', 'ads', `слот ${k} зсунувся по Y: ${s.box.y} → ${r.box.y}`);
      }
      if (s.parent !== r.parent) add('WARN', 'ads', `контейнер слота ${k}: ${s.parent} → ${r.parent}`);
      if (s.filled && r.filled && s.creative && !r.creative) add('WARN', 'ads', `слот ${k}: креатив недоступний для читання`);
    }
    for (const [k, r] of rs) if (!bs.has(k)) add('WARN', 'ads', `новий рекламний слот ${k} (${r.parent})`);
    const mdata = s => JSON.stringify(s?.data || {});
    if (B.modal && !R.modal) add('FAIL', 'ads', `модальний/липкий банер (${mdata(B.modal.slot)}) не з'явився`);
    else if (!B.modal && R.modal) add('WARN', 'ads', `з'явився модальний/липкий банер (${mdata(R.modal.slot)})`);
    else if (B.modal && R.modal) {
      const a = B.modal.slot, b = R.modal.slot;
      if (a?.zone !== b?.zone) add('WARN', 'ads', `модал: zone ${a?.zone} → zone ${b?.zone}`);
      if (mdata(a) !== mdata(b)) add('WARN', 'ads', `модал: data-атрибути ${mdata(a)} → ${mdata(b)}`);
      if (a?.iframe && (!b?.iframe || a.iframe.w !== b.iframe.w || a.iframe.h !== b.iframe.h)) add('FAIL', 'ads', `розмір модального банера: ${JSON.stringify(a.iframe)} → ${JSON.stringify(b?.iframe)}`);
      if (!b?.hasCloseBtn && a?.hasCloseBtn) add('FAIL', 'ads', 'у модального банера зникла кнопка закриття');
      if (!!a?.footer !== !!b?.footer) add('WARN', 'ads', `тип банера (липкий унизу): ${!!a?.footer} → ${!!b?.footer}`);
    }
    if (B.ads.slots.filter(s => s.filled).length && !R.ads.slots.filter(s => s.filled).length) add('FAIL', 'ads', 'жодного заповненого рекламного слота');
  }

  // --- infinite ---
  if (B.infinite && R.infinite) {
    const grow = i => i.steps.length ? i.steps[i.steps.length - 1].h1 - 1 : 0;
    const urls = i => new Set(i.steps.map(s => s.url)).size;
    if (grow(R.infinite) < grow(B.infinite)) add('FAIL', 'infinite', `підвантажено статей: було +${grow(B.infinite)}, стало +${grow(R.infinite)}`);
    if (urls(B.infinite) > 1 && urls(R.infinite) <= 1) add('FAIL', 'infinite', 'URL більше не змінюється при підвантаженні статей');
    if (R.infinite.steps.length && R.infinite.steps.at(-1).adSlots < (B.infinite.steps.at(-1)?.adSlots || 0)) add('WARN', 'infinite', `слотів реклами після підвантаження: ${B.infinite.steps.at(-1).adSlots} → ${R.infinite.steps.at(-1).adSlots}`);
  } else if (B.infinite && !R.infinite) add('FAIL', 'infinite', 'немає даних infinite-scroll');

  // --- піксельне порівняння (у worker-потоці; кожен PNG читається один раз) ---
  if (doPixels) {
    const slotRects = d => (d.ads?.slots || []).filter(s => s.box.h > 0).map(s => ({ x: s.box.x, y: s.box.y, w: s.box.w, h: s.box.h }));
    const sh = cfg.modal.stickyHeight;
    const stickyFold = d => (d.modal?.slot?.footer ? [{ x: 0, y: d.layout?.innerHeight - sh, w: d.layout?.innerWidth, h: sh }] : []);
    const diffDir = path.join(outDir, 'diff', ...(spec.lang ? [spec.lang] : []), vp);
    let px;
    try {
      px = await pool.run({
        fold: [LB.shot(spec, vp, '.fold'), LR.shot(spec, vp, '.fold')], full: [LB.shot(spec, vp), LR.shot(spec, vp)],
        foldRectsA: [...slotRects(B), ...stickyFold(B)], foldRectsB: [...slotRects(R), ...stickyFold(R)],
        rectsA: slotRects(B), rectsB: slotRects(R),
        headerH: cfg.pixels.headerStrip[vp] ?? 300, footerH: cfg.pixels.footerStrip,
        foldDiffOut: path.join(diffDir, spec.slug + '.fold.png'), fullDiffOut: path.join(diffDir, spec.slug + '.full.png'),
      });
    } catch (e) { px = Object.fromEntries(['fold', 'full', 'header', 'footer'].map(k => [k, { error: 'піксельне порівняння впало: ' + e.message.split('\n')[0] }])); }
    entry.pixels = px;
    for (const [label, r, warnAt, failAt, dyn] of [['шапка (template)', px.header, 0.012, 0.06, false], ['футер (template)', px.footer, 0.02, 0.1, false], ['перший екран', px.fold, 0.1, 0.4, true], ['вся сторінка', px.full, 0.15, 0.5, true]]) {
      if (r.error) { add('WARN', 'pixels', `${label}: ${r.error}`); continue; }
      const pct = (r.ratio * 100).toFixed(2) + '%';
      if (dyn && spec.dynamic) { if (r.ratio > failAt) add('INFO', 'pixels', `${label}: ${pct} пікселів відрізняється (динамічна сторінка — контент оновлюється)`); continue; }
      if (r.ratio > failAt) add('FAIL', 'pixels', `${label}: ${pct} пікселів відрізняється`);
      else if (r.ratio > warnAt) add('WARN', 'pixels', `${label}: ${pct} пікселів відрізняється`);
    }
  }
  return finish(entry);
}

function finish(entry) {
  entry.issues.sort((a, b) => LV[b.level] - LV[a.level]);
  entry.status = entry.issues.reduce((w, i) => (LV[i.level] > LV[w] && i.level !== 'INFO' ? i.level : w), 'OK');
  return entry;
}

// обробка з обмеженням паралельності; результати — у порядку items
async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

// ---------- звіт ----------
const rel = p => path.relative(outDir, p).replace(/\\/g, '/');
const shortUrl = u => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
const snapLine = s => `<b>${esc(s.name)}</b> (${esc(fmtDate(s.createdAt))}${s.note ? ', «' + esc(s.note) + '»' : ''}) <code>${esc(s.dir)}</code>`;
const snapText = s => `${s.name} (${fmtDate(s.createdAt)}${s.note ? ', «' + s.note + '»' : ''}) — ${s.dir}`;

const VIEWER_CSS = `
.pix,.perf{color:var(--info);font-size:12px;margin:6px 0}
.viewer{margin-top:10px}.vt{display:flex;gap:6px 12px;flex-wrap:wrap;align-items:center;margin-bottom:8px}.vt input[type=range]{width:220px}
.stage{max-height:80vh;overflow:auto;border:1px solid var(--bd);border-radius:6px;padding:6px}
.side{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;align-items:start}.side figure{margin:0}
.side img,.stage>img{width:100%;display:block;border:1px solid var(--bd)}figcaption{font-size:12px;color:var(--info)}
.ov{position:relative}.ov img{width:100%;display:block}.ov .top{position:absolute;top:0;left:0;width:100%}
.ov .line{position:absolute;top:0;bottom:0;width:0;border-left:2px solid var(--fail);pointer-events:none}.ov.onion .line{display:none}
`;

// Переглядач для пари: перший екран / уся сторінка × поруч / шторка / накладання / diff. Ініціалізується при відкритті рядка.
const VIEWER_JS = `
document.querySelectorAll('details.row').forEach(d=>{const init=()=>{const v=d.querySelector('.viewer');if(!v||v._i)return;v._i=1;
const s={scope:'fold',mode:'side',pos:50},rng=v.querySelector('.rng'),stage=v.querySelector('.stage');
const src=k=>{const p=v.dataset[(s.scope==='fold'?'f':'u')+k];return p?encodeURI(p):''};
const fig=(p,c)=>'<figure><figcaption>'+c+(p?' · <a href="'+p+'" target="_blank">відкрити</a>':'')+'</figcaption>'+(p?'<img loading="lazy" src="'+p+'">':'<div class="muted">немає</div>')+'</figure>';
const upd=()=>{const t=stage.querySelector('.top'),ln=stage.querySelector('.line');if(!t)return;if(ln)ln.style.left=s.pos+'%';if(s.mode==='swipe'){t.style.clipPath='inset(0 '+(100-s.pos)+'% 0 0)';t.style.opacity=1}else{t.style.clipPath='none';t.style.opacity=s.pos/100}};
const render=()=>{const a=src('a'),b=src('b'),df=src('d');rng.classList.toggle('hide',s.mode!=='swipe'&&s.mode!=='onion');
if(s.mode==='side')stage.innerHTML='<div class="side">'+fig(a,'референс')+fig(b,'копія')+(df?fig(df,'diff'):'')+'</div>';
else if(s.mode==='diff')stage.innerHTML=df?'<img src="'+df+'">':'<div class="muted">Diff не збережено: пікселі не відрізняються або порівняння не виконувалось.</div>';
else{stage.innerHTML='<div class="muted">'+(s.mode==='swipe'?'ліворуч від лінії — референс, праворуч — копія':'повзунок — прозорість референсу над копією')+'</div><div class="ov '+s.mode+'"><img src="'+b+'"><div class="top"><img src="'+a+'"></div><div class="line"></div></div>';upd()}};
v.querySelectorAll('[data-scope],[data-mode]').forEach(b=>b.onclick=()=>{const k=b.dataset.scope?'scope':'mode';s[k]=b.dataset[k];v.querySelectorAll('[data-'+k+']').forEach(x=>x.classList.toggle('on',x===b));render()});
rng.oninput=()=>{s.pos=+rng.value;upd()};render()};
d.addEventListener('toggle',()=>{if(d.open)init()});if(d.open)init()});
`;

function renderHtml(entries, meta) {
  const cnt = s => entries.filter(e => e.status === s).length;
  const rows = entries.map(e => {
    const pix = ['fold', 'full', 'header', 'footer'].filter(k => e.pixels[k]).map(k => `${k}: ${e.pixels[k].ratio != null ? (e.pixels[k].ratio * 100).toFixed(2) + '%' : '—'}`).join(' · ');
    const pb = e.perf?.base, pr = e.perf?.run;
    const perf = pb && pr ? `LCP ${pb.lcp} → ${pr.lcp} мс · TTFB ${pb.ttfb ?? '—'} → ${pr.ttfb ?? '—'} мс · CLS ${pb.cls} → ${pr.cls}` : '';
    const d = { fa: rel(LB.shot(e, e.viewport, '.fold')), fb: rel(LR.shot(e, e.viewport, '.fold')), fd: e.pixels.fold?.diffFile ? rel(e.pixels.fold.diffFile) : '',
      ua: rel(LB.shot(e, e.viewport)), ub: rel(LR.shot(e, e.viewport)), ud: e.pixels.full?.diffFile ? rel(e.pixels.full.diffFile) : '' };
    const viewer = `<div class="viewer" ${Object.entries(d).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>
      <div class="vt"><span class="fg"><button class="on" data-scope="fold">Перший екран</button><button data-scope="full">Уся сторінка</button></span>
      <span class="fg"><button class="on" data-mode="side">Поруч</button><button data-mode="swipe">Шторка</button><button data-mode="onion">Накладання</button><button data-mode="diff">Diff</button></span>
      <input type="range" class="rng hide" min="0" max="100" value="50"></div><div class="stage"></div></div>`;
    return `<details class="row ${e.status}" data-status="${e.status}" data-vp="${esc(e.viewport)}" data-lang="${esc(e.lang || '')}" ${e.status === 'FAIL' ? 'open' : ''}><summary><span class="badge ${e.status}">${e.status}</span>${e.lang ? ` <span class="tag">${esc(e.lang)}</span>` : ''} <b>${esc(e.name)}</b> <span class="vp">${esc(e.viewport)}</span> <a href="${esc(e.url)}" target="_blank">${esc(shortUrl(e.url))}</a>
      <span class="cnt">${['FAIL', 'WARN', 'INFO'].map(l => { const c = e.issues.filter(i => i.level === l).length; return c ? `<i class="${l}">${l} ${c}</i>` : ''; }).join(' ')}</span></summary>
      <div class="body"><div class="issues">${e.issues.length ? e.issues.map(i => `<div class="issue ${i.level}"><span class="badge ${i.level}">${i.level}</span> <code>${esc(i.area)}</code> ${esc(i.msg)}${i.detail ? `<details><summary>деталі</summary><pre>${esc(i.detail)}</pre></details>` : ''}</div>`).join('') : '<div class="issue OK">Розбіжностей не знайдено</div>'}</div>
      ${pix ? `<div class="pix">пікселі: ${pix}</div>` : ''}${perf ? `<div class="perf">${perf}</div>` : ''}${viewer}</div></details>`;
  }).join('\n');
  const groups = [
    { group: 'status', values: ['FAIL', 'WARN', 'OK'].filter(s => cnt(s)) },
    { group: 'vp', values: meta.viewports },
    { group: 'lang', values: meta.langs },
  ];
  return `<!doctype html><html lang="uk"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(cfg.siteName)} — звіт порівняння</title>
<style>${BASE_CSS}${VIEWER_CSS}</style>
<h1>${esc(cfg.siteName)} — порівняння референсу з копією</h1>
<div class="meta">референс: ${snapLine(meta.ref)}<br>копія: ${snapLine(meta.copy)}<br>згенеровано ${esc(fmtDate(meta.at))}</div>
${meta.onlyRef.length || meta.onlyCopy.length ? `<div class="meta">не порівнювались (є лише з одного боку): ${meta.onlyRef.length ? `лише в референсі — <code>${esc(meta.onlyRef.join(', '))}</code>` : ''} ${meta.onlyCopy.length ? `лише в копії — <code>${esc(meta.onlyCopy.join(', '))}</code>` : ''}</div>` : ''}
<div class="sum"><div><b style="color:var(--fail)">${cnt('FAIL')}</b>FAIL</div><div><b style="color:var(--warn)">${cnt('WARN')}</b>WARN</div><div><b style="color:var(--ok)">${cnt('OK')}</b>OK</div><div><b>${entries.length}</b>всього</div></div>
${filterBar(groups, { hideInfo: true })}
<div id="rows">${rows}</div>
<script>${FILTER_JS}${VIEWER_JS}</script></html>`;
}

function renderMd(entries, meta) {
  const L = [`# ${cfg.siteName} — звіт порівняння`, `- референс: ${snapText(meta.ref)}`, `- копія: ${snapText(meta.copy)}`, `- згенеровано: ${fmtDate(meta.at)}`, ''];
  if (meta.onlyRef.length) L.push(`Лише в референсі (не порівнювались): ${meta.onlyRef.join(', ')}`, '');
  if (meta.onlyCopy.length) L.push(`Лише в копії (не порівнювались): ${meta.onlyCopy.join(', ')}`, '');
  const c = s => entries.filter(e => e.status === s).length;
  L.push(`**FAIL: ${c('FAIL')} · WARN: ${c('WARN')} · OK: ${c('OK')} · всього: ${entries.length}**`, '', '| Сторінка | Мова | Viewport | Статус | FAIL | WARN |', '|---|---|---|---|---|---|');
  for (const e of entries) L.push(`| ${e.name} | ${e.lang || '—'} | ${e.viewport} | ${e.status} | ${e.issues.filter(i => i.level === 'FAIL').length} | ${e.issues.filter(i => i.level === 'WARN').length} |`);
  for (const e of entries.filter(e => e.status !== 'OK')) {
    L.push('', `## ${e.lang ? `[${e.lang}] ` : ''}${e.name} (${e.viewport}) — ${e.status}`, e.url);
    for (const i of e.issues.filter(i => i.level !== 'INFO')) L.push(`- **${i.level}** [${i.area}] ${i.msg}`);
  }
  return L.join('\n');
}

// ---------- main ----------
// Порівнюються пари «сторінка × viewport», які є і в референсі, і в копії.
// Сторінка визначається мовою + slug (для одномовних знімків мова порожня).
const { pages: pagesJson, langs: langOrder } = assignLangs(await loadPages(A.pages).catch(() => []), cfg);
const pagesByKey = new Map(pagesJson.map(p => [pageKey(p), p]));
const key = p => `${pageKey(p)}.${p.viewport}`;
const inRef = new Map((ref.index.pages || []).map(p => [key(p), p])), inCopy = new Map((copy.index.pages || []).map(p => [key(p), p]));
const byFilter = pageFilter(only, langFilter);
const keep = p => byFilter(p) && (!onlyVps || onlyVps.includes(p.viewport));
const vpOrder = Object.keys(cfg.viewports), keyOrder = pagesJson.map(pageKey);
const ord = (arr, v) => { const i = arr.indexOf(v); return i === -1 ? 1e9 : i; };
const pairs = [...inCopy.values()].filter(p => keep(p) && inRef.has(key(p)))
  .sort((a, b) => ord(langOrder, a.lang || 'common') - ord(langOrder, b.lang || 'common') || ord(keyOrder, pageKey(a)) - ord(keyOrder, pageKey(b)) || pageKey(a).localeCompare(pageKey(b)) || ord(vpOrder, a.viewport) - ord(vpOrder, b.viewport));
const onlyRef = [...inRef.values()].filter(p => keep(p) && !inCopy.has(key(p))).map(key);
const onlyCopy = [...inCopy.values()].filter(p => keep(p) && !inRef.has(key(p))).map(key);

console.log(`Референс: ${snapText({ ...ref, note: ref.index.note, dir: path.relative(root, ref.dir) })}`);
console.log(`Копія:    ${snapText({ ...copy, note: copy.index.note, dir: path.relative(root, copy.dir) })}`);
if (onlyRef.length) console.log(`Лише в референсі (пропущено): ${onlyRef.join(', ')}`);
if (onlyCopy.length) console.log(`Лише в копії (пропущено): ${onlyCopy.join(', ')}`);
if (!pairs.length) {
  console.error('Немає спільних сторінок/viewport для порівняння.');
  if (!!ref.index.multilang !== !!copy.index.multilang) console.error(`Референс ${ref.index.multilang ? 'мультимовний' : 'одномовний'}, а копія ${copy.index.multilang ? 'мультимовна' : 'одномовна'} — їх знято з різними списками сторінок. Перезніміть копію з тим самим pages.json.`);
  process.exit(2);
}
console.log(doPixels ? `Піксельне порівняння: ${workers ? workers + ' потоків' : 'в основному потоці'}\n` : '');

await fs.mkdir(outDir, { recursive: true });
const pool = new PixelPool(doPixels ? workers : 0);
const t0 = Date.now();
let done = 0;
let entries;
try {
  entries = await mapLimit(pairs, Math.max(2, workers * 2), async p => {
    const r = inRef.get(key(p)), cur = pagesByKey.get(pageKey(p)) || {};
    // прапорці dynamic/infinite: з поточного pages.json, інакше — збережені в знімку
    const spec = { slug: p.slug, lang: p.lang || null, name: cur.name || p.name || r.name || p.slug, url: p.url || cur.url, dynamic: cur.dynamic ?? p.dynamic ?? r.dynamic, infinite: cur.infinite ?? p.infinite ?? r.infinite };
    const e = await comparePair(spec, p.viewport, pool);
    console.log(`[${++done}/${pairs.length}] ${e.status.padEnd(4)} ${pageKey(e)}.${e.viewport}  FAIL=${e.issues.filter(i => i.level === 'FAIL').length} WARN=${e.issues.filter(i => i.level === 'WARN').length}`);
    return e;
  });
} finally { await pool.close(); }
const snapMeta = s => ({ name: s.name, dir: path.relative(root, s.dir).split(path.sep).join('/'), createdAt: s.createdAt, note: s.index.note || null, origins: s.index.origins || [] });
const meta = { ref: snapMeta(ref), copy: snapMeta(copy), at: new Date().toISOString(), viewports: [...new Set(entries.map(e => e.viewport))], langs: [...new Set(entries.map(e => e.lang).filter(Boolean))], onlyRef, onlyCopy };
await fs.writeFile(path.join(outDir, 'report.html'), renderHtml(entries, meta), 'utf8');
await fs.writeFile(path.join(outDir, 'report.md'), renderMd(entries, meta), 'utf8');
await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify({ meta, entries }, null, 1), 'utf8');
const fails = entries.filter(e => e.status === 'FAIL').length;
console.log(`\nReport: ${path.join(outDir, 'report.html')}  (${((Date.now() - t0) / 1000).toFixed(1)} с)\nFAIL=${fails} WARN=${entries.filter(e => e.status === 'WARN').length} OK=${entries.filter(e => e.status === 'OK').length}`);
process.exit(fails ? 1 : 0);
