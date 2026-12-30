// Only the initial registration sends bytes. Other requests carry IDs and numbers.
const cancelled = () => new DOMException('计算已取消', 'AbortError');

// ui.js imports this client without a query. Even a cached copy should start
// the Worker for the current page's module entry on the next release.
function workerUrl() {
  const url = new URL('./worker.js?v=20261230c', import.meta.url);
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
  #worker;
  #next = 0;
  #pending = new Map();

  constructor({ worker, runtimeOptions, catalogOptions } = {}) {
    this.#worker = worker || new Worker(workerUrl(), { type: 'module' });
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
        task.reject(Object.assign(new Error(data.message), { name: data.name, code: data.code }));
      } else task.resolve(task.points ?? data.value);
    };
    this.#worker.onerror = event => this.close(new Error(event.message || '计算线程启动失败'));
    this.#worker.onmessageerror = () => this.close(new Error('无法读取计算结果'));
    this.#worker.postMessage({ op: 'configure', runtimeOptions, catalogOptions });
  }

  #request(op, args, scope, progress, transfer = []) {
    if (!this.#worker) return Promise.reject(new Error('计算线程已关闭'));
    const id = ++this.#next;
    // A new generation of the same scope supersedes both queued and active work.
    this.#discard(scope);
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { scope, resolve, reject, progress, points: args.stream ? [] : null });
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

  infer(chartId, rate = 1, { detail = false, dual = false, catalog = false, scope = 'infer' } = {}) {
    return this.#request('infer', { chartId, rate, detail, dual, catalog }, scope);
  }

  batch(chartIds, rate = 1, { onPoint, scope = 'batch' } = {}) {
    const parallelism = chartIds?.length >= 2 ? seriesLimit() : 0;
    return this.#request('batch', { chartIds, rate, parallelism, stream: !!onPoint }, scope, onPoint);
  }

  curve(chartId, rates, { onPoint, scope = 'curve' } = {}) {
    const parallelism = rates?.length <= 1 ? 0 : seriesLimit();
    return this.#request('curve', { chartId, rates, parallelism, stream: !!onPoint }, scope, onPoint);
  }

  search(query, { catalog = false, withCurve = false, limit, offset, throwOnFailure = false, scope = 'search' } = {}) {
    return this.#request('search', { query, catalog, withCurve, limit, offset, throwOnFailure }, scope);
  }

  catalogCurve(md5, { scope = 'catalogCurve' } = {}) {
    return this.#request('catalogCurve', { md5 }, scope);
  }

  lookupMany(rows, { scope = 'lookup' } = {}) {
    return this.#request('lookup', { rows }, scope);
  }

  legacy(chartId, rate = 1, { model, od, scope = 'legacy' } = {}) {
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
