// Наскрізний тест на локальному сайті з відомими змінами (test/fixtures/site.mjs):
// discover -> capture (референс і копія) -> compare -> перевірка звіту (JSON і HTML у браузері) -> compare-sites.
// Потрібен Chromium для Playwright (npx playwright install chromium). Триває ~30–60 с.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startSite } from './fixtures/site.mjs';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let site, tmp, v1, v2, configFile, pagesFile;

// запуск скрипту з src/; повертає { code, stdout, stderr }
async function node(script, args) {
  try { const r = await run(process.execPath, [path.join(ROOT, 'src', script), ...args], { cwd: ROOT, maxBuffer: 20 * 1024 * 1024 }); return { code: 0, ...r }; }
  catch (e) { return { code: e.code, stdout: e.stdout, stderr: e.stderr }; }
}

before(async () => {
  site = await startSite();
  v1 = `localhost:${site.port}`; v2 = `127.0.0.1:${site.port}`;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'site-regression-test-'));
  configFile = path.join(tmp, 'config.json'); pagesFile = path.join(tmp, 'pages.json');
  await fs.writeFile(configFile, JSON.stringify({
    siteName: 'test-site',
    firstPartyHosts: ['localhost', '127.0.0.1'],
    hostAliases: { [v2]: v1 },
    viewports: { desktop: { width: 1024, height: 700 } },
    capture: { workers: 4, pauseMs: 0 },
    scroll: { step: 0.9, delayMs: 50, imageWaitMs: 1000, finalWaitMs: 2000 },
    languages: { default: null, codes: [] },
    sites: { names: ['t'], sourceHost: v1, targetHost: v2, scheme: 'http', authOn: 'target' },
  }));
});
after(async () => { await site?.close(); if (tmp) await fs.rm(tmp, { recursive: true, force: true }); });

test('discover: robots.txt -> sitemap-індекс -> .xml.gz, Disallow, --add-404', async () => {
  const r = await node('discover.mjs', [`http://${v1}`, '--out', pagesFile, '--add-404', '--config', configFile]);
  assert.equal(r.code, 0, r.stderr);
  const pages = JSON.parse(await fs.readFile(pagesFile, 'utf8'));
  const paths = pages.map(p => new URL(p.url).pathname);
  assert.deepEqual(paths.slice(0, 3), ['/', '/about/', '/gone/']);
  assert.ok(!paths.includes('/private/secret/'), 'Disallow відкидає сторінку');
  assert.ok(pages.some(p => p.expectStatus === 404), 'додано сторінку 404');
  assert.equal(pages.find(p => p.slug === 'home').dynamic, true);
});

test('capture + compare: знайдено очікувані регресії', async () => {
  const ref = path.join(tmp, 'ref'), copy = path.join(tmp, 'copy'), out = path.join(tmp, 'report');
  const common = ['--config', configFile, '--pages', pagesFile];
  const [a, b] = await Promise.all([
    node('capture.mjs', ['--out', ref, '--base', `http://${v1}`, ...common]),
    node('capture.mjs', ['--out', copy, '--base', `http://${v2}`, ...common]),
  ]);
  assert.equal(a.code, 0, a.stderr); assert.equal(b.code, 0, b.stderr);
  const idx = JSON.parse(await fs.readFile(path.join(copy, 'index.json'), 'utf8'));
  assert.equal(idx.count, 4);

  const c = await node('compare.mjs', [ref, copy, '--out', out, '--workers', '2', ...common]);
  assert.equal(c.code, 1, 'код виходу 1, бо є FAIL\n' + c.stdout + c.stderr);
  const { entries } = JSON.parse(await fs.readFile(path.join(out, 'report.json'), 'utf8'));
  const by = Object.fromEntries(entries.map(e => [e.slug, e]));
  const msgs = slug => by[slug].issues.filter(i => i.level === 'FAIL').map(i => i.msg).join('\n');

  assert.equal(by.home.status, 'OK', JSON.stringify(by.home.issues, null, 1));
  assert.equal(by['404'].status, 'OK', JSON.stringify(by['404'].issues, null, 1));
  assert.equal(by.gone.status, 'FAIL');
  assert.match(msgs('gone'), /HTTP-статус змінився: 200 → 404/);
  assert.equal(by.about.status, 'FAIL');
  for (const re of [/зник <h1>/, /нова помилка JS.*regression boom/, /биті зображення: 0 → 1/, /горизонтальний overflow/]) assert.match(msgs('about'), re);
  assert.ok(by.about.pixels.fold.diffFile, 'збережено diff першого екрана');
  assert.match(by.about.pixels.full.error, /різна ширина/, 'overflow розширив повний знімок');
  assert.equal(by.home.pixels.full.diffPixels, 0, 'однакові сторінки — 0 пікселів відмінностей');

  // HTML-звіт: фільтри, пошук і переглядач працюють у браузері
  const browser = await chromium.launch();
  try {
    const p = await browser.newPage();
    const errors = []; p.on('pageerror', e => errors.push(e.message));
    await p.goto(pathToFileURL(path.join(out, 'report.html')).href);
    const shown = () => p.locator('#shown').textContent();
    assert.equal(await shown(), '4');
    await p.click('.filters [data-group="status"][data-value="FAIL"]');
    assert.equal(await shown(), '2');
    await p.click('.filters [data-group="status"][data-value=""]');
    await p.fill('#q', 'regression boom');
    assert.equal(await shown(), '1');
    await p.fill('#q', '');
    // відкритий FAIL-рядок: переглядач ініціалізовано, зображення завантажуються
    const row = p.locator('details.row[open]').filter({ hasText: '/about/' });
    await row.locator('[data-scope="full"]').click();
    await row.locator('[data-scope="fold"]').click();
    await row.locator('[data-mode="swipe"]').click();
    const top = row.locator('.ov .top');
    assert.match(await top.getAttribute('style'), /inset\(0px 50% 0px 0px\)|inset\(0 50% 0 0\)/);
    await row.locator('.rng').fill('80');
    assert.match(await top.getAttribute('style'), /20%/);
    await row.locator('[data-mode="diff"]').click();
    const ok = await row.locator('.stage img').evaluate(img => img.complete && img.naturalWidth > 0);
    assert.ok(ok, 'diff-зображення завантажилось');
    await p.check('#noinfo');
    assert.ok(await p.evaluate(() => document.body.classList.contains('noinfo')));
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test('compare-sites: sitemap джерела, відмінності контенту, HTML-звіт', async () => {
  const out = path.join(tmp, 'sites');
  const r = await node('compare-sites.mjs', ['--out', out, '--config', configFile]);
  assert.equal(r.code, 0, r.stderr);
  const rows = JSON.parse(await fs.readFile(path.join(out, 'report.json'), 'utf8'));
  const by = Object.fromEntries(rows.map(x => [new URL(x.refUrl).pathname, x]));
  assert.ok(by['/'] && by['/about/'] && by['/gone/'], 'URL взято з gzip-sitemap: ' + Object.keys(by));
  assert.deepEqual(by['/'].issues, []);
  assert.ok(by['/about/'].issues.some(i => i.startsWith('h1:')));
  assert.ok(by['/gone/'].issues.some(i => i.includes('200 → 404')));
  const html = await fs.readFile(path.join(out, 'report.html'), 'utf8');
  assert.match(html, /data-status="DIFF"/);
});

test('check: копія тих самих сторінок, порівняння з референсом, коди виходу', async () => {
  const ref = path.join(tmp, 'ref'); // знято в тесті capture + compare
  const cfgArgs = ['--config', configFile, '--pages', path.join(tmp, 'no-such-pages.json')]; // список сторінок береться з референсу

  // staging (v2) проти референсу: регресії -> код 1
  const bad = await node('check.mjs', ['--since-ref', ref, '--base', `http://${v2}`, '--copy-out', path.join(tmp, 'chk1'), '--report-out', path.join(tmp, 'chk1-report'), '--no-open', ...cfgArgs]);
  assert.equal(bad.code, 1, bad.stdout + bad.stderr);
  const { entries } = JSON.parse(await fs.readFile(path.join(tmp, 'chk1-report', 'report.json'), 'utf8'));
  const st = Object.fromEntries(entries.map(e => [e.slug, e.status]));
  assert.deepEqual(st, { home: 'OK', about: 'FAIL', gone: 'FAIL', '404': 'OK' }, 'очікуваний статус 404 узято з референсу');
  const idx = JSON.parse(await fs.readFile(path.join(tmp, 'chk1', 'index.json'), 'utf8'));
  assert.match(idx.note, /check/);

  // той самий сайт, лише частина сторінок: без регресій -> код 0
  const good = await node('check.mjs', ['--since-ref', ref, '--base', `http://${v1}`, '--only', 'home,about', '--copy-out', path.join(tmp, 'chk2'), '--report-out', path.join(tmp, 'chk2-report'), '--no-open', ...cfgArgs]);
  assert.equal(good.code, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /регресій \(FAIL\) не знайдено/);
  const r2 = JSON.parse(await fs.readFile(path.join(tmp, 'chk2-report', 'report.json'), 'utf8'));
  assert.deepEqual(r2.entries.map(e => e.slug).sort(), ['about', 'home']);

  // копія вже існує / немає референсу -> код 2
  const again = await node('check.mjs', ['--since-ref', ref, '--copy-out', path.join(tmp, 'chk2'), '--no-open', ...cfgArgs]);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /вже існує/);
  const noRef = await node('check.mjs', ['--since-ref', 'no-such-reference', '--no-open', ...cfgArgs]);
  assert.equal(noRef.code, 2);
  assert.match(noRef.stderr, /Не знайдено/);
});
