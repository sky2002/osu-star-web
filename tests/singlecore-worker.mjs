import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {scoreRequest} from '../docs/js/v4-star.js';
import {legacyRequest} from '../docs/js/legacy-phase.js';

test('first score and explicit legacy scores use the single-core worker and frozen model readings', async () => {
  const expected = {"firstStar": 0.5421103754568097, "legacyStar": -0.7384128631487128, "v3Star": 0.0699789423465722, "firstOrt": false};
  const notes = Array.from({length:128}, (_, i) => {
    const x=64+128*(i%4), t=i*240;
    return i%7===0 ? [x,192,t,128,0,(t+150)+':0:0:0:0:'].join(',') : [x,192,t,1,0,'0:0:0:0:'].join(',');
  });
  const bytes = Buffer.from(['osu file format v14','[General]','Mode:3','[Difficulty]','CircleSize:4',
    'OverallDifficulty:0','[TimingPoints]','0,500,4,2,1,50,1,0','[HitObjects]',...notes].join('\n'));
  const saved = new Map(['self','postMessage','onmessage','fetch','Worker'].map(key=>[key,{exists:Object.hasOwn(globalThis,key),value:globalThis[key]}]));
  const assets = [];
  let listener;
  try {
    globalThis.self=globalThis;
    globalThis.Worker=class { constructor(){throw Error('Unexpected helper Worker')} };
    globalThis.fetch=async input=>{
      const url=new URL(input.url??input);
      assert.equal(url.protocol,'file:');
      assets.push(url.pathname);
      return new Response(fs.readFileSync(url),{headers:{'Content-Type':url.pathname.endsWith('.wasm')?'application/wasm':'application/octet-stream'}});
    };
    globalThis.postMessage=m=>{
      if(['ready','result','error','cancelled'].includes(m.type)) listener(m);
    };
    const request=m=>new Promise((resolve,reject)=>{
      listener=reply=>reply.type==='error'?reject(Error(reply.message)):resolve(reply.result??reply);
      self.onmessage({data:m});
    });
    await import('../docs/js/worker.js');
    assert.equal((await request({type:'init',ports:[]})).helpers,0);
    assert.equal(assets.length,0);
    const cancelTimer=setTimeout(()=>self.onmessage({data:{type:'cancel',id:100}}),0);
    try {
      const stopped=await request({...scoreRequest(null,'v4',false),bytes,id:100});
      assert.equal(stopped.type,'cancelled');
      assert.equal(stopped.id,100);
      assert.equal(assets.length,0);
    } finally { clearTimeout(cancelTimer); }
    const first=await request({...scoreRequest(null,'v4',false),bytes,id:1});
    assert.ok(Math.abs(first.v4.star-expected.firstStar)<1e-5,`v4 star ${first.v4.star} vs ${expected.firstStar}`);
    assert.equal(first.legacyPending,true);
    assert.equal(assets.some(x=>x.includes('/vendor/ort/')),expected.firstOrt);
    const legacy=await request({...legacyRequest(first),id:2,bytes});
    assert.equal(legacy.star,expected.legacyStar);
    const v3=(await request({type:'v3',id:3,bytes})).v3;
    assert.equal(v3.star,expected.v3Star);
    assert(assets.some(x=>x.endsWith('/vendor/ort/ort-wasm-simd-threaded.wasm')));
  } finally {
    for(const [key,desc] of saved) {
      if(desc.exists) globalThis[key]=desc.value;
      else delete globalThis[key];
    }
  }
});
