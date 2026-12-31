import {fetchCachedBytes} from './wasm-loader.js';

export function catalogError(rows, cause) {
  const detail = cause?.message ? ' ' + cause.message : '';
  const error = new Error('谱面目录没下载成功，请检查网络后重试。' + detail, {cause});
  error.code = 'V5_CATALOG';
  if (rows) error.rows = rows;
  return error;
}

// Cancelling one reader only ends its wait. Other readers may still need
// the same preload, lookup table or in-flight download.
export async function waitForCatalog(promise, signal) {
  if (!signal) return promise;
  let stop;
  const cancelled = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, {once:true});
  });
  try {
    return await Promise.race([cancelled, promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function wait(ms, signal) {
  let timer;
  try {
    await waitForCatalog(new Promise(resolve => { timer = setTimeout(resolve, ms); }), signal);
  } finally {
    clearTimeout(timer);
  }
}

// After a timeout, the cache or another tab holding the lock may be stuck.
// Only bypass storage for this retry cycle. Integrity checks still apply.
const direct = new WeakSet();
export async function withCatalogRetry(load, {
  timeoutMs = 30000, retries = 2, retryDelayMs = 500, signal,
} = {}) {
  let bypassCache = false;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    if (bypassCache) direct.add(controller.signal);
    const cancel = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', cancel, {once:true});
    const timer = setTimeout(() => {
      bypassCache = true;
      controller.abort(new DOMException('目录下载超时', 'TimeoutError'));
    }, timeoutMs);
    try {
      const request = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return load(controller.signal, attempt);
      });
      return await waitForCatalog(request, controller.signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= retries) throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    await wait(retryDelayMs * 2 ** attempt, signal);
  }
}

// The page and its worker can both need lookup.bin.gz. Serialize only
// readers that can share a verified CacheStorage entry.
export async function fetchCatalogBytes(url, options) {
  const {signal, fetch:fetchFile = globalThis.fetch} = options;
  signal?.throwIfAborted();
  if (direct.has(signal)) return fetchCachedBytes(url, {...options, cacheStorage:null});
  const read = () => fetchCachedBytes(url, {...options, fetch:(path, init) => {
    // A previously stalled cache miss may have finished after our deadline.
    signal?.throwIfAborted();
    return fetchFile(path, init);
  }});
  let acquired = false;
  try {
    const locks = globalThis.navigator?.locks;
    if (!locks || !options.sha256 || !(options.cacheStorage ?? globalThis.caches)) return read();
    return await locks.request('osu-v5-catalog:' + options.sha256, {signal}, () => {
      acquired = true;
      signal?.throwIfAborted();
      // The Web Locks signal cancels only a queued request. End the callback
      // on abort too, even if cache.open/match/put never resolves.
      return waitForCatalog(read(), signal);
    });
  } catch (error) {
    if (acquired || signal?.aborted) throw error;
    // Web Locks or storage can be denied in private browsing.
    return read();
  }
}

const manifest = new URL('./model/catalog/manifest.json', import.meta.url);
export async function readCatalogManifest(url, {fetchImpl, signal}) {
  if (url.href === manifest.href && url.protocol !== 'file:') {
    const bytes = await fetchCatalogBytes(url, {
      fetch:fetchImpl, signal, version:'v5-catalog', bytes:5852,
      sha256:'be053fe171d8e5b3437aad5c39c904754b469d2f4332ccd09d7d5d303273605a',
    });
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  // Custom catalogs have independent releases and must revalidate on first use.
  const response = await fetchImpl(url.href, {signal, cache:'no-cache'});
  if (!response.ok) throw catalogError();
  return response.json();
}
