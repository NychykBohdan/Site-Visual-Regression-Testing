// Перевірка після деплою одним кроком: знімає копію тих самих сторінок, що й у референсі,
// порівнює з референсом і відкриває звіт.
// Використання:
//   node src/check.mjs                                   — порівняти з найновішим референсом
//   node src/check.mjs --since-ref before-plugins        — з конкретним референсом (назва, latest або шлях до теки)
//   node src/check.mjs --base https://test.example.com   — перевірити staging проти референсу продакшену
// Код виходу: 0 — без FAIL, 1 — є FAIL, 2 — помилка (немає референсу, збій зйомки тощо).
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { root, loadConfig, loadPages, assignLangs, pageKey } from './config.mjs';
import { layout, readJson, resolveSnapshot, checkName, kindRoot, fmtDate } from './snapshots.mjs';
import { cli, list } from './args.mjs';

const USAGE = `Usage: node src/check.mjs [--since-ref <назва|latest|тека>] [опції]
Знімає копію тих самих сторінок і viewport, що в референсі, порівнює і відкриває звіт.
  --since-ref <назва>      референс для порівняння (за замовчуванням latest — найновіший)
  --name <назва>           назва копії (за замовчуванням check_<дата_час>)
  --note "текст"           примітка до копії
  --base <origin>          знімати з іншого origin (напр. staging)    --auth user:pass  Basic auth (або CAPTURE_AUTH)
  --only home,en/home      лише ці сторінки        --lang uk,en           лише ці мови
  --viewports desktop,...  лише ці viewport (з тих, що є в референсі)
  --workers N  --pause MS  --headed                 параметри зйомки (як у capture)
  --no-pixels  --compare-workers N                  параметри порівняння (як --no-pixels / --workers у compare)
  --no-open                не відкривати звіт (у CI і без терміналу не відкривається і так)
  --copy-out <тека>  --report-out <тека>           куди зберегти копію і звіт (за замовчуванням copies/<назва>, reports/<ref>__vs__<назва>)
  --config <файл>  --pages <файл>                   pages.json — лише для поточних прапорців dynamic/infinite`;
const { values: A } = cli({
  'since-ref': { type: 'string' }, name: { type: 'string' }, note: { type: 'string' },
  base: { type: 'string' }, auth: { type: 'string' }, only: { type: 'string' }, lang: { type: 'string' }, viewports: { type: 'string' },
  workers: { type: 'string' }, pause: { type: 'string' }, headed: { type: 'boolean' },
  'no-pixels': { type: 'boolean' }, 'compare-workers': { type: 'string' }, 'no-open': { type: 'boolean' },
  'copy-out': { type: 'string' }, 'report-out': { type: 'string' },
}, { usage: USAGE });
const fail = msg => { console.error(msg); process.exit(2); };
const cfg = await loadConfig(A.config);
const SRC = path.dirname(fileURLToPath(import.meta.url));

// ---------- референс ----------
let ref;
try { ref = await resolveSnapshot('ref', A['since-ref'] || 'latest'); }
catch (e) { fail(`${e.message}\nСпершу зніміть референс: node src/capture.mjs --ref <назва>`); }
const LR = layout(ref.dir, !!ref.index.multilang);

// Сторінки референсу (унікальні за мовою+slug) -> список сторінок для зйомки копії.
// URL, назва й очікуваний статус — зі знімка референсу, щоб копія збігалась з ним навіть після змін у pages.json;
// прапорці dynamic/infinite — з поточного pages.json, якщо сторінка там є (так само робить compare).
const refPages = new Map();
for (const p of ref.index.pages || []) if (!refPages.has(pageKey(p))) refPages.set(pageKey(p), p);
if (!refPages.size) fail(`У референсі «${ref.name}» немає сторінок`);
const current = new Map(assignLangs(await loadPages(A.pages).catch(() => []), cfg).pages.map(p => [pageKey(p), p]));
const pages = [];
for (const [k, p] of refPages) {
  const j = await readJson(LR.json(p, p.viewport));
  const cur = current.get(k);
  const expectStatus = j?.expectedStatus ?? cur?.expectStatus ?? 200;
  const dynamic = cur?.dynamic ?? p.dynamic, infinite = cur?.infinite ?? p.infinite;
  pages.push({ slug: p.slug, ...(p.lang ? { lang: p.lang } : {}), name: p.name || cur?.name || p.slug, url: j?.url || p.url,
    ...(dynamic ? { dynamic: true } : {}), ...(infinite ? { infinite: true } : {}), ...(expectStatus !== 200 ? { expectStatus } : {}) });
}

// viewport: ті, що є в референсі (і в конфігу), або --viewports
const refVps = ref.index.viewports || [];
let vps = list(A.viewports) || refVps;
const notInRef = vps.filter(v => !refVps.includes(v));
if (notInRef.length) fail(`У референсі «${ref.name}» немає viewport: ${notInRef.join(', ')}. Є: ${refVps.join(', ')}`);
const notInCfg = vps.filter(v => !cfg.viewports[v]);
if (notInCfg.length) console.warn(`! viewport ${notInCfg.join(', ')} немає в конфігу — пропускаю`);
vps = vps.filter(v => cfg.viewports[v]);
if (!vps.length) fail('Немає жодного viewport для зйомки');

// ---------- назви й теки ----------
const pad = n => String(n).padStart(2, '0');
const d = new Date();
const copyName = A.name || `check_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
try { checkName(copyName); } catch (e) { fail(e.message); }
const copyDir = A['copy-out'] ? path.resolve(root, A['copy-out']) : path.join(kindRoot('copy'), copyName);
if (await readJson(path.join(copyDir, 'index.json'))) fail(`Копія «${copyName}» вже існує (${path.relative(root, copyDir)}). Вкажіть іншу --name.`);
const reportDir = path.resolve(root, A['report-out'] || `reports/${ref.name}__vs__${copyName}`);

const origins = [...new Set(pages.map(p => { try { return new URL(p.url).origin; } catch { return null; } }).filter(Boolean))];
console.log(`Референс: ${ref.name} (${fmtDate(ref.createdAt)}${ref.index.note ? ', «' + ref.index.note + '»' : ''})`);
console.log(`Копія:    ${copyName}  ->  ${path.relative(root, copyDir) || copyDir}`);
console.log(`Сторінок: ${pages.length} × ${vps.join('/')}  ·  ${A.base ? `${origins.join(', ')} -> ${A.base}` : origins.join(', ')}\n`);

// ---------- запуск capture і compare ----------
function runNode(script, args) {
  return new Promise(resolve => {
    const ch = spawn(process.execPath, [path.join(SRC, script), ...args], { cwd: root, stdio: 'inherit' });
    ch.on('close', code => resolve(code ?? 2));
    ch.on('error', e => { console.error(e.message); resolve(2); });
  });
}
const opt = (name, v) => (v === undefined || v === null || v === false ? [] : v === true ? ['--' + name] : ['--' + name, String(v)]);
const common = [...opt('config', A.config)];

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'site-check-'));
const pagesFile = path.join(tmpDir, 'pages.json');
await fs.writeFile(pagesFile, JSON.stringify(pages, null, 1), 'utf8');
let capCode;
try {
  capCode = await runNode('capture.mjs', [
    ...(A['copy-out'] ? ['--out', copyDir] : ['--copy', copyName]),
    '--note', A.note ?? `check проти ${ref.name}`,
    '--pages', pagesFile, '--viewports', vps.join(','),
    ...opt('only', A.only), ...opt('lang', A.lang), ...opt('base', A.base), ...opt('auth', A.auth),
    ...opt('workers', A.workers), ...opt('pause', A.pause), ...opt('headed', A.headed), ...common,
  ]);
} finally { await fs.rm(tmpDir, { recursive: true, force: true }); }
if (capCode !== 0) fail(`\nЗйомка копії завершилась з помилкою (код ${capCode}) — порівняння не виконувалось.`);

console.log('');
const cmpCode = await runNode('compare.mjs', [
  ref.dir, copyDir, '--out', reportDir,
  ...opt('only', A.only), ...opt('lang', A.lang), ...opt('viewports', vps.join(',')),
  ...opt('no-pixels', A['no-pixels']), ...opt('workers', A['compare-workers']), ...opt('pages', A.pages), ...common,
]);
const reportFile = path.join(reportDir, 'report.html');
const hasReport = !!(await fs.stat(reportFile).catch(() => null));

// ---------- відкрити звіт ----------
function openFile(file) {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [file]] : process.platform === 'darwin' ? ['open', [file]] : ['xdg-open', [file]];
  try { const ch = spawn(cmd, args, { detached: true, stdio: 'ignore' }); ch.on('error', () => {}); ch.unref(); return true; } catch { return false; }
}
if (hasReport && !A['no-open'] && process.stdout.isTTY && !process.env.CI) {
  if (openFile(reportFile)) console.log('Звіт відкрито в браузері.');
}

console.log(cmpCode === 0 ? '\nРезультат: регресій (FAIL) не знайдено.' : cmpCode === 1 ? '\nРезультат: є FAIL — дивіться звіт.' : `\nПорівняння завершилось з помилкою (код ${cmpCode}).`);
if (hasReport) console.log(`Звіт: ${reportFile}`);
console.log(`Прибрати старі перевірки: node src/prune.mjs --copy --keep 10 --dry-run`);
process.exit(cmpCode);
