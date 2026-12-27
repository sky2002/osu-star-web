import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createV5Runtime, DEFAULT_WASM_BASE_URL} from '../docs/js/v5/wasm-loader.js';
import {exampleBytes, exampleCurve} from '../docs/js/v5/example.js';
import {missingRates, rateBounds, selectRate, selectableRates} from '../docs/js/v5/rates.js';
import {estimateDan} from '../docs/js/v5/dan-scale.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {addManualPlays} from '../docs/tizhi/js/v5-import.js';
import {importAnonymousProfile, normalizeParams, predictAccuracy} from '../docs/js/v5/personal-predictor.js';

const fromModel = name => new URL(name,DEFAULT_WASM_BASE_URL);
const json = async name => JSON.parse(await readFile(fromModel(name),'utf8'));

function checkResume(grid, expectedSize) {
  const points = new Map();
  for (const rate of grid) points.set(rate,1);
  const available = selectableRates(grid.map(rate=>({rate})));
  assert.ok(!available.includes(.625));
  assert.equal(selectRate(1.36,available),1.25);
  assert.equal(selectRate(1.26,available,1),1.50);
  assert.equal(selectRate(1.24,available,-1),1);
  assert.equal(selectRate(1.36),1.36);
  const partial = missingRates(points).rates.slice(0,4);
  assert.ok(partial.every(speed => Number.isInteger(speed*4)));
  for (const speed of partial) points.set(speed,1);
  const {rates,fine} = missingRates(points);
  assert.ok(!fine && rates.every(r => !points.has(r)));
  for (const speed of rates) points.set(speed,1);
  const rest = missingRates(points);
  assert.equal(rest.fine,true);
  assert.equal(rest.rates.length,300);
  for (const speed of rest.rates) points.set(speed,1);
  assert.equal(points.size,expectedSize);
  assert.equal(missingRates(points).rates.length,0);
}

test('W8 seven measured rates snap exactly and resume to the full 376-point grid', async () => {
  const {config} = await json('catalog/manifest.json');
  assert.deepEqual(config.grid,[.5,.75,1,1.25,1.5,1.75,2]);
  assert.deepEqual(rateBounds(config.grid),{min:.5,max:2,step:.25});
  assert.deepEqual(rateBounds(),{min:.25,max:4,step:.01});
  assert.deepEqual(rateBounds([.5,1,1.25,2]),{min:.5,max:2,step:.01});
  assert.deepEqual(selectableRates(config.grid.map(rate=>({rate}))),config.grid);
  assert.equal(selectRate(.25,config.grid),.5);
  assert.equal(selectRate(4,config.grid),2);
  checkResume(config.grid,376);
});

test('earlier R15 curves retain four eighth steps separate from the 376 UI ticks', () => {
  checkResume([.25,.5,.625,.75,.875,1,1.125,1.25,1.375,1.5,1.75,2,2.5,3,4],380);
});

test('real Emscripten glue can only instantiate verified bytes even without a secondary file URL', async t => {
  const cache = new Map(), seen = [];
  const cacheStorage = {async open() {return {
    match:async key => cache.get(key)?.clone(),
    put:async (key,response) => cache.set(key,response.clone()),
  };}};
  const simd = true;
  const {default:factory} = await import(fromModel('ssm_v5_fp32_simd.mjs'));
  const options = {
    simd,cacheStorage,
    moduleFactory: opts => factory({...opts, locateFile:()=>{ throw Error('glue attempted a second read'); }}),
    fetch:async url=>{
      seen.push(url);
      return new Response(await readFile(new URL(url)));
    },
  };
  const rt = await createV5Runtime(options);
  t.after(()=>rt.dispose());
  const result = await rt.infer(exampleBytes(),1,{detail:true});
  assert.ok(result.segments.some(s=>s.hardest && s.start_ms === 60000));
  assert.ok(Math.abs(result.star_pub-exampleCurve().find(x=>x.rate===1).star_pub)<1e-5);
  const cached = await createV5Runtime(options);
  t.after(()=>cached.dispose());
  assert.equal((await cached.infer(exampleBytes(),1)).star_pub,result.star_pub);
  assert.equal(seen.length,2);
  assert.ok(seen[0].endsWith('simd.wasm') && seen[1].includes('s17'));
  const dual = await cached.infer(exampleBytes(),1,{dual:true});
  assert.equal(seen.length,3);
  assert.ok(seen[2].includes('s29'));
  const refs = await json('dan-references-v5.json');
  assert.notEqual(dual.star_pub,result.star_pub);
  assert.deepEqual(estimateDan(dual,refs),estimateDan(result,refs));
});

test('V5 frozen parameters → manual plays → another view of the profile → anonymous file',async t=>{
  const params = normalizeParams(await json('frozen_v5_plugin_params.json'));
  const options = {indexedDB:null, name:t.name, modelVersion:params.version};
  const main = await openProfileStore(options), journal = await openProfileStore(options);
  const runtime = await createV5Runtime({fetch:async u=>new Response(await readFile(new URL(u)))});
  t.after(()=>{main.close();journal.close();runtime.dispose();});
  const chart = await runtime.prepareChart(exampleBytes());
  const rows = [];
  for (const [i,rate] of [.75,.92,1,1.15,1.50].entries()) {
    rows.push({title:'local-test-map',rating:await chart.infer(rate),acc:99-3*i,rate});
  }
  const profile = await addManualPlays(rows,{store:main,params});
  assert.equal(profile.matched,5);
  const text = await journal.exportProfile();
  assert.doesNotMatch(text,/local-test-map|manual:|history|plays|md5/);
  const imported = importAnonymousProfile(text);
  const target = await chart.infer(1.28);
  for (const method of ['P1_prior','P2_prior_gh']) {
    const prediction = predictAccuracy(imported,target,{method,params});
    assert.deepEqual(prediction,predictAccuracy(profile.profile,target,{method,params}));
    assert.equal(prediction.impacts.length,4);
  }
  await journal.clear();
  assert.equal(await main.getProfile(),null);
});
