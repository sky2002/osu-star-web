import assert from 'node:assert/strict';
import test from 'node:test';
import {V4} from '../docs/js/v4.js';
import {readValues} from '../docs/js/v4-gpu-stage-a-read.js';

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
    const offsets=spec.map((_,i)=>i*rows*64);
    assert.deepEqual(calls.filter(c=>c.name==='band' && c.buffers[2]===hidden).map(c=>c.params[8]),offsets);
    assert.deepEqual(calls.filter(c=>c.name==='residual').map(c=>c.params[1]),Array(5).fill(offsets).flat());
    assert.deepEqual(calls.filter(c=>c.name==='scale').map(c=>c.params[3]),Array(6).fill([0,1,2,3,4]).flat());
    assert.deepEqual(Array.from(full?result.values:result),[0,1,2,3,4]);
    if(full) assert.deepEqual(result.head,[[5,6],[7,8],[9,10],[11,12],[13,14]]);
  }
});
