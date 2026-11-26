// Прибирає старі знімки та звіти.
// Використання: node src/prune.mjs [--keep N] [--older-than 30d] [--ref | --copy] [--incomplete] [--orphan-reports] [--dry-run] [--yes]
//   --keep N          залишити N найновіших знімків кожного виду (референси, копії) — решта видаляється
//   --incomplete      видалити незавершені знімки (без index.json); без цієї опції вони не чіпаються
//   --older-than 30d  видалити знімки, старші за вказаний час (d — дні, h — години); найновіші --keep N (за замовчуванням 1) лишаються завжди
//   --ref | --copy    лише референси / лише копії (за замовчуванням — обидва)
//   --orphan-reports  видалити звіти, знімків-джерел яких уже немає (зокрема тих, що видаляються зараз)
//   --dry-run         лише показати, що буде видалено
//   --yes             не питати підтвердження (обов'язково, якщо запуск не з терміналу)
import path from 'node:path';
import { root } from './config.mjs';
import { KINDS, listSnapshots, listReports, reportSourcesExist, dirSize, fmtSize, fmtDate, removeDir, confirm } from './snapshots.mjs';
import { cli, num } from './args.mjs';

const USAGE = 'Usage: node src/prune.mjs [--keep N] [--older-than 30d] [--ref | --copy] [--incomplete] [--orphan-reports] [--dry-run] [--yes]';
const { values: A } = cli({
  keep: { type: 'string' }, 'older-than': { type: 'string' }, ref: { type: 'boolean' }, copy: { type: 'boolean' },
  'orphan-reports': { type: 'boolean' }, incomplete: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' },
}, { usage: USAGE });
const fail = m => { console.error(m); process.exit(2); };
if (A.keep === undefined && !A['older-than'] && !A['orphan-reports'] && !A.incomplete) fail(`Вкажіть, що прибирати: --keep N, --older-than 30d, --incomplete та/або --orphan-reports\n${USAGE}`);

let maxAgeMs = null;
if (A['older-than']) {
  const m = A['older-than'].match(/^(\d+(?:\.\d+)?)\s*([dh]?)$/i);
  if (!m) fail(`Некоректне значення --older-than «${A['older-than']}»: очікується напр. 30d або 12h`);
  maxAgeMs = Number(m[1]) * (m[2].toLowerCase() === 'h' ? 3600e3 : 86400e3);
}
const keep = Math.max(0, Math.floor(num(A.keep, maxAgeMs != null ? 1 : Infinity)));
const kinds = A.ref || A.copy ? ['ref', 'copy'].filter(k => A[k]) : ['ref', 'copy'];

const targets = []; // { label, dir, why }
if (A.keep !== undefined || maxAgeMs != null) {
  for (const kind of kinds) {
    // від найновіших; незавершені знімки (без index.json — можливо, ще знімаються) не рахуються і не видаляються, див. --incomplete
    const list = (await listSnapshots(kind)).filter(s => s.index);
    list.forEach((s, i) => {
      if (i < keep) return; // найновіші keep лишаються завжди
      if (maxAgeMs != null && Date.now() - new Date(s.createdAt).getTime() < maxAgeMs) return;
      targets.push({ label: `${KINDS[kind].dir}/${s.name}`, dir: s.dir, why: `${fmtDate(s.createdAt)}${maxAgeMs != null ? ', старший за ' + A['older-than'] : ', поза ' + keep + ' найновішими'}` });
    });
  }
}
if (A.incomplete) {
  for (const kind of kinds) for (const s of await listSnapshots(kind)) {
    if (!s.index) targets.push({ label: `${KINDS[kind].dir}/${s.name}`, dir: s.dir, why: 'незавершений знімок (немає index.json)' });
  }
}
if (A['orphan-reports']) {
  const removing = new Set(targets.map(t => path.resolve(t.dir)));
  for (const r of await listReports()) {
    const exist = await reportSourcesExist(r);
    if (exist === null) continue; // не звіт compare
    const usesRemoved = [r.ref, r.copy].some(s => removing.has(path.resolve(root, s.dir)));
    if (!exist || usesRemoved) targets.push({ label: `reports/${r.name}`, dir: r.dir, why: usesRemoved ? 'знімок-джерело видаляється' : 'знімка-джерела вже немає' });
  }
}

if (!targets.length) { console.log('Нічого прибирати.'); process.exit(0); }
let total = 0;
console.log(A['dry-run'] ? 'Було б видалено (--dry-run):' : 'Буде видалено:');
for (const t of targets) { const size = await dirSize(t.dir); total += size; console.log(`  ${t.label}  (${fmtSize(size)}; ${t.why})`); }
console.log(`Разом: ${targets.length}, ${fmtSize(total)}`);
if (A['dry-run']) process.exit(0);
if (!A.yes) {
  if (!process.stdin.isTTY) fail('Підтвердіть видалення опцією --yes (або перегляньте список з --dry-run)');
  if (!(await confirm('Видалити?'))) { console.log('Скасовано.'); process.exit(0); }
}
for (const t of targets) await removeDir(t.dir);
console.log(`Видалено: ${targets.length}, звільнено ${fmtSize(total)}`);
