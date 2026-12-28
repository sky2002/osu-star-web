import { loadLookup } from './lookup.js';
import { LocalDbError, applyRatings, fitAccount, matchScores, parseLocalDb, scanTargets } from './local-db.js';
import { createRatingCache } from './unranked-cache.js';
import { runBatch } from './unranked-batch.js';

// Open the file and catalogue together. Only a list of account sizes and the
// selected anonymous fit cross the Worker boundary, never any score rows.
export function createDbHandler({ post = data => self.postMessage(data), open = parseLocalDb,
  catalogue = loadLookup, cache = createRatingCache(), createWorker } = {}) {
  let matched, lookup, batch, generation = 0;
  function fitSelected(name) {
    const fit = fitAccount(matched, name);
    // Applying a profile ends player selection. Release other accounts'
    // records before keeping the selected import available for a retry.
    const key = fit.name.trim().toLowerCase();
    for (const id of matched.groups.keys()) if (id !== key) {
      matched.groups.delete(id);
      matched.pending.delete(id);
    }
    matched.accounts = matched.accounts.filter(a => a.name === fit.name);
    return fit;
  }
  return async ({ type, file, name, source, all, threads }) => {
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
        const { accounts, kind, total, warnings } = matched;
        if (!accounts.length) throw new LocalDbError('未匹配到有效成绩，请确认是原生 4K 谱面、有效模组和完整成绩库。');
        post({ type: 'accounts', accounts, kind, total, cacheFailed, ...(warnings?.length ? { warnings } : {}) });
      } else if (batch) return;
      else if (type === 'fit' && matched) {
        post({ type: 'fit', ...fitSelected(name) });
      } else if (type === 'scan' && matched && source) {
        const item = matched.accounts.find(a => a.name === name);
        if (!item) throw new LocalDbError('请先选择库内玩家。');
        batch = new AbortController();
        const { ratings, stats } = await runBatch({
          source, all: all === true, threads, cache, lookup, createWorker, signal: batch.signal,
          kind: matched.kind, targets: scanTargets(matched, name), excluded: matched.excluded,
          progress(stats) { if (current === generation) post({ type: 'progress', stats }); },
        });
        if (current !== generation) return;
        batch = null;
        applyRatings(matched, ratings);
        const fit = item.count ? fitSelected(name) : null;
        post({ type: 'done', name, item, stats, fit });
      } else throw new LocalDbError('请先选择本地成绩库。');
    } catch (error) {
      if (current !== generation) return;
      batch = null;
      post({ type: 'error', message: error instanceof LocalDbError ? error.message :
        '成绩库解析或拟合失败，请检查本地文件与插件内的离线查表包。' });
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
