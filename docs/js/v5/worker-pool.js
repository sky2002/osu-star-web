// Runs inside the resident worker. Queue only one point per producer lane,
// so concurrent curves and packs share this FIFO and the same memory limit.
export function createTotalPool({ limit, runtimeOptions, helperFactory, helperIdleMs = 15000 }) {
  const slots = new Set(), waiting = [];
  let retryAt = 0;

  function retire(slot) {
    clearTimeout(slot.timer);
    slots.delete(slot);
    slot.worker.onmessage = slot.worker.onerror = slot.worker.onmessageerror = null;
    slot.worker.terminate();
  }

  function dispatch() {
    while (waiting.length) {
      const task = waiting[0];
      if (performance.now() < retryAt) {
        waiting.shift();
        task.finish(null);
        continue;
      }
      let slot = Array.from(slots).find(s => !s.task);
      if (!slot && slots.size >= limit) return;
      waiting.shift();
      try {
        if (!slot) {
          const worker = helperFactory();
          slot = { worker };
          slots.add(slot);
        }
        clearTimeout(slot.timer);
        task.slot = slot;
        slot.task = task;
        const { worker } = slot;
        const fail = event => {
          event?.preventDefault?.();
          if (slot.task !== task) return;
          // Asset failure, CSP, startup failure or lost worker. The
          // resident runtime already has the verified assets. Retry there.
          retryAt = performance.now() + 30000;
          task.finish(null, true);
          dispatch();
        };
        worker.onerror = worker.onmessageerror = fail;
        worker.onmessage = ({ data }) => {
          if (slot.task !== task) return;
          if (data?.rating) task.finish(data.rating);
          else if (data?.error && data.code !== 'V5_ASSET') {
            // W3 admission and rate-specific errors belong to a single point.
            // Neither retry them on the main worker nor penalize other charts.
            slot.md5 = null;
            task.finish(null, false, new Error(data.error));
          } else return fail();
          dispatch();
        };
        const { md5 } = task.record.chart;
        const message = { md5, rate: task.rate };
        if (!slot.started) message.runtimeOptions = { ...runtimeOptions, cacheOnly: true };
        if (slot.md5 !== md5) message.bytes = task.record.bytes;
        slot.md5 = md5;
        worker.postMessage(message); // Never detach the resident registration.
        slot.started = true;
      } catch {
        retryAt = performance.now() + 30000;
        task.finish(null, true);
      }
    }
  }

  return (record, rate, signal) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const task = { record, rate, finish(rating, destroy = false, error) {
      signal.removeEventListener('abort', abort);
      const { slot } = task;
      if (slot) {
        slot.task = null;
        if (destroy) retire(slot);
        else {
          slot.worker.onmessage = slot.worker.onerror = slot.worker.onmessageerror = null;
          slot.timer = setTimeout(() => retire(slot), helperIdleMs);
        }
      }
      if (error) reject(error);
      else resolve(rating);
    } };
    function abort() {
      // A cancel message cannot interrupt synchronous WASM. Drop this private
      // heap immediately, leaving other scopes and the main instance intact.
      if (!task.slot) waiting.splice(waiting.indexOf(task), 1);
      task.finish(null, true);
      queueMicrotask(dispatch);
    }
    signal.addEventListener('abort', abort, { once: true });
    waiting.push(task);
    dispatch();
  });
}
