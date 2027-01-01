// This entire module is imported only by the worker's explicit legacy request.
// Keep the old models' stars, six readings and OD overrides out of V5 ratings.
import { fetchCachedBytes } from './wasm-loader.js';

const base = new URL('../../', import.meta.url);
const models = new Map(['v4', 'v3', 'P1h', 'CNN36'].map(name => [name.toLowerCase(), name]));
const labels = {
  jack: '叠', stream: '乱', chordstream: '切', tech: '技巧', ln: '长条', stamina: '耐力',
};

// Pin the deployed weights and WASM binaries. Small text lookup tables can have
// LF or CRLF on a local checkout, so the loader derives their digest on receipt.
const hashes = {
  'model/cnn36.onnx': 'fd90e0be9b0704de91a94029b52acccbe10c942112cc29e2fb7d88c0f22b75eb',
  'model/encoder.onnx': '788117576c950c22a5dbec472357d2d8d76bef524758902957a4666758b72eec',
  'model/reader.json': 'd8c005e157303ffc6293091be958409ad1a8d15173f3cf59459846ee6263daf3',
  'model/tree-cnn36.json': 'cfccaf7bd87bd0383c846f17b97e56464c546df4c88a7abaa571d2014848bdb6',
  'model/tree.json': '0386f2620ce7fd6c8e527413904d00b1db2f44dcfba6ff3456fa708ff0048231',
  'model/v3-0.bin': 'df2d733dbd715570e1b65048df9fe49610a9b8198e13cca19e9c9c9c2ca718cd',
  'model/v3.json': '37dd32439c68b7642e4433231fc3cf8591068be45c18b9625b0534e3d8205272',
  'model/v3a.onnx': '89b9a1e3ac0605b28e9b2459f6de5e601cfe155eed5cdc82b2344cc5f1e10222',
  'model/v3b.onnx': 'b621679ec0dc715be7a5d640f896479aa0285f3dd4eba29da936794118b6a3e7',
  'model/v4-0.bin': 'abc07eb6ed12a9c90b080c1ab3c5eb0cca45228b026b34d7716abe5dcc8366d0',
  'model/v4-stage-a.bin': '55a051c6b5f285d8736895dac446a7a68f5b1e088afd0a6e6fc7329f100817ac',
  'model/v4-stage-a.wasm': '2f82d4b541a761e7b7505d4e5d82dc4bc130808a796e489176dcafbf16f202b5',
  'model/v4-stage-b.wasm': '81741876c812363355cd2de5cf51fca04274122b80d2bd7f791cbaf818361d52',
  'model/v4-stage-c.bin': 'c2773ff56c65e1474971311a4646f843acdb549965fa1f2051fe7ddb4712a271',
  'model/v4-stage-c.wasm': 'fb17c8e2ff17487eab39090cd09e72d4b58f2eecb90000d744af6e340e574242',
  'model/v4.json': '443309a6bb3266cfe84c8dc546d216c7a5fc45927d45c22d803c31cfbe8f3db3',
  'vendor/ort/ort-wasm-simd-threaded.wasm': '3398c10d07d229bd91b364548e130e0e51a8e5704b88c7c083ebbeb78842dee2',
};

function loadBytes(file) {
  return fetchCachedBytes(new URL(file, base), { version: 'legacy-1', sha256: hashes[file] });
}

let engine;
function getEngine() {
  // createEngine is inert until one of the model-specific methods is called.
  // In particular, native v4 needs neither ORT nor the P1h feature tables.
  return engine ??= import('../engine.js').then(({createEngine}) => createEngine({
    loadBytes,
    loadJson: async file => JSON.parse(new TextDecoder().decode(await loadBytes(file))),
    loadRuntime: () => loadBytes('vendor/ort/ort-wasm-simd-threaded.wasm'),
    async getOrt() {
      const ort = await import('../../vendor/ort/ort.wasm.min.mjs');
      ort.env.wasm.wasmPaths = new URL('vendor/ort/', base).href;
      return ort;
    },
  })).catch(error => { engine = null; throw error; });
}

async function run(engine, bytes, model, options) {
  if (model === 'v4') return engine.v4Only(bytes, options);
  if (model === 'v3') return engine.v3Only(bytes, options);
  // CNN36's stacked tree requires the P1h encoder reading on the same chart.
  const r = await engine.scoreBytes(bytes, {
    ...options, withSub: false, withV2: false, withItems: false,
    withSegments: false, withCnn: model === 'CNN36',
  });
  return model === 'CNN36' && r.ok ? r.cnn : r;
}

/** Returns only the small, displayable comparison. od=null means file OD. */
export async function inferLegacy(bytes, rate = 1, { model = 'v4', od = null, isCancelled } = {}) {
  const abort = () => new DOMException('模型对比已取消。', 'AbortError');
  if (isCancelled?.()) throw abort();
  if (model === 'v5-spark') {
    const {inferSpark} = await import('./spark.js?v=20270101b');
    if (isCancelled?.()) throw abort();
    const {star_pub} = await inferSpark(bytes, rate, {odOverride:od, detail:false});
    if (isCancelled?.()) throw abort();
    return {model, rate, od, star:star_pub, items:[], warnings:[]};
  }
  model = models.get(String(model).toLowerCase());
  if (!model) throw new RangeError('请选择 V5 Spark、v4、v3、P1h 或 CNN36。');
  const { RATE_MIN, RATE_MAX } = await import('../reader.js');
  if (!Number.isFinite(rate) || rate < RATE_MIN || rate > RATE_MAX) {
    throw new RangeError('旧模型支持 0.50–2.00×，请调整倍速后再对比。');
  }
  if (od !== null && (!Number.isFinite(od) || od < 0 || od > 10)) {
    throw new RangeError('自定义 OD 须在 0–10 之间。');
  }
  if (model === 'CNN36' && (od !== null || !(await import('../new-star.js')).CNN_RATES.includes(rate))) {
    throw new RangeError('CNN36 仅支持谱面原 OD 下的 1.00× 或 1.50×。');
  }
  let result;
  try {
    if (isCancelled?.()) throw abort();
    const engine = await getEngine();
    if (isCancelled?.()) throw abort();
    result = await run(engine, bytes, model, { rate, odOverride: od, isCancelled });
  } catch (error) {
    if (error.name === 'CancelledError' || isCancelled?.()) throw abort();
    throw error;
  }
  if (isCancelled?.()) throw abort();
  if (!result?.ok || !Number.isFinite(result.star)) {
    throw new Error(result?.text || result?.message || model + ' 未返回有效星数。');
  }
  const warnings = [...(result.outOfRangeReasons ?? result.flags?.outOfRangeReasons ?? [])];
  if (result.untested || (model === 'P1h' && (od !== null || ![1, 1.5].includes(rate)))) {
    warnings.push('该设置下的旧模型星数未经验证，仅供参考。');
  }
  let items = [];
  if (model === 'v4') {
    if (result.items && result.stamina) {
      items = [...result.items, result.stamina].map(({ id, star, share, display }) => ({
        id, label: labels[id], star: display ? star : null, share, display,
      }));
      if (result.itemsUntested) warnings.push('六维分项仅在原速、谱面原 OD 下验证过。');
    } else warnings.push('变速谱暂无 v4 六维分项。');
  }
  return { model, rate, od, star: result.star, items, warnings };
}
