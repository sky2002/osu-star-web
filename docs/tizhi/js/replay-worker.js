import "./scores-db.js";
import "./lzma.js";
import "./osr-parser.js?v=2";
import "./mechanics-engine.js?v=2";

const api=globalThis.TZ;
self.onmessage=({data:{chart,inputs}})=>{
  if (typeof api?.decodeReplayFrames!=="function" || typeof api?.analyseReplay!=="function")
    return self.postMessage({error:"worker-replay-mismatch"});
  const {notes}=chart;
  chart.notes=Array.from({length:notes.length/4},(_,i)=>({
    time:notes[4*i],end:notes[4*i+1],lane:notes[4*i+2],hold:Boolean(notes[4*i+3])
  }));
  const result=inputs.map(({payload,...replay})=>{
    try {
      replay.frames=api.decodeReplayFrames(payload);
      return api.analyseReplay(replay,chart);
    } catch (error) {
      return {error:error.message};
    }
  });
  self.postMessage({result});
};
