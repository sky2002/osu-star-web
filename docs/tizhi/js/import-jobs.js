// Keep at most one request outstanding per worker. Start workers lazily so
// importing cached charts doesn't load another model or open a GPU device.
export async function runJobs(jobs,limit,url,handle) {
  let cursor=0, failed=false;
  async function lane() {
    let worker;
    function request(message,transfer=[]) {
      return new Promise((resolve,reject)=>{
        worker ||= new Worker(url,{type:"module"});
        worker.onmessage=({data})=>data.error ? reject(Error(data.error)) : resolve(data.result);
        worker.onmessageerror=worker.onerror=event=>{
          event.preventDefault();
          worker.terminate();
          worker=null;
          reject(Error(event.message || "后台线程无法读取数据。"));
        };
        worker.postMessage(message,transfer);
      });
    }
    try {
      while (!failed && cursor<jobs.length) {
        const job=jobs[cursor++];
        await handle(job,request);
      }
    } catch (error) {
      failed=true;
      throw error;
    } finally {
      worker?.terminate();
    }
  }
  const results=await Promise.allSettled(Array.from({length:Math.min(limit,jobs.length)},lane));
  const failure=results.find(r=>r.status==="rejected");
  if (failure) throw failure.reason;
}

// Leave capacity for browser UI and the rating workers, including on laptops.
export function parallelism(cores=globalThis.navigator?.hardwareConcurrency || 2) {
  const lowMemory=globalThis.navigator?.deviceMemory<=4;
  return {
    replays:Math.max(1,Math.min(lowMemory ? 2 : 8,Math.floor(cores/2))),
    ratings:Math.max(1,Math.min(lowMemory ? 1 : 4,Math.floor(cores/4))),
  };
}

function packMap(map) {
  const notes=new Float64Array(3*map.notes.length);
  for (let i=0;i<map.notes.length;i++) {
    const note=map.notes[i];
    notes[i*3]=note.time;
    notes[i*3+1]=note.end;
    notes[i*3+2]=note.lane;
  }
  return {notes,od:map.od,keys:map.keys,mode:map.mode};
}

// Pair scores in their original order, sharing map geometry within each batch.
// Only the compressed frame stream and mods are needed by the judgement engine.
export async function analyseBatch(state,progress) {
  const api=globalThis.TZ;
  const replays=new Map([...state.replays.values()].map(r=>[api.scoreKey(r),r]));
  const groups=new Map(), jobs=[], tasks=[];
  for (const [key,score] of state.scores) {
    if (score.commonCounts && score.source==="lazer") continue;
    const replay=replays.get(key), map=state.maps.get(score.md5);
    if (!replay || !map || map.is_sv || map.is_sb) continue;
    const task={replay,score,result:api.cachedAnalysis(replay,map)};
    tasks.push(task);
    if (task.result) continue;
    let batch=groups.get(map);
    const payload=api.replayPayload(replay);
    if (!batch || batch.items.length>=8 || batch.size+(payload?.length||0)>4*1024*1024) {
      batch={map,items:[],size:0};
      groups.set(map,batch);
      jobs.push(batch);
    }
    task.payload=payload;
    batch.items.push(task);
    batch.size+=payload?.length||0;
  }
  const total=jobs.reduce((n,job)=>n+job.items.length,0);
  let done=0, workers=typeof Worker!=="undefined" && total>=4;
  let checkpoint=performance.now();
  const url=new URL("./replay-worker.js",import.meta.url);
  await runJobs(jobs,workers ? parallelism().replays : 1,url,async({map,items},request)=>{
    let results;
    if (workers && items.every(t=>t.payload)) {
      const chart=packMap(map);
      const inputs=items.map(({replay,payload})=>({
        source:replay.source,mods:replay.mods,scoreInfo:{mods:replay.scoreInfo?.mods},payload
      }));
      try {
        results=await request({chart,inputs},[chart.notes.buffer]);
      } catch {
        // Keep lazy payloads on the main thread for retries and exact tie breaks.
        workers=false;
      }
    }
    for (const [i,task] of items.entries()) {
      if (results) {
        const result=results[i];
        if (result.error) task.error=result.error;
        else task.result=api.storeAnalysis(task.replay,map,result);
      } else {
        try {task.result=api.analyseReplay(task.replay,map);}
        catch (error) {task.error=error.message;}
        if (performance.now()-checkpoint>=24) {
          progress(done,total);
          await new Promise(resolve=>setTimeout(resolve,0));
          checkpoint=performance.now();
        }
      }
      done++;
    }
    progress(done,total);
  });
  const warnings=[];
  for (const {score,result,error} of tasks) {
    if (error) {warnings.push(error);continue;}
    if (score.source==="lazer") {
      const [ngeki,n300,nkatu,n100,n50,nmiss]=result.counts;
      score.commonCounts={n300,n100,n50,ngeki,nkatu,nmiss};
    }
  }
  return warnings;
}
