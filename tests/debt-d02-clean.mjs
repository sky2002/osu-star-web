// D02 at the public V4 entry, including accelerated and ordinary scoring with one CPU thread.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createEngine} from '../docs/js/engine.js';
import {V4Score} from '../docs/js/v4-score.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const variant='Fast';
async function engineFor(usePool) {
  const asset=key=>{
    assert.match(key,/^model\/[\w.-]+$/);
    return fs.readFileSync(path.join(root,'docs',key));
  };
  const eng=await createEngine({
    loadBytes:async key=>new Uint8Array(asset(key)),
    loadJson:async key=>JSON.parse(asset(key)),
    getOrt:async()=>{throw Error('Clean V4 first load should use its CPU implementation');},
  });
  const track={ordinaryRows:0,compact:0,ordinary:0};
  if (usePool) {
    // The pool transport calls the same scalar implementation inline. No worker or second CPU.
    eng.pool={
      size:1, broadcast:async()=>{},
      v4Rows:async (outputs,layout,od,rate,hit,levels,cancelled)=>{
        track.ordinaryRows++;
        return new V4Score(outputs,layout,od,rate,hit).readRows(levels,cancelled);
      },
    };
  }
  await eng.ensureV4();
  return {eng,track};
}
function synthetic(od) {
  const lines=['osu file format v14','[General]','Mode:3','[Difficulty]','CircleSize:4',
    'OverallDifficulty:'+od,'[TimingPoints]','0,500,4,2,1,50,1,0','[HitObjects]'];
  for(let i=0;i<32;i++) {
    const t=i*145, x=64+(i%4)*128;
    lines.push(i%2 ? [x,192,t,1,0,'0:0:0:0:'].join(',') : [x,192,t,128,0,(t+99)+':0:0:0:0:'].join(','));
  }
  return lines.join('\n');
}
const variants=variant==='Fast'?[false,true]:[false];
const out={variant,routes:[]};
const cases=[[10,1,null,false,false],[11,1,null,true,true],[10,1.5,null,false,true],
  [10.01,1.5,null,true,true],[8,1,9,true,true]];
for(const pool of variants) {
  const {eng,track}=await engineFor(pool);
  const ordinaryRead=V4Score.prototype.readRows;
  V4Score.prototype.readRows=function(...args) {
    track.ordinary++;
    return ordinaryRead.apply(this,args);
  };
  const original=V4Score.prototype.progression;
  if (original) V4Score.prototype.progression=function(...args) {
    track.compact++;
    return original.apply(this,args);
  };
  const entry={pool,cases:[],development:[],track};out.routes.push(entry);
  for(const [od,rate,override,wantStar,wantItems] of cases) {
    const pred=await eng.v4Only(Buffer.from(synthetic(od)),{rate,odOverride:override});
    assert.equal(pred.ok,true,pred.text??pred.reason);
    assert.deepEqual([pred.untested,pred.itemsUntested],[wantStar,wantItems]);
    entry.cases.push({od,rate,override,untested:pred.untested,itemsUntested:pred.itemsUntested,star:pred.star});
  }
  if (process.env.DEBT_DEV_AUTH) {
    const samples=JSON.parse(fs.readFileSync(process.env.DEBT_DEV_AUTH,'utf8')).samples;
    for(const src of samples) {
      const raw=fs.readFileSync(src.path);
      const pred=await eng.v4Only(raw,{rate:1,odOverride:null});
      assert.equal(pred.ok,true,pred.text??pred.reason);
      const od=Number(raw.toString('utf8').match(/^OverallDifficulty:\s*([\d.]+)/mi)[1]);
      assert.deepEqual([pred.untested,pred.itemsUntested],[od>10,od>10]);
      entry.development.push({key:src.md5,od,untested:pred.untested,itemsUntested:pred.itemsUntested,star:pred.star});
    }
  }
  if (pool) assert.ok(track.ordinaryRows>0,'ordinary single-thread pool path never ran');
  if (!pool && variant==='Fast') assert.ok(track.compact>0,'accelerated root path never ran');
  if (variant==='Exact') assert.ok(track.ordinary>0,'ordinary grid never ran');
  if (original) V4Score.prototype.progression=original;
  V4Score.prototype.readRows=ordinaryRead;
}
if (process.env.DEBT_COMPAT_RESULT) fs.writeFileSync(process.env.DEBT_COMPAT_RESULT,JSON.stringify(out,null,2));
console.log(JSON.stringify(out));
