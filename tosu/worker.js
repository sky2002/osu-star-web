import { prepareBeatmap } from './beatmap.js';
import { createV5Runtime, validateRate, validateResult } from './v5-adapter.js';

// One resident module per Worker. Synchronous WASM can only be preempted by
// terminating this Worker, so hashing and parsing also stay off the UI thread.
export function createWorkerHandler({
  createEngine = createV5Runtime,
  inspect,
  post = message => self.postMessage(message),
} = {}) {
  let ready;
  return async ({ id, bytes, rate, checksum, detail = false }) => {
    try {
      validateRate(rate);
      const chart = inspect ? { objectCount: inspect(bytes, checksum), bytes } : prepareBeatmap(bytes, checksum);
      ready ??= Promise.resolve(createEngine()).catch(error => {
        ready = null;
        throw error;
      });
      const engine = await ready;
      let result;
      try {
        result = validateResult(await engine.infer(chart.bytes, rate, { detail }));
        if (detail && !result.detail) throw new Error('V5 引擎未返回局部曲线');
      } finally {
        engine.shrink?.();
      }
      post({ id, result, objectCount: chart.objectCount });
    } catch (error) {
      post({ id, error: error?.message || String(error), code: error?.code || 'engine' });
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  const handle = createWorkerHandler();
  self.onmessage = ({ data }) => handle(data);
}
