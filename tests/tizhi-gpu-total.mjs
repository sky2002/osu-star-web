import assert from 'node:assert/strict';
import test from 'node:test';
import {V4} from '../docs/js/v4.js';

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
