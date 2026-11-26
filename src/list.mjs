// Показує всі збережені референси, копії та звіти (від найновіших) і скільки місця вони займають.
// Використання: node src/list.mjs [--ref | --copy | --reports] [--no-size]
import path from 'node:path';
import { root } from './config.mjs';
import { KINDS, listSnapshots, describe, listReports, reportSourcesExist, dirSize, fmtSize, fmtDate } from './snapshots.mjs';
import { cli } from './args.mjs';

const { values: A } = cli({ ref: { type: 'boolean' }, copy: { type: 'boolean' }, reports: { type: 'boolean' }, 'no-size': { type: 'boolean' } },
  { usage: 'Usage: node src/list.mjs [--ref | --copy | --reports] [--no-size]' });
const withSize = !A['no-size'];
const any = A.ref || A.copy || A.reports;
const kinds = ['ref', 'copy'].filter(k => !any || A[k]);
let total = 0;

for (const kind of kinds) {
  const list = await listSnapshots(kind, { withSize });
  const sum = list.reduce((a, s) => a + (s.size || 0), 0); total += sum;
  console.log(`\n${KINDS[kind].plural} — ${KINDS[kind].dir}/ (${list.length}${withSize ? ', ' + fmtSize(sum) : ''}):`);
  if (!list.length) console.log(`  (порожньо) — зняти: node src/capture.mjs --${kind} <назва>`);
  for (const s of list) console.log('  ' + describe(s));
}

if (!any || A.reports) {
  const reports = await listReports();
  const rows = [];
  for (const r of reports) {
    const size = withSize ? await dirSize(r.dir) : null; total += size || 0;
    const src = await reportSourcesExist(r);
    rows.push({ r, size, line: [r.name, fmtDate(r.at), size != null ? fmtSize(size) : '', src === false ? '(знімка-джерела вже немає)' : ''].filter(Boolean).join('  ·  ') });
  }
  const sum = rows.reduce((a, x) => a + (x.size || 0), 0);
  console.log(`\nЗвіти — reports/ (${rows.length}${withSize ? ', ' + fmtSize(sum) : ''}):`);
  if (!rows.length) console.log('  (порожньо)');
  for (const x of rows) console.log('  ' + x.line);
}

if (withSize && !any) console.log(`\nУсього на диску: ${fmtSize(total)}  (${path.relative(process.cwd(), root) || '.'})`);
console.log('\nПорівняти: node src/compare.mjs --ref <назва|latest> --copy <назва|latest>   (без аргументів — вибір зі списку)');
console.log('Прибрати:  node src/rm.mjs --ref <назва>   ·   node src/prune.mjs --keep 5 --dry-run');
