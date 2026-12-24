// Keep at most one request outstanding per worker. Start workers lazily so
// importing cached charts doesn't load another model or open a GPU device.
export async function runJobs(jobs,limit,url,handle,extraSlots=null,
                              {timeoutMs=30000,closeMessage=null,closeTimeoutMs=500,validResult=null}={}) {
  let cursor=0, failure=null, failures=0, disabled=false;
  const lanes=[];
  function start(count,isExtra=false) {
    for (let i=0;i<count && cursor<jobs.length && !failure;i++) lanes.push(lane(isExtra));
  }
  async function lane(isExtra) {
    let worker;
    const meta={isExtra,get enabled(){return !disabled;}};
    function exchange(message,transfer,timeout) {
      const current=worker;
      return new Promise((resolve,reject)=>{
        let settled=false;
        const timer=setTimeout(()=>finish(Error("后台线程响应超时。")),timeout);
        function finish(error,result) {
          if (settled) return;
          settled=true;
          clearTimeout(timer);
          current.onmessage=current.onmessageerror=current.onerror=null;
          if (error) reject(error);
          else resolve(result);
        }
        current.onmessage=({data})=>{
          if (data?.error) finish(Error(data.error));
          else if (message===closeMessage ? data?.closed : data?.result!=null) finish(null,data.result);
          else finish(Error("后台线程返回了无效数据。"));
        };
        current.onmessageerror=current.onerror=event=>{
          event.preventDefault?.();
          finish(Error(event.message || "后台线程无法读取数据。"));
        };
        try {worker.postMessage(message,transfer);}
        catch (error) {finish(error);}
      });
    }
    async function request(message,transfer=[]) {
      try {
        worker ||= new Worker(url,{type:"module"});
        const result=await exchange(message,transfer,timeoutMs);
        if (validResult && !validResult(result,message)) throw Error("后台线程未能完成计算。");
        failures=0;
        return result;
      } catch (error) {
        // A blocked constructor affects the whole pool. Other faults retire
        // just this worker unless three requests in a row have failed.
        if (!worker || ++failures>=3) disabled=true;
        worker?.terminate();
        worker=null;
        throw error;
      }
    }
    try {
      while (!failure && cursor<jobs.length) {
        const job=jobs[cursor++];
        await handle(job,request,meta);
        // Rebalance between jobs. Don't interrupt a running calculation or
        // start extra workers for the final handful of items.
        if (extraSlots && !failure && !disabled) {
          const extra=extraSlots();
          if (extra>0) {
            extraSlots=null;
            start(Math.min(extra,Math.floor((jobs.length-cursor)/2)),true);
          }
        }
      }
    } catch (error) {
      failure ??= {error};
    } finally {
      if (worker && closeMessage) {
        try {await exchange(closeMessage,[],closeTimeoutMs);} catch {}
      }
      worker?.terminate();
    }
  }
  start(limit);
  // The live array also includes lanes appended during the handoff.
  for (const pending of lanes) await pending;
  if (failure) throw failure.error;
}

// Leave capacity for browser UI and the rating workers, including on laptops.
export function parallelism(cores=globalThis.navigator?.hardwareConcurrency || 2,
                            memory=globalThis.navigator?.deviceMemory) {
  const low=memory!=null && memory<=4;
  const replays=Math.max(1,Math.min(low ? 2 : memory==null ? 4 : 8,Math.floor(cores/2)));
  const gpuRatings=memory>=8 && cores>=8 ? 2 : 1;
  const cpuRatings=!low && cores>=8 ? 2 : 1;
  // Each rating worker owns a model. Unknown memory never earns extra GPU devices.
  const maxModels=low ? (memory<=2 ? 1 : 2) : 4;
  const total=Math.min(replays+cpuRatings,Math.max(1,cores-1));
  return {replays,gpuRatings,cpuRatings,soloReplays:total,soloRatings:Math.min(total,maxModels)};
}

// Each import owns its budget. Only release slots after the other pool has
// drained and terminated its workers, including empty and all-cached queues.
export function runImportQueues(analyse,rate,limits=parallelism()) {
  let replayDone=false, ratingDone=false;
  return Promise.allSettled([
    analyse(()=>ratingDone ? limits.soloReplays-limits.replays : 0).finally(()=>{replayDone=true;}),
    rate((initial=limits.cpuRatings)=>replayDone ? limits.soloRatings-initial : 0).finally(()=>{ratingDone=true;}),
  ]);
}

function packMap(map) {
  const notes=new Float64Array(4*map.notes.length);
  for (let i=0;i<map.notes.length;i++) {
    const note=map.notes[i];
    notes[i*4]=note.time;
    notes[i*4+1]=note.end;
    notes[i*4+2]=note.lane;
    notes[i*4+3]=note.hold ? 1 : 0;
  }
  return {notes,od:map.od,keys:map.keys,mode:map.mode};
}

function validHistogram(bins) {
  return (Array.isArray(bins) || ArrayBuffer.isView(bins)) && bins.length===1200;
}

function validReplayBatch(results,{inputs}) {
  return Array.isArray(results) && results.length===inputs.length && inputs.every((_,i)=>{
    const item=results[i];
    if (!item) return false;
    if (typeof item.error==="string") return true;
    const {counts,stats}=item, timing=stats?.timing;
    if (!Array.isArray(counts) || counts.length!==6) return false;
    for (const n of counts) if (!Number.isSafeInteger(n) || n<0) return false;
    return stats && typeof stats==="object" && stats.cells instanceof Map &&
      validHistogram(timing?.press) && validHistogram(timing.tail) &&
      Number.isFinite(timing.same) && Number.isFinite(timing.sync);
  });
}

// Pair scores in their original order, sharing map geometry within each batch.
// Only the compressed frame stream and mods are needed by the judgement engine.
export async function analyseBatch(state,progress,extraSlots=null) {
  const api=globalThis.TZ;
  const replays=new Map([...state.replays.values()].map(r=>[api.scoreKey(r),r]));
  const groups=new Map(), jobs=[], tasks=[];
  for (const [key,score] of state.scores) {
    if (score.commonCounts && score.source==="lazer") continue;
    const replay=replays.get(key), map=state.maps.get(score.md5);
    if (!replay || !map || map.is_sv || map.is_sb) continue;
    const task={replay,score,result:api.cachedAnalysis?.(replay,map)};
    tasks.push(task);
    if (task.result) continue;
    let batch=groups.get(map);
    const payload=api.replayPayload?.(replay);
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
  const workers=typeof Worker!=="undefined" && typeof api.storeAnalysis==="function" && total>=4;
  let done=0;
  let checkpoint=performance.now();
  const url=new URL("./replay-worker.js?v=2",import.meta.url);
  await runJobs(jobs,workers ? parallelism().replays : 1,url,async({map,items},request,meta)=>{
    let results;
    if (workers && meta.enabled && items.every(t=>t.payload)) {
      const chart=packMap(map);
      const inputs=items.map(({replay,payload})=>({
        source:replay.source,mods:replay.mods,scoreInfo:{mods:replay.scoreInfo?.mods},payload:payload.slice()
      }));
      try {
        results=await request({chart,inputs},[chart.notes.buffer,...inputs.map(input=>input.payload.buffer)]);
      } catch {
        // Keep lazy payloads on the main thread for retries and exact tie breaks.
      }
    }
    for (const [i,task] of items.entries()) {
      if (results) {
        const result=results[i];
        if (typeof result.error==="string") task.error=result.error || "回放分析失败。";
        else task.result=api.storeAnalysis(task.replay,map,result);
      } else {
        try {task.result=api.analyseReplay(task.replay,map);}
        catch (error) {task.error=error.message;}
      }
      done++;
      const pause=!results && performance.now()-checkpoint>=24;
      if (pause || i===items.length-1) progress(done,total);
      if (pause) {
        await new Promise(resolve=>setTimeout(resolve,0));
        checkpoint=performance.now();
      }
    }
  },()=>workers && extraSlots ? extraSlots() : 0,{validResult:validReplayBatch});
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
