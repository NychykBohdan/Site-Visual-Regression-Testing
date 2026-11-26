// Піксельне порівняння знімків (pixelmatch). Кожен PNG читається один раз;
// порівняння можна виконувати в пулі worker-потоків (PixelPool), щоб пари рахувались паралельно.
import fs from 'node:fs/promises';
import path from 'node:path';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import pixelmatch from 'pixelmatch';
import pngjs from 'pngjs';

const { PNG } = pngjs;

export function crop(png, y0, h) {
  const out = new PNG({ width: png.width, height: h });
  PNG.bitblt(png, out, 0, y0, png.width, h, 0, 0);
  return out;
}

// Заливає прямокутники (координати вихідного знімка) рожевим; dy — зсув вирізаної області відносно знімка.
export function mask(png, rects, dy = 0) {
  for (const r of rects) {
    const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y - dy), x1 = Math.min(png.width, r.x + r.w), y1 = Math.min(png.height, r.y - dy + r.h);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * png.width + x) * 4; png.data[i] = 255; png.data[i + 1] = 0; png.data[i + 2] = 255; png.data[i + 3] = 255; }
  }
}

/**
 * Порівнює дві області знімків. Вихідні PNG не змінюються.
 * region: 'top' — вирівнювання зверху на спільну висоту; 'strip-top' / 'strip-bottom' — смуга stripH зверху / знизу.
 * Для 'top' і 'strip-top' маски обох знімків накладаються на обидва (рекламні слоти можуть бути в різних місцях),
 * для 'strip-bottom' — кожному свої (низ сторінки зсувається разом з висотою).
 */
export function diffRegion(A, B, { rectsA = [], rectsB = [], region = 'top', stripH = 0, threshold = 0.12 } = {}) {
  const res = { sizeA: [A.width, A.height], sizeB: [B.width, B.height] };
  if (A.width !== B.width) return { ...res, error: `різна ширина ${A.width} vs ${B.width}` };
  let h, yA = 0, yB = 0;
  if (region === 'strip-top') h = Math.min(stripH, A.height, B.height);
  else if (region === 'strip-bottom') { h = Math.min(stripH, A.height, B.height); yA = A.height - h; yB = B.height - h; }
  else h = Math.min(A.height, B.height);
  const a = crop(A, yA, h), b = crop(B, yB, h);
  if (region === 'strip-bottom') { mask(a, rectsA, yA); mask(b, rectsB, yB); }
  else { const u = [...rectsA, ...rectsB]; mask(a, u); mask(b, u); }
  const diff = new PNG({ width: a.width, height: a.height });
  const n = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold, includeAA: false });
  return { ...res, diffPixels: n, ratio: h ? n / (a.width * h) : 0, diff: n > 0 ? diff : null };
}

async function readPng(p) {
  try { return { png: PNG.sync.read(await fs.readFile(p)) }; } catch (e) { return { error: 'не вдалося прочитати PNG: ' + e.message }; }
}
async function saveDiff(r, file) {
  const { diff, ...rest } = r;
  if (diff && file) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, PNG.sync.write(diff)); rest.diffFile = file; }
  return rest;
}

/**
 * Усі піксельні порівняння однієї пари «сторінка × viewport».
 * job = { fold: [refPath, copyPath], full: [refPath, copyPath], foldRectsA, foldRectsB, rectsA, rectsB, headerH, footerH, foldDiffOut, fullDiffOut }
 * -> { fold, full, header, footer }; кожне — { ratio, diffPixels, sizeA, sizeB, diffFile? } або { error }
 */
export async function comparePixels(job) {
  const out = {};
  const [fa, fb] = await Promise.all(job.fold.map(readPng));
  out.fold = fa.error || fb.error ? { error: fa.error || fb.error }
    : await saveDiff(diffRegion(fa.png, fb.png, { rectsA: job.foldRectsA, rectsB: job.foldRectsB, region: 'top' }), job.foldDiffOut);
  const [A, B] = await Promise.all(job.full.map(readPng));
  if (A.error || B.error) {
    const e = { error: A.error || B.error };
    return { ...out, full: e, header: e, footer: e };
  }
  const r = { rectsA: job.rectsA, rectsB: job.rectsB };
  out.full = await saveDiff(diffRegion(A.png, B.png, { ...r, region: 'top' }), job.fullDiffOut);
  out.header = await saveDiff(diffRegion(A.png, B.png, { ...r, region: 'strip-top', stripH: job.headerH }), null);
  out.footer = await saveDiff(diffRegion(A.png, B.png, { ...r, region: 'strip-bottom', stripH: job.footerH }), null);
  return out;
}

// Пул worker-потоків. size = 0 — рахувати в основному потоці.
export class PixelPool {
  constructor(size) {
    this.size = size; this.queue = []; this.idle = []; this.pending = new Map(); this.seq = 0; this.workers = [];
    for (let i = 0; i < size; i++) {
      const w = new Worker(new URL(import.meta.url));
      w.on('message', ({ id, result, error }) => {
        const p = this.pending.get(id); this.pending.delete(id);
        error ? p.reject(new Error(error)) : p.resolve(result);
        this.idle.push(w); this.#next();
      });
      w.on('error', e => { for (const p of this.pending.values()) p.reject(e); this.pending.clear(); });
      this.workers.push(w); this.idle.push(w);
    }
  }
  run(job) {
    if (!this.size) return comparePixels(job);
    return new Promise((resolve, reject) => { this.queue.push({ job, resolve, reject }); this.#next(); });
  }
  #next() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop(), { job, resolve, reject } = this.queue.shift(), id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      w.postMessage({ id, job });
    }
  }
  close() { return Promise.all(this.workers.map(w => w.terminate())); }
}

if (!isMainThread && parentPort) {
  parentPort.on('message', async ({ id, job }) => {
    try { parentPort.postMessage({ id, result: await comparePixels(job) }); }
    catch (e) { parentPort.postMessage({ id, error: String(e?.stack || e) }); }
  });
}
