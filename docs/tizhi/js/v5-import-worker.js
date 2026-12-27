// Short-lived Worker for file I/O and large fits. The chart Worker keeps
// its model and resident maps available for interactive requests.
self.onmessage = async ({data}) => {
  try {
    let result;
    if (data.job === 'read') {
      const {readHistory} = await import('./v5-import-reader.js');
      result = await readHistory(data.files, progress => self.postMessage({progress}), data.options);
    } else if (data.job === 'fit') {
      const {fitProfile} = await import('../../js/v5/personal-predictor.js');
      result = fitProfile(data.rows, data.params, {history: true});
    } else throw Error('未知的导入任务。');
    self.postMessage({result});
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
