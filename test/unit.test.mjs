// Модульні тести: розбір аргументів, robots.txt, мови сторінок, піксельне порівняння, захист видалення.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import pngjs from 'pngjs';
import { cli, list, num } from '../src/args.mjs';
import { parseRobots, compileRules, isAllowed, typeOf, urlKey } from '../src/sitemap.mjs';
import { assignLangs, pageKey, pageFilter, root } from '../src/config.mjs';
import { diffRegion } from '../src/pixels.mjs';
import { checkName, removeDir, fmtSize } from '../src/snapshots.mjs';
import { esc } from '../src/html.mjs';

const { PNG } = pngjs;

test('cli: значення, прапорці, позиційні аргументи', () => {
  const { values, positionals } = cli({ only: { type: 'string' }, force: { type: 'boolean' } },
    { positionals: true, argv: ['a', '--only', 'x,y', '--force', 'b'] });
  assert.deepEqual(positionals, ['a', 'b']);
  assert.equal(values.only, 'x,y');
  assert.equal(values.force, true);
});

test('cli: опція з необов\'язковим значенням', () => {
  const opts = { ref: { type: 'string' }, note: { type: 'string' } };
  assert.equal(cli(opts, { optionalValue: ['ref'], argv: ['--ref'] }).values.ref, '');
  assert.equal(cli(opts, { optionalValue: ['ref'], argv: ['--ref', '--note', 'n'] }).values.ref, '');
  assert.equal(cli(opts, { optionalValue: ['ref'], argv: ['--ref', 'before'] }).values.ref, 'before');
  assert.equal(cli(opts, { optionalValue: ['ref'], argv: [] }).values.ref, undefined);
});

test('list / num', () => {
  assert.deepEqual(list('a, b,,c'), ['a', 'b', 'c']);
  assert.equal(list(''), null);
  assert.equal(list(undefined), null);
  assert.equal(num('0.7', 1), 0.7);
  assert.equal(num('abc', 5), 5);
  assert.equal(num(undefined, 5), 5);
  assert.equal(num('0', 5), 0);
});

test('robots.txt: групи, Allow/Disallow, * і $', () => {
  const r = parseRobots(`# comment
User-agent: Googlebot
Disallow: /only-google/

User-agent: *
Disallow: /private/
Disallow: /*.pdf$
Allow: /private/public/
Sitemap: https://example.com/sitemap.xml`);
  assert.deepEqual(r.sitemaps, ['https://example.com/sitemap.xml']);
  const star = compileRules(r.groups, '*');
  assert.equal(isAllowed(star, 'https://example.com/'), true);
  assert.equal(isAllowed(star, 'https://example.com/private/x'), false);
  assert.equal(isAllowed(star, 'https://example.com/private/public/x'), true, 'довше Allow перемагає');
  assert.equal(isAllowed(star, 'https://example.com/doc.pdf'), false);
  assert.equal(isAllowed(star, 'https://example.com/doc.pdf?x=1'), true, '$ — кінець URL');
  assert.equal(isAllowed(star, 'https://example.com/only-google/'), true);
  const g = compileRules(r.groups, 'Googlebot');
  assert.equal(isAllowed(g, 'https://example.com/only-google/'), false);
  assert.equal(isAllowed(g, 'https://example.com/private/x'), true, 'для власної групи агента правила * не діють');
});

test('typeOf / urlKey', () => {
  assert.equal(typeOf('https://e.com/post-sitemap12.xml'), 'post-sitemap');
  assert.equal(typeOf('https://e.com/page-sitemap.xml.gz'), 'page-sitemap');
  assert.equal(urlKey('https://www.E.com/a/'), 'e.com/a');
});

test('assignLangs: lang -> префікс URL -> default; одна мова — без тек', () => {
  const cfg = { languages: { default: 'uk', codes: ['en'], fromUrl: true } };
  const { pages, multilang, langs } = assignLangs([
    { slug: 'home', url: 'https://e.com/' },
    { slug: 'home', url: 'https://e.com/en/' },
    { slug: 'x', url: 'https://e.com/x/', lang: 'RU' },
  ], cfg);
  assert.equal(multilang, true);
  assert.deepEqual(pages.map(p => p.lang), ['uk', 'en', 'ru']);
  assert.deepEqual(langs, ['uk', 'en', 'ru']);
  assert.equal(pageKey(pages[1]), 'en/home');
  const f = pageFilter(['home'], ['en']);
  assert.deepEqual(pages.filter(f).map(pageKey), ['en/home']);
  const single = assignLangs([{ slug: 'a', url: 'https://e.com/a' }], { languages: { default: 'uk' } });
  assert.equal(single.multilang, false);
  assert.equal(single.pages[0].lang, null);
});

const solid = (w, h, rgb) => { const p = new PNG({ width: w, height: h }); for (let i = 0; i < w * h; i++) p.data.set([...rgb, 255], i * 4); return p; };
const paint = (p, x0, y0, w, h, rgb) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) p.data.set([...rgb, 255], (y * p.width + x) * 4); };

test('diffRegion: частка відмінностей, маски, смуги, різна ширина', () => {
  const A = solid(100, 200, [255, 255, 255]), B = solid(100, 200, [255, 255, 255]);
  paint(B, 0, 0, 10, 10, [0, 0, 0]);            // 100 px угорі
  paint(B, 0, 190, 100, 10, [0, 0, 0]);         // 1000 px унизу
  const full = diffRegion(A, B);
  assert.equal(full.diffPixels, 1100);
  assert.ok(Math.abs(full.ratio - 1100 / 20000) < 1e-9);
  assert.ok(full.diff, 'є diff-зображення');
  assert.equal(diffRegion(A, B, { rectsB: [{ x: 0, y: 0, w: 10, h: 10 }] }).diffPixels, 1000, 'маска ховає слот');
  assert.equal(diffRegion(A, B, { region: 'strip-top', stripH: 20 }).diffPixels, 100);
  assert.equal(diffRegion(A, B, { region: 'strip-bottom', stripH: 20 }).diffPixels, 1000);
  // strip-bottom: кожен знімок маскується своїми прямокутниками, у координатах повного знімка
  const slot = { x: 0, y: 190, w: 100, h: 10 };
  assert.equal(diffRegion(A, B, { region: 'strip-bottom', stripH: 20, rectsA: [slot], rectsB: [slot] }).diffPixels, 0, 'маска в координатах знімка');
  assert.equal(diffRegion(A, B, { region: 'strip-bottom', stripH: 20, rectsB: [slot] }).diffPixels, 1000, 'чужа маска не застосовується');
  assert.equal(B.data[0], 0, 'вихідний PNG не змінено маскою');
  assert.match(diffRegion(A, solid(90, 200, [255, 255, 255])).error, /різна ширина/);
  assert.equal(diffRegion(A, solid(100, 200, [255, 255, 255])).diff, null);
});

test('checkName / fmtSize / esc', () => {
  assert.equal(checkName('після-оновлення_1.2'), 'після-оновлення_1.2');
  assert.throws(() => checkName('../x'));
  assert.throws(() => checkName('a b'));
  assert.equal(fmtSize(512), '1 КБ');
  assert.equal(fmtSize(5 * 1024 ** 2), '5.0 МБ');
  assert.equal(esc('<a href="x">\'</a>'), '&lt;a href=&quot;x&quot;&gt;&#39;&lt;/a&gt;');
});

test('removeDir видаляє лише теки знімків і звітів', async () => {
  await assert.rejects(removeDir(root), /Відмовлено/);
  await assert.rejects(removeDir(path.join(root, 'src')), /Відмовлено/);
  await assert.rejects(removeDir(path.join(root, 'references')), /Відмовлено/);
  await assert.rejects(removeDir(path.join(root, 'references', 'x', 'json')), /Відмовлено/);
  await assert.rejects(removeDir(path.join(root, 'references', '..', 'src')), /Відмовлено/);
});
