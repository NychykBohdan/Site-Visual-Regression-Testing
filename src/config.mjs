// Завантаження налаштувань сайту (config.json) та списку сторінок (pages.json).
// Шляхи можна перевизначити: --config <file> / --pages <file>.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULTS = {
  siteName: 'site',
  // хости «свого» сайту (піддомени теж рахуються своїми); помилки з них — FAIL, зі сторонніх — INFO
  firstPartyHosts: [],
  // хости, які при порівнянні вважаються однаковими (напр. test.example.com ≡ example.com)
  hostAliases: {},
  locale: 'uk-UA',
  timezoneId: 'Europe/Kyiv',
  viewports: {
    desktop: { width: 1440, height: 900 },
    tablet: { device: 'iPad Mini', width: 768, height: 1024 },
    mobile: { device: 'Pixel 7', width: 390, height: 844 },
  },
  ads: {
    // CSS-селектор рекламних слотів
    slotSelector: 'ins.adsbygoogle, [id^="div-gpt-ad"]',
    // regex по id слота; 1-ша група — стабільний ідентифікатор (зона), якщо id містить змінний hash
    slotIdPattern: null,
    slotKeyPrefix: 'zone',
    // хости рекламних мереж (для статистики запитів)
    hostPattern: 'doubleclick|googlesyndication|googleadservices|adform|adnxs|criteo|smartadserver|pubmatic|rubiconproject|openx|mgid|taboola',
    // якщо запити до цих хостів зникли повністю — FAIL
    criticalHostPattern: null,
  },
  modal: {
    // селектор модального/липкого банера; null — не відстежувати
    selector: null,
    openClass: 'is-opened',
    windowSelector: null,
    closeSelector: '[class*="close"], button',
    // атрибут, що позначає липкий банер унизу (маскується в піксельному diff першого екрана)
    stickyAttr: 'data-footer',
    stickyHeight: 110,
    // скільки мс від початку чекати появи модала за таймером
    waitMs: 15000,
  },
  // Повільний прокрут перед повним знімком, щоб догрузились lazy-зображення та блоки, що з'являються при прокрутці.
  // Швидкість зйомки: скільки сторінок знімати паралельно (окремі вкладки одного браузера) і пауза між знімками в кожному потоці.
  capture: {
    workers: 4,
    pauseMs: 500,
  },
  scroll: {
    step: 0.7,          // крок прокрутки — частка висоти viewport
    delayMs: 300,       // пауза після кожного кроку
    imageWaitMs: 3000,  // на кожному кроці: максимум чекати, поки догрузяться зображення у видимій області
    eagerImages: true,  // перед знімком перемкнути решту loading="lazy" на eager (слайди каруселей поза екраном тощо)
    finalWaitMs: 15000, // максимум чекати, поки догрузяться всі зображення сторінки перед знімком
  },
  pixels: {
    headerStrip: { desktop: 300, tablet: 200, mobile: 110 },
    footerStrip: 500,
  },
  // мультимовність: мова сторінки = поле lang у pages.json -> префікс URL (/en/...) або піддомен (en.site.com) -> default.
  // Якщо в списку сторінок 2+ мов, знімок розкладається по теках мов: <знімок>/<мова>/screenshots|json|html/...
  languages: {
    default: null,   // мова сторінок без lang і без мовного префікса (напр. "uk")
    codes: [],       // відомі мовні префікси/піддомени, крім тих, що вже є в полі lang у pages.json (напр. ["en", "ru"])
    fromUrl: true,   // визначати мову з префікса шляху або піддомену
  },
  // для src/compare-sites.mjs
  sites: {
    names: [],
    sourceHost: '{site}.example.com',
    targetHost: '{site}.preprod.example.com',
    authOn: 'target',
    scheme: 'https',  // протокол джерела й цілі (http — для локальних тестів)
  },
};

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isObj(v) && isObj(a[k]) ? merge(a[k], v) : v;
  return out;
}

// file — шлях з опції --config (відносно кореня проєкту); за замовчуванням config.json
export async function loadConfig(file) {
  file = path.resolve(root, file || 'config.json');
  let user = {};
  try { user = JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`config: ${file}: ${e.message}`); }
  delete user.$comment;
  const cfg = merge(DEFAULTS, user);
  // набір viewport задається цілком: якщо в конфігу є viewports, дефолтні не додаються
  if (isObj(user.viewports)) cfg.viewports = user.viewports;
  return cfg;
}

// file — шлях з опції --pages; за замовчуванням pages.json
export async function loadPages(file) {
  file = path.resolve(root, file || 'pages.json');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

export const hostIsFirstParty = (cfg, host) => cfg.firstPartyHosts.some(h => host === h || host.endsWith('.' + h));

// ---------- мови сторінок ----------
// Повертає сторінки з визначеним lang і ознаку мультимовності.
// Викликати для ПОВНОГО списку (до --only), щоб структура знімка не залежала від фільтрів.
// Сторінка { slug, lang?, url }; cfg.languages = { default, codes, fromUrl }.
export function assignLangs(pages, cfg) {
  const L = cfg.languages || {};
  const norm = v => (v ? String(v).trim().toLowerCase() : null);
  const codes = [...new Set([...(L.codes || []), ...pages.map(p => p.lang)].map(norm).filter(Boolean))];
  const fromUrl = u => {
    if (L.fromUrl === false || !codes.length) return null;
    try {
      const x = new URL(u);
      const seg = (x.pathname.split('/')[1] || '').toLowerCase(), sub = x.hostname.split('.')[0].toLowerCase();
      return codes.find(c => c === seg) || codes.find(c => c === sub) || null;
    } catch { return null; }
  };
  const out = pages.map(p => ({ ...p, lang: norm(p.lang) || fromUrl(p.url) || norm(L.default) }));
  const langs = [...new Set(out.map(p => p.lang || 'common'))];
  const multilang = langs.length > 1;
  if (!multilang) for (const p of out) p.lang = null; // одна мова — теки мов не потрібні
  return { pages: out, multilang, langs: multilang ? langs : [] };
}

// Ключ сторінки: "<мова>/<slug>" для мультимовного, інакше "<slug>"
export const pageKey = p => (p.lang ? `${p.lang}/${p.slug}` : p.slug);
// --only приймає slug (усі мови) або <мова>/<slug>; --lang — список мов
export const pageFilter = (only, langs) => p => (!only || only.includes(p.slug) || only.includes(pageKey(p))) && (!langs || langs.includes(p.lang || 'common'));
