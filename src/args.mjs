// Спільний розбір аргументів командного рядка (node:util parseArgs) для всіх скриптів.
// Невідомі опції та опції без обов'язкового значення — помилка з підказкою (код виходу 2).
import { parseArgs } from 'node:util';

// опції, які приймають усі скрипти
const COMMON = {
  config: { type: 'string' },
  pages: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

/**
 * @param {object} options      опції у форматі parseArgs ({ name: { type: 'string' | 'boolean' } })
 * @param {object} [o]
 * @param {boolean} [o.positionals]   чи дозволені позиційні аргументи
 * @param {string[]} [o.optionalValue] string-опції, значення яких можна не вказувати (`--ref` без назви -> '')
 * @param {string} [o.usage]           текст довідки (для --help і помилок)
 * @param {string[]} [o.argv]          аргументи (за замовчуванням process.argv.slice(2))
 * @returns {{ values: object, positionals: string[] }}
 */
export function cli(options, { positionals = false, optionalValue = [], usage = '', argv = process.argv.slice(2) } = {}) {
  // `--ref` без значення (кінець рядка або далі інша опція) -> `--ref=`
  const args = argv.map((a, i) => {
    const name = a.startsWith('--') && !a.includes('=') ? a.slice(2) : null;
    const next = argv[i + 1];
    return name && optionalValue.includes(name) && (next === undefined || next.startsWith('--')) ? a + '=' : a;
  });
  let parsed;
  try {
    parsed = parseArgs({ args, options: { ...COMMON, ...options }, allowPositionals: positionals, strict: true });
  } catch (e) {
    console.error(e.message + (usage ? '\n\n' + usage : ''));
    process.exit(2);
  }
  if (parsed.values.help) { console.log(usage || 'Довідки немає.'); process.exit(0); }
  return { values: parsed.values, positionals: parsed.positionals };
}

// "a,b, c" -> ['a', 'b', 'c']; undefined/порожньо -> null
export const list = v => {
  if (typeof v !== 'string') return null;
  const out = v.split(',').map(s => s.trim()).filter(Boolean);
  return out.length ? out : null;
};

// число з опції; якщо не вказано або не число — def
export const num = (v, def) => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
