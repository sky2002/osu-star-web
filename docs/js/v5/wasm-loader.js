// Single-thread V5, usable from a module worker, the page, or a Node test.
// Default weights are pinned to v5-release-r1. Supply manifest.models to change them.
const RELEASE = {
  s17: { file: 'weights_s17_g1_4ax_pub_fp32.bin', bytes: 4585664,
    sha256: 'da70da5a76bb01d3ec0caa6c230723e55676fc82a4dd4348d6ba640fa9537591' },
  s29: { file: 'weights_s29_g1_4ax_pub_fp32.bin', bytes: 4585664,
    sha256: 'c98050e8c49c5c6816bb85861932dfc1db4772e37800289810d7377de745aee8' },
};
// W3 guard + W1 detail + W5 prepared charts + W11 SIMD128. See model/BUILD.md.
const WASM = {
  simd: { bytes: 339308, sha256: 'da8c55e4393c606a0c89a39983352be9487d201fd4de4a63219c38214d5ed8cb' },
  scalar: { bytes: 357604, sha256: 'b21cd62dc64d757448a4c2ea393f900c24b4dd790f4acc4faa2ad7846a8f3d7e' },
};
export const DEFAULT_WASM_BASE_URL = new URL('./model/', import.meta.url).href;

// Ten-byte code section: i32.const 0, i8x16.splat. validate also needs the
// standard module header, a () -> v128 signature and a function declaration.
const SIMD_CODE = [10, 8, 1, 6, 0, 65, 0, 253, 15, 11];
export function supportsSIMD(wasm = globalThis.WebAssembly) {
  try {
    return !!wasm?.validate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, ...SIMD_CODE,
    ]));
  } catch { return false; }
}

async function digest(bytes) {
  if (!globalThis.crypto?.subtle) throw new Error('模型校验需要 HTTPS 或 localhost');
  const sum = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(sum), x => x.toString(16).padStart(2, '0')).join('');
}

// A version-specific pointer to the digest is needed only for unpinned files.
// Cache reads are verified too, and quota/private-mode errors do not block use.
export async function fetchCachedBytes(url, {
  version = 'v5-release-r1', sha256, bytes: size, fetch: fetchFile = globalThis.fetch,
  cacheStorage, signal, onUncached,
} = {}) {
  const source = new URL(url, globalThis.location?.href ?? import.meta.url);
  const expected = sha256?.toLowerCase();
  if (sha256 != null && !/^[a-f0-9]{64}$/.test(expected)) throw new TypeError('无效的 SHA-256');
  const key = new URL(source);
  key.searchParams.set('__v5_version', String(version));
  const pointer = key.href;
  let cache;
  try {
    const storage = cacheStorage === undefined ? globalThis.caches : cacheStorage;
    cache = await storage?.open('osu-star-v5-assets');
    if (cache) {
      const hash = expected ?? await (await cache.match(pointer))?.text();
      if (/^[a-f0-9]{64}$/.test(hash)) {
        key.searchParams.set('__v5_sha256', hash);
        const hit = await cache.match(key.href);
        if (hit?.ok) {
          const data = new Uint8Array(await hit.arrayBuffer());
          if ((!size || size === data.length) && await digest(data) === hash) return data;
        }
      }
    }
  } catch { /* Cache API is optional. */ }
  const response = await fetchFile(source.href, { signal, cache: 'no-cache' });
  const file = source.pathname.split('/').pop();
  if (!response.ok) throw new Error(`${file} 下载失败 (HTTP ${response.status})`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (!data.length || (size && size !== data.length)) throw new Error(`${file} 文件大小不符`);
  if (!cache && !expected && !onUncached) return data;
  const hash = await digest(data);
  if (expected && hash !== expected) throw new Error(`${file} SHA-256 校验失败`);
  if (cache) {
    try {
      key.searchParams.set('__v5_sha256', hash);
      await cache.put(key.href, new Response(data));
      if (!expected) await cache.put(pointer, new Response(hash));
      return data;
    } catch { /* Quota exceeded. The verified in-memory copy is usable. */ }
  }
  onUncached?.(source.href, data);
  return data;
}

function asBytes(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 0x7fffffff) {
    throw new TypeError('需要有效的非空谱面字节');
  }
  return bytes;
}

function assetError(cause) {
  if (cause?.code === 'V5_ASSET') return cause;
  return Object.assign(new Error('V5 资源载入失败 · ' + (cause?.message ?? cause), { cause }), { code: 'V5_ASSET' });
}

function normalize(output, detail) {
  if (Array.isArray(output) || ArrayBuffer.isView(output)) {
    const [star_pub, star_hm, star_nat, z_dan, z_dan_pub, a, b, c, d, s, g] = output;
    output = { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v: [a, b, c, d], s, g };
  }
  const { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v, s, g, segments } = output;
  if (v?.length !== 4 || star_pub < 0 ||
      ![star_pub, star_hm, star_nat, z_dan, z_dan_pub, ...v, s, g].every(Number.isFinite)) {
    throw new Error('V5 引擎输出无效');
  }
  const result = { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v: [...v], s, g };
  if (detail && Array.isArray(segments)) result.segments = segments;
  return result;
}

// W1 v5-local-diff-r1. Time is in playback ms from the first head. Empty
// windows deliberately carry NaN in the two star columns; expose them as gaps.
function readSegments(buffer, ptr, count, best) {
  if (best < 0 || best >= count) throw new Error('V5 最难窗索引无效');
  const rows = new Float64Array(buffer, ptr, count * 6);
  return Array.from({ length: count }, (_, i) => {
    const j = i * 6, nObj = rows[j + 4];
    const segment = {
      start_ms: rows[j], end_ms: rows[j + 1],
      star_pub: nObj ? rows[j + 2] : null, star_hm: nObj ? rows[j + 3] : null,
      nObj, sparse: !!rows[j + 5], hardest: i === best,
    };
    if (!Number.isInteger(nObj) || nObj < 0 || !Number.isFinite(segment.start_ms) ||
        !Number.isFinite(segment.end_ms) || segment.start_ms > segment.end_ms ||
        (nObj && (!Number.isFinite(segment.star_pub) || !Number.isFinite(segment.star_hm)))) {
      throw new Error('V5 分段数据无效');
    }
    return segment;
  });
}

// Emscripten's HEAP views can be replaced whenever memory grows. Never retain
// a typed view across malloc, ssm_create or inference, only byte offsets.
function nativeBackend(module, loadWeights) {
  const api = module.exports ?? module;
  const fn = name => api['_' + name] ?? api[name];
  if (['malloc', 'free', 'ssm_create', 'ssm_infer', 'ssm_destroy'].some(name => typeof fn(name) !== 'function') ||
      !(api.HEAPU8 || api.memory?.buffer)) throw new Error('V5 WASM 接口不完整');
  const heap = () => api.HEAPU8 ?? new Uint8Array(api.memory.buffer);
  const free = fn('free'), destroy = fn('ssm_destroy');
  const prepare = fn('ssm_prepare_chart'), inferPrepared = fn('ssm_infer_prepared');
  const destroyChart = fn('ssm_destroy_chart'), inferDetail = fn('ssm_infer_detail');
  const preparedDetail = fn('ssm_infer_prepared_detail');
  const error = () => {
    const ptr = fn('ssm_last_error')?.();
    if (!ptr) return new Error('V5 引擎调用失败');
    if (api.UTF8ToString) return new Error(api.UTF8ToString(ptr));
    const bytes = heap();
    return new Error(new TextDecoder().decode(bytes.subarray(ptr, bytes.indexOf(0, ptr))));
  };
  const alloc = size => {
    const ptr = fn('malloc')(size);
    if (!ptr) throw new Error('V5 引擎内存不足');
    return ptr;
  };
  const handles = new Map();
  const liveHandles = new Set();
  let disposed = false;
  function getHandle(model) {
    if (!handles.has(model)) {
      const pending = loadWeights(model).then(bytes => {
        if (disposed) throw new Error('引擎已释放');
        const ptr = alloc(bytes.length);
        try {
          heap().set(bytes, ptr);
          const handle = fn('ssm_create')(ptr, bytes.length);
          if (!(handle > 0)) throw error();
          liveHandles.add(handle);
          return handle;
        } finally { free(ptr); }
      }).catch(err => {
        handles.delete(model);
        throw assetError(err);
      });
      handles.set(model, pending);
    }
    return handles.get(model);
  }

  function prepareChart(bytes) {
    const len = bytes.length;
    let ptr = alloc(len), id = 0, released = false;
    try {
      heap().set(bytes, ptr);
      if (prepare && inferPrepared && destroyChart) {
        id = prepare(ptr, len);
        if (!(id > 0)) throw error();
        if (!inferDetail || preparedDetail) {
          // This ABI owns the parsed notes. It never borrows the input buffer.
          free(ptr);
          ptr = 0;
        }
      }
    } catch (e) { free(ptr); throw e; }
    return {
      async infer(rate, { model, detail }) {
        if (released || disposed) throw new Error('谱面已释放');
        const handle = await getHandle(model);
        if (released || disposed) throw new Error('谱面已释放');
        const out = alloc(11 * 8 + 2 * 4);
        let buf;
        try {
          const extension = detail && ((id && preparedDetail) || inferDetail);
          let segments;
          if (extension) {
            // Normally one forward pass. A short buffer returns rc=1 and the
            // required row count without writing partial results.
            const countPtr = out + 11 * 8, bestPtr = countPtr + 4;
            const args = id && preparedDetail ? [handle, id, rate] : [handle, ptr, len, rate];
            let capacity = 1024;
            for (let attempt = 0; attempt < 2; attempt++) {
              buf = alloc(capacity * 6 * 8);
              const rc = extension(...args, out, buf, capacity, countPtr, bestPtr);
              if (rc < 0) throw error();
              const [count, best] = new Int32Array(heap().buffer, countPtr, 2);
              if (rc === 0 && count > 0 && count <= capacity) {
                segments = readSegments(heap().buffer, buf, count, best);
                break;
              }
              if (rc !== 1 || attempt || count <= capacity || count > 1e6) throw new Error('V5 分段长度无效');
              free(buf);
              buf = undefined;
              capacity = count;
            }
          } else {
            const rc = id ? inferPrepared(handle, id, rate, out) : fn('ssm_infer')(handle, ptr, len, rate, out);
            if (rc !== 0) throw error();
          }
          const result = normalize(new Float64Array(heap().buffer, out, 11));
          if (segments) result.segments = segments;
          return result;
        } finally {
          if (buf) free(buf);
          free(out);
        }
      },
      dispose() {
        if (released) return;
        released = true;
        if (id) destroyChart(id);
        if (ptr) free(ptr);
      },
    };
  }
  return {
    ready: () => getHandle('s17'),
    supportsDetail: !!(inferDetail || (prepare && inferPrepared && destroyChart && preparedDetail)),
    prepareChart,
    dispose() {
      disposed = true;
      for (const handle of liveHandles) destroy(handle);
      liveHandles.clear();
      handles.clear();
    },
  };
}

async function loadBackend(options) {
  const { manifest = {}, abi, wasmBaseUrl = DEFAULT_WASM_BASE_URL } = options;
  // Injection for Node tests or a host providing its own prepared-chart ABI.
  if (abi?.prepareChart || abi?.infer) return abi;
  const base = new URL(wasmBaseUrl, globalThis.location?.href ?? import.meta.url);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  // Never refetch assets from a helper. If a private session or quota blocked
  // Cache Storage, consume the resident's copy through the same digest checks.
  function load(file, entry, share = true) {
    const url = new URL(file, base);
    const copy = options.cacheOnly && options.helperAssets?.get(url.href);
    if (copy) options.helperAssets.delete(url.href);
    return fetchCachedBytes(url, {
      version: manifest.version, sha256: entry?.sha256, bytes: entry?.bytes,
      cacheStorage: copy ? null : options.cacheStorage,
      onUncached: share ? options.onUncached : undefined,
      fetch: options.cacheOnly ? async () => {
        if (!copy) throw new Error('V5 模型缓存不可用');
        return new Response(copy);
      } : options.fetch,
    });
  }
  let module = abi;
  if (!module) {
    const variant = (options.simd ?? supportsSIMD()) ? 'simd' : 'scalar';
    const name = 'ssm_v5_fp32_' + variant;
    const entry = manifest.wasm?.[variant] ?? manifest.files?.[name + '.wasm'] ??
      (base.href === DEFAULT_WASM_BASE_URL ? WASM[variant] : undefined);
    const glue = new URL(name + '.mjs', base);
    if (entry?.sha256) glue.searchParams.set('build', entry.sha256);
    const [factory, wasmBinary] = await Promise.all([
      options.moduleFactory ?? import(glue.href).then(m => m.default),
      load(entry?.file ?? name + '.wasm', entry),
    ]);
    // W3's generated glue honors instantiateWasm but can ignore wasmBinary.
    // Instantiate exactly the authenticated bytes even on a warm cache hit.
    // Compile asynchronously in production. Mock factories need no valid binary.
    const compiled = options.moduleFactory ? null : await WebAssembly.compile(wasmBinary);
    module = await factory({
      wasmBinary,
      instantiateWasm(imports, receive) {
        const binary = compiled ?? new WebAssembly.Module(wasmBinary);
        const instance = new WebAssembly.Instance(binary, imports);
        receive(instance, binary);
        return instance.exports;
      },
    });
  }
  const backend = nativeBackend(module, model => {
    const explicit = options[model + 'Url'];
    const entry = manifest.models?.[model + '_g1_4ax'] ?? manifest.models?.[model] ??
      manifest[model] ?? (explicit ? undefined : RELEASE[model]);
    return load(explicit ?? entry?.file ?? RELEASE[model].file, entry, model === 's17');
  });
  await backend.ready();
  return backend;
}

/**
 * await createV5Runtime({wasmBaseUrl, s17Url, s29Url, manifest})
 * For tests, abi can be an Emscripten Module or an object implementing
 * infer(Uint8Array, rate, {model: 's17'|'s29', detail}) -> out11 | named fields.
 * A resident caller should prepareChart once and dispose it on replacement.
 */
export async function createV5Runtime(options = {}) {
  let backend;
  try { backend = await loadBackend(options); }
  catch (cause) { throw assetError(cause); }
  const charts = new Set();
  let disposed = false;
  async function prepareChart(input) {
    if (disposed) throw new Error('引擎已释放');
    const bytes = asBytes(input);
    const chart = backend.prepareChart ? await backend.prepareChart(bytes)
      : { infer: (rate, opts) => backend.infer(bytes, rate, opts) };
    if (disposed) {
      chart.dispose?.();
      throw new Error('引擎已释放');
    }
    const resident = {
      async infer(rate = 1, { detail = false, dual = false } = {}) {
        if (!charts.has(resident)) throw new Error('谱面已释放');
        if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) throw new RangeError('倍速范围为 0.25–4.00×');
        const start = performance.now();
        const result = normalize(await chart.infer(rate, { detail, model: 's17' }), detail);
        if (dual) {
          const second = normalize(await chart.infer(rate, { detail: false, model: 's29' }));
          // Keep the s17 companion, personal features and detail in their own calibration.
          result.star_pub = 0.5 * (result.star_pub + second.star_pub);
        }
        return { ...result, mode: dual ? 'dual' : 'single', elapsed_ms: performance.now() - start };
      },
      dispose() {
        if (charts.delete(resident)) chart.dispose?.();
      },
    };
    charts.add(resident);
    return resident;
  }
  return {
    supportsDetail: backend.supportsDetail,
    prepareChart,
    async infer(bytes, rate, opts) {
      const chart = await prepareChart(bytes);
      try { return await chart.infer(rate, opts); }
      finally { chart.dispose(); }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const chart of charts) chart.dispose();
      backend.dispose?.();
    },
  };
}
