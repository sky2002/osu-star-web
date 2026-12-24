import "./scores-db.js";
import "./lzma.js";
import "./osr-parser.js";
import "./mechanics-engine.js";

const api=globalThis.TZ;
self.onmessage=({data:{chart,inputs}})=>{
  const {notes}=chart;
  chart.notes=Array.from({length:notes.length/3},(_,i)=>({
    time:notes[3*i],end:notes[3*i+1],lane:notes[3*i+2]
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
