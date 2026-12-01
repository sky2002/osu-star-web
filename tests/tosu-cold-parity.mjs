import assert from 'node:assert/strict';

export function runParity(player, P, py, gate) {
  const compact = (c,rows=c.rows) => Object.fromEntries(['default','C1','C2','C3'].map(k => {
    const est = k === 'default' ? player.estimateLevel(P,rows,c.before) : player.estimateLevel(P,rows,c.before,k);
    const e = {n:est.used.length,level:est.level};
    let view = null;
    if (est.level !== null) {
      Object.assign(e,{lowerBound:est.lowerBound,lo:est.lo,hi:est.hi});
      const {gap,...v} = player.predictView(P,est,c.star,c.rate);
      view = v;
    }
    return [k,{estimate:e,view}];
  }));
  let max = 0, checked=0, mutated=0;
  function compare(a,b) {
    if (typeof b === 'number') {
      assert.ok(Number.isFinite(a) && Math.abs(a-b)<1e-9,`${a} vs ${b}`);
      max = Math.max(max,Math.abs(a-b)); checked++;
    } else if (b===null || typeof b!=='object') assert.equal(a,b);
    else {
      assert.deepEqual(Object.keys(a).sort(),Object.keys(b).sort());
      for (const key of Object.keys(b)) compare(a[key],b[key]);
    }
  }
  function poison(c) {
    const second=Math.floor(c.before/1000)*1000;
    const rows=[...c.rows,{at:second+1,star:8,acc:0},{at:second,star:2,acc:100},
      {at:second+800000,star:5,acc:99.8},{star:3,acc:70,at:second-1000,reliable:false}];
    assert.deepEqual(compact(c,rows),compact(c)); mutated++;
  }
  for (const c of py) {
    gate(); compare(compact(c),c.expected); poison(c);
  }
  let seed=475367;
  const take=a => {seed=(Math.imul(1664525,seed)+1013904223)>>>0; return a[Math.floor(seed/4294967296*a.length)]};
  const node=[];
  for (let i=0;i<80;i++) {
    gate(); const n=i<9 ? i : 20+i%39;
    const c={rows:Array.from({length:n},(_,j) => ({at:take([0,2,2,5,10,21,60,65,80])*86400000,
      star:take([2,3,6,9]),acc:i%5===2 ? 100 : take([0,76,85,96,99,99.7999,99.8,100]),rate:take([.75,1,1.5])})),
      before:65*86400000+300,star:take([2,3,5,6,8]),rate:take([.75,1,1.5])};
    c.expected=compact(c); poison(c); node.push(c);
  }
  return {node,summary:{from_python:py.length,from_node:node.length,scalar_checks:checked,
    future_same_second_mutations:mutated,max_abs_difference:max}};
}

import fs from 'node:fs';
import { player } from './tosu-source.mjs';
const params=JSON.parse(fs.readFileSync(new URL('../docs/model/acc-ladder.json',import.meta.url),'utf8'));
const fixtures = JSON.parse(fs.readFileSync(process.argv[2] === '-' ? 0 : process.argv[2], 'utf8'));
const result = runParity(player, params, fixtures, () => {});
if (process.argv[3] === '-') {
  console.log(JSON.stringify(result));
} else {
  fs.writeFileSync(process.argv[3], JSON.stringify(result.node));
  console.log(JSON.stringify(result.summary));
}
