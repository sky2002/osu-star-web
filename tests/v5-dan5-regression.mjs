import assert from 'node:assert/strict';
import test from 'node:test';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {collectCharts} from '../docs/js/v5/worker-files.js';
import {loadDan5Model, loadDan5Catalog} from '../docs/tizhi/js/v5-dan5-catalog.js';
import {calculateDan5, creditPlay, scoreV2} from '../docs/tizhi/js/v5-dan5-engine.js';
import {analyzeDan5, describeDan5} from '../docs/tizhi/js/v5-dan5-geom.js';
import {addManualPlays, importHistory} from '../docs/tizhi/js/v5-import.js';
import {scanDirectory} from '../docs/tizhi/js/v5-unranked-scan.js';

const model = await loadDan5Model(), catalog = await loadDan5Catalog();
const ln = Object.keys(model.official).find(md5 => model.official[md5].k === 4);

test('old split note totals still carry journal V1 accuracy and cannot certify an LN clear', () => {
  for (const [source, sourceKind] of [['stable','stable'], ['lazer','lazer-counts']]) {
    const old = {source, sourceKind, md5:ln, acc:97, rate:1, splitJudgements:true,
      total:100, verifiedTotal:100};
    assert.deepEqual(scoreV2(old), {accV2:.97, usedV1Fallback:true});
    assert.equal(calculateDan5([old], null, model, catalog).official.length, 0);
    const exact = {...old, accV2:.96};
    assert.equal(calculateDan5([exact], null, model, catalog).skills[4].official.acc, .96);
    const rating = {s:1, v:[0,0,0,0], z_dan_pub:6, dan5:{
      w:[0,0,0,0,1], od:8, dur:120, lnFrac:.8, vibro:0}};
    assert.deepEqual(creditPlay({...old, md5:'local', rating, acc:91.2}, model, catalog), []);
  }
});

test('a pending partial official play cannot grant a clear before its chart is matched', async t => {
  const store = await openProfileStore({name:t.name, indexedDB:null});
  t.after(() => store.close());
  await addManualPlays([{acc:97, rating:{star_pub:5}}], {store});
  const row = {player:'A', mode:3, at:Date.UTC(2025, 1, 1), md5:ln, statistics:{perfect:1}};
  const state = await importHistory([new File([JSON.stringify([row])], 'scores.json')], {store});
  assert.equal(state.matched, 1);
  assert.equal(state.pending, 1);
  assert.deepEqual(calculateDan5(state.plays, state.profile, model, catalog).official, []);
});

test('a ratio-only LN archive exactly on the 96% boundary still earns its clear', () => {
  // 30 MAX, 91 great, 1 ok, 1 meh and 2 misses score 36,600/38,125.
  const play = {source:'lazer', sourceKind:'lazer-counts', md5:ln, rate:1,
    acc:97.2, ratioV1:36450/37500, ratioApp:37050/40000, total:125, verifiedTotal:125};
  const clears = p => calculateDan5([p], null, model, catalog).official.length;
  assert.equal(clears(play), 1);
  assert.equal(clears({...play, ratioApp:37030/40000}), 0);
});

const header = '[Difficulty]\nOverallDifficulty:8\n[HitObjects]\n';
test('fractional holds and playback length stay on the correct sides of the LN and stamina cuts', () => {
  const rows = ['64.5,192,1000.75,128,0,1094.5:0:0:0:0:', '512,192,121000.25,1,0'];
  const chart = analyzeDan5(header + rows.join('\n'), model.geom5);
  assert.equal(chart.lnFrac, 0);
  assert.equal(chart.dur, 119.9995);
  const rating = {z_dan_pub:6, v:[0,0,0,0], s:1, dan5:{...chart, w:[0,0,0,1,0]}};
  assert.deepEqual(creditPlay({md5:'local', acc:98, rate:1, rating}, model, catalog), []);
  const shifted = analyzeDan5(header + '// start\n\n64.5,192,-99.25,128,0,-5.5:0:0:0:0:\n' +
    '448,192,119900.25,1,0\n', model.geom5);
  assert.deepEqual(shifted.features, chart.features);
});

test('empty and excessive spans are skipped without affecting long maps or missing OD', () => {
  for (const text of ['', '// empty\n\n', '64,192,-100,1,0\n192,192,86400000,1,0']) {
    assert.equal(describeDan5(header + text, model.geom5), null);
  }
  const long = Array.from({length:130000}, (_, i) => [64 + 128*(i%4), 192, i*100, 1, 0].join(','));
  const chart = analyzeDan5('[HitObjects]\n' + long.join('\n'), model.geom5);
  assert.equal(chart.od, 5);
  assert.equal(chart.dur, 12999.9);
  assert.ok([...chart.features, ...chart.w].every(Number.isFinite));
});

test('loose files, archives and directory scans retain good descriptions after bad maps', async () => {
  const head = 'osu file format v14\n[General]\nMode:3\n[Difficulty]\nCircleSize:4\n' +
    'OverallDifficulty:8\n[HitObjects]\n';
  const entries = ['// empty', '64,192,-100,1,0\n192,192,86400000,1,0',
    '64.25,192,-250.25,1,0\n// comment\n\n512,192,2000.25,128,0,2200.25:0:0:0:0:']
    .map((rows, i) => [i + '.osu', new TextEncoder().encode(head + rows)]);
  const files = entries.map(([name, data]) => new File([data], name));
  const pack = new File([zipSync(Object.fromEntries(entries))], 'test.osz');
  const job = {check() {}, checkpoint() {}, progress() {}};
  const found = [];
  await scanDirectory(files, {onBatch: batch => found.push(...batch)});
  const expected = describeDan5(entries[2][1], model.geom5);
  assert.equal(expected.dur, 2.4505);
  assert.deepEqual(found.map(c => c.dan5), [undefined, expected]);
  for (const input of [files, [pack]]) {
    const {records, skipped} = await collectCharts(input, job, 'history');
    assert.equal(skipped, 1);
    assert.deepEqual([...records.values()].map(r => r.chart.dan5), [undefined, expected]);
  }
});

test('a corrupt five-skill manifest, model and chart table recover automatically', async t => {
  const {loadDan5Model, loadDan5Catalog} = await import('../docs/tizhi/js/v5-dan5-catalog.js?retry');
  const read = Response.prototype.arrayBuffer;
  const failOnce = new Set([1941, 47445, 205071]);
  t.mock.method(Response.prototype, 'arrayBuffer', async function () {
    const bytes = await read.call(this);
    if (failOnce.delete(bytes.byteLength)) new Uint8Array(bytes)[0] ^= 1;
    return bytes;
  });
  assert.equal((await loadDan5Model()).schema, model.schema);
  assert.equal((await loadDan5Catalog()).md5Index.size, catalog.md5Index.size);
  assert.equal(failOnce.size, 0);
});

test('persistent five-skill corruption rejects all readers and allows a later same-page retry', async t => {
  const {loadDan5Model, loadDan5Catalog} = await import('../docs/tizhi/js/v5-dan5-catalog.js?persistent');
  const read = Response.prototype.arrayBuffer;
  const attempts = new Map();
  t.mock.method(Response.prototype, 'arrayBuffer', async function () {
    const bytes = await read.call(this);
    const count = (attempts.get(bytes.byteLength) ?? 0) + 1;
    attempts.set(bytes.byteLength, count);
    if (count <= 3) new Uint8Array(bytes)[0] ^= 1;
    return bytes;
  });
  const failure = {code:'V5_CATALOG', message:/dan5-manifest\.json.*SHA-256/};
  await Promise.all([assert.rejects(loadDan5Model(), failure), assert.rejects(loadDan5Catalog(), failure)]);
  assert.equal(attempts.get(1941), 3);
  await assert.rejects(loadDan5Model(), /dan5-model\.json.*SHA-256/);
  assert.equal((await loadDan5Model()).schema, model.schema);
  await assert.rejects(loadDan5Catalog(), /catalog-dan5\.bin\.gz.*SHA-256/);
  assert.equal((await loadDan5Catalog()).md5Index.size, catalog.md5Index.size);
  assert.deepEqual([...attempts], [[1941, 4], [47445, 4], [205071, 4]]);
});

test('adjacent gap differences up to 5 ms count as equal rhythm without hiding real polyrhythms', () => {
  const make = gaps => {
    let t = 1000;
    const rows = [`64,192,${t},1,0`];
    gaps.forEach((g, i) => {
      t += g;
      rows.push(`${64 + 128 * ((i + 1) % 4)},192,${t},1,0`);
    });
    return analyzeDan5(header + rows.join('\n'), model.geom5);
  };
  const jitter = make(Array.from({length:80}, (_, i) => i % 2 ? 29 : 34)); // |34-29| = 5 ms
  const poly = make(Array.from({length:80}, (_, i) => i % 2 ? 28 : 34));   // |34-28| = 6 ms (> 5 ms)
  assert.deepEqual(jitter.features.slice(33, 36), [0, 0, 0]);
  assert.ok(poly.features[33] > 0.9 && poly.features[35] > 0.9);
});
