// Short-lived Worker for file I/O and large fits. The chart Worker keeps
// its model and resident maps available for interactive requests.
self.onmessage = async ({data}) => {
  try {
    let result;
    if (data.job === 'read') {
      const {readHistory} = await import('./v5-import-reader.js?v=20270101b');
      result = await readHistory(data.files, progress => self.postMessage({progress}), data.options);
    } else if (data.job === 'fit') {
      const {fitProfile} = await import('../../js/v5/personal-predictor.js');
      result = fitProfile(data.rows, data.params, {history: true});
    } else throw Error('未知的导入任务。');
    self.postMessage({result});
  } catch (error) {
    const message = error.message || '本地导入失败，请重新选择文件。';
    self.postMessage(data.job === 'read'
      ? {error:message, integrity:'failed', stopOffset:error.stopOffset ?? null,
        hasScoreDb:error.hasScoreDb, damagedCount:error.damagedCount ?? 0,
        warnings:error.warnings ?? [message], completeCount:0}
      : {error:message});
  }
};
