export class CancelledError extends Error {
  constructor() {
    super('计算已取消。');
    this.name = 'CancelledError';
  }
}

export function checkCancelled(isCancelled) {
  if (isCancelled?.()) throw new CancelledError();
}

// A worker can receive cancel messages only after yielding to a real task.
// Drain previously queued cancellations before beginning a new chart. Further
// checkpoints use message-based time slices to avoid nested timer clamping.
const schedules = new WeakMap();
const sliceMs = 48;

async function yieldToMessages() {
  if (typeof globalThis.scheduler?.postTask === 'function') {
    // A low-priority task lets a pending cancellation message run before the next slice.
    await globalThis.scheduler.postTask(() => {}, { priority: 'background' });
  } else if (typeof MessageChannel === 'function') {
    await new Promise(resolve => {
      const {port1, port2} = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        port2.close();
        resolve();
      };
      port2.postMessage(null);
    });
  } else {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

export async function checkpoint(isCancelled) {
  if (!isCancelled) return;
  checkCancelled(isCancelled);
  let state = schedules.get(isCancelled);
  const first = !state;
  if (first) {
    state = { due: 0, waiting: null };
    schedules.set(isCancelled, state);
  }
  if (!state.waiting) {
    if (!first && performance.now() < state.due) return;
    // The original first checkpoint shares the timer queue with an already
    // scheduled cancellation. Overlapping checks share this same handoff.
    const pause = first ? new Promise(resolve => setTimeout(resolve, 0)) : yieldToMessages();
    state.waiting = pause.finally(() => {
      state.due = performance.now() + sliceMs;
      state.waiting = null;
    });
  }
  await state.waiting;
  checkCancelled(isCancelled);
}

// A cancelled chart can leave a shared resource download running for the next chart.
export function untilCancelled(promise, isCancelled) {
  const signal = isCancelled?.signal;
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new CancelledError());
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
