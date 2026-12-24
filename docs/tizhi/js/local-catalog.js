/* Rate local native 4K charts at their actual replay speeds. */
(() => {
  "use strict";
  const TZ=globalThis.TZ;
  let enginePromise;
  const workerUrl=typeof document!=="undefined" ? new URL("js/rating-worker.js?v=2",document.baseURI) : null;
  async function engine() {
    if (!enginePromise) enginePromise=(async()=>{
      const {createEngine}=await import("../../js/engine.js?v=2");
      const base=new URL("../",document.baseURI);
      async function resource(name,json) {
        const response=await fetch(new URL(name,base));
        if (!response.ok) throw Error("本地评星资源加载失败："+name);
        return json ? response.json() : new Uint8Array(await response.arrayBuffer());
      }
      return createEngine({loadBytes:name=>resource(name,false),loadJson:name=>resource(name,true)});
    })().catch(error=>{enginePromise=null;throw error;});
    return enginePromise;
  }
  function mergeLocalCatalog(data,catalog) {
    if (!data || data.schema_version!==1 || data.model!=="v4" || !Array.isArray(data.charts))
      throw Error("local-catalog.json 格式无效。");
    const byMd5=new Map(catalog.map(chart=>[chart.md5,chart]));
    for (const chart of data.charts) {
      if (!chart || !TZ.binary.md5Pattern.test(chart.md5) || chart.keys!==4 ||
          !Number.isSafeInteger(chart.n_obj) || chart.n_obj<1 || !Number.isSafeInteger(chart.n_ln) ||
          chart.n_ln<0 || chart.n_ln>chart.n_obj || !Array.isArray(chart.axes) || chart.axes.length!==8 ||
          chart.axes.some(x=>!Number.isFinite(x)||x<0||x>1) || !chart.ratings || typeof chart.ratings!=="object")
        throw Error("本地谱面缓存字段无效。");
      for (const [speed,star] of Object.entries(chart.ratings)) {
        if (!Number.isFinite(Number(speed)) || Number(speed)<.5 || Number(speed)>2 || !Number.isFinite(star))
          throw Error("本地谱面缓存星数无效。");
      }
      const previous=byMd5.get(chart.md5);
      byMd5.set(chart.md5,previous ? {...previous,keys:4,ratings:{...previous.ratings,...chart.ratings}} : {...chart,local:true});
    }
    return Array.from(byMd5.values());
  }
  async function localCatalog(maps,scores,catalog,progress=()=>{},evaluate=null,extraSlots=null) {
    const byMd5=new Map(catalog.map(chart=>[chart.md5,chart]));
    for (const [md5,map] of maps) {
      const chart=byMd5.get(md5);
      if (chart && (map.is_sv || map.is_sb)) byMd5.set(md5,{...chart,
        is_sv:Boolean(chart.is_sv || map.is_sv),is_sb:Boolean(chart.is_sb || map.is_sb)});
    }
    const requested=new Map(),warnings=[];
    for (const score of scores) {
      let info;
      try { info=TZ.scoreConditions(score); } catch { continue; }
      if (!info.allowed) continue;
      const map=maps.get(score.md5);
      if (!map || map.is_sv || map.is_sb) continue;
      const chart=byMd5.get(score.md5);
      if (chart?.is_sv || chart?.is_sb) continue;
      const reading=chart && TZ.starAt(chart,info.rate,catalog);
      if (reading && (!chart.local || !reading.estimated)) continue;
      if (!requested.has(score.md5)) requested.set(score.md5,new Set());
      requested.get(score.md5).add(info.rate);
      if (!chart) requested.get(score.md5).add(1);
    }
    let done=0;
    const total=Array.from(requested.values()).reduce((n,rates)=>n+rates.size,0);
    if (!total) return {catalog:Array.from(byMd5.values()),warnings};
    const {runJobs,parallelism}=await import("./import-jobs.js");
    const {smallChart}=await import("../../js/v4-gpu-runtime.js");
    const {cachedRating}=await import("./rating-cache.js");
    const {memberships}=await import("../../js/md-weights.js");
    const jobs=[];
    const useWorkers=workerUrl && typeof Worker!=="undefined";
    let storage, fallback=Promise.resolve();
    try {storage=globalThis.localStorage;} catch {}
    // Reserve entries in input order. Completion order must not determine
    // catalog iteration, recommendations or the order of import warnings.
    for (const [md5,rates] of requested) {
      const map=maps.get(md5);
      let chart=byMd5.get(md5);
      if (!chart) {
        chart={md5:map.md5,id:map.id,set:map.set,title:map.title,difficulty:map.difficulty,keys:4,od:map.od,
          is_sv:map.is_sv,is_sb:map.is_sb,n_obj:map.notes.length,n_ln:0,
          axes:null,axis_ok:true,dominant:null,star:null,dt:null,src:"v4",dt_src:null,
          family:map.set>0?"s"+map.set:md5,familyBucket:null,local:true,ratings:{}};
      } else chart={...chart,keys:4,ratings:{...chart.ratings}};
      byMd5.set(md5,chart);
      for (const rate of rates) {
        if (Number.isFinite(chart.ratings[String(rate)])) continue;
        jobs.push({md5,rate,chart,map});
      }
    }
    let checkpoint=performance.now();
    // If worker creation is blocked, keep the single fallback engine serialized.
    function rateInline(bytes,rate) {
      const next=fallback.then(async()=>(await engine()).v4Only(bytes,{rate,totalOnly:true,backend:"wasm"}));
      fallback=next.catch(()=>{});
      return next;
    }
    const parallel=useWorkers && !evaluate && total>=12;
    const {gpuRatings,cpuRatings,soloRatings}=parallelism();
    const gpu=globalThis.navigator?.gpu;
    const limit=parallel ? (gpu ? gpuRatings : cpuRatings) : 1;
    let gpuSeen=false, cpuOnly=!gpu, probing=false;
    function checkBackend(result,chart) {
      if (result.backend==="webgpu") {
        gpuSeen=true;
        cpuOnly=false;
        return;
      }
      if (gpuSeen || cpuOnly || !result.ok || !parallel || !extraSlots) return;
      // WASM on a small chart alone says nothing about hardware availability.
      if (result.backend==="wasm" && chart.n_obj+chart.n_ln>=smallChart) {
        cpuOnly=true;
      } else if (!probing) {
        probing=true;
        // Don't hold up a lane or overwrite a subsequent hardware result.
        Promise.resolve().then(()=>gpu.requestAdapter({powerPreference:"high-performance"}))
          .catch(()=>null).then(adapter=>{
            const isFallback=Boolean(adapter?.info?.isFallbackAdapter ?? adapter?.isFallbackAdapter);
            if (!gpuSeen && (!adapter || isFallback)) cpuOnly=true;
          });
      }
    }
    progress("正在本地计算谱面星数 0 / "+total);
    await runJobs(jobs,limit,workerUrl,async(job,request,meta)=>{
      const {md5,rate,chart,map}=job;
      if (chart.local && !chart.axes) {
        let nLn=0;
        const weights=memberships(map.notes.map(note=>{
          if (note.end>note.time) nLn++;
          return [note.time,note.lane,note.end];
        }));
        const axes=Array(8).fill(0);
        for (let i=0;i<map.notes.length;i++) for (let k=0;k<8;k++) axes[k]+=weights[10*i+k]/map.notes.length;
        Object.assign(chart,{n_ln:nLn,axes,dominant:axes.indexOf(Math.max(...axes))});
      }
      let ranWorker=false;
      job.result=evaluate ? await evaluate(map.bytes,{rate,md5}) :
        await cachedRating(storage,md5+":"+rate,async()=>{
          if (!useWorkers || !meta.enabled) return rateInline(map.bytes,rate);
          const message={bytes:map.bytes,rate};
          if (meta.isExtra || cpuOnly) message.backend="wasm";
          let result;
          try {result=await request(message);}
          catch {return rateInline(map.bytes,rate);}
          ranWorker=true;
          checkBackend(result,chart);
          return result;
        });
      progress("正在本地计算谱面星数 "+(++done)+" / "+total,done===total);
      // Cache hits can run entirely as microtasks. Yield by time, not per chart.
      if (ranWorker) checkpoint=performance.now();
      else if (performance.now()-checkpoint>=24) {
        checkpoint=performance.now();
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    },()=>parallel && cpuOnly && extraSlots ? Math.min(extraSlots(limit),soloRatings-limit) : 0,
      {timeoutMs:90000,closeMessage:{close:true},
        // A cached worker may ignore the forced backend or return a model load failure.
        validResult:(result,{backend})=>(result.ok || result.reason!=="load_error") &&
          !(backend==="wasm" && result.backend==="webgpu")});
    for (const {chart,rate,map,md5,result} of jobs) {
      if (result.cacheWarning && !warnings.includes(result.cacheWarning)) warnings.push(result.cacheWarning);
      if (!result.ok || !Number.isFinite(result.star)) {
        warnings.push((map.title || md5)+" · "+rate+"× · "+(result.text || "评星失败"));
        continue;
      }
      chart.ratings[String(rate)]=result.star;
      if (rate===1) chart.star=result.star;
      if (rate===1.5) chart.dt=result.star;
    }
    return {catalog:Array.from(byMd5.values()),warnings};
  }
  Object.assign(TZ,{localCatalog,mergeLocalCatalog});
})();
