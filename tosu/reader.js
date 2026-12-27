import { readMods } from './mods.js';
import { S17_SHA256, validateResult } from './v5-adapter.js';
import { localStore } from './storage.js';

export const ENGINE = 'v5-s17:r1:' + S17_SHA256.slice(0, 16);
export const CACHE_KEY = 'osu-star-tosu|' + ENGINE + '|charts';
const CACHE_LIMIT = 250;
// Keep public scores even if long maps fill the curve budget.
const WINDOW_LIMIT = 6000;

export function selection(frame) {
  const bm = frame.beatmap ?? {};
  const checksum = String(bm.checksum ?? '').toLowerCase();
  const state = frame.state?.number ?? frame.state;
  const keys = bm.stats?.cs?.original;
  const mods = readMods((state === 7 && frame.resultsScreen?.mods) || frame.play?.mods);
  const error = !/^[0-9a-f]{32}$/.test(checksum) ? '等待读取谱面'
    : bm.isConvert || (bm.mode?.number ?? bm.mode) !== 3 || (keys != null && keys !== 4)
      ? '只支持原生 osu!mania 4K 谱面'
    : !mods.ok ? mods.why : '';
  return { checksum, mods, error, state, key: error ? null : checksum + '#' + mods.key };
}

function cleanEntry({ result, objectCount }) {
  if (!Number.isSafeInteger(objectCount) || objectCount < 1) throw new Error('无效的谱面物件数');
  return { result: validateResult(result), objectCount };
}

function prune(cache) {
  let left = WINDOW_LIMIT;
  for (const entry of [...cache.values()].reverse()) {
    const detail = entry.result.detail;
    if (!detail) continue;
    if (left < WINDOW_LIMIT && detail.rows.length > left) delete entry.result.detail;
    else left -= detail.rows.length;
  }
}

function readCache(store) {
  const cache = new Map();
  const pairs = store.get(CACHE_KEY);
  if (Array.isArray(pairs)) for (const pair of pairs.slice(-CACHE_LIMIT)) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string') continue;
    try { cache.set(pair[0], cleanEntry(pair[1])); } catch { /* Reject partial / stale entries. */ }
  }
  prune(cache);
  return cache;
}

// A change to just HD/FL/OD updates the view, but leaves the exact same job
// running. Map/rate changes invalidate both fetch continuations and messages
// already queued by a terminated worker.
export function createReader({
  store = localStore(), fetchFile = globalThis.fetch,
  newWorker = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
  changed = () => {}, debounce = 350, retryMs = 250,
  clock = globalThis,
} = {}) {
  const cache = readCache(store);
  let current = null, generation = 0, task, worker, timer, phase = 'idle', error = '';
  let wantDetail = false;

  function view() {
    return { current, phase, error, entry: cache.get(current?.key) };
  }
  function release() {
    worker?.terminate();
    worker = null;
  }
  function cancel(all = false) {
    generation++;
    clock.clearTimeout(timer);
    task?.abort.abort();
    if (all || phase === 'running') release();
    task = null;
    phase = 'idle';
    error = '';
  }
  function queue(delay, retries) {
    const token = generation;
    phase = retries ? 'retry' : 'waiting';
    timer = clock.setTimeout(() => { if (token === generation) run(retries); }, delay);
  }
  function fail(id, message, retry = false) {
    if (id !== task?.id) return;
    const { retries } = task;
    task = null;
    if (retry && retries < 3) queue(retryMs, retries + 1);
    else {
      error = message || '计算失败，请重新选歌';
      phase = 'error';
    }
    changed();
  }
  function attach() {
    const w = newWorker();
    w.onmessage = ({ data }) => {
      if (w !== worker || !task || data?.id !== task.id || phase !== 'running') return;
      if (data.error) return fail(task.id, data.error, data.code === 'md5');
      let entry;
      try { entry = cleanEntry(data); } catch (e) { return fail(task.id, e.message); }
      if (task.detail && !entry.result.detail) return fail(task.id, '缺少局部难度数据');
      cache.delete(task.key);
      cache.set(task.key, entry);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      prune(cache);
      store.set(CACHE_KEY, [...cache]);
      task = null;
      phase = 'ready';
      changed();
    };
    w.onmessageerror = w.onerror = () => {
      if (w !== worker) return;
      release();
      if (phase === 'running') fail(task.id, '计算模块加载失败，请检查插件是否完整');
    };
    return w;
  }
  async function run(retries) {
    const { key, checksum, mods } = current;
    const id = ++generation;
    const abort = new AbortController();
    task = { key, id, abort, retries, detail: wantDetail };
    phase = 'fetching';
    let bytes;
    try {
      const response = await fetchFile('/files/beatmap/file?k=' + checksum + '&try=' + retries,
        { cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: abort.signal });
      if (id !== generation) return;
      if (!response.ok) throw new Error('HTTP ' + response.status);
      bytes = await response.arrayBuffer();
    } catch {
      return fail(id, '无法读取谱面，请重新选歌', true);
    }
    if (id !== generation) return;
    try {
      worker ??= attach();
      phase = 'running';
      worker.postMessage({ id, checksum, rate: mods.rate, bytes, detail: task.detail }, [bytes]);
    } catch {
      release();
      fail(id, '无法启动计算，请检查浏览器与插件文件');
    }
  }
  function select(next, detail = wantDetail) {
    const previous = current;
    const modeChanged = detail !== wantDetail;
    wantDetail = detail;
    current = next;
    if (!next) {
      cancel(true);
      return;
    }
    if (!modeChanged && previous && previous.key === next.key && (previous.state === 2) === (next.state === 2)) return;
    cancel();
    const cached = cache.get(next.key);
    if (next.state === 2) phase = cached ? 'ready' : 'playing';
    else if (cached && (!wantDetail || cached.result.detail)) phase = 'ready';
    else if (next.key) queue(debounce, 0);
  }
  return { select, view, lookup: key => cache.get(key), close: () => select(null) };
}
