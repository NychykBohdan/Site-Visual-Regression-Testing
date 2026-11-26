// Видаляє вибрані знімки та звіти.
// Використання: node src/rm.mjs [--ref a,b] [--copy c] [--report x] [--with-reports] [--yes]
//   --with-reports  також видалити звіти, зроблені з цих знімків
//   --yes           не питати підтвердження (обов'язково, якщо запуск не з терміналу)
import path from 'node:path';
import { root } from './config.mjs';
import { KINDS, listSnapshots, listReports, dirSize, fmtSize, removeDir, confirm } from './snapshots.mjs';
import { cli, list } from './args.mjs';

const USAGE = 'Usage: node src/rm.mjs [--ref a,b] [--copy c] [--report x] [--with-reports] [--yes]';
const { values: A } = cli({ ref: { type: 'string' }, copy: { type: 'string' }, report: { type: 'string' }, 'with-reports': { type: 'boolean' }, yes: { type: 'boolean' } }, { usage: USAGE });
const fail = m => { console.error(m); process.exit(2); };
if (!A.ref && !A.copy && !A.report) fail(USAGE);

const targets = []; // { label, dir }
const snapDirs = [];
for (const kind of ['ref', 'copy']) {
  const names = list(A[kind]) || [];
  if (!names.length) continue;
  const all = await listSnapshots(kind);
  for (const n of names) {
    const s = all.find(x => x.name === n);
    if (!s) fail(`Не знайдено «${n}» у ${KINDS[kind].dir}/. Є: ${all.map(x => x.name).join(', ') || '(порожньо)'}`);
    targets.push({ label: `${KINDS[kind].dir}/${n}`, dir: s.dir }); snapDirs.push(path.resolve(s.dir));
  }
}
const reports = await listReports();
for (const n of list(A.report) || []) {
  const r = reports.find(x => x.name === n);
  if (!r) fail(`Немає звіту «${n}» у reports/. Є: ${reports.map(x => x.name).join(', ') || '(порожньо)'}`);
  targets.push({ label: `reports/${n}`, dir: r.dir });
}
if (A['with-reports']) for (const r of reports) {
  const used = [r.ref, r.copy].some(s => s && snapDirs.includes(path.resolve(root, s.dir)));
  if (used && !targets.some(t => t.dir === r.dir)) targets.push({ label: `reports/${r.name}`, dir: r.dir });
}

let total = 0;
console.log('Буде видалено:');
for (const t of targets) { const size = await dirSize(t.dir); total += size; console.log(`  ${t.label}  (${fmtSize(size)})`); }
console.log(`Разом: ${fmtSize(total)}`);
if (!A.yes) {
  if (!process.stdin.isTTY) fail('Підтвердіть видалення опцією --yes');
  if (!(await confirm('Видалити?'))) { console.log('Скасовано.'); process.exit(0); }
}
for (const t of targets) await removeDir(t.dir);
console.log(`Видалено: ${targets.length}, звільнено ${fmtSize(total)}`);
