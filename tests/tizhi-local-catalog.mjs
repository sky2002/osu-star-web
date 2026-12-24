import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import {Engine} from '../docs/js/engine.js?v=2';
import {DeviceRoute} from '../docs/js/v4-gpu-runtime.js';
import {parallelism,runJobs} from '../docs/tizhi/js/import-jobs.js';

const root=new URL('../docs/tizhi/js/',import.meta.url);
vm.runInThisContext(fs.readFileSync(new URL('scores-db.js',root),'utf8'));
await import(new URL('local-catalog.js',root));
const TZ=globalThis.TZ,md5='d'.repeat(32);
const map={md5,mode:3,keys:4,od:8,bytes:new Uint8Array([1]),notes:Array.from({length:20},(_,i)=>({time:i*100,end:i*100,lane:i%4})),is_sv:false,is_sb:false};
const chart={md5,keys:4,n_obj:20,n_ln:0,local:true,star:5,dt:6,ratings:{'1':5},axes:Array(8).fill(0),axis_ok:true,is_sv:false,is_sb:false};

test('appending HT to a local chart computes its actual rate instead of accepting an estimate',async()=>{
  const calls=[];
  const result=await TZ.localCatalog(new Map([[md5,map]]),[{md5,mods:256}],
    [structuredClone(chart)],()=>{},async(bytes,{rate})=>{calls.push(rate);return {ok:true,star:4.25};});
  assert.deepEqual(calls,[.75]);
  assert.equal(result.catalog[0].ratings['0.75'],4.25);
  assert.deepEqual(TZ.starAt(result.catalog[0],.75,result.catalog),{star:4.25,estimated:false});
});

test('a later storyboard map updates the existing catalog exclusion before matching',async()=>{
  const result=await TZ.localCatalog(new Map([[md5,{...map,is_sb:true}]]),[{md5,mods:0}],
    [structuredClone(chart)],()=>{},async()=>{throw Error('Excluded chart must not be evaluated');});
  assert.equal(result.catalog[0].is_sb,true);
  const counts={n300:0,n100:0,n50:0,ngeki:20,nkatu:0,nmiss:0};
  const score={md5,mode:3,player:'Fixture',at:Date.UTC(2026,0,1),mods:0,counts,total:20,acc:100};
  const matched=TZ.matchScores([score],result.catalog,Date.UTC(2026,1,1));
  assert.equal(matched.plays.length,0);
  assert.match(matched.warnings[0],/特殊谱面/);
});

async function mockCatalog(t,Worker,storage=new Map()){
  const original=TZ.localCatalog;
  t.after(()=>{TZ.localCatalog=original;});
  const mocks={
    document:{baseURI:'http://localhost/tizhi/'},
    navigator:{hardwareConcurrency:16,deviceMemory:8},
    localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},
    Worker:class extends Worker {
      postMessage(message,transfer) {
        if(message.close) this.onmessage({data:{closed:true}});
        else super.postMessage(message,transfer);
      }
    },
  };
  for(const [key,value] of Object.entries(mocks)){
    const before=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{
      if(before)Object.defineProperty(globalThis,key,before);
      else delete globalThis[key];
    });
  }
  await import(new URL('local-catalog.js?test='+encodeURIComponent(t.name),root));
  const maps=new Map(Array.from({length:12},(_,i)=>{
    const key=i.toString(16).padStart(32,'0');
    return [key,{...map,md5:key,bytes:Uint8Array.of(i)}];
  }));
  const scores=[...maps.keys()].map(md5=>({md5,mods:0}));
  return {maps,scores};
}

test('out-of-order rating jobs keep catalog order, cache successes and retry only the failed chart',async t=>{
  const storage=new Map(), calls=[];
  let stopped=0, attempts=0;
  const {maps,scores}=await mockCatalog(t,class {
    postMessage({bytes,rate}){
      const id=bytes[0];
      const failed=id===4 && attempts++===0;
      const result=failed ? {ok:false,text:'retry'} : {ok:true,star:id+rate,theta:.25};
      const complete=()=>{calls.push(id);this.onmessage({data:{result}});};
      if(id===0) setImmediate(complete);
      else queueMicrotask(complete);
    }
    terminate(){stopped++;}
  },storage);
  const first=await TZ.localCatalog(maps,scores,[]);
  assert.equal(calls.at(-1),0);
  assert.equal(stopped,2);
  assert.equal(storage.size,11);
  assert.equal(first.warnings.length,1);
  assert.deepEqual(first.catalog.map(c=>c.md5),[...maps.keys()]);
  const second=await TZ.localCatalog(maps,scores,[]);
  assert.deepEqual(calls.slice(12),[4]);
  assert.equal(stopped,3);
  assert.deepEqual(second.catalog.map(c=>c.star),scores.map((_,i)=>i+1));
  assert.deepEqual(second.warnings,[]);
  await TZ.localCatalog(maps,scores,[]);
  assert.equal(stopped,3,'no workers needed for a fully cached batch');
});

test('CPU ratings can grow after replay completion, GPU and cache hits keep their limits',async t=>{
  let backend='wasm',started=0,probes=0;
  const extras=[];
  const storage=new Map();
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){this.index=started++;}
    postMessage({bytes,backend:forced}){
      if(this.index>=2) extras.push(forced);
      const result={ok:true,star:bytes[0],theta:1,backend};
      setImmediate(()=>this.onmessage({data:{result}}));
    }
    terminate(){}
  },storage);
  async function run(adapter,expectedWorkers,expectedProbes){
    started=probes=extras.length=0;
    navigator.gpu={requestAdapter:async()=>{probes++;return adapter;}};
    const result=await TZ.localCatalog(maps,scores,[],()=>{},null,()=>12);
    assert.equal(started,expectedWorkers);
    assert.equal(probes,expectedProbes);
    assert.equal(extras.length>0,expectedWorkers>2);
    assert.ok(extras.every(x=>x==='wasm'));
    assert.deepEqual(result.catalog.map(c=>c.star),scores.map((_,i)=>i));
  }
  assert.equal(parallelism().gpuRatings,2);
  assert.equal(parallelism().soloRatings,4);
  await run(null,4,1); // GPU API exposed, hardware acceleration disabled.
  await run(null,0,0); // Everything cached.
  storage.clear();
  await run({},2,1); // A small chart took WASM, but WebGPU is available.
  storage.clear();
  await run({info:{isFallbackAdapter:true}},4,1);
  storage.clear();
  await run({isFallbackAdapter:true},4,1);
  storage.clear();
  await run({info:{isFallbackAdapter:false},isFallbackAdapter:true},2,1);
  storage.clear();
  backend='webgpu';
  await run({},2,0);
  storage.clear();
  backend='wasm';
  for(const m of maps.values()) m.notes=Array.from({length:1000},(_,i)=>({time:100*i,end:100*i,lane:i%4}));
  await run({},4,0); // An eligible chart actually fell back to WASM.
});

test('a late negative probe cannot undo a real GPU success after a small chart',async t=>{
  let started=0,resolveProbe,probes=0;
  const requests=[];
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){started++;}
    postMessage({bytes,backend}){
      requests.push(backend);
      setImmediate(()=>{
        this.onmessage({data:{result:{ok:true,star:1,theta:0,backend:bytes[0]?'webgpu':'wasm'}}});
        if(bytes[0]===1) setImmediate(()=>resolveProbe(null));
      });
    }
    terminate(){}
  });
  navigator.gpu={requestAdapter:()=>new Promise(resolve=>{probes++;resolveProbe=resolve;})};
  await TZ.localCatalog(maps,scores,[],()=>{},null,()=>10);
  assert.equal(probes,1);
  assert.equal(started,parallelism().gpuRatings);
  assert.deepEqual(requests,Array(12).fill(undefined));
});

test('unknown memory caps the GPU at one and CPU handoff at four',async t=>{
  const lanes=[];
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){this.sent=[];lanes.push(this.sent);}
    postMessage({backend}){
      this.sent.push(backend);
      setImmediate(()=>this.onmessage({data:{result:{ok:true,star:1,theta:0,backend:'wasm'}}}));
    }
    terminate(){}
  });
  delete navigator.deviceMemory;
  navigator.gpu={requestAdapter:async()=>null};
  await TZ.localCatalog(maps,scores,[],()=>{},null,()=>12);
  assert.equal(lanes.length,4);
  assert.equal(lanes[0][0],undefined);
  assert.ok(lanes.slice(1).flat().every(x=>x==='wasm'));
});

test('CPU handoff lanes stay WASM-only even if an in-flight GPU job succeeds later',async t=>{
  let releaseGpu;
  const requests=[],updates=[];
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){this.index=requests.push([])-1;}
    postMessage({bytes,backend}){
      requests[this.index].push(backend);
      const reply=backend=>this.onmessage({data:{result:{ok:true,star:bytes[0],theta:1,backend}}});
      if(bytes[0]===1) releaseGpu=()=>reply('webgpu');
      else {
        if(this.index===2 && requests[2].length===1) releaseGpu();
        setImmediate(()=>reply('wasm'));
      }
    }
    terminate(){}
  });
  navigator.gpu={requestAdapter:async()=>null};
  await TZ.localCatalog(maps,scores,[],(message,force)=>updates.push([message,force]),null,()=>10);
  assert.equal(requests.length,4);
  assert.ok(requests.slice(2).flat().length>2);
  assert.ok(requests.slice(2).flat().every(mode=>mode==='wasm'));
  assert.ok(requests[1].length>=2 && requests[1].at(-1)===undefined);
  assert.deepEqual(updates.at(-1),['正在本地计算谱面星数 12 / 12',true]);
});

test('rating worker echoes old ids, honors backend and acknowledges disposal',async t=>{
  const replies=[],calls=[];
  const old=globalThis.self;
  globalThis.self={postMessage:message=>replies.push(message)};
  t.after(()=>{if(old===undefined) delete globalThis.self;else globalThis.self=old;});
  t.mock.method(Engine.prototype,'v4Only',async(bytes,options)=>{
    calls.push(options);
    if(!bytes) throw Error('missing');
    return {ok:true,star:7};
  });
  t.mock.method(Engine.prototype,'dispose',async()=>{await Promise.resolve();calls.push('disposed');});
  await import(new URL('rating-worker.js',root));
  for(const data of [{id:7,bytes:map.bytes,rate:1},{bytes:map.bytes,rate:1.5,backend:'wasm'},
                     {id:0},{id:8,close:true},{close:true}]) await self.onmessage({data});
  assert.deepEqual(replies,[{id:7,result:{ok:true,star:7}},{result:{ok:true,star:7}},
    {id:0,error:'missing'},{id:8,closed:true},{closed:true}]);
  assert.deepEqual(calls.slice(0,2),[{rate:1,totalOnly:true},{rate:1.5,totalOnly:true,backend:'wasm'}]);
  assert.deepEqual(calls.slice(-2),['disposed','disposed']);
});

test('WASM-only worker rejects a mismatched result and skips engines without backend control',async t=>{
  const replies=[],old=globalThis.self,dispose=Engine.prototype.dispose;
  globalThis.self={postMessage:message=>replies.push(message)};
  t.after(()=>{
    Engine.prototype.dispose=dispose;
    if(old===undefined) delete globalThis.self;else globalThis.self=old;
  });
  const run=t.mock.method(Engine.prototype,'v4Only',async()=>({ok:true,backend:'webgpu',star:99}));
  await import(new URL('rating-worker.js?v=2',root));
  const request={bytes:map.bytes,rate:1,backend:'wasm'};
  await self.onmessage({data:{...request,id:0}});
  Engine.prototype.dispose=undefined;
  await self.onmessage({data:request});
  await self.onmessage({data:{close:true,id:7}});
  assert.equal(run.mock.callCount(),1);
  assert.deepEqual(replies,[{id:0,error:'worker-backend-mismatch'},
    {error:'worker-backend-mismatch'},{id:7,closed:true}]);
});

test('rating worker rejects a stale GPU runtime without close support and closes cleanly',async t=>{
  const replies=[],old=globalThis.self,closeRoute=DeviceRoute.prototype.close;
  globalThis.self={postMessage:message=>replies.push(message)};
  t.after(()=>{
    DeviceRoute.prototype.close=closeRoute;
    if(old===undefined) delete globalThis.self;else globalThis.self=old;
  });
  const run=t.mock.method(Engine.prototype,'v4Only',async()=>({ok:true,backend:'webgpu',star:99}));
  const dispose=t.mock.method(Engine.prototype,'dispose',async()=>{throw Error('should not call stale close');});
  await import(new URL('rating-worker.js?v=2&test=stale-runtime',root));
  DeviceRoute.prototype.close=undefined;
  await self.onmessage({data:{bytes:map.bytes,rate:1}});
  await self.onmessage({data:{id:0,bytes:map.bytes,rate:1,backend:'wasm'}});
  await self.onmessage({data:{id:9,close:true}});
  assert.equal(run.mock.callCount(),0);
  assert.equal(dispose.mock.callCount(),0);
  assert.deepEqual(replies,[{error:'worker-runtime-mismatch'},
    {id:0,error:'worker-runtime-mismatch'},{id:9,closed:true}]);
});

test('a cached worker returning WebGPU on a WASM lane retries inline before caching',async t=>{
  const storage=new Map(),requests=[];
  let created=0;
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){created++;}
    postMessage({bytes,backend}){
      requests.push(backend);
      const bad=bytes[0]===0;
      this.onmessage({data:{result:{ok:true,backend:bad?'webgpu':'wasm',star:bad?99:1,theta:0}}});
    }
    terminate(){}
  },storage);
  navigator.deviceMemory=2;
  const retry=t.mock.method(Engine.prototype,'v4Only',async()=>({ok:true,backend:'wasm',star:2,theta:0}));
  const result=await TZ.localCatalog(maps,scores,[]);
  assert.equal(created,2);
  assert.deepEqual(requests,Array(12).fill('wasm'));
  assert.deepEqual(retry.mock.calls.map(c=>[c.arguments[0][0],c.arguments[1].backend]),[[0,'wasm']]);
  assert.equal(result.catalog[0].star,2);
  assert.deepEqual(result.warnings,[]);
  assert.equal(storage.size,12);
  assert.ok([...storage.values()].every(value=>JSON.parse(value).backend==='wasm'));
});

test('model load errors retry inline and trip the pool threshold without losing a rating',async t=>{
  const urls=[],inline=[],storage=new Map();
  const {maps,scores}=await mockCatalog(t,class {
    constructor(url){urls.push(url.href);}
    postMessage(){
      this.onmessage({data:{result:{ok:false,reason:'load_error',text:'model unavailable'}}});
    }
    terminate(){}
  },storage);
  navigator.deviceMemory=2;
  t.mock.method(Engine.prototype,'v4Only',async bytes=>{
    inline.push(bytes[0]);
    return {ok:true,star:bytes[0]+1,theta:0};
  });
  const result=await TZ.localCatalog(maps,scores,[]);
  assert.deepEqual(urls,Array(3).fill('http://localhost/tizhi/js/rating-worker.js?v=2'));
  assert.deepEqual(inline,scores.map((_,i)=>i));
  assert.deepEqual(result.warnings,[]);
  assert.deepEqual(result.catalog.map(c=>c.star),scores.map((_,i)=>i+1));
  assert.equal(storage.size,scores.length);
});

test('chart failures stay warnings and break a streak of worker load failures',async t=>{
  let created=0,sent=0;
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){created++;}
    postMessage({bytes}){
      sent++;
      const reason=['load_error','load_error','not_mania','load_error','too_short','parse_error'][bytes[0]];
      const result=reason ? {ok:false,reason,text:reason} : {ok:true,star:1,theta:0};
      this.onmessage({data:{result}});
    }
    terminate(){}
  });
  navigator.deviceMemory=2;
  const retry=t.mock.method(Engine.prototype,'v4Only',async()=>({ok:true,star:1,theta:0}));
  const result=await TZ.localCatalog(maps,scores,[]);
  assert.equal(created,4);
  assert.equal(sent,12);
  assert.deepEqual(retry.mock.calls.map(c=>c.arguments[0][0]),[0,1,3]);
  assert.deepEqual(result.warnings.map(x=>x.split(' · ').at(-1)),['not_mania','too_short','parse_error']);
});

for(const scenario of ['single crash','consecutive errors','constructor blocked']){
  test('rating worker recovery: '+scenario,async t=>{
    let attempts=0,stopped=0;
    const sent=[],inline=[];
    const {maps,scores}=await mockCatalog(t,class {
      constructor(){
        attempts++;
        if(scenario==='constructor blocked') throw Error('blocked');
      }
      postMessage({bytes}){
        sent.push(bytes[0]);
        if(scenario==='consecutive errors') this.onmessage({data:{error:'unavailable'}});
        else if(bytes[0]===0){
          const crash=this.onerror;
          crash({message:'crashed'});
          setImmediate(()=>crash({message:'late duplicate'}));
        } else setImmediate(()=>this.onmessage({data:{result:{ok:true,star:bytes[0],theta:1}}}));
      }
      terminate(){stopped++;}
    });
    if(scenario==='consecutive errors') navigator.deviceMemory=2;
    t.mock.method(Engine.prototype,'v4Only',async(bytes,{backend})=>{
      assert.equal(backend,'wasm');
      inline.push(bytes[0]);
      return {ok:true,star:bytes[0],theta:1};
    });
    const result=await TZ.localCatalog(maps,scores,[]);
    assert.deepEqual(result.catalog.map(c=>c.star),scores.map((_,i)=>i));
    if(scenario==='single crash'){
      assert.deepEqual(inline,[0]);
      assert.equal(attempts,3);
      assert.equal(sent.length,12);
    } else {
      assert.equal(inline.length,12);
      assert.equal(attempts,scenario==='constructor blocked'?1:3);
      assert.equal(sent.length,scenario==='constructor blocked'?0:3);
    }
    assert.equal(stopped,scenario==='constructor blocked'?0:attempts);
  });
}

test('silent requests and silent close messages time out without hanging the lane',async t=>{
  const events=[];
  const old=globalThis.Worker;
  t.after(()=>{if(old===undefined) delete globalThis.Worker;else globalThis.Worker=old;});
  globalThis.Worker=class {
    constructor(){events.push('start');}
    postMessage(message){
      if(message.ok) this.onmessage({data:{result:42}});
      if(message.close) events.push('close');
    }
    terminate(){events.push('stop');}
  };
  await runJobs([false,true],1,null,async(ok,request)=>{
    if(ok) assert.equal(await request({ok}),42);
    else await assert.rejects(request({ok}),/超时/);
  },null,{timeoutMs:10,closeMessage:{close:true},closeTimeoutMs:10});
  assert.deepEqual(events,['start','stop','start','close','stop']);
});

test('an aborted multi-rate update leaves the original chart and ratings intact',async()=>{
  const old={...chart,keys:undefined,axes:null,n_ln:0,dt:null,ratings:{'1':5}};
  const snapshot=structuredClone(old);
  const notes=map.notes.map(n=>({...n,end:n.time+50}));
  const maps=new Map([[md5,{...map,notes}]]);
  const scores=[{md5,mods:256},{md5,mods:64}];
  await assert.rejects(TZ.localCatalog(maps,scores,[old],()=>{},async(_,options)=>{
    if(options.rate===1.5) throw Error('aborted');
    return {ok:true,star:4};
  }),/aborted/);
  assert.deepEqual(old,snapshot);
  const result=await TZ.localCatalog(maps,scores,[old],()=>{},async()=>({ok:true,star:4}));
  assert.deepEqual(old,snapshot);
  assert.notEqual(result.catalog[0].ratings,old.ratings);
  assert.equal(result.catalog[0].n_ln,20);
  assert.deepEqual(result.catalog[0].ratings,{'1':5,'0.75':4,'1.5':4});
});
