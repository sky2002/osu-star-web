import assert from 'node:assert/strict';
import test from 'node:test';
import {cachedRating} from '../docs/tizhi/js/rating-cache.js';
test('cached totals survive a new reader and keep different rate readings independent',async()=>{
  const values=new Map(),storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)};
  let calls=0;
  const calculate=async()=>({ok:true,star:5.25+calls++,theta:.25});
  assert.equal((await cachedRating(storage,'chart:1',calculate)).star,5.25);
  assert.equal((await cachedRating(storage,'chart:1',calculate)).star,5.25);
  assert.equal((await cachedRating(storage,'chart:0.8',calculate)).star,6.25);
  assert.equal(calls,2);
});
test('failed ratings remain retryable and inaccessible cache reports a visible fallback',async()=>{
  const values=new Map(),storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v)};
  await cachedRating(storage,'chart:1',async()=>({ok:false,reason:'load_error'}));
  const recovered=await cachedRating(storage,'chart:1',async()=>({ok:true,star:4,theta:1}));
  assert.equal(recovered.star,4);
  const blocked={getItem:()=>{throw Error('disabled');},setItem:()=>{throw Error('disabled');}};
  const result=await cachedRating(blocked,'chart:1',async()=>({ok:true,star:3,theta:.5}));
  assert.equal(result.star,3);
  assert.match(result.cacheWarning,/缓存/);
});
