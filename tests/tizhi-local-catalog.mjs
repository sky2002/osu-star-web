import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';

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
    Worker,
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
  assert.equal(stopped,4);
  assert.equal(storage.size,11);
  assert.equal(first.warnings.length,1);
  assert.deepEqual(first.catalog.map(c=>c.md5),[...maps.keys()]);
  const second=await TZ.localCatalog(maps,scores,[]);
  assert.deepEqual(calls.slice(12),[4]);
  assert.equal(stopped,5);
  assert.deepEqual(second.catalog.map(c=>c.star),scores.map((_,i)=>i+1));
  assert.deepEqual(second.warnings,[]);
  await TZ.localCatalog(maps,scores,[]);
  assert.equal(stopped,5,'no workers needed for a fully cached batch');
});

test('CPU ratings can grow after replay completion, GPU and cache hits keep their limits',async t=>{
  let backend,started=0,probes=0;
  const storage=new Map();
  const {maps,scores}=await mockCatalog(t,class {
    constructor(){started++;}
    postMessage({bytes}){
      const result={ok:true,star:bytes[0],theta:1,backend};
      setImmediate(()=>this.onmessage({data:{result}}));
    }
    terminate(){}
  },storage);
  async function run(adapter,expectedWorkers,expectedProbes){
    started=probes=0;
    navigator.gpu={requestAdapter:async()=>{probes++;return adapter;}};
    const result=await TZ.localCatalog(maps,scores,[],()=>{},null,()=>2);
    assert.equal(started,expectedWorkers);
    assert.equal(probes,expectedProbes);
    assert.deepEqual(result.catalog.map(c=>c.star),scores.map((_,i)=>i));
  }
  await run(null,6,1); // GPU API exposed, hardware acceleration disabled.
  await run(null,0,0); // Everything cached.
  storage.clear();
  await run({},4,1); // A small chart took WASM, but WebGPU is available.
  storage.clear();
  backend='webgpu';
  await run({},4,0);
});
