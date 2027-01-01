// Only the initial registration sends bytes. Other requests carry IDs and numbers.
const cancelled = () => new DOMException('计算已取消', 'AbortError');

// Even a cached client should start the worker for the current page's entry.
function workerUrl() {
  const url = new URL('./worker.js?v=20270101b', import.meta.url);
  const entry = globalThis.document?.querySelector?.('script[type="module"][src]')?.src;
  const version = entry && new URL(entry).searchParams.get('v');
  if (version) url.searchParams.set('v', version);
  return url;
}

// The resident worker owns the chart bytes and the cache. Only send a budget
// here: it can decide how many actual misses need a private s17 worker.
function seriesLimit() {
  const { hardwareConcurrency, deviceMemory } = globalThis.navigator ?? {};
  // Each helper starts with a private 32 MiB WASM heap. Leave a core for
  // interaction and skip a second heap entirely if it can't buy parallelism.
  if (!(hardwareConcurrency >= 3) || deviceMemory <= 2) return 0;
  const cap = deviceMemory <= 4 ? 2 : deviceMemory >= 8 ? 8 : 4;
  return Math.min(hardwareConcurrency - 1, cap);
}

export class V5WorkerClient {
  #spark = false;
  #worker;
  #failure;
  #next = 0;
  #pending = new Map();

  constructor({ worker, runtimeOptions, catalogOptions } = {}) {
    const unavailable = () => {
      if (this.#failure) return;
      this.#failure = new Error('算星功能没能正常运行，请联网后刷新页面。');
      this.close(this.#failure);
      this.onWorkerFailure?.();
    };
    try {
      this.#worker = worker || new Worker(workerUrl(), { type: 'module' });
    } catch {
      // Some browser policies reject worker creation synchronously. Let the
      // page attach its reload handler and keep access to the saved profile.
      queueMicrotask(unavailable);
      return;
    }
    this.#worker.onmessage = ({ data }) => {
      const task = this.#pending.get(data.id);
      if (!task) return; // Dropped locally, even if an old WASM call just finished.
      if (data.type === 'progress') {
        task.points?.push(data.value);
        task.progress?.(data.value);
        return;
      }
      this.#pending.delete(data.id);
      if (data.type === 'error') {
        task.reject(Object.assign(new Error(data.message), { name: data.name, code: data.code, rows:data.rows }));
      } else {
        task.resolve(task.points ?? data.value);
        if (task.directory) this.onCatalogReady?.();
      }
    };
    this.#worker.onerror = this.#worker.onmessageerror = unavailable;
    this.#worker.postMessage({ op: 'configure', runtimeOptions, catalogOptions });
  }

  #request(op, args, scope, progress, transfer = []) {
    if (!this.#worker) return Promise.reject(this.#failure ?? new Error('计算线程已关闭'));
    const id = ++this.#next;
    // A new generation of the same scope supersedes both queued and active work.
    this.#discard(scope);
    return new Promise((resolve, reject) => {
      const directory = op === 'preloadCatalog' || (args.throwOnFailure &&
        (op === 'search' && args.catalog && !(args.limit <= 0) || op === 'lookup' && args.rows.length));
      this.#pending.set(id, { scope, resolve, reject, progress, directory, points: args.stream ? [] : null });
      try {
        this.#worker.postMessage({ id, scope, op, ...args }, transfer);
      } catch (error) {
        this.#pending.delete(id);
        this.#worker.postMessage({ op: 'cancel', scope });
        reject(error);
      }
    });
  }

  #discard(scope, error) {
    let active = false;
    for (const [id, task] of this.#pending) {
      if (scope != null && task.scope !== scope) continue;
      active = true;
      this.#pending.delete(id);
      task.reject(error ?? cancelled());
    }
    return active;
  }

  registerChart(chartId, bytes, { transfer = false } = {}) {
    const buffer = ArrayBuffer.isView(bytes) ? bytes.buffer : bytes;
    return this.#request('register', { chartId, bytes }, 'register:' + chartId, null, transfer ? [buffer] : []);
  }

  importFiles(files, { replace = true, scope = 'import', onProgress } = {}) {
    if (replace && scope === 'import') {
      for (const name of ['infer', 'batch', 'curve', 'legacy', 'search', 'catalogCurve']) this.cancel(name);
    }
    return this.#request('import', { files: Array.from(files), replace }, scope, onProgress);
  }

  // Only the rating page opts in. Manual and history jobs must never receive
  // a Spark result or silently start the full engine behind the switch.
  setSparkMode(enabled) {
    if (this.#spark === enabled) return;
    this.#spark = enabled;
    for (const scope of ['infer','curve','batch','legacy','manual','history']) this.cancel(scope);
    this.#worker?.postMessage({op:'sparkMode', enabled});
  }

  infer(chartId, rate = 1, { detail = false, dual = false, catalog = false, scope = 'infer' } = {}) {
    const spark = this.#spark && !catalog;
    if (spark && (scope === 'history' || scope === 'manual' || dual)) {
      return Promise.reject(Object.assign(Error('请切回 V5 完整版后再计算本地成绩或双模型复核。'), {code:'V5_ASSET'}));
    }
    return this.#request('infer', { chartId, rate, detail, dual, catalog, spark }, scope);
  }

  batch(chartIds, rate = 1, { onPoint, scope = 'batch' } = {}) {
    const parallelism = chartIds?.length >= 2 ? seriesLimit() : 0;
    return this.#request('batch', { chartIds, rate, parallelism, spark:this.#spark, stream: !!onPoint }, scope, onPoint);
  }

  curve(chartId, rates, { onPoint, scope = 'curve' } = {}) {
    const parallelism = rates?.length <= 1 ? 0 : seriesLimit();
    return this.#request('curve', { chartId, rates, parallelism, spark:this.#spark, stream: !!onPoint }, scope, onPoint);
  }

  search(query, { catalog = false, withCurve = false, limit, offset, throwOnFailure = false, scope = 'search' } = {}) {
    return this.#request('search', { query, catalog, withCurve, limit, offset, throwOnFailure }, scope);
  }

  catalogCurve(md5, { scope = 'catalogCurve' } = {}) {
    return this.#request('catalogCurve', { md5 }, scope);
  }

  preloadCatalog() {
    return this.#request('preloadCatalog', {}, 'preloadCatalog');
  }

  lookupMany(rows, { scope = 'lookup', throwOnFailure = false } = {}) {
    return this.#request('lookup', { rows, throwOnFailure }, scope);
  }

  legacy(chartId, rate = 1, { model, od, scope = 'legacy', allowDownload = false } = {}) {
    if (this.#spark && model !== 'v5-spark' && !allowDownload)
      return Promise.reject(Error('请明确选择下载旧模型，或切回 V5 完整版。'));
    return this.#request('legacy', { chartId, rate, model, od }, scope);
  }

  rejudgeLazer(chartId, replays, { scope = 'rejudge' } = {}) {
    return this.#request('rejudge', { chartId, replays }, scope);
  }

  cancel(scope) {
    if (this.#discard(scope)) this.#worker?.postMessage({ op: 'cancel', scope });
  }

  close(error = cancelled()) {
    this.#discard(null, error);
    this.#worker?.terminate();
    this.#worker = null;
  }
}
