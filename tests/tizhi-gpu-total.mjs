import assert from 'node:assert/strict';
import test from 'node:test';
import {V4} from '../docs/js/v4.js';
import {readValues} from '../docs/js/v4-gpu-stage-a-read.js';
import {readFile} from 'node:fs/promises';
import {createEngine} from '../docs/js/engine.js';
import {DeviceRoute} from '../docs/js/v4-gpu-runtime.js';

test('total-only WASM reports its backend and bypasses even an available GPU on large charts',async()=>{
  const file=name=>new URL('../docs/'+name,import.meta.url);
  const engine=await createEngine({
    loadBytes:async name=>new Uint8Array(await readFile(file(name))),
    loadJson:async name=>JSON.parse(await readFile(file(name),'utf8')),
  });
  const {model}=await engine.ensureV4();
  let probes=0;
  model.route.available=()=>{probes++;return null;};
  const notes=Array.from({length:1001},(_,i)=>[64+128*(i%4),192,1000+i*100,1,0,'0:0:0:0:'].join(','));
  const bytes=new TextEncoder().encode(['osu file format v14','[General]','Mode:3','[Difficulty]',
    'CircleSize:4','OverallDifficulty:8','[HitObjects]',...notes].join('\n'));
  const result=await engine.v4Only(bytes,{rate:1,totalOnly:true,backend:'wasm'});
  assert.equal(result.ok,true,result.text);
  assert.equal(result.backend,'wasm');
  assert.equal(probes,0);
  assert.ok(Number.isFinite(result.star));
  await engine.dispose();
});

function fakeRoute(){
  const events=[];
  const device={
    lost:new Promise(()=>{}),addEventListener(){},removeEventListener(){},
    pushErrorScope(){},popErrorScope:async()=>null,destroy:()=>events.push('destroy'),
  };
  const limits={maxComputeInvocationsPerWorkgroup:256,maxComputeWorkgroupSizeX:256,
    maxStorageBuffersPerShaderStage:8,maxStorageBufferBindingSize:4800000};
  const adapter={limits,requestDevice:async()=>{events.push('device');return device;}};
  const route=new DeviceRoute(async()=>({dispose:()=>events.push('weights')}),()=>({requestAdapter:async()=>adapter}));
  return {route,adapter,limits,events};
}

test('five-head storage limit and engine disposal cover resident weights and device exactly once',async()=>{
  const {route,adapter,limits,events}=fakeRoute();
  limits.maxStorageBufferBindingSize--;
  assert.equal(await route.attempt('webgpu',3750,async()=>true),null);
  assert.deepEqual(events,[]);
  limits.maxStorageBufferBindingSize++;
  adapter.info={isFallbackAdapter:true};
  assert.equal(await route.attempt('auto',3750,async()=>true,null,true),null);
  assert.deepEqual(events,[]);
  adapter.info.isFallbackAdapter=false;
  assert.equal(await route.attempt('webgpu',3750,async()=>true),true);
  const engine=await createEngine({});
  const model=new V4();
  model.route=route;
  engine.v4Load=Promise.resolve({model});
  await engine.dispose();
  await route.close();
  assert.equal(route.state,null);
  assert.deepEqual(events,['device','weights','destroy']);
});

test('hardware-only requests reject legacy fallback adapters including cached devices',async()=>{
  const {route,adapter,events}=fakeRoute();
  adapter.isFallbackAdapter=true;
  const run=hardwareOnly=>route.attempt('webgpu',1000,async()=>true,null,hardwareOnly);
  assert.equal(await run(true),null);
  assert.deepEqual(events,[]);
  assert.equal(await run(false),true);
  assert.equal(route.state.isFallback,true);
  assert.equal(await run(true),null);
  assert.deepEqual(events,['device']);
  await route.close();
  assert.deepEqual(events,['device','weights','destroy']);
  const modern=fakeRoute();
  modern.adapter.isFallbackAdapter=true;
  modern.adapter.info={isFallbackAdapter:false};
  assert.equal(await modern.route.attempt('webgpu',1000,async()=>true,null,true),true);
  await modern.route.close();
});

test('close drains accepted jobs once and prevents late requests reopening a device',async()=>{
  const {route,events}=fakeRoute();
  const gate=Promise.withResolvers();
  const first=route.attempt('webgpu',1000,async()=>{await gate.promise;events.push('first');return 1;});
  const queued=route.attempt('webgpu',1000,async()=>{events.push('queued');return 2;});
  const closed=route.close();
  assert.equal(route.close(),closed);
  assert.equal(await route.attempt('webgpu',1000,async()=>3),null);
  gate.resolve();
  await closed;
  assert.deepEqual(await Promise.all([first,queued]),[1,2]);
  assert.equal(await route.attempt('webgpu',1000,async()=>4),null);
  assert.equal(route.state,null);
  assert.deepEqual(events,['device','first','queued','weights','destroy']);
});

test('concurrent v4Star and disposal cannot resurrect a detached model',async()=>{
  const engine=await createEngine({});
  const {route,events}=fakeRoute();
  const model=new V4();
  model.route=route;
  model.run=()=>route.attempt('webgpu',1000,async()=>({star:5,theta:0}));
  const settings={model,support:{star:{max:10},th:{min:-10,max:10}}};
  const score=()=>engine.v4Star([],{rate:1,flags:{}});
  engine.v4Load=Promise.resolve(settings);
  const [result]=await Promise.all([score(),engine.dispose()]);
  assert.equal(result.reason,'cancelled');
  assert.equal(engine.v4Load,null);
  assert.equal(route.closed,true);
  assert.equal(route.state,null);
  assert.deepEqual(events,[]);
  const late=Promise.withResolvers();
  engine.v4Load=late.promise;
  const pending=score(), closing=engine.dispose();
  assert.equal(engine.v4Load,null);
  const fresh=engine.v4Load=Promise.resolve({...settings,model:{run:async()=>({star:5,theta:0}),dispose(){}}});
  const old=new V4();
  late.resolve({model:old});
  await closing;
  assert.equal(old.route.closed,true);
  assert.equal((await pending).reason,'cancelled');
  assert.equal(engine.v4Load,fresh);
  assert.equal((await score()).ok,true);
  await engine.dispose();
});

test('a rejected load is safe to dispose and cannot clear a newer load',async()=>{
  const engine=await createEngine({loadJson:async()=>{throw Error('model unavailable');}});
  const load=engine.ensureV4();
  const closing=engine.dispose();
  const fresh=engine.v4Load=Promise.resolve({model:new V4()});
  await assert.rejects(load);
  await closing;
  assert.equal(engine.v4Load,fresh);
  await engine.dispose();
  assert.equal(engine.v4Load,null);
});

test('total-star requests can use WebGPU without entering CPU diagnostics',async()=>{
  const notes=Array.from({length:20},(_,i)=>[1000+i*100,1000+i*100,i%4]);
  let received,disposed=0;
  const model={config:{},actions:{layout:{},run:()=>assert.fail('unexpected CPU calculation')},session:{core:{}},
    route:{attempt:async(backend,count,job)=>{
      assert.equal(backend,'auto');
      assert.equal(count,20);
      return job({queue:{onSubmittedWorkDone:async()=>{}}},{first:{run:async()=>({dispose:()=>disposed++})},
        runStageB:async(device,actions,parts,config,session,options)=>{
          received=options;
          return {star:5.25,theta:.5,flag:'ok'};
        }});
    }}};
  const result=await V4.prototype.run.call(model,notes,{od:8,backend:'auto'},'star');
  assert.equal(received.totalOnly,true);
  assert.equal(result.backend,'webgpu');
  assert.equal(result.star,5.25);
  assert.equal(disposed,1);
});

test('GPU readout keeps independent hidden state for each head in total and full mode',async()=>{
  const spec=Array.from({length:5},(_,i)=>({
    first:{},last:{},base:i,w:0,b:0,
    pairs:Array.from({length:5},()=>({a:{},b:{},step:1})),
    norms:Array.from({length:6},()=>({w:0,b:0})),
  }));
  for(const rows of [8,15,16,17,3750]) for(const full of [false,true]){
    const calls=[];
    const job={
      make:size=>({size}), upload:x=>x,free:()=>{},
      send:(name,buffers,params,groups)=>calls.push({name,buffers,params,groups}),
      read:(_,size)=>Float32Array.from({length:size},(_,i)=>i),
    };
    const result=await readValues(job,{spec},{times:[0,rows-1],heads:[]},[],[],{nb:3750,bms:1,hs:{m:[],s:[]}},1,full);
    const stats=calls.filter(c=>c.name==='stats');
    assert.equal(stats.length,6);
    const [hidden,moments]=stats[0].buffers;
    assert.equal(hidden.size,rows*64*5);
    assert.equal(moments.size,10);
    assert.ok(stats.every(c=>c.groups===5 && c.buffers[0]===hidden && c.buffers[1]===moments));
    assert.ok(stats.every(c=>c.params[0]===rows && c.params[1]===2));
    assert.ok(calls.filter(c=>c.name==='scale').every(c=>c.groups===rows &&
      c.buffers[0]===hidden && c.buffers[2]===moments));
    assert.deepEqual(calls.filter(c=>c.name==='combine').map(c=>c.params[2]),[0,1,2,3,4]);
    const offsets=spec.map((_,i)=>i*rows*64);
    assert.deepEqual(calls.filter(c=>c.name==='band' && c.buffers[2]===hidden).map(c=>c.params[8]),offsets);
    assert.deepEqual(calls.filter(c=>c.name==='residual').map(c=>c.params[1]),Array(5).fill(offsets).flat());
    assert.deepEqual(calls.filter(c=>c.name==='scale').map(c=>c.params[3]),Array(6).fill([0,1,2,3,4]).flat());
    assert.deepEqual(Array.from(full?result.values:result),[0,1,2,3,4]);
    if(full) assert.deepEqual(result.head,[[5,6],[7,8],[9,10],[11,12],[13,14]]);
  }
});
