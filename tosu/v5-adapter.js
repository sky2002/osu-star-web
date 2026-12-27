// V5 release r1, single s17. The Emscripten module owns the model after ssm_create.
export const S17_BYTES = 4585664;
export const S17_SHA256 = 'da70da5a76bb01d3ec0caa6c230723e55676fc82a4dd4348d6ba640fa9537591';

// i32.const 0, i8x16.splat in a () -> v128 function.
export function supportsSIMD(wasm = globalThis.WebAssembly) {
  try {
    return !!wasm?.validate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
      10, 8, 1, 6, 0, 65, 0, 253, 15, 11,
    ]));
  } catch { return false; }
}

// W7 budgets at least 1536 bytes per 320 ms bin in a 512 MiB heap.
// Even without model or action costs this bounds the number of 5 s steps.
const MAX_WINDOWS = Math.ceil(512 * 1024 * 1024 / 1536 * 320 / 5000);
const ROW_BYTES = 6 * Float64Array.BYTES_PER_ELEMENT;
const TOTAL_BYTES = 11 * Float64Array.BYTES_PER_ELEMENT;

// Compact cache format mirrors the W7 rows. Times are playback milliseconds
// relative to the first head. Empty windows are gaps, never zero-star samples.
function validateDetail({ rows, hardest }) {
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_WINDOWS ||
      !Number.isInteger(hardest) || hardest < 0 || hardest >= rows.length) {
    throw new Error('V5 局部曲线长度或最难窗无效');
  }
  const clean = [];
  let best = -1;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6) throw new Error('V5 局部曲线格式无效');
    const [start, end, pub, hm, heads, sparse] = row;
    const i = clean.length;
    // Only the final window is right-aligned to the last action.
    const expected = i === rows.length - 1 ? Math.max(0, end - 10000) : i * 5000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start !== expected || end < start ||
        (i && start <= clean[i - 1][0]) || start > i * 5000 ||
        (i < rows.length - 1 && end !== start + 10000) ||
        !Number.isSafeInteger(heads) || heads < 0 || sparse !== Number(heads < 8) ||
        (heads ? !Number.isFinite(pub) || pub < 0 || !Number.isFinite(hm) : pub !== null || hm !== null)) {
      throw new Error('V5 局部曲线数据无效');
    }
    clean.push([start, end, pub, hm, heads, sparse]);
    // Match the ABI's first-maximum tie break and dense-window priority.
    if (heads && (best < 0 || sparse < clean[best][5] ||
        (sparse === clean[best][5] && pub > clean[best][2]))) best = i;
  }
  if (hardest !== best) throw new Error('V5 最难窗无效');
  return { rows: clean, hardest };
}

export function validateResult(result) {
  if (Array.isArray(result) || ArrayBuffer.isView(result)) {
    if (result.length !== 11) throw new Error('V5 输出长度无效');
    const [star_pub, star_hm, star_nat, z_dan, z_dan_pub, ln, cj, vibro, tech, s, g] = result;
    result = { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v: [ln, cj, vibro, tech], s, g };
  }
  const { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v, s, g } = result ?? {};
  if ((!Array.isArray(v) && !ArrayBuffer.isView(v)) || v.length !== 4 ||
      ![star_pub, star_hm, star_nat, z_dan, z_dan_pub, ...v, s, g].every(Number.isFinite) ||
      star_pub < 0 || z_dan_pub < 0 || s <= 0) {
    throw new Error('V5 输出无效');
  }
  // Keep the public u=0 result intact, even if a cached object contains other fields.
  const clean = { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v: [...v], s, g };
  if (result.detail != null) clean.detail = validateDetail(result.detail);
  return clean;
}

function asBytes(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 0x7fffffff) {
    throw new Error('谱面文件无效');
  }
  return bytes;
}

export function validateRate(rate) {
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) {
    throw new RangeError('V5 倍速范围为 0.25–4.00×');
  }
}

async function fetchModel(url) {
  const response = await fetch(url, { mode: 'same-origin', redirect: 'error' });
  if (!response.ok) throw new Error(`V5 资源加载失败（HTTP ${response.status}）`);
  return response;
}

async function loadS17() {
  const url = new URL('./model/weights_s17_g1_4ax_pub_fp32.bin', import.meta.url);
  const response = await fetchModel(url);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== S17_BYTES) throw new Error('s17 权重文件大小不符');
  if (globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
    if (hash !== S17_SHA256) throw new Error('s17 权重版本或校验值不符');
  }
  return bytes;
}

async function loadGlue(url) {
  const response = await fetchModel(url);
  // Keep native module URLs on hosts with JS MIME support. Older tosu
  // servers return .mjs as octet-stream, which module imports would reject.
  if (/^(?:application|text)\/(?:java|ecma)script\b/i.test(response.headers.get('content-type'))) {
    return import(url.href);
  }
  const blob = new Blob([await response.arrayBuffer()], { type: 'text/javascript' });
  const source = URL.createObjectURL(blob);
  try { return await import(source); }
  finally { URL.revokeObjectURL(source); }
}

async function compileWasm(url) {
  const response = await fetchModel(url);
  if (response.headers.get('content-type') === 'application/wasm' && WebAssembly.compileStreaming) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

async function loadWasm(variant) {
  const simd = variant === 'simd';
  const glue = simd
    ? new URL('./model/ssm_v5_fp32_simd.mjs', import.meta.url)
    : new URL('./model/ssm_v5_fp32_scalar.mjs', import.meta.url);
  if (glue.protocol === 'file:') return (await import(glue.href)).default();
  const wasm = simd
    ? new URL('./model/ssm_v5_fp32_simd.wasm', import.meta.url)
    : new URL('./model/ssm_v5_fp32_scalar.wasm', import.meta.url);
  const [{ default: init }, compiled] = await Promise.all([loadGlue(glue), compileWasm(wasm)]);
  return init({
    instantiateWasm(imports, receive) {
      receive(new WebAssembly.Instance(compiled, imports), compiled);
    },
  });
}

function bindModule(module, weights, variant) {
  const methods = ['_malloc', '_free', '_ssm_create', '_ssm_infer', '_ssm_shrink',
    '_ssm_destroy', '_ssm_last_error', 'UTF8ToString'];
  if (methods.some(key => typeof module?.[key] !== 'function') ||
      !(module.HEAPU8?.buffer instanceof ArrayBuffer) ||
      module.HEAPU8.buffer !== module.HEAPF64?.buffer) throw new Error('V5 单线程引擎接口不完整');

  const allocate = size => {
    const ptr = module._malloc(size);
    if (!ptr) throw new Error('V5 内存不足');
    return ptr;
  };
  const lastError = () => new Error(module.UTF8ToString(module._ssm_last_error()) || 'V5 引擎错误');
  let handle;
  const ptr = allocate(weights.byteLength);
  try {
    module.HEAPU8.set(weights, ptr);
    handle = module._ssm_create(ptr, weights.byteLength);
    if (!(handle > 0)) throw lastError();
  } finally {
    module._free(ptr);
  }

  function inferDetail(osu, length, rate, out) {
    if (typeof module._ssm_infer_detail !== 'function' || !module.HEAP32) {
      throw new Error('V5 引擎缺少局部曲线接口');
    }
    // Two int32 outputs immediately follow the eleven doubles. A zero-capacity
    // query only parses the chart. The second call makes the sole model pass.
    const count = out + TOTAL_BYTES, hardest = count + 4;
    const call = (rows, capacity) =>
      module._ssm_infer_detail(handle, osu, length, rate, out, rows, capacity, count, hardest);
    const rc = call(0, 0);
    if (rc < 0) throw lastError();
    const n = module.HEAP32[count >>> 2];
    if (rc !== 1 || !(n > 0 && n <= MAX_WINDOWS)) throw new Error('V5 局部曲线长度无效');
    const ptr = allocate(n * ROW_BYTES);
    try {
      const status = call(ptr, n);
      if (status < 0) throw lastError();
      if (status !== 0 || module.HEAP32[count >>> 2] !== n) throw new Error('V5 局部曲线长度不匹配');
      const rows = [];
      for (let i = 0; i < n; i++) {
        const j = (ptr >>> 3) + i * 6;
        const row = Array.from(module.HEAPF64.subarray(j, j + 6));
        if (!row[4] && Number.isNaN(row[2]) && Number.isNaN(row[3])) row[2] = row[3] = null;
        rows.push(row);
      }
      return validateDetail({ rows, hardest: module.HEAP32[hardest >>> 2] });
    } finally {
      module._free(ptr);
    }
  }

  return {
    variant,
    infer(input, rate = 1, { detail = false } = {}) {
      if (!handle) throw new Error('V5 引擎已关闭');
      validateRate(rate);
      const bytes = asBytes(input);
      const osu = allocate(bytes.length);
      let out;
      try {
        out = allocate(TOTAL_BYTES + (detail ? 8 : 0));
        module.HEAPU8.set(bytes, osu);
        const start = out / Float64Array.BYTES_PER_ELEMENT;
        module.HEAPF64.fill(NaN, start, start + 11);
        let curve;
        if (detail) curve = inferDetail(osu, bytes.length, rate, out);
        else if (module._ssm_infer(handle, osu, bytes.length, rate, out) !== 0) throw lastError();
        // Both malloc and infer may grow memory. Read the current heap and copy before free.
        const result = validateResult(module.HEAPF64.subarray(start, start + 11));
        if (curve) result.detail = curve;
        return result;
      } finally {
        if (out) module._free(out);
        module._free(osu);
      }
    },
    shrink() {
      if (handle) module._ssm_shrink(handle);
    },
    destroy() {
      if (handle) module._ssm_destroy(handle);
      handle = 0;
    },
  };
}

// Tests can supply the complete C ABI in memory, with no model downloads.
export async function createV5Engine({ weights, abi, simd = supportsSIMD(), loadModule = loadWasm } = {}) {
  const bytes = weights == null ? await loadS17() : new Uint8Array(weights);
  if (!bytes.length) throw new Error('s17 权重为空');
  if (abi) return bindModule(abi, bytes, 'injected');
  let module, variant = simd ? 'simd' : 'scalar';
  try {
    module = await loadModule(variant);
  } catch (error) {
    if (!simd) throw error;
    // Older overlay browsers may reject SIMD128 at WebAssembly instantiation.
    variant = 'scalar';
    module = await loadModule(variant);
  }
  return bindModule(module, bytes, variant);
}

// W5's single-model subset. A host may inject an Emscripten module or an
// async ABI returning either out11 or the named public/companion fields.
export async function createV5Runtime(options = {}) {
  const abi = options.abi;
  const backend = abi?.infer || abi?.prepareChart ? abi : await createV5Engine(options);
  let disposed = false;
  const charts = new Set();
  async function prepareChart(input) {
    if (disposed) throw new Error('V5 引擎已关闭');
    const bytes = asBytes(input);
    const bound = await backend.prepareChart?.(bytes);
    if (disposed) {
      bound?.dispose?.();
      throw new Error('V5 引擎已关闭');
    }
    const chart = {
      async infer(rate = 1, { detail = false } = {}) {
        if (!charts.has(chart)) throw new Error('谱面已释放');
        validateRate(rate);
        const config = { model: 's17', detail };
        const output = bound ? await bound.infer(rate, config) : await backend.infer(bytes, rate, config);
        return validateResult(output);
      },
      dispose() {
        if (charts.delete(chart)) bound?.dispose?.();
      },
    };
    charts.add(chart);
    return chart;
  }
  return {
    prepareChart,
    async infer(input, rate, options) {
      const chart = await prepareChart(input);
      try { return await chart.infer(rate, options); }
      finally { chart.dispose(); }
    },
    shrink() { if (!disposed) backend.shrink?.(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const chart of charts) chart.dispose();
      if (backend.dispose) backend.dispose();
      else backend.destroy?.();
    },
  };
}
