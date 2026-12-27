import { chartRecord, collectCharts } from './worker-files.js';
import { createV5Runtime } from './wasm-loader.js';

const pause = () => new Promise(resolve => setTimeout(resolve, 0));
const cancelled = () => new DOMException('计算已取消', 'AbortError');
const needChart = () => new Error('这个倍速没有目录读数，请导入对应的 .osu 或 .osz');

function validRate(rate) {
  const ticks = Math.round(rate * 100);
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 4 || Math.abs(rate * 100 - ticks) > 1e-7) {
    throw new RangeError('倍速应为 0.25–4.00×，步长为 0.01×');
  }
  return ticks / 100;
}

// One WASM instance, one invocation at a time. Each background producer
// (pack, curve, history) queues only one point, then joins the FIFO tail.
// Foreground requests take the next slot even during a long curve.
const FOREGROUND = 0, BACKGROUND = 1;
function inferenceQueue() {
  const queue = [];
  let busy = false, last = 0;
  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      if (performance.now() - last > 10) {
        await pause();
        last = performance.now();
      }
      queue.sort((a, b) => a.priority - b.priority);
      const task = queue.shift();
      try { task.resolve(await task.run()); }
      catch (error) { task.reject(error); }
    }
    busy = false;
  }
  return (priority, run) => new Promise((resolve, reject) => {
    queue.push({ priority, run, resolve, reject });
    void drain();
  });
}

// Bound only the extra native state. Registration bytes and computed ratings
// survive eviction. W3's Prepared stores 32-byte Notes in a growing vector.
// Allow twice that for capacity, plus the input buffer (older ABI) and overhead.
function preparedPool(limit) {
  const sizes = new Map(); // insertion order, least recently used first
  let used = 0, selected;

  function touch(record, select) {
    if (select && record !== selected) {
      const previous = selected;
      selected = record;
      if (previous && used > limit) release(previous);
    }
    const size = sizes.get(record);
    if (size !== undefined) {
      sizes.delete(record);
      sizes.set(record, size);
    }
  }

  function release(record) {
    if (record === selected) selected = undefined;
    if (record.busy || !sizes.has(record)) return;
    used -= sizes.get(record);
    sizes.delete(record);
    record.prepared.dispose?.();
    record.prepared = null;
  }

  async function prepare(record, backend) {
    if (record.prepared) return;
    const size = 512 + record.bytes.byteLength + 64 * record.chart.n_obj;
    for (const old of sizes.keys()) {
      if (used + size <= limit) break;
      if (old !== selected && !old.busy) release(old);
    }
    record.prepared = await backend.prepareChart(record.bytes);
    sizes.set(record, size);
    used += size;
  }

  function finish(record, removed) {
    record.busy = false;
    // One oversized focused chart can stay warm. A simultaneous background
    // job may temporarily exceed the budget, but only until its call returns.
    if (removed || (used > limit && record !== selected)) release(record);
  }

  return { touch, release, prepare, finish };
}

// Ports and model factories are injected in Node. The browser uses the very
// same dispatch path, including scope cancellation and the resident ID cache.
export function createWorkerHandler({ postMessage, runtimeFactory = createV5Runtime,
  preparedBudgetBytes = 32 * 1024 * 1024,
  helperFactory = typeof Worker === 'function'
    ? () => new Worker(new URL('./worker-total.js', import.meta.url), { type: 'module' }) : null,
  helperIdleMs,
  catalogFactory = async (options, attempt) => {
    // Browsers can remember a rejected module import for the worker's lifetime.
    const url = attempt ? './catalog.js?retry=' + attempt : './catalog.js';
    return (await import(url)).createV5Catalog(options);
  },
  legacy = async (...args) => (await import('./legacy.js')).inferLegacy(...args),
}) {
  const charts = new Map(), scopes = new Map(), schedule = inferenceQueue();
  const pool = preparedPool(preparedBudgetBytes);
  let runtimeOptions, catalogOptions, runtime, directory, helpers, retryAt = 0, assetFailure;
  let attempt = 0;
  const catalog = () => directory ??= Promise.resolve().then(() => catalogFactory(catalogOptions, attempt)).catch(error => {
    directory = null;
    attempt++;
    throw error;
  });

  function remove(record) {
    for (const controller of record.series ?? []) controller.abort();
    pool.release(record);
  }

  function install(record, group) {
    const { chartId, md5 } = record.chart;
    const old = charts.get(chartId);
    if (old?.chart.md5 === md5) record = old;
    else {
      if (old) remove(old);
      charts.set(chartId, record);
    }
    record.groups.add(group);
    return record.chart;
  }

  function replaceGroup(group, incoming) {
    for (const [id, record] of charts) {
      if (incoming.has(id)) continue;
      record.groups.delete(group);
      if (record.groups.size) continue;
      charts.delete(id);
      remove(record);
    }
  }

  async function engine() {
    if (performance.now() < retryAt) throw assetFailure;
    // Share the in-flight download with foreground infer and every producer.
    return runtime ??= Promise.resolve().then(() => runtimeFactory(runtimeOptions)).catch(error => {
      runtime = null;
      // Do not refetch an unavailable module for every difficulty or rate.
      retryAt = performance.now() + 5000;
      assetFailure = Object.assign(new Error('V5 引擎资源暂时不可用，请稍后重试。' + error.message), { code: 'V5_ASSET' });
      throw assetFailure;
    });
  }

  function infer(record, rate, { detail = false, dual = false }, job, priority) {
    return schedule(priority, async () => {
      const id = record.chart.chartId;
      job.check();
      if (charts.get(id) !== record) throw cancelled();
      pool.touch(record, priority === FOREGROUND);
      const key = rate + (dual ? ':dual' : '');
      const hit = record.cache.get(key);
      if (hit && (!detail || hit.detail)) return hit.rating;
      record.busy = true;
      try {
        const backend = await engine();
        job.check();
        if (charts.get(id) !== record) throw cancelled();
        await pool.prepare(record, backend);
        job.check();
        if (charts.get(id) !== record) throw cancelled();
        const rating = await record.prepared.infer(rate, { detail, dual });
        if (charts.get(id) !== record) throw cancelled();
        // Total-only builds cannot produce any more detail on a second pass.
        record.cache.set(key, { rating, detail: detail || backend.supportsDetail === false });
        return rating;
      } finally {
        pool.finish(record, charts.get(id) !== record);
      }
    });
  }

  async function parallelTotal(record, rate, job, limit) {
    // loadBackend resolves only after the verified WASM and s17 Cache API
    // writes settle. Helpers must never race those writes or fetch on a miss.
    const backend = await engine();
    job.check();
    const compute = await (helpers ??= import('./worker-pool.js').then(({ createTotalPool }) =>
      createTotalPool({ limit, runtimeOptions, helperFactory, helperIdleMs })
    ).catch(() => null));
    job.check();
    const rating = await compute?.(record, rate, job.signal);
    job.check();
    if (!rating) return infer(record, rate, {}, job, BACKGROUND);
    // A foreground detail request can have completed on the resident worker
    // while a helper was computing this same total. Never evict its windows.
    if (!record.cache.has(String(rate))) {
      record.cache.set(String(rate), { rating, detail: backend.supportsDetail === false });
    }
    return rating;
  }

  async function series(m, job) {
    const isCurve = m.op === 'curve';
    let items;
    if (isCurve) {
      const record = charts.get(m.chartId);
      pool.touch(record, true);
      const md5 = record?.chart.md5 ?? m.chartId;
      const rows = await catalog().then(dir => dir.curve(md5)).catch(() => []);
      const stars = new Map(rows.map(row => [row.rate, row]));
      const rates = m.rates ?? Array.from({ length: 376 }, (_, i) => (25 + i) / 100);
      items = Array.from(rates, validRate).map(rate => ({
        chartId: m.chartId, rate, record, hit: stars.get(rate),
      })).filter(item => item.record || item.hit);
    } else {
      const rate = validRate(m.rate);
      items = m.chartIds.map(chartId => ({ chartId, rate, record: charts.get(chartId) }));
      const keys = items.map(({ chartId, record }) => ({ md5: record?.chart.md5 ?? chartId, rate }));
      const rows = await catalog().then(dir => dir.lookupMany(keys, {
        isCancelled: job.isCancelled, withMetadata: false,
      })).catch(() => []);
      items.forEach((item, i) => { item.hit = rows[i]; });
    }
    job.check();
    const limit = helperFactory ? Math.min(4, m.parallelism || 0) : 0;
    const misses = new Set(), records = new Set();
    for (const { record, rate, hit } of items) {
      if (!record) continue;
      // lookupMany may have yielded while an ID was replaced. Check the
      // entire snapshot before launching any of its producer lanes.
      if (charts.get(record.chart.chartId) !== record) throw cancelled();
      records.add(record);
      if (limit && misses.size < Math.max(2, limit) && !hit && !record.cache.has(String(rate))) {
        misses.add(isCurve ? rate : record);
      }
    }
    const width = misses.size >= 2 ? Math.min(limit, misses.size) : 0;
    const pending = new Map();
    const result = m.stream ? undefined : [];
    let failure, next = 0, sent = 0;

    async function read({ chartId, rate, record, hit }) {
      const point = { chartId, rate };
      try {
        const local = record?.cache.get(String(rate))?.rating;
        if (local) point.rating = local;
        else if (hit) point.rating = { mode: 'single', ...hit, source: 'catalog' };
        else if (!record) throw needChart();
        else if (failure) throw failure;
        else if (!width) point.rating = await infer(record, rate, {}, job, BACKGROUND);
        else {
          const key = isCurve ? rate : record;
          if (!pending.has(key)) pending.set(key, parallelTotal(record, rate, job, limit));
          try { point.rating = await pending.get(key); }
          finally { pending.delete(key); }
        }
        // Avoid streaming large detail arrays back from cached single-chart requests.
        if (point.rating.segments) {
          const { segments, ...total } = point.rating;
          point.rating = total;
        }
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        if (error.code === 'V5_ASSET') failure = error;
        point.error = error.message;
      }
      return point;
    }

    async function consume() {
      while (next < items.length) {
        const i = next++;
        await job.checkpoint();
        const point = await read(items[i]);
        job.check();
        if (!m.stream) result[i] = point;
        else {
          // Faster workers can take more jobs without reordering onPoint.
          items[i].done = point;
          while (items[sent]?.done) {
            job.progress(items[sent].done);
            items[sent++] = null;
          }
        }
      }
    }
    for (const record of records) (record.series ??= new Set()).add(job.controller);
    try {
      await Promise.all(Array.from({ length: width || 1 }, consume));
      return result;
    } finally {
      for (const record of records) record.series.delete(job.controller);
    }
  }

  async function execute(m, job) {
    switch (m.op) {
      case 'register':
        return install(chartRecord(m.bytes, m.chartId), 'import');
      case 'import': {
        const { records, skipped, issues } = await collectCharts(m.files, job);
        job.check();
        if (m.replace && records.size) replaceGroup(m.scope, records);
        const accepted = Array.from(records.values(), record => install(record, m.scope));
        return { charts: accepted, skipped, issues };
      }
      case 'lookup':
        return (await catalog()).lookupMany(m.rows, job);
      case 'catalogCurve':
        return (await catalog()).curve(m.md5);
      case 'search': {
        const { query, limit, offset = 0 } = m;
        if (limit <= 0) return [];
        if (m.catalog) {
          const directory = await catalog();
          const hits = await directory.search(query, { limit, offset, throwOnFailure: m.throwOnFailure });
          const rows = hits.map(row => ({ ...row, chartId: row.md5, source: 'catalog' }));
          if (m.withCurve) {
            // Search already loaded the light table. Send the menu's measured
            // anchors with its results so even the first key press uses the grid.
            for (const row of rows) row.curve = await directory.curve(row.md5);
          }
          return rows;
        }
        const terms = query.trim().toLowerCase().split(/\s+/);
        const hits = [];
        let matched = 0;
        for (const { chart, index, groups } of charts.values()) {
          await job.checkpoint();
          if (!groups.has('import') || !terms.every(word => index.includes(word))) continue;
          if (matched++ >= offset) hits.push(chart);
          if (hits.length >= limit) break;
        }
        return hits;
      }
      case 'batch':
      case 'curve':
        return series(m, job);
      case 'infer': {
        const rate = validRate(m.rate), record = !m.catalog && charts.get(m.chartId);
        if (!record) {
          if (m.scope === 'history') throw needChart();
          pool.touch(null, true);
          const hit = !m.dual && await (await catalog()).lookup(m.chartId, rate);
          if (!hit) throw needChart();
          return hit;
        }
        return infer(record, rate, m, job, m.scope === 'history' ? BACKGROUND : FOREGROUND);
      }
      case 'legacy': {
        const record = charts.get(m.chartId);
        if (!record) throw needChart();
        return legacy(record.bytes, validRate(m.rate), {
          model: m.model, od: m.od, isCancelled: job.isCancelled,
        });
      }
      case 'rejudge': {
        const record = charts.get(m.chartId);
        if (!record) throw needChart();
        const { rejudgeLazer } = await import('../../tizhi/js/v5-import-reader.js');
        job.check();
        return rejudgeLazer(record.bytes, m.replays);
      }
      default: throw new Error('未知的计算指令');
    }
  }

  return async function handle(m) {
    if (m.op === 'configure') {
      ({ runtimeOptions, catalogOptions } = m);
      return;
    }
    if (m.op === 'cancel') {
      for (const [scope, controller] of scopes) if (m.scope == null || m.scope === scope) controller.abort();
      return;
    }
    scopes.get(m.scope)?.abort();
    const controller = new AbortController(), { signal } = controller;
    scopes.set(m.scope, controller);
    const check = () => { if (signal.aborted) throw cancelled(); };
    let last = performance.now();
    const job = {
      check, signal, controller,
      isCancelled: Object.assign(() => signal.aborted, { signal }),
      async checkpoint() {
        if (performance.now() - last > 10) { await pause(); last = performance.now(); }
        check();
      },
      progress(value) {
        check();
        postMessage({ id: m.id, type: 'progress', value });
      },
    };
    try {
      const value = await execute(m, job);
      check();
      postMessage({ id: m.id, type: 'result', value });
    } catch (error) {
      if (signal.aborted) error = cancelled();
      else controller.abort(); // Stop any sibling points before reporting an error.
      postMessage({ id: m.id, type: 'error', name: error.name, code: error.code, message: error.message });
    } finally {
      if (scopes.get(m.scope) === controller) scopes.delete(m.scope);
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  const handle = createWorkerHandler({ postMessage: message => globalThis.postMessage(message) });
  globalThis.onmessage = event => void handle(event.data);
}
