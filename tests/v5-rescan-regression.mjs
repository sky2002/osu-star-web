import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {exampleBytes} from '../docs/js/v5/example.js';
import {normalizeParams} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {chartRecord} from '../docs/js/v5/worker-files.js';
import {saveCalibration} from '../docs/tizhi/js/v5-calibration.js';
import {loadDan5Describer} from '../docs/tizhi/js/v5-dan5-catalog.js';
import {createDan5Panel} from '../docs/tizhi/js/v5-dan5-panel.js';
import {importHistory, refreshHistory} from '../docs/tizhi/js/v5-import.js';
import {rejudgeLazer} from '../docs/tizhi/js/v5-import-reader.js';
import {wireUnranked} from '../docs/tizhi/js/v5-unranked-panel.js';
import {runUnranked} from '../docs/tizhi/js/v5-unranked.js';

const params = normalizeParams(JSON.parse(await readFile(
  new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url))));
const bytes = exampleBytes(), file = new File([bytes], 'map.osu');
const {md5, n_obj, n_ln, title, version} = chartRecord(bytes).chart;
const dan5 = (await loadDan5Describer())(bytes, md5);
const rating = {star_pub:5, star_hm:4, g:0, v:[0,0,0,0], s:1, z_dan_pub:5.2};
const cached = {...rating, star_nat:4, z_dan:4.2, md5, n_obj, n_ln, screened:true, source:'unranked'};
const play = {id:'old', source:'stable', ratingSource:'unranked', at:Date.UTC(2025, 0, 1), acc:97,
  rate:.85, md5, rating, total:n_obj, verifiedTotal:n_obj, ratioV1:.97, ratioApp:.96, accV2:.968};
const noCompute = () => assert.fail('A verified play already has its exact speed reading');
async function setup(t, plays = [play]) {
  const store = await openProfileStore({name:t.name, indexedDB:null});
  t.after(() => store.close());
  if (plays.length) await store.saveSnapshot({player:'A', plays});
  return {store, params, createClient:noCompute};
}

test('a verified custom speed only needs geometry even with an older partial cache', async t => {
  const ctx = await setup(t), {store} = ctx;
  await store.putRating(md5, play.rate, {...rating, md5, rate:play.rate, source:'unranked', screened:true});
  const {profile} = await refreshHistory(ctx);
  const calibrated = await saveCalibration({...ctx,profile}, .15);
  const result = await runUnranked([file], ctx);
  assert.equal(result.computed, 0);
  assert.deepEqual(await store.listPlays(), [{...play, title, version, rating:{...rating, dan5}}]);
  const hit = await store.getRating(md5, play.rate);
  assert.deepEqual(hit.dan5, dan5);
  assert.deepEqual([hit.n_obj, hit.n_ln], [n_obj, n_ln]);
  assert.deepEqual(await store.getProfile(), calibrated);
});

test('1x prewarm restores missing geometry to a verified custom speed with no separate cache', async t => {
  const ctx = await setup(t), {store} = ctx;
  await store.putRating(md5, 1, {...cached, rate:1, z_dan_pub:6});
  await runUnranked([file], {...ctx, mode:'all'});
  assert.deepEqual(await store.listPlays(), [{...play, title, version, rating:{...rating, dan5}}]);
  assert.deepEqual((await store.getRating(md5, 1)).dan5, dan5);
});

test('a name-only rescan fills the verified play and cache without inference or refit', async t => {
  const old = {...play, title, rating:{...rating, dan5}};
  const ctx = await setup(t, [old]), {store} = ctx;
  await store.putRating(md5, old.rate, {...cached, title, dan5, rate:old.rate});
  const {profile} = await refreshHistory(ctx);
  const save = t.mock.method(store, 'saveSnapshot');
  const stats = await runUnranked([file], ctx);
  assert.equal(stats.computed, 0);
  assert.deepEqual(await store.listPlays(), [{...old, version}]);
  assert.equal((await store.getRating(md5, old.rate)).version, version);
  assert.equal(save.mock.calls.length, 1);
  assert.equal(save.mock.calls[0].arguments[0].profile, undefined);
  assert.deepEqual(await store.getProfile(), profile);
});

test('a prior star-only play with geometry and difficulty still needs the personal features at its own speed', async t => {
  const {s, v, ...stars} = rating;
  const ctx = await setup(t, [{...play, rating:{...stars, dan5}}]);
  const rates = [];
  const result = await runUnranked([file], {...ctx, createClient:() => ({
    importFiles:async () => ({charts:[chartRecord(bytes).chart]}),
    async infer(id, rate) { rates.push([id, rate]); return cached; },
    close() {},
  })});
  assert.equal(result.computed, 1);
  assert.deepEqual(rates, [[md5, play.rate]]);
  assert.deepEqual((await ctx.store.listPlays())[0].rating, {...rating, dan5});
});

test('prewarming older verified charts without provenance protects the geometry from main-page detail writes', async t => {
  const modelVersion = 's17-da70da5a/e86e7802cd6ab1f8ab5c9a27a84062ccbd4bca3e47a98add928f80cc581980f2';
  const store = await openProfileStore({name:t.name, modelVersion, indexedDB:null});
  t.after(() => store.close());
  const {source, ...older} = cached;
  await store.putRating(md5, 1, {...older, rate:1});
  await runUnranked([file], {store, params, mode:'all', createClient:noCompute});
  await store.putRating(md5, 1, {star_pub:7});
  assert.deepEqual((await store.getRating(md5, 1)).dan5, dan5);
});

const data = join(process.env.V5_REFERENCE_ROOT ?? fileURLToPath(new URL('../../osu-diff', import.meta.url)), 'data');
const official = join(data, 'crowd-chart-model-20261009/osu/193127.osu');
const ranked = {...play, md5:'2af9474cdc00229d9cbc30b7a5d9dd57', total:422, verifiedTotal:422, rate:1.17};
if (existsSync(official)) test('a catalog custom speed missing its cached difficulty is restored at exactly that speed', async t => {
  const ctx = await setup(t, [{...ranked, rating:{...rating, z_dan_pub:undefined}}]);
  const map = await readFile(official);
  const rates = [];
  const result = await runUnranked([new File([map], 'ranked.osu')], {...ctx, createClient:() => ({
    importFiles:async () => ({charts:[chartRecord(map).chart]}),
    async infer(id, rate) { rates.push([id, rate]); return {...cached, z_dan_pub:6.25}; },
    close() {},
  })});
  assert.equal(result.computed, 1);
  assert.deepEqual(rates, [[ranked.md5, ranked.rate]]);
  assert.deepEqual((await ctx.store.listPlays())[0].rating, {...rating, z_dan_pub:6.25});
});

const sdk = join(data, 'cache/lazer-realm-wasm-r1/v5');
const names = ['client_53.realm', 'e31470b64bc682a60675a79afad2aac9b69d27edf3fe1010eecca48a7dc9cc6b',
  '070e1f5909b818d8427a7cc71fb8a90bb26bb7d477c3a3476b8ce91257671727'];
const linked = existsSync(sdk) && (await readdir(sdk)).find(dir =>
  dir.startsWith('run-') && names.every(name => existsSync(join(sdk, dir, name))));
if (linked) test('a geometry-only rescan still rejudges the matching Realm replay without recomputing stars', async t => {
  const ctx = await setup(t, []), {store} = ctx;
  const [db, map, replay] = await Promise.all(names.map(async name => new File([await readFile(join(sdk, linked, name))], name)));
  const raw = await map.arrayBuffer(), {chart} = chartRecord(raw);
  const {md5, n_obj, n_ln} = chart;
  await store.putRating(md5, .85, {...cached, md5, n_obj, n_ln, rate:.85});
  const {plays:[before]} = await importHistory([db], {...ctx, choosePlayer:() => 'Replay fixture'});
  assert.equal(before.rating.z_dan_pub, rating.z_dan_pub);
  assert.equal(before.sourceKind, 'lazer-counts');
  const result = await runUnranked([map,replay], {...ctx, createClient:() => ({
    importFiles:async () => ({charts:[chart]}), infer:noCompute,
    rejudgeLazer:(_, inputs) => rejudgeLazer(raw, inputs), close() {},
  })});
  const [after] = await store.listPlays();
  assert.equal(result.computed, 0);
  assert.equal(after.sourceKind, 'lazer-rejudge');
  assert.ok(Math.abs(after.acc - 800 / 9) < 1e-7);
  assert.ok(Number.isFinite(after.accV2) && after.accV2 !== before.accV2);
  assert.deepEqual([after.ratioV1, after.ratioApp], [before.ratioV1, before.ratioApp]);
  assert.ok(after.rating.dan5);
});

test('the dan prompt enables a targeted rescan with zero missing stars and no stale action after switching', async t => {
  class Element {
    append() {}
    replaceChildren() {}
    setAttribute() {}
    insertAdjacentHTML() {}
    scrollIntoView() {}
    focus() {}
    click() { return this.onclick(); }
  }
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  }
  Object.assign(globalThis, {document:{getElementById:get, createElement:() => new Element()},
    window:new EventTarget(), location:{hash:''}, matchMedia:() => ({matches:true})});
  t.after(() => { for (const k of ['document','window','location','matchMedia']) delete globalThis[k]; });
  const context = await setup(t), pending = wireUnranked(context), panel = createDan5Panel(context);
  get('unranked-pending').checked = true;
  async function render(row) {
    const state = {plays:[row], matched:1, profile:{level:5, u:[0,0,0,0]}, params};
    pending(state);
    await panel(state);
    assert.equal(get('dan5-error').hidden, true);
    assert.equal(get('unranked-count').textContent, 0);
  }
  for (const row of [play, {...play, rating:{...rating, dan5, z_dan_pub:undefined}},
    {...ranked, rating:{...rating, z_dan_pub:undefined}}]) {
    await render(row);
    assert.equal(get('dan5-tip').hidden, false);
    assert.ok(!get('dan5-scan').hidden);
    await get('dan5-scan').click();
    assert.equal(get('unranked-choose').disabled, false);
  }
  await render({...ranked, rate:1});
  assert.equal(get('unranked-choose').disabled, true);
  assert.equal(get('dan5-scan').hidden, true);
  await render(play);
  assert.equal(get('dan5-scan').hidden, false);
});
