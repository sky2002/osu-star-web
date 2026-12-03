import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
for(const name of ['scores-db','mechanics-engine'])vm.runInThisContext(fs.readFileSync(new URL('../docs/tizhi/js/'+name+'.js',import.meta.url),'utf8'));
const TZ=globalThis.TZ;
function judge(notes,pairs,rate=1){return TZ.rejudge({version:rate===1?20200101:30000019,mods:0,
  ...(rate===1?{}:{source:'lazer',scoreInfo:{mods:[{acronym:'DC',settings:{speed_change:rate}}]}}),
  frames:pairs.map(([time,keys])=>({time,keys}))},{mode:3,keys:4,od:5,notes});}
const ln=end=>({time:1000,end,lane:0});
const shape=r=>r.events.map(e=>[e.index,e.grade,e.time,e.cause,e.press,e.release,e.broken]);
test('held long note releases its same-column block at the exact final timer',()=>{
  const r=judge([ln(2000),{time:1100,end:1100,lane:0}],[[0,0],[1000,1],[3000,1]]);
  assert.deepEqual(r.counts,[0,0,1,0,0,1]);
  assert.deepEqual(shape(r),[[1,5,2112,'timeout',0,0,false],[0,2,2136,'timeout',1000,0,false]]);
});
test('unpressed long notes preserve strict grey and inclusive tail-window boundaries',()=>{
  for(const [end,time,cause,broken]of [[1272,1136,'unheld',false],[1273,1137,'unheld',true],[2000,2112,'timeout',true]]){
    const r=judge([ln(end)],[[0,0],[3000,0]]);
    assert.deepEqual(r.counts,[0,0,0,0,0,1]);
    assert.deepEqual(shape(r),[[0,5,time,cause,0,0,broken]]);
  }
});
test('early release and a following re-press retain break and timing semantics',()=>{
  for(const [release,grade,time,cause,broken]of [[1863,5,2112,'timeout',true],[1864,2,1864,'release',false]]){
    const r=judge([ln(2000)],[[0,0],[1000,1],[release,0],[3000,0]]);
    assert.equal(r.events[0].grade,grade);assert.equal(r.events[0].time,time);
    assert.equal(r.events[0].cause,cause);assert.equal(r.events[0].broken,broken);
    assert.equal(r.states[0].tailError,release-2000);
  }
  const r=judge([ln(2000)],[[0,0],[1000,1],[1005,0],[1010,1],[2000,0],[3000,0]]);
  assert.deepEqual(shape(r),[[0,2,2000,'release',1010,2000,true]]);
  assert.equal(r.states[0].headError,0);
});
test('custom rate keeps first intermediate tick and fractional grading threshold',()=>{
  for(const [press,time,cause]of [[861,1089,'timeout'],[862,862,'press']]){
    const r=judge([{time:1000,end:1000,lane:0}],[[0,0],[press,1],[3000,1]],.8);
    assert.equal(r.events[0].grade,5);assert.equal(r.events[0].time,time);assert.equal(r.events[0].cause,cause);
  }
  for(const [press,grade]of [[1014,0],[1015,1],[1042,1],[1043,2]]){
    const r=judge([ln(2000)],[[0,0],[press,1],[2000,0],[3000,0]],.8);
    assert.equal(r.events[0].grade,grade);assert.equal(r.events[0].time,2000);
    assert.equal(r.states[0].headError,(press-1000)/.8);
  }
});
test('backward timestamps preserve file order and the interpolation high-water clock',()=>{
  const r=judge([ln(2000)],[[0,0],[1000,1],[1500,0],[1400,1],[2000,0],[3000,0]]);
  assert.deepEqual(shape(r),[[0,4,2000,'release',1400,2000,true]]);
  assert.equal(r.states[0].headError,0);assert.equal(r.states[0].tailError,0);
});
