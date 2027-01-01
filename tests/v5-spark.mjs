import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {gunzipSync} from 'node:zlib';
import {exampleBytes} from '../docs/js/v5/example.js';
import {inferSpark, prepareSpark} from '../docs/js/v5/spark.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {addManualPlays} from '../docs/tizhi/js/v5-import.js';
import {transactionFixture} from './fixtures/v5-profile-store.mjs';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';

// whitebox-distill-r2/full-20270101-080037-415341, CPU MiniSSM.eval().
// charts.parse -> divide relative heads and tails by rate -> evaluate.predict.
// Only OD and [delta ms, lane, duration or -1 for a tap] from the 16 dev maps.
const maps = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/v5-spark.json.gz', import.meta.url))));
const settings = [[.75], [1], [1.5], [2], [1.23,6.7], [.25,0], [4,10]];
const torch = {
  545786: [4.672794342041016, 5.4551310539245605, 7.704211711883545, 10.24270248413086, 7.272446155548096, 3.874871253967285, 19.180776596069336],
  860217: [1.575610637664795, 1.7105512619018555, 2.192268133163452, 3.1040754318237305, 1.8228111267089844, 0.6792945861816406, 9.605233192443848],
  1545542: [7.507878303527832, 10.30241584777832, 14.321232795715332, 16.07923698425293, 11.353919982910156, 1.95540189743042, 18.255958557128906],
  2183959: [5.3891730308532715, 7.760158538818359, 12.277711868286133, 15.048823356628418, 9.411611557006836, 1.693732738494873, 18.363481521606445],
  3261950: [7.126401424407959, 9.669002532958984, 13.722709655761719, 16.00446319580078, 11.90176010131836, 2.5267152786254883, 19.716190338134766],
  3261954: [4.981830596923828, 6.886621475219727, 11.016339302062988, 14.082056999206543, 9.092881202697754, 2.0125844478607178, 19.0172176361084],
  3441137: [0.33753347396850586, 0.33159589767456055, 0.3339548110961914, 0.3589162826538086, 0.6050677299499512, 0, 3.156953811645508],
  3909140: [6.11789608001709, 8.500178337097168, 12.918094635009766, 15.845433235168457, 9.99427604675293, 2.3227622509002686, 18.870285034179688],
  4317897: [5.853246212005615, 8.460530281066895, 13.611988067626953, 16.368824005126953, 10.585002899169922, 2.1100564002990723, 19.550981521606445],
  4531073: [1.8888461589813232, 2.337367534637451, 3.939168691635132, 6.220114707946777, 2.8180766105651855, 0.7627449035644531, 15.876554489135742],
  5101283: [5.906837463378906, 7.916930198669434, 12.499503135681152, 15.880995750427246, 9.975099563598633, 2.8959596157073975, 19.504154205322266],
  5222891: [1.4256391525268555, 1.450411319732666, 1.5312819480895996, 1.6461620330810547, 1.4497604370117188, 0.5125946998596191, 4.041932582855225],
  5318882: [5.197972774505615, 7.006636619567871, 11.421693801879883, 15.080636024475098, 8.882055282592773, 2.192241668701172, 19.219100952148438],
  5621568: [2.8532402515411377, 3.7725934982299805, 6.442468643188477, 9.833642959594727, 4.7527875900268555, 1.2965970039367676, 17.525447845458984],
  5687485: [0.5108833312988281, 0.501471996307373, 0.49944353103637695, 0.512718677520752, 0.5811681747436523, 0, 2.819340705871582],
  5723395: [6.352434158325195, 8.993952751159668, 13.628654479980469, 16.19826889038086, 10.876358032226562, 2.3319194316864014, 19.060157775878906],
  example: [4.194622993469238, 5.62549352645874, 9.225914001464844, 12.470930099487305, 6.890906810760498, 1.6727705001831055, 17.90277099609375],
};

function osu(id) {
  if (id === 'example') return new TextDecoder().decode(exampleBytes());
  const [od, events] = maps[id];
  let t = 0;
  return ['osu file format v14', '[General]', 'Mode:3', '[Difficulty]', 'CircleSize:4',
    'OverallDifficulty:'+od, '[HitObjects]', ...events.map(([dt,c,d]) => {
      t += dt;
      return [64+128*c,192,t,d < 0 ? '1,0,0:0:0:0:' : '128,0,'+(t+d)+':0:0:0:0:'].join(',');
    })].join('\n');
}

function synthetic(notes) {
  return ['osu file format v14','[General]','Mode:3','[Difficulty]','CircleSize:4',
    'OverallDifficulty:8','[HitObjects]',...notes.map(([t,c,d]) =>
      [64+128*c,192,t,d == null ? '1,0,0' : '128,0,'+(t+d)].join(','))].join('\n');
}

// CPU MiniSSM references for generated geometry, independent of the dev-map fixture.
test('1–5 coincident-length holds, long releases and the eight-head preview boundary', async () => {
  const short = [1.9364526272,3.2385303974,3.4262712002,3.6372072697,3.4674408436];
  for (const [i,expected] of short.entries()) {
    const notes = Array.from({length:i+1},(_,j) => [135*j,j%4,0]);
    const result = await inferSpark(synthetic(notes));
    assert.ok(Math.abs(result.star_pub-expected) < 1e-5);
    const [row] = result.segments;
    assert.equal(row.nObj,i+1);
    assert.ok(row.hardest && row.sparse && row.end_ms > 0 && row.star_pub === result.star_pub);
  }
  for (const [duration,normal,slow,fast] of [[380,5.5026268959,3.9779503345,12.4796762466],
    [0,1.8200902939,.4760928154,10.3796825409]]) {
    const run = prepareSpark(synthetic(Array.from({length:175},(_,i) => [i*130,i%4,duration])));
    for (const [rate,odOverride,expected] of [[1,null,normal],[.25,0,slow],[4,10,fast]]) {
      const result = await run(rate,{odOverride});
      assert.ok(Math.abs(result.star_pub-expected) < 1e-5);
      assert.equal(result.segments.at(-1).end_ms,(174*130+duration)/rate);
    }
  }
  const preview = Array.from({length:90},(_,i) => [[i*125,0],[i*130,1,11]]).flat();
  assert.ok(Math.abs((await inferSpark(synthetic(preview))).star_pub-8.5578050613) < 1e-5);
  const ties = [[0,0],[0,0,0],[0,0,150],[0,3,130],[0,1,150],[20,1,130],[90,2],[110,2,110]];
  const repeated = await inferSpark(synthetic([...ties,...ties.reverse()]));
  assert.ok(Math.abs(repeated.star_pub-20.5078029633) < 1e-5);
  assert.equal(repeated.segments[0].nObj,16);
});

test('10 s windows exclude the right edge except on the final window and preserve empty gaps', async () => {
  const notes = [0,11,12,10000,25000,30000,40000].map(t => [t,t%3]);
  const {segments} = await inferSpark(synthetic(notes));
  assert.deepEqual(segments.map(x=>x.nObj),[3,1,1,0,1,2,2]);
  assert.equal(segments[3].star_pub,null);
  assert.ok(segments[0].hardest && segments.every(r => r.sparse));
  assert.ok(Math.abs(segments.at(-1).star_pub-2.1155048107) < 1e-5);
});

test('large mixed charts keep all heads and the last tail at extreme speeds', async () => {
  for (const [length,rate,odOverride,expected] of [[10000,4,10,19.5614509583],[40000,.25,0,2.8416867256]]) {
    const notes = Array.from({length},(_,i) => [i*51,i%4,i%2 ? 125 : null]);
    const result = await inferSpark(synthetic(notes),rate,{odOverride});
    assert.ok(Math.abs(result.star_pub-expected) < 1e-5);
    assert.equal(result.segments.at(-1).end_ms,((length-1)*51+125)/rate);
    assert.equal(result.segments.filter(row => row.hardest).length,1);
  }
});

test('Spark FP32 export, PyTorch public stars and reflection (rice, LN, jack, vibro)', async t => {
  const blob = readFileSync(new URL('../docs/js/v5/model/weights_v5_spark_fp32.bin',import.meta.url));
  assert.equal(blob.length, 8+3692*4);
  assert.equal(createHash('sha256').update(blob).digest('hex'),
    '76cb0cf41edaa3234e5d2e08c687c1996fc45753e78014443d1588143145b189');
  let max = 0, mirror = 0;
  for (const [id,expected] of Object.entries(torch)) {
    const text = osu(id), infer = prepareSpark(text);
    const flip = prepareSpark(text.replace(/^(64|192|320|448),/gm, (_,x) => (512-x)+','));
    for (const [i,[rate,odOverride]] of settings.entries()) {
      const {star_pub} = await infer(rate,{odOverride,detail:false});
      const reflected = await flip(rate,{odOverride,detail:false});
      const error = Math.abs(star_pub-expected[i]), diff = Math.abs(star_pub-reflected.star_pub);
      max = Math.max(max,error);
      mirror = Math.max(mirror,diff);
      assert.ok(error < 1e-5 && diff < 1e-5, JSON.stringify({id,rate,odOverride,star_pub,error,diff}));
    }
  }
  t.diagnostic('119 cases · max PyTorch error ' + max + ' · max mirror difference ' + mirror);
});

test('Spark segments use 10 s windows in playback time and retain the chart context', async () => {
  const r = await inferSpark(exampleBytes());
  assert.equal(r.model,'v5-spark');
  assert.equal(r.isSpark,true);
  for (const key of ['v','s','g','z_dan_pub']) assert.equal(r[key],null);
  const rows = r.segments;
  assert.equal(rows[0].start_ms,0);
  assert.equal(rows[1].start_ms,5000);
  assert.ok(rows.every(x => x.end_ms-x.start_ms === 10000));
  // Independent roots.solve_knots on 320 ms centres in [0,10000).
  assert.ok(Math.abs(rows[0].star_pub-4.196236645955429) < 1e-5);
  assert.equal(rows.filter(x => x.hardest).length,1);
  assert.equal(rows.find(x => x.hardest).star_pub,Math.max(...rows.map(x => x.star_pub)));
  const fast = await inferSpark(exampleBytes(),2);
  assert.equal(fast.segments.at(-1).end_ms,rows.at(-1).end_ms/2);
});

test('Spark handles blank lines, BOM, CR, CRLF, permutations, malformed objects and settings', async () => {
  const text = osu('545786'), [head,body] = text.split('[HitObjects]');
  for (const eol of ['\r','\r\n','\n']) {
    const input = '\ufeff'+head+'[HitObjects]\n// comment\n'+body.split('\n').reverse().join('\n')+'\n[End]';
    const r = await inferSpark(input.replaceAll('\n',eol+'  '+eol));
    assert.ok(Math.abs(r.star_pub-torch[545786][1]) < 1e-5);
  }
  for (const bad of ['',text.replace('Mode:3','Mode:0'),text.replace('Size:4','Size:7'),
    text.replace('OverallDifficulty:', 'OD:'),head,...['', 'x', '513,0,10,1,0', '128,0,,1,0',
      '128,0,10,2,0','128,0,10,128,0', '0,0,10,128,0,8:', '0,0,10,1.0,0',
      '64,0,10,4294967297,0','64,0,10,128,0,Infinity:', '64,0,0,128,0,86400001:'
    ].map(s => head+'[HitObjects]\n'+s)])
    await assert.rejects(inferSpark(bad),/[\u4e00-\u9fff]/);
  for (const od of ['','-1','1e999','NaN','13'])
    await assert.rejects(inferSpark(text.replace(/OverallDifficulty:.*/, 'OverallDifficulty:'+od)),/OD/);
  for (const rate of [NaN,.24,4.01,Infinity,'1']) await assert.rejects(inferSpark(text,rate),/倍速/);
  for (const odOverride of [NaN,-1,11,Infinity,'8']) await assert.rejects(inferSpark(text,1,{odOverride}),/OD/);
});

test('profile writes reject Spark even for mixed transactions and manual submissions', async t => {
  const store = await openProfileStore({indexedDB:null, name:'spark-guard'});
  t.after(() => store.close());
  const rating = await inferSpark(exampleBytes());
  await assert.rejects(store.putRating('a',1,rating),/Spark/);
  await assert.rejects(store.putRatings([{md5:'b',rate:1,rating:{star_pub:2}},
    {md5:'a',rate:1,rating:{mode:'spark',star_pub:3}}]),/Spark/);
  await assert.rejects(store.putPlays([{id:'x',rating}]),/Spark/);
  const snapshot = {player:'A', plays:[{id:'good',rating:{star_pub:2}}],
    profile:{level:2}, ratings:[{md5:'b',rate:1,rating:{star_pub:2}}]};
  await assert.rejects(store.saveSnapshot({...snapshot, plays:[...snapshot.plays, {id:'x',rating}]}), /Spark/);
  await assert.rejects(store.saveSnapshot({...snapshot, ratings:[...snapshot.ratings,
    {md5:'a',rate:1,rating:{model:'v5-spark',star_pub:3}}]}), /Spark/);
  assert.equal(await store.getPlayer(), null);
  assert.equal(await store.getProfile(), null);
  assert.equal(await store.getRevision(), 0);
  await assert.rejects(addManualPlays([{rating,acc:96}],{store}),/星数/);
  assert.ok(!(await store.getRating('a',1)) && !(await store.getRating('b',1)));
  assert.deepEqual(await store.listPlays(),[]);
});

for (const persistent of [false,true]) {
  const backend = persistent ? 'IndexedDB' : 'memory';
  test(backend + ' snapshots and cache writes isolate their checked ratings from later mutations', async t => {
    const store = await openProfileStore({indexedDB:persistent ? transactionFixture() : null, name:t.name});
    t.after(() => store.close());
    const valid = {star_pub:5, s:1, g:.2, v:[1,2,3,4]};
    const spark = {star_pub:7, isSpark:true, mode:'spark', model:'v5-spark'};
    for (const id of ['sync','microtask']) {
      const plays = [{id, rating:structuredClone(valid)}];
      const ratings = [{md5:id, rate:1, rating:structuredClone(valid)}];
      const cache = [{md5:id, rate:2, rating:structuredClone(valid)}];
      const change = () => {
        plays[0].rating = spark;
        Object.assign(ratings[0].rating, spark);
        cache[0].rating.v[0] = 42;
        Object.assign(cache[0].rating, spark);
      };
      if (id === 'microtask') queueMicrotask(change);
      const saving = store.saveSnapshot({player:'Name', plays, ratings, profile:{level:5}});
      const caching = store.putRatings(cache);
      if (id === 'sync') change();
      await Promise.all([saving,caching]);
      assert.deepEqual((await store.listPlays()).find(p => p.id === id).rating, valid);
      assert.deepEqual(await store.getRatings([{md5:id,rate:1}, {md5:id,rate:2}]), [valid,valid]);
    }
  });
  test(backend + ' manual submissions reject Spark mode and model even without isSpark', async t => {
    const store = await openProfileStore({indexedDB:persistent ? transactionFixture() : null, name:t.name});
    t.after(() => store.close());
    const valid = {star_pub:4, s:1, g:.2, v:[1,2,3,4]};
    for (const marker of [{mode:'spark'}, {model:'v5-spark'}]) {
      const rating = {...valid, ...marker};
      await assert.rejects(addManualPlays([{rating:valid,acc:95},{rating,acc:96}], {store}), /星数|Spark/);
      await assert.rejects(store.putRating('map', 1, rating), /Spark/);
      await assert.rejects(store.saveSnapshot({plays:[{id:'p',rating}]}), /Spark/);
    }
    assert.equal(await store.getRevision(), 0);
    assert.equal(await store.getProfile(), null);
    assert.deepEqual(await store.listPlays(), []);
  });
}

test('switching to Spark bypasses a blocked full load and prevents its follow-up fetch', async t => {
  const port = {postMessage:m => queueMicrotask(() => handle(m)), terminate() {}};
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let downloads = 0, attempts = 0;
  const handle = createWorkerHandler({
    postMessage:data => port.onmessage({data}),
    async runtimeFactory({fetch}) {
      if (++attempts === 1) {
        started.resolve();
        await release.promise;
        await fetch('s17');
      }
      return {prepareChart:() => ({infer:() => ({star_pub:11})})};
    },
  });
  const client = new V5WorkerClient({worker:port,runtimeOptions:{fetch:() => { downloads++; }}});
  t.after(() => { release.resolve(); client.close(); });
  await client.registerChart('a',exampleBytes());
  const pending = assert.rejects(client.infer('a'),{name:'AbortError'});
  await started.promise;
  client.setSparkMode(true);
  await pending;
  assert.ok((await client.infer('a')).isSpark);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads,0);
  client.setSparkMode(false);
  assert.equal((await client.infer('a')).star_pub,11);
});

test('switching modes separates totals, details and catalog hits, including previously cached speeds', async t => {
  const port = {postMessage:m => queueMicrotask(() => handle(m)), terminate() {}};
  let engines = 0, directories = 0, helpers = 0;
  const handle = createWorkerHandler({
    postMessage:data => port.onmessage({data}),
    runtimeFactory() {
      engines++;
      return {prepareChart:() => ({infer:rate => ({star_pub:100+rate, v:[0,0,0,0]})})};
    },
    catalogFactory() {
      directories++;
      return {lookup:() => ({star_pub:80}), curve:() => [{rate:1.5,star_pub:80}]};
    },
    helperFactory() { helpers++; throw Error('Unexpected WASM helper'); },
  });
  const client = new V5WorkerClient({worker:port});
  t.after(() => client.close());
  await client.registerChart('A',exampleBytes());
  await client.registerChart('B',new TextEncoder().encode(osu('545786').replaceAll('\n','\r')));
  client.setSparkMode(true);
  await assert.rejects(client.infer('missing'),/导入/);
  await assert.rejects(client.curve('missing',[1]),/导入/);
  const rows = await client.batch(['A','B']);
  assert.ok(rows.every(r => r.rating.isSpark && !r.rating.segments));
  const chart = await client.infer('A',1,{detail:true});
  assert.ok(chart.isSpark && chart.segments.length > 1);
  const curve = await client.curve('A',[1,1.5,2]);
  assert.ok(curve.every(r => r.rating.isSpark && r.rating.v === null));
  for (const options of [{scope:'manual'},{scope:'history'},{dual:true}])
    await assert.rejects(client.infer('A',1,options),/完整版/);
  await assert.rejects(client.legacy('A',1,{model:'v4'}),/完整版/);
  assert.deepEqual([engines,directories,helpers],[0,0,0]);
  assert.equal((await client.infer('A',1,{catalog:true})).star_pub,80);
  client.setSparkMode(false);
  assert.equal((await client.infer('A',1,{detail:true})).star_pub,101);
  assert.equal((await client.curve('A',[1.5]))[0].rating.star_pub,80);
  const comparison = await client.legacy('A',4,{model:'v5-spark',od:10});
  assert.ok(Math.abs(comparison.star-torch.example[6]) < 1e-5);
  client.setSparkMode(true);
  assert.deepEqual(await client.infer('A',1,{detail:true}),chart);
  assert.deepEqual(await client.curve('A',[1,1.5,2]),curve);
  assert.deepEqual([engines,directories,helpers],[1,1,0]);
});
