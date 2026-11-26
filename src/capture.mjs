// Знімає стан сторінок сайту: скріншоти, DOM-метрики, рекламні слоти, помилки консолі/мережі.
// Використання:
//   node src/capture.mjs --ref  [назва]   — референс  -> references/<назва>/  (без назви — дата_час)
//   node src/capture.mjs --copy [назва]   — копія     -> copies/<назва>/
//   node src/capture.mjs --out <тека>     — довільна тека
// Опції: див. --help
import { chromium, devices } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { root, loadConfig, loadPages, assignLangs, pageKey, pageFilter } from './config.mjs';
import { layout, kindRoot, checkName, autoName, readJson, readResults, clearSnapshot } from './snapshots.mjs';
import { cli, list, num } from './args.mjs';

const require = createRequire(import.meta.url);

// ---------- args ----------
const USAGE = `Usage: node src/capture.mjs (--ref [назва] | --copy [назва] | --out <тека>) [опції]
  --note "текст"           примітка до знімка
  --only home,en/home      лише ці сторінки        --lang uk,en           лише ці мови
  --viewports desktop,...  лише ці viewport        --headed               показувати браузер
  --workers N              паралельних вкладок     --pause MS             пауза між знімками в потоці
  --scroll-step 0.7        крок прокрутки (частка висоти екрана)   --scroll-delay MS   пауза після кроку
  --base <origin>          підмінити origin URL    --auth user:pass       Basic auth (або CAPTURE_AUTH)
  --skip-existing | --redo a,b | --force           що робити, якщо знімок уже є
  --config <файл>  --pages <файл>`;
const { values: A } = cli({
  ref: { type: 'string' }, copy: { type: 'string' }, out: { type: 'string' }, note: { type: 'string' },
  only: { type: 'string' }, lang: { type: 'string' }, viewports: { type: 'string' },
  workers: { type: 'string' }, pause: { type: 'string' }, 'scroll-step': { type: 'string' }, 'scroll-delay': { type: 'string' },
  base: { type: 'string' }, auth: { type: 'string' },
  'skip-existing': { type: 'boolean' }, redo: { type: 'string' }, force: { type: 'boolean' }, headed: { type: 'boolean' },
}, { optionalValue: ['ref', 'copy'], usage: USAGE });
const fail = msg => { console.error(msg); process.exit(2); };
const cfg = await loadConfig(A.config);

if ([A.ref, A.copy, A.out].filter(v => v !== undefined).length > 1) fail('Вкажіть щось одне: --ref, --copy або --out');
let kind = null, snapName, outDir;
if (A.out) { outDir = path.resolve(root, A.out); snapName = path.basename(outDir); }
else {
  kind = A.ref !== undefined ? 'ref' : 'copy';
  const v = A.ref ?? A.copy;
  try { snapName = v ? checkName(v) : autoName(); } catch (e) { fail(e.message); }
  outDir = path.join(kindRoot(kind), snapName);
}
const noteArg = A.note ?? null;
const only = list(A.only);
const langFilter = list(A.lang?.toLowerCase());
const vpNames = list(A.viewports) || Object.keys(cfg.viewports);
const pause = Math.max(0, num(A.pause, cfg.capture.pauseMs));                 // пауза між знімками в кожному потоці
const workers = Math.max(1, Math.floor(num(A.workers, cfg.capture.workers)) || 1); // скільки сторінок знімати паралельно
const redo = list(A.redo) || [];
const resume = !!A['skip-existing'] || redo.length > 0;
const force = !!A.force;
const headed = !!A.headed;

for (const v of vpNames) if (!cfg.viewports[v]) fail(`Невідомий viewport "${v}". Є: ${Object.keys(cfg.viewports).join(', ')}`);

// --base https://test.example.com  — підмінити origin у всіх URL з pages.json
// --auth user:pass                 — HTTP Basic auth (або змінна середовища CAPTURE_AUTH)
const base = A.base || null;
const authRaw = A.auth || process.env.CAPTURE_AUTH || null;
const httpCredentials = authRaw ? { username: authRaw.split(':')[0], password: authRaw.split(':').slice(1).join(':') } : undefined;
// мови визначаються для повного списку (до --only/--lang), щоб структура знімка не залежала від фільтрів
const { pages: allPages, multilang, langs } = assignLangs(await loadPages(A.pages), cfg);
const dups = allPages.map(pageKey).filter((k, i, a) => a.indexOf(k) !== i);
if (dups.length) fail(`У списку сторінок повторюються slug${multilang ? ' (в межах однієї мови)' : ''}: ${[...new Set(dups)].join(', ')}`);
const pages = allPages
  .filter(pageFilter(only, langFilter))
  .map(p => base ? { ...p, url: new URL(new URL(p.url).pathname + new URL(p.url).search, base).href } : p);
if (!pages.length) fail('Після фільтрів --only/--lang не лишилось жодної сторінки');
const L = layout(outDir, multilang);

const AD_HOST_RE = new RegExp(cfg.ads.hostPattern, 'i');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// повільний прокрут (config.scroll; --scroll-step 0.5 --scroll-delay 400 перекривають конфіг)
const S = cfg.scroll;
const scrollStep = num(A['scroll-step'], S.step) > 0 ? num(A['scroll-step'], S.step) : S.step;
const scrollDelay = Math.max(0, num(A['scroll-delay'], S.delayMs));
// Чекає, поки догрузяться зображення (<img>): 'viewport' — лише ті, що у видимій області, 'all' — усі на сторінці
// (крім прихованих display:none та ще не активованих lazy поза екраном). Повертає src тих, що не встигли (макс. 20).
async function waitImages(page, scope, timeoutMs) {
  return page.evaluate(async ({ scope, timeoutMs }) => {
    const pending = () => [...document.images].filter(i => {
      if (i.complete) return false;
      if (i.loading === 'lazy' && scope === 'all') return false; // браузер не вантажить lazy поза екраном — не чекаємо дарма
      const r = i.getBoundingClientRect();
      if (!r.width && !r.height) return false;
      return scope === 'all' || (r.bottom > 0 && r.top < innerHeight);
    });
    const t0 = Date.now();
    let left = pending();
    while (left.length && Date.now() - t0 < timeoutMs) {
      await Promise.race([Promise.all(left.map(i => new Promise(r => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))), new Promise(r => setTimeout(r, 500))]);
      left = pending();
    }
    // декодуємо завантажені, щоб вони точно були намальовані на знімку
    if (scope === 'all') await Promise.race([Promise.all([...document.images].filter(i => i.complete && i.naturalWidth).map(i => i.decode().catch(() => {}))), new Promise(r => setTimeout(r, 2000))]);
    return left.slice(0, 20).map(i => (i.currentSrc || i.src).slice(0, 160));
  }, { scope, timeoutMs }).catch(() => []);
}

// параметри, що передаються в код сторінки
const PAGE_CFG = { slotSelector: cfg.ads.slotSelector, slotIdPattern: cfg.ads.slotIdPattern, slotKeyPrefix: cfg.ads.slotKeyPrefix };
const M = cfg.modal;

// ---------- код, що виконується в сторінці ----------
const INIT_SCRIPT = () => {
  window.__m = { cls: 0, lcp: 0 };
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__m.cls += e.value; }).observe({ type: 'layout-shift', buffered: true }); } catch {}
  try { new PerformanceObserver(l => { const e = l.getEntries().pop(); if (e) window.__m.lcp = Math.round(e.startTime); }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
};

function collectInPage(C) {
  const box = r => ({ x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) });
  const isVisible = e => { const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0' && r.width > 0 && r.height > 0; };
  const sel = e => {
    const cls = typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : '';
    return e.tagName.toLowerCase() + (e.id ? '#' + e.id.replace(/[0-9a-f]{32}/, '*') : '') + cls;
  };
  const idRe = C.slotIdPattern ? new RegExp(C.slotIdPattern) : null;
  const isSlot = e => { try { return e.matches(C.slotSelector); } catch { return false; } };

  // --- рекламні слоти ---
  const slotEls = [...document.querySelectorAll(C.slotSelector)];
  const slots = slotEls.map(e => {
    const m = idRe ? (e.id || '').match(idRe) : null;
    const ifr = [...e.querySelectorAll('iframe')];
    let creative = null;
    try {
      const d = ifr[0] && ifr[0].contentDocument;
      if (d && d.body) creative = {
        imgs: [...d.querySelectorAll('img')].slice(0, 3).map(i => (i.currentSrc || i.src || '').slice(0, 160)),
        links: [...d.querySelectorAll('a[href]')].slice(0, 3).map(a => a.href.slice(0, 160)),
        nestedIframes: d.querySelectorAll('iframe').length,
        htmlLen: d.body.innerHTML.length,
      };
    } catch {}
    const fb = ifr[0] ? ifr[0].getBoundingClientRect() : null;
    const filled = ifr.some(f => { const r = f.getBoundingClientRect(); return r.width > 1 && r.height > 1; }) || (e.children.length > 0 && e.getBoundingClientRect().height > 1 && !ifr.length);
    return {
      key: m ? C.slotKeyPrefix + ':' + m[1] : (e.id || sel(e)),
      zone: m ? m[1] : null, idParts: m ? m.slice(2) : null,
      parent: [e.parentElement, e.parentElement?.parentElement].filter(Boolean).map(sel).join(' < '),
      box: box(e.getBoundingClientRect()), visible: isVisible(e),
      iframe: fb ? { w: Math.round(fb.width), h: Math.round(fb.height) } : null,
      filled: !!filled, creative,
    };
  });
  const wrappers = [...document.querySelectorAll('[class*="banner"], [class*="poster"], [class*="advert"], [class*="-adv"]')].slice(0, 60)
    .map(e => ({ sel: sel(e), box: box(e.getBoundingClientRect()), visible: isVisible(e) }));
  const otherIframes = [...document.querySelectorAll('iframe')].filter(f => !slotEls.some(s => s.contains(f))).map(f => {
    const r = f.getBoundingClientRect(); let host = ''; try { host = new URL(f.src).host; } catch {}
    return { host, src: (f.src || '').slice(0, 120), box: box(r), visible: r.width > 1 && r.height > 1 };
  });
  const gt = (window.googletag && googletag.pubads) ? googletag.pubads().getSlots().map(s => ({ path: s.getAdUnitPath(), id: s.getSlotElementId() })) : null;

  // --- оверлеї (fixed/sticky) ---
  const vw = innerWidth, vh = innerHeight;
  const overlays = [];
  for (const e of document.body.querySelectorAll('*')) {
    const cs = getComputedStyle(e);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    if (!isVisible(e)) continue;
    const r = e.getBoundingClientRect();
    overlays.push({ sel: sel(e), position: cs.position, z: cs.zIndex, vp: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }, coverage: +(r.width * r.height / (vw * vh)).toFixed(3) });
    if (overlays.length > 25) break;
  }

  // --- layout ---
  const de = document.documentElement;
  // На емуляції мобільних/планшетів (isMobile) Chrome розширює layout viewport під широкий контент,
  // тому innerWidth може дорівнювати scrollWidth — порівнюємо із заданою шириною viewport.
  const W = Math.min(innerWidth, C.vpWidth || innerWidth);
  const overflowX = de.scrollWidth > W + 1;
  const offenders = [];
  if (overflowX) for (const e of document.body.querySelectorAll('*')) { const r = e.getBoundingClientRect(); if (r.right > W + 1 && r.width > 0) { offenders.push({ sel: sel(e), right: Math.round(r.right) }); if (offenders.length >= 10) break; } }
  const imgs = [...document.images];
  const broken = imgs.filter(i => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.src));
  const links = [...document.querySelectorAll('a[href]')];
  const host = location.host;
  const internal = links.filter(a => { try { return new URL(a.href).host === host; } catch { return false; } });
  const landmarks = {};
  for (const t of ['header', 'nav', 'main', 'aside', 'footer']) { const els = document.querySelectorAll(t); landmarks[t] = { count: els.length, box: els[0] ? box(els[0].getBoundingClientRect()) : null }; }
  const fonts = [...new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/["']/g, '') + ' ' + f.weight + ' ' + f.style))].sort();
  const fontsFailed = [...new Set([...document.fonts].filter(f => f.status === 'error').map(f => f.family))];

  // --- skeleton DOM ---
  const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'LINK', 'META', 'IFRAME', 'PATH', 'BR', 'IMG', 'SOURCE', 'TEMPLATE', 'INPUT']);
  const badCls = /^(is-|js__|js-|wp-image|attachment|size-|post-\d|category-|tag-|has-|align|nitro|lazy|loaded|entered)/;
  const lines = []; let nodes = 0;
  const walk = (el, depth) => {
    if (depth > 8 || nodes > 900) return;
    let prev = null;
    for (const c of el.children) {
      if (skip.has(c.tagName.toUpperCase()) || isSlot(c)) continue;
      const cls = typeof c.className === 'string' ? c.className.trim().split(/\s+/).filter(x => x && !badCls.test(x) && !/\d{3,}/.test(x)).slice(0, 3) : [];
      const line = '  '.repeat(depth) + c.tagName.toLowerCase() + (cls.length ? '.' + cls.join('.') : '');
      if (line === prev) continue; // схлопуємо однакових сусідів — стійкість до кількості карток
      prev = line; lines.push(line); nodes++;
      walk(c, depth + 1);
    }
  };
  walk(document.body, 0);

  // --- meta ---
  const meta = n => document.querySelector(`meta[name="${n}"]`)?.content || null;
  const og = {};
  document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]').forEach(m => { og[m.getAttribute('property') || m.getAttribute('name')] = (m.content || '').slice(0, 200); });
  const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => { try { const j = JSON.parse(s.textContent); return [].concat(j['@graph'] || j).map(x => x['@type']).flat().join('+'); } catch { return 'invalid'; } });
  const nav = performance.getEntriesByType('navigation')[0];

  return {
    meta: {
      title: document.title, lang: de.lang, canonical: document.querySelector('link[rel=canonical]')?.href || null,
      description: meta('description'), robots: meta('robots'), viewport: meta('viewport'), og,
      hreflang: [...document.querySelectorAll('link[rel=alternate][hreflang]')].map(l => l.hreflang + '=' + l.href), ldJson: ld,
    },
    headings: { h1: [...document.querySelectorAll('h1')].map(h => h.textContent.trim().slice(0, 150)), h2Count: document.querySelectorAll('h2').length, h2: [...document.querySelectorAll('h2')].slice(0, 8).map(h => h.textContent.trim().slice(0, 100)) },
    layout: {
      docHeight: de.scrollHeight, docWidth: de.scrollWidth, innerWidth, innerHeight, viewportWidth: W, overflowX, overflowOffenders: offenders,
      images: { total: imgs.length, broken: broken.length, brokenSrc: broken.slice(0, 20).map(i => (i.currentSrc || i.src).slice(0, 160)) },
      links: { total: links.length, internal: internal.length, external: links.length - internal.length },
      iframesVideo: [...document.querySelectorAll('iframe')].filter(f => /youtube|vimeo/.test(f.src)).length,
      forms: document.forms.length, landmarks, fonts, fontsFailed,
    },
    assets: {
      css: [...document.querySelectorAll('link[rel=stylesheet]')].map(l => l.href),
      js: [...document.querySelectorAll('script[src]')].map(s => s.src),
    },
    ads: { slots, wrappers, otherIframes, googletag: gt },
    overlays,
    dom: { skeleton: lines, nodes },
    perf: { cls: +(window.__m?.cls || 0).toFixed(4), lcp: window.__m?.lcp || 0, ttfb: nav ? Math.round(nav.responseStart) : null, dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null, load: nav ? Math.round(nav.loadEventEnd) : null },
  };
}

// ---------- модальний / липкий рекламний банер ----------
async function handleModal(page, ctx, tag) {
  if (!M.selector) return false;
  const state = await page.evaluate(({ selector, openClass }) => {
    const m = document.querySelector(selector);
    if (!m) return null;
    const cs = getComputedStyle(m); const r = m.getBoundingClientRect();
    const open = (!openClass || m.classList.contains(openClass)) && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0;
    return { open, html: m.outerHTML.slice(0, 1500).replace(/\s+/g, ' ') };
  }, M).catch(() => null);
  if (!state || !state.open) return false;
  if (!ctx.modal) {
    const slot = await page.evaluate(({ M, C }) => {
      const m = document.querySelector(M.selector);
      const w = M.windowSelector ? m.querySelector(M.windowSelector) : m;
      const s = m.querySelector(C.slotSelector);
      const f = (s || m).querySelector('iframe'); const fr = f && f.getBoundingClientRect(); const wr = w && w.getBoundingClientRect();
      let creative = null; try { const d = f && f.contentDocument; if (d && d.body) creative = { imgs: [...d.querySelectorAll('img')].slice(0, 3).map(i => (i.currentSrc || i.src || '').slice(0, 160)), htmlLen: d.body.innerHTML.length }; } catch {}
      const mr = s && C.slotIdPattern && (s.id || '').match(new RegExp(C.slotIdPattern));
      return { data: { ...m.dataset }, footer: !!M.stickyAttr && m.hasAttribute(M.stickyAttr), zone: mr ? mr[1] : null,
        window: wr ? { w: Math.round(wr.width), h: Math.round(wr.height), x: Math.round(wr.left), y: Math.round(wr.top) } : null,
        iframe: fr ? { w: Math.round(fr.width), h: Math.round(fr.height) } : null, creative, hasCloseBtn: !!m.querySelector(M.closeSelector) };
    }, { M, C: PAGE_CFG }).catch(() => null);
    ctx.modal = { appeared: tag, atMs: Date.now() - ctx.t0, slot, html: state.html };
    try { await page.screenshot({ path: ctx.shot('.modal'), animations: 'disabled' }); ctx.files.push(ctx.rel(ctx.shot('.modal'))); } catch {}
  }
  // закриваємо: кнопка закриття, інакше знімаємо клас
  let how = 'none';
  const closeSel = M.closeSelector.split(',').map(s => `${M.selector} ${s.trim()}:visible`).join(', ');
  try { await page.locator(closeSel).first().click({ timeout: 1500 }); how = 'click'; } catch {
    await page.evaluate(({ selector, openClass }) => { const m = document.querySelector(selector); if (!m) return; if (openClass) m.classList.remove(openClass); else m.style.display = 'none'; }, M).catch(() => {});
    how = M.openClass ? 'class-removed' : 'hidden';
  }
  ctx.modal.closedBy = how;
  await sleep(500);
  return true;
}

function contextOptions(vpName, major) {
  const v = cfg.viewports[vpName];
  const common = { viewport: { width: v.width, height: v.height }, deviceScaleFactor: 1, locale: cfg.locale, timezoneId: cfg.timezoneId };
  if (v.device) {
    if (!devices[v.device]) throw new Error(`Playwright не знає пристрій "${v.device}"`);
    return { ...devices[v.device], ...common };
  }
  return { ...common, userAgent: v.userAgent || `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` };
}

// ---------- одна сторінка × один viewport ----------
async function capture(browser, spec, vpName, major) {
  const shot = suffix => L.shot(spec, vpName, suffix);
  const rel = p => path.relative(outDir, p).replace(/\\/g, '/');
  const ctxMeta = { shot, rel, files: [], modal: null, t0: Date.now() };
  const result = { slug: spec.slug, lang: spec.lang || null, name: spec.name, url: spec.url, viewport: vpName, capturedAt: new Date().toISOString(),
    flags: { dynamic: !!spec.dynamic, infinite: !!spec.infinite }, errors: [] };

  const opts = contextOptions(vpName, major);
  const context = await browser.newContext(httpCredentials ? { ...opts, httpCredentials } : opts);
  await context.addInitScript(INIT_SCRIPT);
  const page = await context.newPage();
  page.setDefaultTimeout(30000);

  const consoleMsgs = [], pageErrors = [], failed = [], bad = [], hostCounts = {};
  page.on('console', m => { const t = m.type(); if (t === 'error' || t === 'warning') consoleMsgs.push({ type: t, text: m.text().slice(0, 300), url: (m.location().url || '').slice(0, 200) }); });
  page.on('pageerror', e => pageErrors.push({ message: String(e.message).slice(0, 300), stack: String(e.stack || '').split('\n')[1]?.trim().slice(0, 200) || null }));
  page.on('requestfailed', r => failed.push({ url: r.url().slice(0, 250), method: r.method(), type: r.resourceType(), failure: r.failure()?.errorText || null }));
  page.on('response', r => { if (r.status() >= 400) bad.push({ url: r.url().slice(0, 250), status: r.status(), type: r.request().resourceType() }); });
  page.on('request', r => { try { const h = new URL(r.url()).host; hostCounts[h] = (hostCounts[h] || 0) + 1; } catch {} });

  try {
    // навігація з повторами
    let resp = null, lastErr = null;
    for (let a = 1; a <= 3 && !resp; a++) {
      try { resp = await page.goto(spec.url, { waitUntil: 'load', timeout: 45000 }); } catch (e) { lastErr = e; await sleep(4000); }
    }
    if (!resp) throw new Error('goto failed: ' + lastErr?.message);
    result.status = resp.status();
    result.finalUrl = page.url();
    let chain = [], rq = resp.request().redirectedFrom(); while (rq) { chain.unshift(rq.url()); rq = rq.redirectedFrom(); }
    result.redirectChain = chain;
    result.expectedStatus = spec.expectStatus || 200;

    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    // час на рендер реклами — лише якщо на сторінці є рекламні слоти
    const hasAds = await page.evaluate(sel => !!document.querySelector(sel), cfg.ads.slotSelector).catch(() => false);
    await sleep(hasAds ? 2500 : 300);

    result.titleInitial = await page.title(); // до прокрутки (деякі сторінки міняють title динамічно)

    // 1) перший екран «як є» (для нового відвідувача)
    await page.screenshot({ path: shot('.fold'), animations: 'disabled' }); ctxMeta.files.push(rel(shot('.fold')));
    await handleModal(page, ctxMeta, 'load');

    // 2) повільний прокрут для lazy-load зображень, лінивих слотів і блоків, що з'являються при прокрутці:
    // невеликими кроками, на кожному чекаємо, поки догрузяться зображення у видимій області.
    // На infinite-сторінці будь-яка прокрутка тригерить підвантаження наступного матеріалу, тому там не прокручуємо:
    // full-page знімок = рівно перший матеріал; підвантаження фіксується окремо кроками нижче.
    if (!spec.infinite) {
      const vh = opts.viewport.height; const step = Math.max(100, Math.round(vh * scrollStep));
      let y = 0, steps = 0;
      while (steps < 400) {
        y += step; steps++;
        const h = await page.evaluate(() => document.documentElement.scrollHeight);
        if (y > Math.min(h - vh, 80000)) break;
        await page.evaluate(v => window.scrollTo(0, v), y);
        await sleep(scrollDelay);
        await waitImages(page, 'viewport', S.imageWaitMs);
        await handleModal(page, ctxMeta, 'scroll@' + y);
      }
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await sleep(800);
      await waitImages(page, 'viewport', S.imageWaitMs);
      await handleModal(page, ctxMeta, 'bottom');
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    // решта lazy-зображень (поза екраном: слайди каруселей, приховані вкладки) — вантажимо примусово і чекаємо всі
    if (S.eagerImages && !spec.infinite) await page.evaluate(() => document.querySelectorAll('img[loading="lazy"]').forEach(i => { i.loading = 'eager'; })).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    result.imagesPending = await waitImages(page, 'all', S.finalWaitMs); // зображення, що так і не догрузились
    await sleep(1000);
    await handleModal(page, ctxMeta, 'top');
    // модал за таймером мусить встигнути відкритись — інакше baseline залежатиме від швидкості
    if (M.selector) while (!ctxMeta.modal && Date.now() - ctxMeta.t0 < M.waitMs) { await sleep(700); await handleModal(page, ctxMeta, 'wait'); }

    // 3) збір даних
    const data = await page.evaluate(collectInPage, { ...PAGE_CFG, vpWidth: opts.viewport.width });
    Object.assign(result, data);
    result.dom.hash = crypto.createHash('sha1').update(data.dom.skeleton.join('\n')).digest('hex').slice(0, 12);
    result.modal = ctxMeta.modal;
    result.h1CountAtShot = data.headings.h1.length;

    // 4) повна сторінка
    try { await page.screenshot({ path: shot(''), fullPage: true, animations: 'disabled' }); ctxMeta.files.push(rel(shot(''))); }
    catch (e) { result.errors.push('fullpage screenshot: ' + e.message.slice(0, 200)); }
    const htmlPath = L.html(spec, vpName);
    await fs.writeFile(htmlPath, await page.content(), 'utf8'); ctxMeta.files.push(rel(htmlPath));

    // 5) infinite-scroll
    if (spec.infinite) {
      result.infinite = { steps: [] };
      for (let i = 1; i <= 5; i++) {
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await sleep(3500);
        await handleModal(page, ctxMeta, 'infinite' + i);
        const s = await page.evaluate(slotSelector => ({ url: location.href, title: document.title.slice(0, 80), docHeight: document.documentElement.scrollHeight, h1: document.querySelectorAll('h1').length, adSlots: document.querySelectorAll(slotSelector).length }), cfg.ads.slotSelector);
        await page.screenshot({ path: shot(`.infinite-${i}`), animations: 'disabled' }).catch(() => {});
        ctxMeta.files.push(rel(shot(`.infinite-${i}`)));
        result.infinite.steps.push(s);
      }
    }
  } catch (e) {
    result.errors.push(String(e.message).slice(0, 300));
  }

  result.console = consoleMsgs; result.pageErrors = pageErrors; result.requestsFailed = failed; result.badResponses = bad;
  result.thirdPartyHosts = hostCounts;
  result.adRequests = Object.fromEntries(Object.entries(hostCounts).filter(([h]) => AD_HOST_RE.test(h)));
  result.modal = ctxMeta.modal;
  result.files = ctxMeta.files;
  result.ok = !result.errors.length && result.status === result.expectedStatus;
  await fs.writeFile(L.json(spec, vpName), JSON.stringify(result, null, 1), 'utf8');
  await context.close();
  return result;
}

// ---------- main ----------
const prevIndex = await readJson(L.index);
if (prevIndex && !resume && !force) fail(`Знімок «${snapName}» вже існує (${path.relative(root, outDir)}).\n  --skip-existing  дознімати відсутні сторінки\n  --redo a,b       перезняти окремі сторінки\n  --force          перезняти все з нуля`);
if (prevIndex && resume && !force && !!prevIndex.multilang !== multilang) fail(`Знімок «${snapName}» знято як ${prevIndex.multilang ? 'мультимовний' : 'одномовний'}, а поточний список сторінок ${multilang ? 'мультимовний' : 'одномовний'} — структура тек не збігається.
  --force  перезняти все з нуля, або зніміть у новий знімок`);
if (force) await clearSnapshot(outDir);
for (const spec of pages) for (const vp of vpNames) for (const d of L.dirsFor(spec, vp)) await fs.mkdir(d, { recursive: true });

const browser = await chromium.launch({ headless: !headed });
const major = browser.version().split('.')[0];
const startedAt = new Date().toISOString();
console.log(`${kind === 'ref' ? 'Референс' : kind === 'copy' ? 'Копія' : 'Знімок'}: ${snapName}  ->  ${outDir}\nBrowser: Chromium ${browser.version()} | pages: ${pages.length}${multilang ? ` | мови: ${[...new Set(pages.map(p => p.lang || 'common'))].join(',')}` : ''} | viewports: ${vpNames.join(',')}`);

// черга «сторінка × viewport»; workers паралельних вкладок беруть із неї завдання по черзі
const jobs = pages.flatMap(spec => vpNames.map(vp => ({ spec, vp })));
let done = 0, nextJob = 0;
const total = jobs.length, tStart = Date.now();
async function worker() {
  while (nextJob < jobs.length) {
    const { spec, vp } = jobs[nextJob++];
    const id = `${pageKey(spec)}.${vp}`;
    const old = await readJson(L.json(spec, vp));
    if (old && resume && !redo.includes(spec.slug) && !redo.includes(pageKey(spec))) { done++; console.log(`skip ${id}`); continue; }
    // прибрати файли попереднього знімка цієї сторінки (напр. .modal.png, якого цього разу може не бути)
    if (old) for (const f of old.files || []) await fs.rm(path.join(outDir, f), { force: true });
    const t0 = Date.now();
    const r = await capture(browser, spec, vp, major);
    done++;
    const errs = r.console.filter(c => c.type === 'error').length;
    console.log(`[${done}/${total}] ${r.ok ? 'OK  ' : 'FAIL'} ${id}  status=${r.status}  height=${r.layout?.docHeight}  adSlots=${r.ads?.slots.length}  console.err=${errs}  pageerr=${r.pageErrors.length}  ${r.imagesPending?.length ? `img.pending=${r.imagesPending.length}  ` : ''}${r.modal ? 'modal ' : ''}${r.errors.join('; ')} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    if (pause > 0) await sleep(pause);
  }
}
await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, worker));
await browser.close();
console.log(`Час: ${((Date.now() - tStart) / 60000).toFixed(1)} хв`);

// index.json будується з усіх JSON знімка (а не лише з цього запуску) — щоб дознімання не губило попередні сторінки
const vpOrder = Object.keys(cfg.viewports), keyOrder = allPages.map(pageKey), langOrder = langs;
const ord = (arr, v) => { const i = arr.indexOf(v); return i === -1 ? 1e9 : i; };
const rk = r => pageKey(r), rid = r => `${rk(r)}.${r.viewport}`;
const results = (await readResults(outDir)).sort((a, b) => ord(langOrder, a.lang || 'common') - ord(langOrder, b.lang || 'common') || ord(keyOrder, rk(a)) - ord(keyOrder, rk(b)) || rk(a).localeCompare(rk(b)) || ord(vpOrder, a.viewport) - ord(vpOrder, b.viewport));
const viewports = [...new Set(results.map(r => r.viewport))].sort((a, b) => ord(vpOrder, a) - ord(vpOrder, b));
const origins = [...new Set(results.map(r => { try { return new URL(r.url).origin; } catch { return null; } }).filter(Boolean))];
const index = {
  kind, name: snapName, multilang, langs: multilang ? [...new Set(results.map(r => r.lang || 'common'))] : [], note: noteArg ?? prevIndex?.note ?? null, siteName: cfg.siteName, origins,
  createdAt: prevIndex?.createdAt || startedAt, updatedAt: new Date().toISOString(),
  playwright: require('playwright/package.json').version, browser: 'chromium ' + major,
  viewports, viewportSizes: Object.fromEntries(viewports.map(v => [v, cfg.viewports[v] || null])), count: results.length,
  summary: {
    ok: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).map(r => rid(r)),
    consoleErrors: results.reduce((a, r) => a + r.console.filter(c => c.type === 'error').length, 0),
    pageErrors: results.reduce((a, r) => a + r.pageErrors.length, 0),
    overflowX: results.filter(r => r.layout?.overflowX).map(r => rid(r)),
    brokenImages: results.filter(r => r.layout?.images.broken).map(r => `${rid(r)}:${r.layout.images.broken}`),
    imagesPending: results.filter(r => r.imagesPending?.length).map(r => `${rid(r)}:${r.imagesPending.length}`),
  },
  pages: results.map(r => ({ slug: r.slug, lang: r.lang || null, name: r.name, url: r.url, viewport: r.viewport, ...r.flags, status: r.status, ok: r.ok, docHeight: r.layout?.docHeight, adSlots: r.ads?.slots.length })),
};
await fs.writeFile(L.index, JSON.stringify(index, null, 1), 'utf8');
console.log('\nDone.', JSON.stringify(index.summary));
