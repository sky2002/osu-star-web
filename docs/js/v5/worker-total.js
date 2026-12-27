import { createV5Runtime } from './wasm-loader.js';

// One in-flight point, one private engine and at most one W5 handle. There
// is no catalog, detail, dual model or player data in this worker.
let runtime, prepared, current;
self.onmessage = async ({ data: { runtimeOptions, md5, bytes, rate } }) => {
  try {
    runtime ??= await createV5Runtime(runtimeOptions);
    if (md5 !== current) {
      prepared?.dispose();
      current = null;
      prepared = await runtime.prepareChart(bytes);
      current = md5;
    }
    self.postMessage({ rating: await prepared.infer(rate) });
  } catch (error) {
    self.postMessage({ error: error.message, code: error.code });
  }
};
