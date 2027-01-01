import { loadLookup } from './lookup.js';
import { LocalDbError, accountSummary, applyRatings, fitAccount, matchScores, parseLocalDb,
  scanTargets, selectedAccounts } from './local-db.js';
import { createRatingCache } from './unranked-cache.js';
import { runBatch } from './unranked-batch.js';

// Open the file and catalogue together. Only a list of account sizes and the
// selected anonymous fit cross the Worker boundary, never any score rows.
export function createDbHandler({ post = data => self.postMessage(data), open = parseLocalDb,
  catalogue = loadLookup, cache = createRatingCache(), createWorker } = {}) {
  let matched, lookup, batch, generation = 0;
  // Keep all chosen accounts for later scans, even those with only cold
  // charts. A successful fit releases every other account's score rows.
  function selection(names) {
    const accounts = selectedAccounts(matched, names);
    const groups = new Map(), pending = new Map();
    for (const { name } of accounts) {
      const key = name.trim().toLowerCase();
      groups.set(key, matched.groups.get(key));
      pending.set(key, matched.pending.get(key));
    }
    return { ...matched, accounts, groups, pending };
  }
  return async ({ type, file, name, names = name, source, all, threads }) => {
    if (type === 'stop') return batch?.abort();
    const current = type === 'open' ? ++generation : generation;
    try {
      if (type === 'open') {
        batch?.abort();
        batch = null;
        matched = null;
        const [parsed, table] = await Promise.all([open(file), catalogue()]);
        if (current !== generation) return;
        const next = matchScores(parsed, table);
        const keys = new Set();
        for (const rows of next.pending.values()) for (const row of rows) keys.add(row.key);
        let cacheFailed = false;
        if (keys.size) {
          try { applyRatings(next, await cache.getMany(keys)); }
          catch { cacheFailed = true; }
        }
        if (current !== generation) return;
        lookup = table;
        matched = next;
        const { accounts, kind, total, warnings, integrity, stopOffset, completeCount } = matched;
        if (!accounts.length) throw new LocalDbError('没找到能用的 4K 成绩，确认一下成绩库是否完整，以及谱面是不是原生 4K、没开改判或自动 Mod。');
        post({ type: 'accounts', accounts, kind, total, integrity, stopOffset, completeCount, cacheFailed,
          ...(warnings?.length ? { warnings } : {}) });
      } else if (batch) return;
      else if (type === 'fit' && matched) {
        const chosen = selection(names);
        const fit = fitAccount(chosen, names);
        matched = chosen;
        post({ type: 'fit', ...fit });
      } else if (type === 'scan' && matched && source) {
        const chosen = selection(names);
        batch = new AbortController();
        const { ratings, stats } = await runBatch({
          source, all: all === true, threads, cache, lookup, createWorker, signal: batch.signal,
          kind: chosen.kind, targets: scanTargets(chosen, names), excluded: chosen.excluded,
          progress(stats) { if (current === generation) post({ type: 'progress', stats }); },
        });
        if (current !== generation) return;
        batch = null;
        applyRatings(chosen, ratings);
        const item = accountSummary(chosen.accounts);
        const fit = item.count ? fitAccount(chosen, names) : null;
        if (fit) matched = chosen;
        post({ type: 'done', name: item.name, item, stats, fit });
      } else throw new LocalDbError('请先选择本地成绩库。');
    } catch (error) {
      if (current !== generation) return;
      batch = null;
      const details = type === 'open' ? { integrity: error?.integrity === 'partial' ? 'partial' : 'failed',
        stopOffset: Number.isSafeInteger(error?.stopOffset) ? error.stopOffset : null,
        damagedCount: Number.isSafeInteger(error?.damagedCount) ? error.damagedCount : 0,
        completeCount: Number.isSafeInteger(error?.completeCount) ? error.completeCount : 0 } : {};
      post({ type: 'error', ...details, message: error instanceof LocalDbError ? error.message :
        '读取成绩库或估算水平时出错了，请检查文件有没有损坏，以及插件目录是否完整。' });
    }
  };
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  const handle = createDbHandler();
  self.onmessage = ({ data }) => handle(data);
  // predictor.js awaits the parameter file during module evaluation. Do not
  // send a File until the worker's message listener is installed.
  self.postMessage({ type: 'ready' });
}
