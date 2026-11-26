// Збирає список сторінок сайту: robots.txt -> директиви Sitemap -> sitemap-файли (індекси, .gz, текстові) -> pages.json.
// Використання:
//   node src/discover.mjs <https://сайт> [--out pages.json] [--merge | --force] [--dry-run]
// Відбір:
//   --include <regex>     лише URL, що відповідають regex (по шляху + query)
//   --exclude <regex>     відкинути URL, що відповідають regex
//   --per-type N          не більше N сторінок з кожного типу sitemap (post-sitemap, page-sitemap, category-sitemap ...)
//   --max N               не більше N сторінок загалом
//   --ignore-disallow     не відкидати URL, заборонені правилами Disallow у robots.txt
//   --agent <назва>       для якого User-agent брати правила robots.txt (за замовчуванням "*")
//   --any-host            не відкидати URL з інших доменів (піддомени сайту, напр. en.example.com, вважаються своїми)
//   --add-404             додати сторінку 404 (expectStatus 404), якщо її ще немає
// Мови (мультимовний сайт — поле lang у кожній сторінці, знімки розкладаються по теках мов):
//   визначаються автоматично з hreflang у sitemap та мовних префіксів URL (/en/..., /ua/...);
//   --langs uk,en         мовні префікси/піддомени, якщо в sitemap немає hreflang
//   --default-lang uk     мова сторінок без префікса (визначається автоматично, якщо можливо)
//   --no-lang             не визначати мови
//   --auth user:pass      HTTP Basic auth (або змінна CAPTURE_AUTH)
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { root, loadConfig } from './config.mjs';
import { cli, list, num } from './args.mjs';
import { makeFetcher, compileRules, isAllowed, sitemapStart, crawlSitemaps, bareHost, decodeSafe, urlKey } from './sitemap.mjs';

const USAGE = `Usage: node src/discover.mjs <https://сайт> [опції]
  --out <файл>             куди записати (за замовчуванням pages.json)
  --merge | --force        дописати до наявного файлу | перезаписати      --dry-run   лише показати
  --include <regex>  --exclude <regex>  --per-type N  --max N             відбір сторінок
  --ignore-disallow  --agent <назва>  --any-host  --add-404
  --langs uk,en  --default-lang uk  --no-lang                             мови
  --auth user:pass  (або CAPTURE_AUTH)   --config <файл>`;
const { values: A, positionals: pos } = cli({
  out: { type: 'string' }, merge: { type: 'boolean' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
  include: { type: 'string' }, exclude: { type: 'string' }, 'per-type': { type: 'string' }, max: { type: 'string' },
  'ignore-disallow': { type: 'boolean' }, agent: { type: 'string' }, 'any-host': { type: 'boolean' }, 'add-404': { type: 'boolean' },
  langs: { type: 'string' }, 'default-lang': { type: 'string' }, 'no-lang': { type: 'boolean' }, auth: { type: 'string' },
}, { positionals: true, usage: USAGE });
const cfg = await loadConfig(A.config);
const has = n => !!A[n];
const fail = msg => { console.error(msg); process.exit(2); };

if (!pos[0]) fail(USAGE);
let site;
try { site = new URL(/^https?:\/\//i.test(pos[0]) ? pos[0] : 'https://' + pos[0]); } catch { fail(`Некоректна адреса сайту: ${pos[0]}`); }
const origin = site.origin;
const outFile = path.resolve(root, A.out || 'pages.json');
const merge = has('merge'), force = has('force'), dryRun = has('dry-run');
const includeRe = A.include ? new RegExp(A.include) : null;
const excludeRe = A.exclude ? new RegExp(A.exclude) : null;
const perType = Math.max(0, num(A['per-type'], 0));
const maxPages = Math.max(0, num(A.max, 0));
const agent = A.agent || '*';
const langsArg = list(A.langs?.toLowerCase()) || [];
const defaultLangArg = A['default-lang']?.toLowerCase() || null;

const sameSite = u => { try { const h = bareHost(new URL(u).hostname), b = bareHost(site.hostname); return h === b || h.endsWith('.' + b); } catch { return false; } };
// auth — лише на «свій» сайт (sitemap може посилатись на сторонні домени)
const get = makeFetcher({ auth: A.auth || process.env.CAPTURE_AUTH || null, authFor: sameSite });

// ---------- slug / name ----------
function slugFor(u, stripPrefix = null) {
  const x = new URL(u);
  let p = decodeSafe(x.pathname).replace(/\/+$/, '');
  if (stripPrefix) p = p.replace(new RegExp('^/' + stripPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=/|$)', 'i'), '');
  if (!p && !x.search) return 'home';
  let s = (p + (x.search ? '-' + decodeSafe(x.search.slice(1)) : '')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  if (s.length > 80) s = s.slice(0, 70).replace(/-+$/, '') + '-' + crypto.createHash('sha1').update(u).digest('hex').slice(0, 8);
  return s || 'page';
}
const uniqueSlug = (s, used) => { let r = s, i = 2; while (used.has(r)) r = `${s}-${i++}`; used.add(r); return r; };
const nameFor = u => { const x = new URL(u); const p = decodeSafe(x.pathname + x.search); return p === '/' ? 'Головна' : p; };

// ---------- main ----------
let existing = [];
const outExists = await fs.access(outFile).then(() => true, () => false);
if (outExists && merge) existing = JSON.parse(await fs.readFile(outFile, 'utf8'));
else if (outExists && !force && !dryRun) fail(`Файл ${path.relative(root, outFile)} вже існує.\n  --merge  додати нові сторінки до наявних (наявні не змінюються)\n  --force  перезаписати\n  --out <файл>  записати в інший файл`);

console.log(`robots.txt: ${origin}/robots.txt`);
const { robots, ok: robotsOk, error: robotsErr, start, fromRobots } = await sitemapStart(origin, get);
if (!robotsOk) console.warn(`  ! robots.txt недоступний (${robotsErr})`);
const rules = compileRules(robots.groups, agent);
console.log(`  Sitemap-директив: ${robots.sitemaps.length}, правил Allow/Disallow для "${agent}": ${rules.length}`);
if (!fromRobots) console.warn(`  ! у robots.txt немає Sitemap — пробую стандартні адреси: ${start.map(u => new URL(u).pathname).join(', ')}`);

console.log('\nОбхід sitemap:');
const { found, alt, stats } = await crawlSitemaps(start, get, { log: console.log });
const fallbackOnly = !fromRobots;
const realFailed = fallbackOnly ? stats.failed.filter(f => !start.some(s => f.startsWith(s + ' '))) : stats.failed;
for (const f of realFailed) console.warn(`  ! ${f}`);
if (!found.size && fallbackOnly) for (const f of stats.failed) console.warn(`  ! ${f}`);
if (!found.size) fail('\nЖодного URL не знайдено. Перевірте адресу сайту, robots.txt і sitemap (або доступ: --auth user:pass).');

// ---------- відбір ----------
const drop = { host: 0, filter: 0, disallow: 0 };
let selected = [];
for (const [u, type] of found) {
  if (!has('any-host') && !sameSite(u)) { drop.host++; continue; }
  const x = new URL(u), target = x.pathname + x.search;
  if ((includeRe && !includeRe.test(target)) || (excludeRe && excludeRe.test(target))) { drop.filter++; continue; }
  if (!has('ignore-disallow') && !isAllowed(rules, u)) { drop.disallow++; continue; }
  selected.push([u, type]);
}
const byType = new Map();
for (const [, t] of selected) byType.set(t, (byType.get(t) || 0) + 1);
if (perType) { const taken = new Map(); selected = selected.filter(([, t]) => { const n = taken.get(t) || 0; taken.set(t, n + 1); return n < perType; }); }
if (maxPages) selected = selected.slice(0, maxPages);

// головна — завжди першою, якщо є
selected.sort((a, b) => (new URL(b[0]).pathname === '/') - (new URL(a[0]).pathname === '/'));

console.log(`\nSitemap-файлів оброблено: ${stats.files}, URL знайдено: ${found.size}`);
console.log(`Відкинуто: інший домен ${drop.host}, --include/--exclude ${drop.filter}, Disallow ${drop.disallow}`);
console.log('За типами sitemap:');
for (const [t, n] of [...byType].sort((a, b) => b[1] - a[1])) console.log(`  ${t.padEnd(28)} ${n}${perType ? `  -> ${Math.min(n, perType)}` : ''}`);

// ---------- мови ----------
const LANG_SEG = /^[a-z]{2,3}(-[a-z0-9]{2,4})?$/i;
const firstSeg = u => { try { return (new URL(u).pathname.split('/')[1] || '').toLowerCase(); } catch { return ''; } };
const subLabel = u => { try { return new URL(u).hostname.split('.')[0].toLowerCase(); } catch { return ''; } };
const codes = new Set([...alt.values(), ...langsArg]);
const altUrls = [...alt].map(([k, lang]) => ['http://' + k, lang]);
const majority = pairs => { const m = new Map(); for (const l of pairs) m.set(l, (m.get(l) || 0) + 1); const top = [...m].sort((a, b) => b[1] - a[1])[0]; return top ? { lang: top[0], n: top[1], total: pairs.length } : null; };
// мова «кореня» (сторінок без мовного префікса): --default-lang, hreflang головної, або переважна мова URL без префікса
const rootMaj = majority(altUrls.filter(([u]) => !LANG_SEG.test(firstSeg(u)) || firstSeg(u) === '').map(([, l]) => l));
const defaultLang = defaultLangArg || alt.get(urlKey(origin + '/')) || (rootMaj && rootMaj.n / rootMaj.total >= 0.9 ? rootMaj.lang : null);
// мовні префікси/піддомени: явні коди + «вивчені» з hreflang (напр. /ua/... -> uk), якщо ≥90% URL з ним мають одну мову,
// і це не мова кореня (щоб розділ на кшталт /tv/ не вважався мовою)
const prefixMap = new Map(), subMap = new Map();
for (const c of codes) { prefixMap.set(c, c); subMap.set(c, c); }
for (const [getSeg, map] of [[firstSeg, prefixMap], [subLabel, subMap]]) {
  const bySeg = new Map();
  for (const [u, lang] of altUrls) { const seg = getSeg(u); if (LANG_SEG.test(seg)) bySeg.set(seg, [...(bySeg.get(seg) || []), lang]); }
  for (const [seg, ls] of bySeg) { const m = majority(ls); if (!map.has(seg) && m.n >= 2 && m.n / m.total >= 0.9 && m.lang !== defaultLang) map.set(seg, m.lang); }
}
const urlLang = u => prefixMap.get(firstSeg(u)) || subMap.get(subLabel(u)) || null;
const langSrc = { hreflang: 0, url: 0, default: 0, none: 0 };
const langOf = u => {
  if (has('no-lang')) return null;
  const a = alt.get(urlKey(u)); if (a) { langSrc.hreflang++; return a; }
  const p = urlLang(u); if (p) { langSrc.url++; return p; }
  if (defaultLang) { langSrc.default++; return defaultLang; }
  langSrc.none++; return null;
};
const withLang = selected.map(([u, type]) => [u, type, langOf(u)]);
const langCount = new Map();
for (const [, , l] of withLang) langCount.set(l || '—', (langCount.get(l || '—') || 0) + 1);
const multilang = [...langCount.keys()].filter(l => l !== '—').length >= 2;
if (multilang) {
  console.log(`\nМультимовний сайт: ${[...langCount].map(([l, n]) => `${l} ${n}`).join(', ')}`);
  console.log(`  мову визначено: з hreflang ${langSrc.hreflang}, з префікса URL ${langSrc.url}, за замовчуванням (${defaultLang || '—'}) ${langSrc.default}, не визначено ${langSrc.none}`);
  if (langSrc.none) console.log('  ! сторінки без мови потраплять у теку «common»; вкажіть --default-lang <мова>');
} else if (langCount.size === 1 && !langCount.has('—')) console.log(`\nОдна мовна версія (${[...langCount.keys()][0]}) — теки мов не потрібні`);

// ---------- запис ----------
// slug унікальний у межах мови; для мультимовного сайту мовний префікс зі slug прибирається (/en/about/ -> en/about)
const sk = (lang, slug) => `${lang || ''}/${slug}`;
const usedSlugs = new Set(existing.map(p => sk(p.lang, p.slug)));
const knownUrls = new Set(existing.map(p => urlKey(p.url)));
const added = [];
for (const [u, type, lang] of withLang) {
  if (knownUrls.has(urlKey(u))) continue;
  knownUrls.add(urlKey(u));
  const l = multilang ? lang : null;
  const seg = firstSeg(u), strip = l && prefixMap.get(seg) === l ? seg : null;
  const base = slugFor(u, strip);
  const key = uniqueSlug(sk(l, base), usedSlugs), slug = key.slice(key.indexOf('/') + 1);
  const isHome = base === 'home';
  added.push({ slug, ...(l ? { lang: l } : {}), name: nameFor(u), url: u, ...(isHome ? { dynamic: true } : {}), group: type });
}
const all = [...existing, ...added];
if (has('add-404') && !all.some(p => p.expectStatus === 404)) {
  const l = multilang ? defaultLang : null;
  const key = uniqueSlug(sk(l, '404'), usedSlugs);
  all.push({ slug: key.slice(key.indexOf('/') + 1), ...(l ? { lang: l } : {}), name: '404 сторінка', url: `${origin}/this-page-does-not-exist-404`, expectStatus: 404 });
}

const vps = Object.keys(cfg.viewports).length;
const mins = Math.round(all.length * vps * 8 / 60);
console.log(`\nВідібрано: ${selected.length}, нових: ${added.length}${merge ? `, було в файлі: ${existing.length}` : ''}, всього в списку: ${all.length}`);
console.log(`Орієнтовний час зйомки (${vps} viewport, ~8 с на знімок): ~${mins >= 60 ? (mins / 60).toFixed(1) + ' год' : mins + ' хв'}${all.length > 200 ? '  — для вибірки шаблонів скористайтесь --per-type N' : ''}`);

if (dryRun) {
  console.log('\n--dry-run: файл не записано. Перші сторінки:');
  for (const p of all.slice(0, 20)) console.log(`  ${((p.lang ? p.lang + '/' : '') + p.slug).padEnd(40)} ${p.url}`);
} else {
  await fs.writeFile(outFile, '[\n' + all.map(p => ' ' + JSON.stringify(p)).join(',\n') + '\n]\n', 'utf8');
  console.log(`\nЗаписано: ${path.relative(root, outFile)}`);
  console.log(`Далі: node src/capture.mjs --ref <назва>${path.relative(root, outFile) !== 'pages.json' ? ` --pages ${path.relative(root, outFile)}` : ''}`);
}
