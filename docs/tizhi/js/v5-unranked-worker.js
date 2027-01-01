import {scanDirectory} from './v5-unranked-scan.js?v=20270101b';

// One short-lived scanner per user grant. Wait for the page to consume each
// batch (including IndexedDB lookups) before walking farther into the tree.
let resume, pending = Promise.resolve();
function send(message) {
  pending = pending.then(() => new Promise(resolve => {
    resume = resolve;
    self.postMessage(message);
  }));
  return pending;
}
async function* parts() {
  for (;;) {
    const {part} = await send({pull:true});
    if (!part) return;
    yield part;
  }
}
self.onmessage = async ({data}) => {
  if (data.next) return resume(data);
  try {
    await scanDirectory(data.source ?? parts(), {
      targets:data.targets, forModel:true,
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
