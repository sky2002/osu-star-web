// The caller explicitly requests just the v4 display card. Any omitted legacy switch retains its public default.
export function canDeferLegacy(options) {
  return !!options.withV4 && options.withSub === false && options.withItems === false && options.withSegments === false &&
    !options.withV3 && !options.withCnn;
}

export function legacyRequest(have) {
  // Same legacy fields as the original default v4 card. Engine.scoreBytes enables whole-chart ScoreV2 by default.
  return have?.legacyPending ? { type: 'score', withSegments: false, withItems: false, withSub: false, withV4: false } : null;
}

// A follow-up enriches an already usable v4 card. Only successful follow-ups may replace its cache entry.
export function receiveScoreResult(job, result, merge, queue) {
  if (job.kind === 'legacy' && result?.ok !== true) {
    job.reject(new Error(result?.message || '未收到面段位与旧版读数'));
    return;
  }
  merge(job, result);
  queue.unshift(job);
}

// One promise per card/setting. Clearing an obsolete request cannot clear a newer request after cancellation.
export function requestOnce(it, key, start) {
  if (it.legacyTask?.key === key) return it.legacyTask.promise;
  const task = { key };
  it.legacyTask = task;
  task.promise = Promise.resolve().then(() => it.legacyTask === task ? start() : Promise.reject(new DOMException('已取消计算', 'AbortError')))
    .finally(() => { if (it.legacyTask === task) it.legacyTask = null; });
  return task.promise;
}
