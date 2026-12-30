import { scanBeatmaps, smallSize } from './unranked-scan.js';
import { packRating, ratingKey } from './unranked-cache.js';

// Each slot owns one resident s17 engine. A stop preempts synchronous WASM,
// but lets already accepted IndexedDB transactions finish before the refit.
function inferenceSlot(createWorker) {
  let worker, rejectJob, serial = 0;
  function close() {
    worker?.terminate();
    worker = null;
    rejectJob?.(Error('计算已中断'));
    rejectJob = null;
  }
  function infer(bytes, checksum, rate) {
    return new Promise((resolve, reject) => {
      const task = worker ??= createWorker();
      const id = ++serial;
      rejectJob = reject;
      worker.onerror = worker.onmessageerror = event => {
        event.preventDefault?.();
        if (worker === task && serial === id) close();
      };
      worker.onmessage = ({ data }) => {
        if (worker !== task || data.id !== id || serial !== id) return;
        rejectJob = null;
        if (data.error) reject(Error('无法计算此谱面'));
        else resolve(data.result);
      };
      worker.postMessage({ id, bytes, checksum, rate }, [bytes]);
    });
  }
  return { infer, close };
}

// A pending cache lookup has no result to preserve. A write, in contrast,
// must be allowed to commit before reporting the partial fit.
async function cachedRating(cache, key, signal) {
  let cancel;
  const stopped = new Promise(resolve => { cancel = () => resolve(null); });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const hits = await Promise.race([cache.getMany([key]), stopped]);
    return hits?.get(key);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export async function runBatch({ source, kind, targets, excluded, lookup, cache, signal,
  all = false, threads = 1, progress = () => {},
  createWorker = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
}) {
  const slots = Array.from({ length: threads === 2 ? 2 : 1 }, () => inferenceSlot(createWorker));
  const free = [...slots], active = new Set(), ratings = new Map();
  const stats = { scanned: 0, filtered: 0, errors: 0, computed: 0, cached: 0,
    target: 0, resolved: 0, cacheFailed: false };
  if (!all) for (const target of targets.values()) stats.target += target.rates.size;
  const start = performance.now();
  let last = -Infinity;
  function report(force = false) {
    const elapsed = performance.now() - start;
    if (!force && elapsed - last < 120) return;
    last = elapsed;
    stats.speed = stats.computed * 1000 / Math.max(1, elapsed);
    stats.scanSpeed = stats.scanned * 1000 / Math.max(1, elapsed);
    progress({ ...stats });
  }
  // Keep the scan callback out of structured-clone progress messages.
  Object.defineProperty(stats, 'onScan', { value: report });
  async function score(slot, { md5, bytes }, rates, target) {
    for (const rate of rates) {
      if (signal.aborted) return;
      const key = ratingKey(md5, rate);
      // Played targets were already checked in one bulk read on import.
      const played = target?.rates.has(rate);
      let out;
      if (!played && !stats.cacheFailed) {
        try { out = await cachedRating(cache, key, signal); }
        catch { stats.cacheFailed = true; }
      }
      if (signal.aborted) return;
      if (!played && stats.cacheFailed) continue; // Cannot retain unplayed results.
      if (out) stats.cached++;
      else {
        try {
          const buffer = rate === rates.at(-1) ? bytes : bytes.slice(0);
          out = packRating(await slot.infer(buffer, md5, rate));
        } catch {
          if (!signal.aborted) stats.errors++;
          continue;
        }
        if (!stats.cacheFailed) {
          try { await cache.put(key, out); }
          catch { stats.cacheFailed = true; }
        }
        stats.computed++;
        stats.lastStar = out[0];
        stats.lastRate = rate;
      }
      if (played) {
        ratings.set(key, out);
        stats.resolved++;
      }
      report();
    }
  }
  const close = () => slots.forEach(slot => slot.close());
  let wake;
  signal.addEventListener('abort', close, { once: true });
  try {
    report(true);
    // Skip a full parse of charts already covered by the built-in catalogue.
    const accept = md5 => !excluded.has(md5) &&
      (targets.has(md5) || (all && !stats.cacheFailed && !lookup.get({ md5 })));
    for await (const chart of scanBeatmaps({ source, kind, targets, all, signal, stats, accept })) {
      if (signal.aborted) break;
      const target = targets.get(chart.md5);
      const rates = [...(target?.rates ?? [])];
      if (all && !rates.includes(1) && (!target || !lookup.get({ md5: chart.md5 }))) rates.push(1);
      if (!rates.length) continue;
      const slot = free.pop();
      const large = chart.bytes.byteLength > smallSize;
      const job = score(slot, chart, rates, target).catch(() => {
        if (!signal.aborted) stats.errors++;
      }).finally(() => {
        free.push(slot);
        active.delete(job);
        wake?.();
      });
      active.add(job);
      // A large multi-rate chart may retain its original while transferring
      // a copy. Don't start the next large read until that slot releases it.
      if (large) await job;
      else if (!free.length) {
        await new Promise(resolve => { wake = resolve; });
        wake = null;
      }
      if (signal.aborted) break;
    }
  } catch {
    if (!signal.aborted) stats.errors++;
  } finally {
    await Promise.all(active);
    signal.removeEventListener('abort', close);
    close();
  }
  stats.stopped = signal.aborted;
  report(true);
  return { ratings, stats: { ...stats } };
}
