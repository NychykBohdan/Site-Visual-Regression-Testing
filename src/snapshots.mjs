// Сховище знімків: референси (references/<назва>) та копії (copies/<назва>).
//
// Структура одного знімка (одномовний сайт):
//   <знімок>/index.json                                   — підсумок і метадані (назва, примітка, дата, мови, viewports, сторінки)
//   <знімок>/screenshots/<viewport>/<slug>.png             — повна сторінка
//                                  /<slug>.fold.png        — перший екран
//                                  /<slug>.modal.png       — модальний/липкий банер
//                                  /<slug>.infinite-N.png  — кроки infinite-scroll
//   <знімок>/json/<viewport>/<slug>.json                   — метадані сторінки
//   <знімок>/html/<viewport>/<slug>.html                   — відрендерений DOM
// Мультимовний сайт (2+ мов у списку сторінок) — спершу тека мови:
//   <знімок>/<мова>/screenshots/<viewport>/...,  <знімок>/<мова>/json/<viewport>/...,  <знімок>/<мова>/html/<viewport>/...
//   Сторінки без визначеної мови потрапляють у теку «common».
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { root } from './config.mjs';

export const KINDS = {
  ref: { dir: 'references', label: 'референс', plural: 'Референси' },
  copy: { dir: 'copies', label: 'копію', plural: 'Копії' },
};

export const kindRoot = kind => path.join(root, KINDS[kind].dir);

export const COMMON_LANG = 'common';
const SUBDIRS = ['screenshots', 'json', 'html'];

// p — сторінка { slug, lang }; multilang — чи є в знімку теки мов
export function layout(dir, multilang = false) {
  const base = p => (multilang ? path.join(dir, p.lang || COMMON_LANG) : dir);
  return {
    dir, multilang,
    index: path.join(dir, 'index.json'),
    // suffix: '' (повна сторінка) | '.fold' | '.modal' | '.infinite-1' ...
    shot: (p, vp, suffix = '') => path.join(base(p), 'screenshots', vp, `${p.slug}${suffix}.png`),
    json: (p, vp) => path.join(base(p), 'json', vp, `${p.slug}.json`),
    html: (p, vp) => path.join(base(p), 'html', vp, `${p.slug}.html`),
    dirsFor: (p, vp) => SUBDIRS.map(s => path.join(base(p), s, vp)),
  };
}

// Теки, в яких лежать screenshots/json/html: сам знімок і (для мультимовного) теки мов
async function contentBases(dir) {
  const out = [dir];
  try {
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      if (!d.isDirectory() || SUBDIRS.includes(d.name)) continue;
      const sub = await fs.readdir(path.join(dir, d.name)).catch(() => []);
      if (sub.some(x => SUBDIRS.includes(x))) out.push(path.join(dir, d.name));
    }
  } catch {}
  return out;
}

// Видаляє вміст знімка (index.json, screenshots/json/html і теки мов) — для --force
export async function clearSnapshot(dir) {
  for (const b of await contentBases(dir)) {
    for (const s of SUBDIRS) await fs.rm(path.join(b, s), { recursive: true, force: true });
    if (b !== dir) await fs.rm(b, { recursive: true, force: true }).catch(() => {});
  }
  await fs.rm(path.join(dir, 'index.json'), { force: true });
}

export const readJson = async p => { try { return JSON.parse(await fs.readFile(p, 'utf8')); } catch { return null; } };

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;
export function checkName(name) {
  if (!NAME_RE.test(name)) throw new Error(`Некоректна назва «${name}»: дозволені літери, цифри та . _ -`);
  return name;
}

const pad = n => String(n).padStart(2, '0');
export const autoName = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
export const fmtDate = iso => { const d = new Date(iso); return isNaN(d) ? '?' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// Усі JSON-результати знімка ([<мова>/]json/<viewport>/<slug>.json)
export async function readResults(dir) {
  const out = [];
  for (const b of await contentBases(dir)) {
    let vps = [];
    try { vps = (await fs.readdir(path.join(b, 'json'), { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name); } catch { continue; }
    for (const vp of vps) {
      for (const f of await fs.readdir(path.join(b, 'json', vp))) {
        if (!f.endsWith('.json')) continue;
        const r = await readJson(path.join(b, 'json', vp, f));
        if (r) out.push(r);
      }
    }
  }
  return out;
}

// withSize — порахувати місце на диску (повільніше: обходить усі файли)
export async function listSnapshots(kind, { withSize = false } = {}) {
  const base = kindRoot(kind);
  let names = [];
  try { names = (await fs.readdir(base, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name); } catch {}
  const out = [];
  for (const name of names) {
    const dir = path.join(base, name);
    const index = await readJson(path.join(dir, 'index.json'));
    out.push({ kind, name, dir, index, createdAt: index?.createdAt || (await fs.stat(dir)).mtime.toISOString(), ...(withSize ? { size: await dirSize(dir) } : {}) });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function describe(s) {
  const i = s.index;
  const size = s.size != null ? fmtSize(s.size) : '';
  if (!i) return [s.name, '(незавершений знімок — немає index.json)', size].filter(Boolean).join('  ·  ');
  const n = new Set((i.pages || []).map(p => (p.lang || '') + '/' + p.slug)).size;
  return [s.name, fmtDate(s.createdAt), `${n} стор. × ${(i.viewports || []).join('/')}`, i.multilang ? `мови: ${(i.langs || []).join('/')}` : '',
    (i.origins || []).join(', '), size, i.note ? `«${i.note}»` : ''].filter(Boolean).join('  ·  ');
}

// ---------- місце на диску, видалення ----------
export async function dirSize(dir) {
  let total = 0;
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else if (e.isFile()) total += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return total;
}
export const fmtSize = b => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(2) + ' ГБ' : b >= 1024 ** 2 ? (b / 1024 ** 2).toFixed(1) + ' МБ' : Math.ceil(b / 1024) + ' КБ');

export const reportsRoot = () => path.join(root, 'reports');

// Звіти compare (reports/<назва>/report.json з meta.ref/meta.copy). Звіти compare-sites та інші теки — без ref/copy.
export async function listReports() {
  let names = [];
  try { names = (await fs.readdir(reportsRoot(), { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name); } catch {}
  const out = [];
  for (const name of names) {
    const dir = path.join(reportsRoot(), name);
    const j = await readJson(path.join(dir, 'report.json'));
    const meta = j && !Array.isArray(j) ? j.meta : null;
    out.push({ name, dir, ref: meta?.ref || null, copy: meta?.copy || null, at: meta?.at || (await fs.stat(dir)).mtime.toISOString() });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

// Чи існують ще знімки, з яких зроблено звіт (null — невідомо, напр. звіт compare-sites)
export async function reportSourcesExist(r) {
  if (!r.ref || !r.copy) return null;
  const has = async s => !!(await readJson(path.join(path.resolve(root, s.dir), 'index.json')));
  return (await has(r.ref)) && (await has(r.copy));
}

// Видаляє теку знімка або звіту — лише якщо це безпосередня підтека references/, copies/ або reports/
export async function removeDir(dir) {
  const parents = [kindRoot('ref'), kindRoot('copy'), reportsRoot()];
  const abs = path.resolve(dir);
  const ok = parents.some(p => path.dirname(abs) === p && path.basename(abs) && !path.basename(abs).startsWith('.'));
  if (!ok) throw new Error(`Відмовлено: ${abs} — не тека знімка чи звіту`);
  await fs.rm(abs, { recursive: true, force: true });
}

// Підтвердження в терміналі (y/так). Без TTY — false.
export async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return /^(y|yes|т|так)$/i.test((await rl.question(question + ' [y/N] ')).trim()); } finally { rl.close(); }
}

// value: назва знімка | "latest" | шлях до теки знімка
export async function resolveSnapshot(kind, value) {
  const list = (await listSnapshots(kind)).filter(s => s.index);
  if (value === 'latest') {
    if (!list.length) throw new Error(`У ${KINDS[kind].dir}/ немає жодного знімка`);
    return list[0];
  }
  const byName = list.find(s => s.name === value);
  if (byName) return byName;
  const dir = path.resolve(root, value);
  const index = await readJson(path.join(dir, 'index.json'));
  if (index) return { kind, name: index.name || path.basename(dir), dir, index, createdAt: index.createdAt };
  throw new Error(`Не знайдено ${KINDS[kind].label} «${value}». Є в ${KINDS[kind].dir}/: ${list.map(s => s.name).join(', ') || '(порожньо)'}`);
}

// Інтерактивний вибір зі списку (Enter — найновіший)
export async function pickSnapshot(kind) {
  const list = (await listSnapshots(kind)).filter(s => s.index);
  if (!list.length) throw new Error(`У ${KINDS[kind].dir}/ немає жодного знімка — спершу зніміть його: node src/capture.mjs --${kind} <назва>`);
  console.log(`\n${KINDS[kind].plural} (${KINDS[kind].dir}/):`);
  list.forEach((s, i) => console.log(`  ${String(i + 1).padStart(2)}) ${describe(s)}`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const lines = rl[Symbol.asyncIterator](); // ітератор буферизує рядки (rl.question губить їх при вводі через pipe)
  try {
    for (;;) {
      process.stdout.write(`Оберіть ${KINDS[kind].label} (номер або назва) [1]: `);
      const { value, done } = await lines.next();
      if (done) throw new Error('Вибір скасовано');
      const a = value.trim();
      if (!a) return list[0];
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= list.length) return list[n - 1];
      const s = list.find(x => x.name === a);
      if (s) return s;
      console.log('  Немає такого варіанта.');
    }
  } finally { rl.close(); }
}
