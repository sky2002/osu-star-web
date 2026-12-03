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
