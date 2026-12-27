import { loadLookup } from './lookup.js';
import { LocalDbError, fitAccount, matchScores, parseLocalDb } from './local-db.js';

// Open the file and catalogue together. Only a list of account sizes and the
// selected anonymous fit cross the Worker boundary, never any score rows.
export function createDbHandler({ post = data => self.postMessage(data), open = parseLocalDb,
  catalogue = loadLookup } = {}) {
  let matched, generation = 0;
  return async ({ type, file, name }) => {
    const current = type === 'open' ? ++generation : generation;
    try {
      if (type === 'open') {
        matched = null;
        const [parsed, lookup] = await Promise.all([open(file), catalogue()]);
        if (current !== generation) return;
        matched = matchScores(parsed, lookup);
        const { accounts, kind, total } = matched;
        if (!accounts.length) throw new LocalDbError('未匹配到有效成绩，请确认是原生 4K 谱面、有效模组和完整成绩库。');
        post({ type: 'accounts', accounts, kind, total });
      } else if (type === 'fit' && matched) {
        post({ type: 'fit', ...fitAccount(matched, name) });
        matched = null;
      } else throw new LocalDbError('请先选择本地成绩库。');
    } catch (error) {
      if (current !== generation) return;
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
