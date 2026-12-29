import assert from 'node:assert/strict';
import test from 'node:test';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {exampleBytes, exampleRating} from '../docs/js/v5/example.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {chartRecord} from '../docs/js/v5/worker-files.js';
import {loadDan5Catalog} from '../docs/tizhi/js/v5-dan5-catalog.js';
import {importHistory, withDan5Ratings} from '../docs/tizhi/js/v5-import.js';

const map = exampleBytes(), {md5, title, version, n_obj, n_ln} = chartRecord(map).chart;
const at = Date.UTC(2025, 0, 1);
const rate = 1.15;
const {star_pub, star_hm, s, v, g, z_dan_pub} = exampleRating(rate);
const rating = {star_pub, star_hm, s, v, g, z_dan_pub};

async function cachedContext(t) {
  const store = await openProfileStore({name:t.name, indexedDB:null});
  const worker = {terminate() {}, postMessage:message => void handle(message)};
  const handle = createWorkerHandler({
    postMessage:data => worker.onmessage({data:structuredClone(data)}),
    runtimeFactory:() => assert.fail('the exact rate is cached'),
    catalogFactory:() => ({lookupMany:rows => rows.map(() => null)}),
  });
  const client = new V5WorkerClient({worker});
  t.after(() => { store.close(); client.close(); });
  return {store, client};
}

test('journal keeps a valid difficulty in a mixed pack and repairs LN counts even on a V1 cache hit', async t => {
  const ctx = await cachedContext(t);
  assert.ok(n_ln > 0);
  await ctx.store.putRating(md5, rate, {...rating, n_obj, screened:true, source:'unranked'});
  const empty = Buffer.from('osu file format v14\n[General]\nMode:3\n[Difficulty]\nCircleSize:4\n[HitObjects]\n');
  const pack = new File([zipSync({'valid.osu':map, 'empty.osu':empty})], 'mixed.osz');
  const scores = legacy => new File([JSON.stringify([{md5, mode:3, player:'A', rate,
    at:at + Number(legacy), is_legacy:legacy, statistics:{perfect:legacy ? n_obj : n_obj + n_ln}}])], 'scores.json');
  const first = await importHistory([pack, scores(true)], ctx);
  assert.equal(first.importedCharts.length, 1);
  assert.ok(first.warnings.length);
  assert.equal(first.plays[0].rating.dan5.w.length, 5);
  assert.equal(first.plays[0].version, version);
  assert.equal((await ctx.store.getRating(md5, rate)).version, version);
  assert.equal((await ctx.store.getRating(md5, rate)).n_ln, n_ln);
  // No worker or original file on the next visit.
  const next = await importHistory([scores(false)], {store:ctx.store});
  assert.equal(next.matched, 2);
  const native = next.plays.find(p => p.ratioClient === 'lazer');
  assert.deepEqual([native.verifiedTotal, native.accV2, native.ratioV1, native.ratioApp], [n_obj+n_ln, 1, 1, 1]);
  assert.deepEqual(native.rating, first.plays[0].rating);
  assert.equal(native.version, version);
});

test('a large maps-only drop includes an old rated local chart without a provenance label', async t => {
  const ctx = await cachedContext(t);
  const old = {id:'old', md5, rate, at, source:'stable', total:n_obj, verifiedTotal:n_obj, rating, acc:97};
  const pending = {id:'other', md5:'b'.repeat(32), source:'stable', rate:1, total:20, at, acc:95};
  await ctx.store.putPlays([old, pending]);
  await ctx.store.putRating(md5, rate, {...rating, n_obj, n_ln, screened:true, source:'unranked'});
  const files = Array.from({length:128}, (_, i) => new File(['unrelated'], i + '.osu'));
  files.push(new File([map], 'map.osu'));
  const result = await importHistory(files, ctx);
  assert.equal(result.importedCharts.length, 1);
  assert.equal(result.pending, 1);
  const [saved] = await ctx.store.listPlays();
  assert.equal(saved.rating.dan5.w.length, 5);
  assert.deepEqual(saved, {...old, title, version, rating:{...rating, dan5:saved.rating.dan5}});
});

test('hydration restores missing axes at the exact speed even if an old row already has z', async () => {
  const md5 = '2af9474cdc00229d9cbc30b7a5d9dd57', catalog = await loadDan5Catalog();
  const rows = [.75, 1, 1.5].map(rate => ({md5, rate, source:'stable', rating:{star_pub, z_dan_pub:rate+4}}));
  const original = structuredClone(rows);
  const store = {getRatings:async requests => requests.map(({rate}) => ({md5, rate, z_dan_pub:rate+4}))};
  const client = {async lookupMany(requests) {
    assert.deepEqual(requests.map(r => r.rate), [.75, 1, 1.5]);
    return requests.map(({rate}) => ({md5, rate, v, s:rate, z_dan_pub:rate+4}));
  }};
  const view = await withDan5Ratings(rows, {store,client}, catalog);
  assert.deepEqual(view.map(p => [p.rating.s, p.rating.z_dan_pub]), [[.75,4.75],[1,5],[1.5,5.5]]);
  assert.deepEqual(rows, original);
});
