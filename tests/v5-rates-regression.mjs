import assert from 'node:assert/strict';
import test from 'node:test';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {exampleBytes, exampleRating} from '../docs/js/v5/example.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {expectedGapG2c, localLazerDeltaU} from '../docs/js/v5/rates.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {importHistory} from '../docs/tizhi/js/v5-import.js';

const modelVersion = 's17-da70da5a/e86e7802cd6ab1f8ab5c9a27a84062ccbd4bca3e47a98add928f80cc581980f2';

test('local lazer residuals use the stored map OD unless DA changed it', () => {
  const play = {rating:{v:[.1,.2,.3,.4], dan5:{od:0}}, ratioClient:'lazer',
    ratioV1:.96, ratioApp:.9325, rate:1.15};
  for (const row of [play, {...play, od:9.5}]) {
    const map = {rating:row.rating, rate:row.rate, od:row.od ?? 0};
    const expected = (row.ratioV1 - row.ratioApp - expectedGapG2c(row.ratioV1, map, 'lazer')) * 40 / 50;
    assert.equal(localLazerDeltaU(Array(40).fill(row)), expected);
  }
});

async function localHistory(t, runtimeFactory) {
  const store = await openProfileStore({name:t.name, indexedDB:null, modelVersion});
  const worker = {terminate() {}, postMessage:message => void handle(message)};
  const handle = createWorkerHandler({postMessage:data => worker.onmessage({data:structuredClone(data)}),
    runtimeFactory, catalogFactory:() => ({lookupMany:() => [null]})});
  const client = new V5WorkerClient({worker});
  t.after(() => { client.close(); store.close(); });
  const chart = exampleBytes(), rate = 1.15;
  const file = new File([chart], 'map.osu');
  const {charts:[{md5, title, n_obj, n_ln}]} = await client.importFiles([file]);
  const {segments, ...total} = exampleRating(rate);
  const reading = {...total, title, n_obj, n_ln};
  const scores = at => new File([JSON.stringify([{player:'A', md5, at, mode:3, keys:4, rate,
    statistics:{perfect:n_obj + n_ln - 5, great:5}}])], 'scores.json');
  return {store, client, md5, rate, chart, file, scores, reading};
}

test('a subsequent star page read preserves a screened custom-rate journal rating and its dan5', async t => {
  const {store, client, md5, rate, chart, scores, reading} =
    await localHistory(t, () => assert.fail('the exact speed is cached'));
  await store.putRating(md5, rate, reading);
  const pack = new File([zipSync({'map.osu':chart})], 'map.osz');
  const {plays:[play]} = await importHistory([pack, scores(Date.UTC(2025, 0, 1))], {store, client});
  assert.equal(play.rating.z_dan_pub, reading.z_dan_pub);
  assert.equal(play.rating.dan5.w.length, 5);
  assert.deepEqual((await store.getRating(md5, rate)).dan5, play.rating.dan5);

  // Opening the same map on the star page writes an unscreened detail total.
  await store.putRating(md5, rate, reading);
  const cached = await store.getRating(md5, rate);
  assert.deepEqual(cached.dan5, play.rating.dan5);
  assert.equal(cached.screened, true);
  assert.equal(cached.source, 'unranked');
  const next = await importHistory([scores(Date.UTC(2025, 0, 2))], {store, client});
  assert.equal(next.matched, 2);
  assert.ok(next.plays.every(p => p.rating.dan5 && p.rating.z_dan_pub === reading.z_dan_pub));
});

test('a first score with an old prewarmed reading missing z_dan_pub still uses its original chart', async t => {
  const calls = [];
  const {store, client, md5, rate, file, scores, reading} = await localHistory(t, () => ({
    prepareChart:() => ({infer:speed => { calls.push(speed); return exampleRating(speed); }}),
  }));
  const {z_dan_pub, ...old} = reading;
  await store.putRating(md5, rate, {...old, screened:true, source:'unranked'});
  const {plays:[play]} = await importHistory([file, scores(Date.UTC(2025, 0, 1))], {store, client});
  assert.deepEqual(calls, [rate]);
  assert.equal(play.rating.z_dan_pub, z_dan_pub);
  assert.equal(play.rating.dan5.w.length, 5);
  const next = await store.getRating(md5, rate);
  assert.equal(next.z_dan_pub, z_dan_pub);
  assert.deepEqual(next.dan5, play.rating.dan5);
});
