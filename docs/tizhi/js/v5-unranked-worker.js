import {scanDirectory} from './v5-unranked-scan.js';

// One short-lived scanner per user grant. Wait for the page to consume each
// batch (including IndexedDB lookups) before walking farther into the tree.
const files = [];
let resume, pending = Promise.resolve();
function send(message) {
  pending = pending.then(() => new Promise(resolve => {
    resume = resolve;
    self.postMessage(message);
  }));
  return pending;
}
self.onmessage = async ({data}) => {
  if (data.part) return files.push(...data.part);
  if (data.next) return resume();
  try {
    await scanDirectory(data.source ?? files, {
      targets:data.targets,
      checkpoint:() => pending,
      onProgress:progress => send({progress}),
      onBatch:batch => send({batch}),
    });
    await pending;
    self.postMessage({done:true});
  } catch (error) {
    self.postMessage({error:error.message, name:error.name});
  }
};
