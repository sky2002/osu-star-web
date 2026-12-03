import assert from 'node:assert/strict';
import test from 'node:test';
import {createEngine} from '../docs/js/engine.js';

test('total-only v4 requests the exact total without chart diagnostics',async()=>{
  const engine=await createEngine({loadBytes:()=>assert.fail('unexpected load'),loadJson:()=>assert.fail('unexpected load')});
  const calls=[];
  engine.ensureV4=async()=>({model:{run:async(notes,options,scope)=>{
    calls.push(scope);
    return {star:5.25,theta:.5,flag:'ok'};
  }},support:{star:{max:10},th:{min:-10,max:10}},supportDt:{star:{max:10},th:{min:-10,max:10}}});
  const map=new TextEncoder().encode('osu file format v14\n[General]\nMode:3\n[Difficulty]\nCircleSize:4\nOverallDifficulty:8\n[HitObjects]\n'+
    Array.from({length:20},(_,i)=>`${64+128*(i%4)},192,${1000+i*100},1,0,0:0:0:0:`).join('\n'));
  const total=await engine.v4Only(map,{totalOnly:true});
  const complete=await engine.v4Only(map);
  assert.deepEqual(calls,['star',null]);
  assert.equal(total.star,5.25);
  assert.equal(total.star,complete.star);
  assert.equal(total.ok,true);
});
