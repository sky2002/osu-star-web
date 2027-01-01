// Synthetic fixtures exercise native lazer metadata and the common ScoreV1 model.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {runInThisContext} from 'node:vm';
import {Worker as NodeWorker} from 'node:worker_threads';
import {analyseBatch,runJobs,runImportQueues,parallelism} from '../docs/tizhi/js/import-jobs.js';

for (const name of ['scores-db.js','lzma.js','osr-parser.js','mechanics-engine.js']) {
  const url=new URL(`../docs/tizhi/js/${name}`,import.meta.url);
  runInThisContext(readFileSync(url,'utf8'),{filename:url.pathname});
}
const TZ=globalThis.TZ, MD5='a'.repeat(32), HASH='b'.repeat(32), AT=Date.UTC(2026,0,1);
const NATIVE={n300:11,n100:3,n50:2,ngeki:7,nkatu:5,nmiss:1};
const ORDER=['n300','n100','n50','ngeki','nkatu','nmiss'];
const FRAMES=[{time:0,keys:0},{time:1010,keys:1},{time:1020,keys:0},{time:1500,keys:2},{time:1510,keys:0}];
function i32(n){const b=Buffer.alloc(4);b.writeInt32LE(n);return b;}
function u16(n){const b=Buffer.alloc(2);b.writeUInt16LE(n);return b;}
function i64(n){const b=Buffer.alloc(8);b.writeBigInt64LE(n);return b;}
function string(s){const b=Buffer.from(s),p=[];let n=b.length;do{p.push((n&127)|(n>127?128:0));n=Math.floor(n/128);}while(n);return Buffer.concat([Buffer.from([11,...p]),b]);}
function header({version=20200101,mods=0,player='x'}={}){
  return Buffer.concat([Buffer.from([3]),i32(version),string(MD5),string(player),string(HASH),
    ...ORDER.map(k=>u16(NATIVE[k])),i32(654321),u16(17),Buffer.from([1]),i32(mods),Buffer.from([0]),
    i64(621355968000000000n+BigInt(AT)*10000n)]);
}
const cache=new Map();
function lzma(s){if(!cache.has(s))cache.set(s,execFileSync('python',['-I','-c',
  'import lzma,sys;sys.stdout.buffer.write(lzma.compress(sys.stdin.buffer.read(),format=lzma.FORMAT_ALONE))'],
  {input:Buffer.from(s),timeout:10000,windowsHide:true}));return cache.get(s);}
function info(mods=[{acronym:'DC',settings:{speed_change:.8}}]){return {mods,
  statistics:{great:11,ok:3,meh:2,perfect:7,good:5,miss:1},maximum_statistics:{perfect:29}};}
function osr({version=30000019,mods=256,scoreInfo=info(),tail,tailLength,
              frames=lzma('0|0|0|0,1010|1|0|0,10|0|0|0,480|2|0|0,10|0|0|0,-12345|0|0|123,')}={}){
  const parts=[header({version,mods}),i32(frames.length),frames,i64(4294967299n)];
  if(version>=30000000){const t=tail??lzma(JSON.stringify(scoreInfo));parts.push(i32(tailLength??t.length),t);}
  return Buffer.concat(parts);
}

test('LZMA accepts streamed EOS and fixed lengths with or without EOS, rejecting damaged tails',()=>{
  const streamed=lzma('A'), fixed=Buffer.from(streamed);
  fixed.writeBigUInt64LE(1n,5);
  // One literal with the range coder flushed directly, no end marker.
  const bare=Buffer.from('5d00008000010000000000000000207ffc0000','hex');
  for (const data of [streamed,fixed,bare]) {
    assert.deepEqual([...TZ.decodeLzma(data)],[65]);
    const corrupt=Buffer.from(data);
    corrupt[corrupt.length-2]^=1;
    for (const bad of [corrupt,data.subarray(0,-1),Buffer.concat([data,Buffer.of(0)])])
      assert.throws(()=>TZ.decodeLzma(bad));
  }
  const missing=Buffer.from(bare);
  missing.writeBigInt64LE(-1n,5);
  assert.throws(()=>TZ.decodeLzma(missing));
});

test('collector frame checks distinguish wider mania from malformed frames through the last row',()=>{
  assert.equal(TZ.checkReplay4K(lzma('0|0|0|0,100|15|0|0,')),true);
  const wide=lzma('0|0|0|0,100|64|0|0,');
  assert.equal(TZ.checkReplay4K(wide),false);
  assert.throws(()=>TZ.decodeReplayFrames(wide),/四轨以外/);
  assert.throws(()=>TZ.checkReplay4K(lzma('0|0|0|0,100|64|0|0,incomplete,')),/字段不完整/);
});

test('lazer versions preserve native metadata and decode actual speed and mirror',()=>{
  const scoreInfo=info([{acronym:'DC',settings:{speed_change:.8}},{acronym:'MR'},
    {acronym:'AC',settings:{restart:true,minimum_accuracy:.95,accuracy_judge_mode:0}}]);
  for(const version of [30000016,30000017,30000018,30000019]){
    const r=TZ.parseReplay(osr({version,scoreInfo}));
    assert.equal(r.source,'lazer');assert.equal(r.version,version);assert.equal(r.rate,.8);
    assert.equal(r.mirror,true);assert.equal(r.at,AT);assert.deepEqual(r.counts,NATIVE);
    assert.deepEqual(r.scoreInfo,scoreInfo);assert.deepEqual(r.frames.map(({time,keys})=>({time,keys})),FRAMES);
  }
  for(const acronym of ['NM','NF','HD','FI','SD','PF','MR','4K','AC','CL']){
    const r=TZ.parseReplay(osr({mods:0,scoreInfo:info([{acronym}])}));
    assert.equal(r.rate,1);assert.equal(r.mirror,acronym==='MR');
  }
  for(const acronym of ['DT','NC','HT']){
    const rate=acronym==='HT'?.8:1.2;
    assert.equal(TZ.parseReplay(osr({scoreInfo:info([{acronym,settings:{speed_change:rate}}])})).rate,rate);
  }
  // Kills fixed legacy speed, lost native counts, ignored mirror and forged version.
});

test('bad lazer tails, invalid speeds and unsupported mods fail visibly',()=>{
  const tail=lzma(JSON.stringify(info()));
  for(const tailLength of [-1,0,tail.length-1,tail.length+1,2147483647])
    assert.throws(()=>TZ.parseReplay(osr({tail,tailLength})));
  for(const bad of [Buffer.from([1,2,3]),lzma('{"mods":')])assert.throws(()=>TZ.parseReplay(osr({tail:bad})));
  for(const speed_change of [0,-.8,null,'0.8'])for(const acronym of ['DC','DT'])
    assert.throws(()=>TZ.parseReplay(osr({scoreInfo:info([{acronym,settings:{speed_change}}])})),`${acronym}: ${speed_change}`);
  for(const acronym of ['RD','HO','CS','AS','ZZ'])assert.throws(
    ()=>TZ.parseReplay(osr({mods:0,scoreInfo:info([{acronym}])})),new RegExp(acronym));
  // Kills swallowed extension errors, defaulted invalid speeds and unknown-mod acceptance.
});

test('common rejudgement uses actual rate and mirror without changing native counts',()=>{
  const map={md5:MD5,mode:3,keys:4,od:5,notes:[{time:1000,end:1000,lane:0},{time:1500,end:1500,lane:1}]};
  for(const [rate,delay,mirror,expected] of [[.8,10,false,[2,0,0,0,0,0]],[.8,10,true,[2,0,0,0,0,0]],
    [.8,12,false,[2,0,0,0,0,0]],[.8,13,false,[1,1,0,0,0,0]],[1.2,20,false,[1,1,0,0,0,0]]]){
    const mods=[{acronym:rate<1?'DC':'DT',settings:{speed_change:rate}}];if(mirror)mods.push({acronym:'MR'});
    const replay={source:'lazer',version:30000019,mods:rate<1?256:64,rate,mirror,scoreInfo:info(mods),counts:{...NATIVE},
      frames:[{time:0,keys:0},{time:1000+delay,keys:mirror?8:1},{time:1010+delay,keys:0},{time:1500,keys:mirror?4:2},{time:1510,keys:0}]};
    const r=TZ.rejudge(replay,map);assert.deepEqual(r.counts,expected);assert.equal(r.rate,rate);
    assert.ok(Math.abs(r.states[0].headError-delay/rate)<1e-5);assert.equal(r.states[1].headError,0);
    assert.deepEqual(r.states.map(s=>s.column),mirror?[3,2]:[0,1]);assert.deepEqual(replay.counts,NATIVE);
  }
  const r=TZ.rejudge({version:20200101,mods:0,counts:NATIVE,frames:FRAMES},map);
  assert.deepEqual(r.counts,[2,0,0,0,0,0]);assert.deepEqual(r.states.map(s=>s.headError),[10,0]);
  // Kills fixed HT/DT windows, missing error scaling, ignored mirror and native-count mutation.
});

test('custom-rate local chart matches common counts and rejects raw native-only scores',()=>{
  const counts={n300:0,n100:0,n50:0,ngeki:0,nkatu:0,nmiss:3};
  const row={mode:3,version:30000019,md5:MD5,player:'x',replayHash:HASH,at:AT,mods:256,
    score:1000,combo:0,perfect:false,counts,source:'lazer',scoreInfo:info()};
  const parsed=TZ.parseCardScores({schema_version:1,scores:[row]});assert.equal(parsed.scores.length,1);
  assert.equal(parsed.scores[0].rate,.8);assert.deepEqual(parsed.scores[0].counts,counts);
  assert.throws(()=>TZ.parseCardScores({schema_version:2,scores:[row]}));
  const bad=TZ.parseCardScores({schema_version:1,scores:[{...row,md5:'bad'}]});
  assert.deepEqual(bad.scores,[]);assert.ok(bad.warnings.length>0);
  const chart={md5:MD5,keys:4,n_obj:2,n_ln:0,star:6,dt:7,ratings:{'0.8':5.25},is_sv:false,is_sb:false};
  const missing=TZ.matchScores(parsed.scores,[chart],AT+1);assert.deepEqual(missing.plays,[]);assert.ok(missing.warnings.length>0);
  const commonCounts={n300:0,n100:0,n50:0,ngeki:1,nkatu:1,nmiss:0};
  const s={...parsed.scores[0],commonCounts};const matched=TZ.matchScores([s],[chart],AT+1);
  assert.equal(matched.plays.length,1);assert.equal(matched.plays[0].rate,.8);assert.equal(matched.plays[0].star,5.25);
  assert.ok(Math.abs(matched.plays[0].acc-250/3)<1e-10);assert.deepEqual(s.counts,counts);
  // Kills native/common conflation, forced ranked-only lookup and ignored custom-rate rating.
});

test('stable headers, accuracy and historical trailer widths retain their behavior',()=>{
  const versions=[20200101,20100101,20130101], widths=[8,0,4];
  const records=versions.map((version,i)=>Buffer.concat([header({version,mods:i===2?64:0,player:`stable-${i}`}),i32(-1),Buffer.alloc(widths[i])]));
  const parsed=TZ.parseScores(Buffer.concat([i32(20250101),i32(1),string(MD5),i32(3),...records]));
  assert.deepEqual(parsed.warnings,[]);assert.equal(parsed.scores.length,3);
  for(const [i,s]of parsed.scores.entries()){
    assert.equal(s.version,versions[i]);assert.deepEqual(s.counts,NATIVE);assert.equal(s.total,29);assert.equal(s.acc,6800/87);
    assert.equal(s.at,AT);assert.equal(s.score,654321);assert.equal(s.combo,17);
  }
  const chart={md5:MD5,keys:4,n_obj:29,n_ln:0,star:6,dt:7,is_sv:false,is_sb:false};
  const matched=TZ.matchScores(parsed.scores,[chart],AT+1);assert.deepEqual(matched.plays.map(p=>p.rate),[1,1,1.5]);
  const r=TZ.parseReplay(osr({version:20200101,mods:64}));assert.equal(r.source,'stable');assert.equal(r.rate,1.5);
  assert.deepEqual(r.counts,NATIVE);
  // Kills 200-to-300 weight changes, forced 64-bit historical trailers and stable regressions.
});

// Run the browser worker entry point with real structured clones in Node.
class TestWorker {
  static requests=0;
  constructor(url,{legacyParser=false}={}) {
    const src=`
      import {parentPort} from 'node:worker_threads';
      globalThis.self={postMessage:msg=>parentPort.postMessage(msg)};
      await import(${JSON.stringify(String(url))});
      if (${legacyParser}) delete globalThis.TZ.decodeReplayFrames;
      parentPort.on('message',data=>self.onmessage({data}));`;
    this.thread=new NodeWorker(new URL('data:text/javascript,'+encodeURIComponent(src)));
    this.thread.on('message',data=>this.onmessage({data}));
  }
  postMessage(message,transfer){
    for(const {payload} of message.inputs){
      assert.equal(payload.buffer.byteLength,payload.byteLength);
      assert.ok(transfer.includes(payload.buffer));
    }
    TestWorker.requests++;
    this.thread.postMessage(message,transfer);
  }
  terminate(){this.thread.terminate();}
}

test('parallel batches match serial analysis, preserve lazy frames and reuse the per-map cache',async t=>{
  const original=globalThis.Worker;
  t.after(()=>{globalThis.Worker=original;});
  globalThis.Worker=TestWorker;
  const map={mode:3,keys:4,od:5,notes:[{time:1000,end:1000,lane:0},{time:1500,end:1500,lane:1}]};
  const maps=new Map([[MD5,map]]), replays=new Map(), scores=new Map();
  const expected=[];
  for(let i=0;i<12;i++){
    const bytes=osr(i%2 ? {} : {version:20200101,mods:0});
    const replay=TZ.parseReplay(bytes,{lazy:true});
    replay.player='fixture'+i;
    replays.set(i,replay);
    scores.set(TZ.scoreKey(replay),{...replay});
    expected.push(TZ.analyseReplay(TZ.parseReplay(bytes),map));
  }
  let end;
  assert.deepEqual(await analyseBatch({maps,replays,scores},(...args)=>end=args),[]);
  assert.deepEqual(end,[12,12]);
  assert.equal(TestWorker.requests,2);
  for(const [i,replay] of replays){
    assert.deepEqual(TZ.cachedAnalysis(replay,map),expected[i]);
    assert.equal(TZ.cachedAnalysis(replay,{...map}),null);
    assert.deepEqual(replay.frames.map(({time,keys})=>({time,keys})),FRAMES);
    const score=scores.get(TZ.scoreKey(replay));
    assert.deepEqual(score.counts,NATIVE);
    if(i%2) assert.equal(score.commonCounts.ngeki,2);
    else assert.equal(score.commonCounts,undefined);
  }
  await analyseBatch({maps,replays,scores},()=>assert.fail('cache hit was scheduled again'));
  globalThis.Worker=class {constructor(){throw Error('blocked');}};
  maps.set(MD5,{...map});
  assert.deepEqual(await analyseBatch({maps,replays,scores},()=>{}),[]);
  assert.deepEqual(TZ.cachedAnalysis(replays.get(0),maps.get(MD5)),expected[0]);
});

test('job lanes are bounded and drained before a failure returns',async()=>{
  assert.equal(parallelism(1).replays,1);
  assert.ok(parallelism(64).replays<=8 && parallelism(64).gpuRatings<=2);
  let active=0, max=0, finished=0;
  await assert.rejects(runJobs([0,1,2,3,4],2,null,async i=>{
    max=Math.max(max,++active);
    if(i===0) await new Promise(resolve=>setImmediate(resolve));
    active--;
    if(i===1)throw Error('failure');
    finished++;
  }),/failure/);
  assert.equal(max,2);
  assert.equal(active,0);
  assert.equal(finished,1);
});

test('either queue can take the released slots without restarting in-flight jobs',async()=>{
  const limits=parallelism(24,8);
  const jobs=Array.from({length:64},(_,i)=>i);
  for(const replayFirst of [true,false]){
    const initial=replayFirst ? limits.cpuRatings : limits.replays;
    const remaining=replayFirst ? limits.soloRatings : limits.soloReplays;
    let active=0, peak=0, released=false;
    const completed=[];
    const first=async extra=>{
      assert.equal(extra(),0);
      await Promise.resolve();
      released=true;
    };
    const last=extra=>runJobs(jobs,initial,null,async i=>{
      peak=Math.max(peak,++active);
      if(!released)assert.ok(active<=initial);
      await new Promise(resolve=>setImmediate(resolve));
      completed.push(i);
      active--;
    },extra);
    const results=await runImportQueues(replayFirst ? first : last,replayFirst ? last : first,limits);
    assert.ok(results.every(r=>r.status==='fulfilled'));
    assert.equal(peak,remaining);
    assert.equal(active,0);
    assert.deepEqual(completed.sort((a,b)=>a-b),jobs);
  }
});

test('a newly added lane failing still drains the rest before returning',async()=>{
  const started=[], completed=[];
  await assert.rejects(runJobs([0,1,2,3,4,5,6,7],1,null,async i=>{
    if(i===2)throw Error('late failure');
    started.push(i);
    await new Promise(resolve=>setImmediate(resolve));
    completed.push(i);
  },()=>2),/late failure/);
  assert.ok(started.includes(1) && !started.includes(4));
  assert.deepEqual(completed,started);
});

test('handoff stays inside the original worker budget and limits model copies',()=>{
  for(const cores of [1,2,4,6,8,12,24,64]) for(const memory of [null,undefined,2,4,8,16]){
    const {cpuRatings,gpuRatings,replays,soloRatings,soloReplays}=parallelism(cores,memory);
    assert.equal(gpuRatings,memory>=8 && cores>=8 ? 2 : 1);
    assert.ok(cpuRatings>=1 && cpuRatings<=2);
    assert.ok(soloRatings>=Math.max(cpuRatings,gpuRatings) && soloReplays>=replays);
    assert.ok(Math.max(soloRatings,soloReplays)<=Math.min(replays+cpuRatings,Math.max(1,cores-1)));
    assert.ok(soloRatings<=4);
    if(memory!=null && memory<=4)assert.ok(soloRatings<=2);
    if(memory!=null && memory<=2)assert.equal(soloRatings,1);
  }
});

test('real workers reproduce serial judgements, timing cells and knee across mods and holds',async t=>{
  const original=globalThis.Worker, before=TestWorker.requests;
  t.after(()=>{globalThis.Worker=original;});
  globalThis.Worker=TestWorker;
  const notes=[];
  let time=1000;
  // Supply a relaxed baseline and enough repeated-note intervals to fit a knee.
  for(let i=0;i<128;i++,time+=240){
    notes.push({time,lane:i%4,hold:i%13===0,end:time+(i%26===0?85:0)});
  }
  for(const step of [47,54,63,74,86,97,105,115,128,141,160,182,205,230,265,310,355]){
    for(let j=0;j<40;j++,time+=step) notes.push({time,lane:step%4,end:time});
    for(let j=0;j<40;j++,time+=step) notes.push({time,lane:j%2,end:time});
  }
  const map={md5:MD5,mode:3,keys:4,od:5,notes};
  const maps=new Map([[MD5,map]]), replays=new Map(), scores=new Map(), serial=[];
  const variants=[0,1<<30,256,64,512|64,1<<29].map(mods=>({version:20200101,mods}));
  variants.push({mods:0,scoreInfo:info([{acronym:'CL'}])},
    {mods:64,scoreInfo:info([{acronym:'DT',settings:{speed_change:1.2}},{acronym:'MR'}])});
  for(const [i,variant] of variants.entries()){
    const mirror=TZ.scoreConditions({...variant,source:variant.scoreInfo?'lazer':'stable'}).mirror;
    let last=0, text='0|0|0|0,';
    for(const [j,note] of notes.entries()){
      const at=note.time+j%9-4, duration=note.end-note.time || 15;
      text+=(at-last)+'|'+(1<<(mirror?3-note.lane:note.lane))+'|0|0,'+duration+'|0|0|0,';
      last=at+duration;
    }
    const bytes=osr({...variant,frames:lzma(text+'-12345|0|0|99,')});
    const replay=TZ.parseReplay(bytes,{lazy:true});
    replay.replayHash=i.toString(16).padStart(32,'0');
    serial.push({...TZ.parseReplay(bytes),replayHash:replay.replayHash});
    replays.set(i,replay);
    scores.set(TZ.scoreKey(replay),{...replay});
  }
  const expected=await TZ.mechanics(serial,maps);
  assert.ok(expected.knee.ms>0 && expected.knee.curve.length>0);
  const inline=t.mock.method(TZ,'analyseReplay');
  assert.deepEqual(await analyseBatch({maps,replays,scores},()=>{}),[]);
  assert.equal(TestWorker.requests-before,1);
  assert.equal(inline.mock.callCount(),0);
  for(const [i,replay] of replays){
    const actual=TZ.cachedAnalysis(replay,map), reference=TZ.cachedAnalysis(serial[i],map);
    assert.ok(actual.stats.cells.size>0);
    assert.deepEqual(actual.counts,reference.counts);
    assert.deepEqual(actual.stats,reference.stats);
    assert.deepEqual(replay.frames,serial[i].frames);
  }
  const parallel=await TZ.mechanics([...replays.values()],maps);
  assert.deepEqual(parallel.knee,expected.knee);
  assert.deepEqual(parallel,expected);
});

test('a worker missing the frame decoder retries the batch instead of warning on every replay',async t=>{
  const original=globalThis.Worker, before=TestWorker.requests;
  t.after(()=>{globalThis.Worker=original;});
  globalThis.Worker=class extends TestWorker {
    constructor(url){super(url,{legacyParser:true});}
  };
  const map={mode:3,keys:4,od:5,notes:[{time:1000,end:1000,lane:0},{time:1500,end:1500,lane:1}]};
  const maps=new Map([[MD5,map]]),replays=new Map(),scores=new Map();
  for(let i=0;i<4;i++){
    const replay=TZ.parseReplay(osr(),{lazy:true});
    replay.player='legacy'+i;
    replays.set(i,replay);
    scores.set(TZ.scoreKey(replay),{...replay});
  }
  const inline=t.mock.method(TZ,'analyseReplay');
  assert.deepEqual(await analyseBatch({maps,replays,scores},()=>{}),[]);
  assert.equal(TestWorker.requests-before,1);
  assert.equal(inline.mock.callCount(),4);
  assert.ok([...scores.values()].every(score=>score.commonCounts.ngeki===2));
});

function validAnalysis(){
  const timing={press:new Uint32Array(1200),tail:Array(1200).fill(0),same:0,sync:0};
  return {counts:[2,0,0,0,0,0],stats:{timing,cells:new Map()}};
}

test('one replay worker fault retries only its batch with intact original frames',async t=>{
  const original=globalThis.Worker;
  t.after(()=>{globalThis.Worker=original;});
  let sent=0;
  globalThis.Worker=class {
    postMessage(message,transfer){
      const {inputs}=structuredClone(message,{transfer});
      if(++sent===1) this.onmessageerror({});
      else this.onmessage({data:{result:inputs.map(validAnalysis)}});
    }
    terminate(){}
  };
  const replays=new Map(),scores=new Map(),maps=new Map();
  for(let i=0;i<12;i++){
    const replay=TZ.parseReplay(osr(),{lazy:true});
    replay.md5=replay.replayHash=i.toString(16).padStart(32,'0');
    replays.set(i,replay);
    scores.set(TZ.scoreKey(replay),{...replay});
    maps.set(replay.md5,{mode:3,keys:4,od:5,notes:[{time:1000,end:1000,lane:0},{time:1500,end:1500,lane:1}]});
  }
  const inline=t.mock.method(TZ,'analyseReplay');
  assert.deepEqual(await analyseBatch({maps,replays,scores},()=>{}),[]);
  assert.equal(sent,12);
  assert.equal(inline.mock.callCount(),1);
  assert.ok([...scores.values()].every(score=>score.commonCounts.ngeki===2));
});

test('incomplete batches, empty stats and invalid counts retry all eight plays before caching',async t=>{
  const original=globalThis.Worker;
  t.after(()=>{globalThis.Worker=original;});
  let tick=0;
  t.mock.method(performance,'now',()=>tick+=25);
  const inline=t.mock.method(TZ,'analyseReplay');
  const good=validAnalysis(),{timing}=good.stats;
  const brokenTiming=patch=>({...good,stats:{...good.stats,timing:{...timing,...patch}}});
  for(const broken of [[],Array(8),[null],[{...good,counts:[1,2]}],[{counts:good.counts}],
    [{...good,stats:{}}],[{...good,stats:{timing,cells:{}}}],
    ...[NaN,-1,0.5,Number.MAX_SAFE_INTEGER+1].map(n=>[{...good,counts:[n,1,2,3,4,5]}]),
    [{...good,counts:Array(6)}],[brokenTiming({press:[]})],[brokenTiming({tail:{length:1200}})],
    [brokenTiming({sync:Infinity})],[brokenTiming({same:NaN})]]){
    const urls=[],progress=[];
    let sent=0;
    globalThis.Worker=class {
      constructor(url){urls.push(url.search);}
      postMessage(message,transfer){
        const {inputs}=structuredClone(message,{transfer});
        const valid=inputs.map(()=>good);
        const result=++sent===1 ? valid :
          broken.length===1 ? [...valid.slice(0,-1),broken[0]] : broken;
        this.onmessage({data:{result}});
      }
      terminate(){}
    };
    const map={mode:3,keys:4,od:5,notes:[{time:1000,end:1000,lane:0},{time:1500,end:1500,lane:1}]};
    const maps=new Map([[MD5,map]]),replays=new Map(),scores=new Map();
    for(let i=0;i<16;i++){
      const replay=TZ.parseReplay(osr(),{lazy:true});
      replay.player='retry'+i;
      replays.set(i,replay);
      scores.set(TZ.scoreKey(replay),{...replay});
    }
    inline.mock.resetCalls();
    const warnings=await analyseBatch({maps,replays,scores},(done,total)=>progress.push([done,total]));
    assert.deepEqual(warnings,[]);
    assert.equal(sent,2);
    assert.ok(urls.length && urls.every(q=>q==='?v=2'));
    assert.deepEqual(inline.mock.calls.map(c=>c.arguments[0].player),Array.from({length:8},(_,i)=>'retry'+(8+i)));
    assert.deepEqual(progress,Array.from({length:9},(_,i)=>[8+i,16]));
    assert.ok([...scores.values()].every(s=>s.commonCounts.ngeki===2));
    for(let i=8;i<16;i++){
      const cached=TZ.cachedAnalysis(replays.get(i),map);
      assert.ok(cached.stats.cells instanceof Map);
      assert.equal(cached.stats.timing.press.reduce((a,b)=>a+b,0),2);
    }
    await analyseBatch({maps,replays,scores},()=>assert.fail('recomputed results were not cached'));
  }
});
