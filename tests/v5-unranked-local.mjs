import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createV5Catalog} from '../docs/js/v5/catalog.js';
import {exampleBytes} from '../docs/js/v5/example.js';
import {fitProfile, importAnonymousProfile, normalizeParams, publicLevel} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createV5Runtime} from '../docs/js/v5/wasm-loader.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {saveCalibration} from '../docs/tizhi/js/v5-calibration.js';
import {importHistory} from '../docs/tizhi/js/v5-import.js';
import {runUnranked} from '../docs/tizhi/js/v5-unranked.js';

const params = normalizeParams(JSON.parse(await readFile(
  new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url))));
const asset = async url => new Response(await readFile(new URL(url)));
const catalog = createV5Catalog({fetchImpl: asset});
const at = Date.UTC(2025, 0, 1), day = 86400000;
const hash = (bytes, algo = 'md5') => createHash(algo).update(bytes).digest('hex');
const vector = r => [r.star_pub, r.star_hm, r.star_nat, r.z_dan, r.z_dan_pub, ...r.v, r.s, r.g];
const near = (a, b, tolerance = 1e-5) => assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);
const row = (md5, i, rate = 1, total = 96, miss = 4) => ({
  md5, at: at + i * 3 * day, mode: 3, keys: 4, player: 'Private fixture', rate,
  statistics: {perfect: total - miss, miss},
});
const scores = rows => new File([JSON.stringify(rows)], 'scores.json');

// Real model, file parser, catalog, score fit and worker protocol. Only the
// transport and the read-only asset fetches are redirected for node:test.
async function setup(t) {
  const store = await openProfileStore({name:t.name, modelVersion:params.version, indexedDB:null});
  t.after(() => store.close());
  const calls = [], workers = [];
  function createClient() {
    let runtime;
    const worker = {
      terminate() { this.closed = true; runtime?.dispose(); },
      postMessage(message) {
        if (message.op === 'infer') calls.push(message.rate);
        void handle(message);
      },
    };
    const handle = createWorkerHandler({
      postMessage: data => worker.onmessage({data}), catalogFactory: () => catalog,
      runtimeFactory: async () => runtime = await createV5Runtime({fetch:asset}),
    });
    workers.push(worker);
    return new V5WorkerClient({worker});
  }
  const client = {lookupMany: rows => catalog.lookupMany(rows)};
  return {store, params, createClient, workers, calls, client};
}

function chart(title, {mode = 3, keys = 4, sv = false, sb = false} = {}) {
  return Buffer.from(`osu file format v14
[General]
Mode: ${mode}
[Metadata]
Title:${title}
Version:sample
[Difficulty]
CircleSize: ${keys}
OverallDifficulty:8
[Events]
${sb ? 'Sprite,Foreground,Centre,"hidden.png",320,240' : ''}
[TimingPoints]
0,500,4,2,0,100,1,0
${sv ? '7000,-50,4,2,0,100,0,0' : ''}
[HitObjects]
${Array.from({length:96}, (_, i) => `${64 + 128 * (i % 4)},192,${1000 + i * 125},1,0,0:0:0:0:`).join('\n')}
`);
}

// Exercise both user-authorized directory surfaces. Log metadata access
// separately from byte reads so a speculative getFile() is observable too.
function file(path, bytes) {
  const f = new File([bytes], path.split('/').at(-1));
  Object.defineProperty(f, 'webkitRelativePath', {value:path});
  f.reads = [];
  f.slice = (...args) => {
    const blob = Blob.prototype.slice.apply(f, args);
    f.reads.push(blob.size);
    return blob;
  };
  f.arrayBuffer = () => {
    f.reads.push(f.size);
    return Blob.prototype.arrayBuffer.call(f);
  };
  return f;
}
const hashed = (bytes, name = hash(bytes, 'sha256')) =>
  file(`files/${name.slice(0, 2)}/${name[0]}/${name}`, bytes);

function directory(files) {
  const listed = [], opened = [];
  function folder(name) {
    const entries = new Map();
    function get(key, options) {
      assert.ok(!options?.create);
      if (!entries.has(key)) throw new DOMException('Missing fixture', 'NotFoundError');
      return entries.get(key);
    }
    return {
      kind:'directory', name, children:entries,
      getDirectoryHandle:async (...args) => get(...args), getFileHandle:async (...args) => get(...args),
      async *values() { listed.push(name); yield* entries.values(); },
      async *entries() { listed.push(name); yield* entries; },
    };
  }
  const root = folder(files[0].webkitRelativePath.split('/')[0]);
  for (const f of files) {
    let dir = root;
    for (const name of f.webkitRelativePath.split('/').slice(1, -1)) {
      if (!dir.children.has(name)) dir.children.set(name, folder(name));
      dir = dir.children.get(name);
    }
    dir.children.set(f.name, {
      name:f.name, kind:'file', async getFile() { opened.push(f.name); return f; },
    });
  }
  return {root, listed, opened};
}

test('Stop releases a cold scan while another reader keeps the shared chart index download', async t => {
  const ctx = await setup(t), controller = new AbortController();
  const started = Promise.withResolvers(), release = Promise.withResolvers(), stages = [];
  const read = Response.prototype.arrayBuffer;
  let reads = 0;
  t.mock.method(Response.prototype, 'arrayBuffer', async function () {
    const bytes = await read.call(this);
    if (bytes.byteLength === 1709443) {
      reads++;
      started.resolve();
      await release.promise;
    }
    return bytes;
  });
  const scan = runUnranked([], {...ctx, signal:controller.signal, onProgress:s => stages.push(s.phase)});
  await Promise.race([started.promise, scan]);
  const other = runUnranked([], ctx);
  try {
    controller.abort();
    const result = await Promise.race([scan, new Promise(resolve => setImmediate(resolve))]);
    assert.equal(result?.phase, 'stopped');
    assert.deepEqual(stages, ['scan', 'stopped']);
  } finally {
    release.resolve();
    await scan;
    assert.equal((await other).phase, 'done');
  }
  assert.equal(reads, 1);
});

test('Songs/ screens headers and both storyboards, computes only distinct played MD5/rate pairs', async t => {
  const ctx = await setup(t);
  const target = chart('Played'), unused = chart('Unplayed'), md5 = hash(target);
  const sv = chart('SV', {sv:true}), sb = chart('SB', {sb:true}), external = chart('External');
  const other = [{mode:0}, {keys:7}].map((opts, i) =>
    file(`Songs/other/${i}.osu`, Buffer.concat([chart('Wrong', opts), Buffer.alloc(1 << 20)])));
  const media = ['mp3', 'ogg', 'png', 'jpg', 'mp4', 'wav'].map(ext => file('Songs/pack/no.' + ext, 'noise'));
  media.push(file('Songs/sb/fx.OSB', 'storyboard'));
  const {root, opened} = directory([file('Songs/pack/good.OSU', target), file('Songs/copy/a.osu', target),
    file('Songs/pack/unused.osu', unused), file('Songs/pack/sv.osu', sv),
    file('Songs/sb/extern.osu', external), file('Songs/pack/embed.osu', sb), ...other, ...media]);
  const first = await importHistory([scores([
    row(md5, 0, 1.17), row(md5, 1, 1.17), row(md5, 2, .85), row(md5, 3, .85, 95),
    row(hash(sv), 4), row(hash(sb), 5), row(hash(external), 6),
  ])], ctx);
  assert.equal(first.pending, 7);
  const result = await runUnranked(root, ctx);
  assert.deepEqual([result.phase, result.computed, result.sv, result.sb], ['done', 2, 1, 2]);
  assert.deepEqual(ctx.calls.sort((a,b) => a-b), [.85, 1.17]);
  for (const f of media) assert.ok(!opened.includes(f.name), f.name);
  for (const f of other) assert.ok(f.reads.length && Math.max(...f.reads) < f.size);
  assert.equal(await ctx.store.getRating(hash(unused), 1), null);
  assert.equal(await ctx.store.getRating(md5, 1), null);
  for (const rate of [.85, 1.17]) {
    const r = await ctx.store.getRating(md5, rate);
    assert.deepEqual([r.source, r.screened, r.n_obj, r.n_ln, r.is_sv, r.is_sb],
      ['unranked', true, 96, 0, false, false]);
    assert.equal(vector(r).length, 11);
    assert.ok(vector(r).every(Number.isFinite));
    assert.doesNotMatch(JSON.stringify(r), /Private fixture|Songs|\.osu|bytes|segments|replay|player/i);
  }
  const plays = await ctx.store.listPlays();
  assert.equal(plays.filter(p => p.excluded).length, 3);
  assert.equal(plays.filter(p => p.incomplete && !p.excluded).length, 1);
  assert.equal(plays.filter(p => p.ratingSource === 'unranked' && p.rating).length, 3);
  assert.equal((await ctx.store.getProfile()).count, 3);
  const count = opened.length;
  assert.equal((await runUnranked(root, ctx)).computed, 0);
  assert.equal(opened.length, count);
  assert.equal(ctx.calls.length, 2);
});

test('directory input prewarms unplayed 4K, respects .osb paths and reuses all ratings on reopen', async t => {
  const ctx = await setup(t), bytes = exampleBytes(), md5 = hash(bytes);
  const maps = [file('Songs/A/sample.osu', bytes), file('Songs/B/a.osu', chart('Skip')),
    file('Songs/B/side.osb', 'fx'), file('Songs/C/a.osu', chart('C')), file('Songs/C/copy.osu', chart('C'))];
  const result = await runUnranked(maps, {...ctx, mode:'all'});
  assert.deepEqual([result.computed, result.sb], [2, 1]);
  assert.equal(await ctx.store.getProfile(), null);
  assert.equal(await ctx.store.getPlayer(), null);
  const store = await openProfileStore({name:t.name, modelVersion:params.version, indexedDB:null});
  t.after(() => store.close());
  const again = await runUnranked(maps, {...ctx, store, mode:'all'});
  assert.deepEqual([again.cached, again.computed], [2, 0]);
  const replayed = await importHistory([scores([row(md5, 0, 1, 1308)])], {store, params});
  assert.equal(replayed.matched, 1);
  assert.equal(replayed.plays[0].ratingSource, 'unranked');
  assert.deepEqual(ctx.calls, [1, 1]);
  const other = await openProfileStore({name:t.name, modelVersion:'another-model', indexedDB:null});
  t.after(() => other.close());
  assert.equal(await other.getRating(md5, 1), null);
});

test('files/ uses the exact Realm SHA-256 path with no enumeration and rejects substituted content', async t => {
  const ctx = await setup(t);
  const bytes = chart('Known'), known = hashed(bytes), md5 = hash(bytes);
  const {plays:[play]} = await importHistory([scores([row(md5, 0, .91)])], ctx);
  await ctx.store.putPlays([{...play, beatmapFileHash:known.name}]);
  const noise = hashed(Buffer.alloc(1 << 20));
  const bad = directory([hashed(chart('Wrong'), known.name), noise]);
  assert.equal((await runUnranked(bad.root, ctx)).computed, 0);
  assert.deepEqual(bad.listed, []);
  assert.equal(await ctx.store.getProfile(), null);
  const {root, listed, opened} = directory([known, noise, hashed(chart('Unrelated'))]);
  assert.equal((await runUnranked(root, ctx)).computed, 1);
  assert.deepEqual(listed, []);
  assert.deepEqual(opened, [known.name]);
  assert.deepEqual(noise.reads, []);
  assert.deepEqual(ctx.calls, [.91]);
  assert.equal((await ctx.store.getProfile()).count, 1);
});

test('files/ sniffs at most 64 media bytes in full mode and when a score lacks a SHA-256', async t => {
  const ctx = await setup(t), a = chart('A'), b = chart('B');
  const media = hashed(Buffer.alloc(2 << 20));
  const files = [hashed(a), hashed(b), hashed(chart('Not 4K', {keys:7})), media];
  await importHistory([scores([row(hash(a), 1, 1.31)])], ctx);
  const pending = await runUnranked(directory(files).root, ctx);
  assert.equal(pending.computed, 1);
  assert.deepEqual(ctx.calls, [1.31]);
  assert.deepEqual(media.reads, [64]);
  media.reads.length = 0;
  const all = await runUnranked(files, {...ctx, mode:'all'});
  assert.equal(all.computed, 2);
  assert.deepEqual(media.reads, [64]);
  assert.deepEqual(ctx.calls, [1.31, 1, 1]);
});

test('a previous Realm link covers new speeds, and a detail write cannot erase verified s17 cache entries', async t => {
  const ctx = await setup(t);
  const modelVersion = 's17-da70da5a/' + hash(await readFile(
    new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url)), 'sha256');
  const store = await openProfileStore({name:t.name, modelVersion, indexedDB:null});
  t.after(() => store.close());
  const bytes = chart('Reopened'), md5 = hash(bytes), map = hashed(bytes);
  const first = await importHistory([scores([row(md5, 0)])], {...ctx, store});
  await store.putPlays([{...first.plays[0], beatmapFileHash:map.name}]);
  const files = directory([map, hashed(chart('Other'))]);
  await runUnranked(files.root, {...ctx, store});
  const [old] = await store.listPlays();
  const verified = await store.getRating(md5, 1);
  delete old.ratingSource;
  await store.putPlays([old]);
  await store.putRating(md5, 1, {star_pub:8.5, mode:'single'});
  assert.deepEqual(await store.getRating(md5, 1), verified);
  const again = await importHistory([scores([row(md5, 1, .92)])], {...ctx, store});
  assert.equal(again.pending, 1);
  await runUnranked(files.root, {...ctx, store});
  assert.deepEqual(files.listed, []);
  assert.deepEqual(files.opened, [map.name, map.name]);
  assert.deepEqual(ctx.calls, [1, .92]);
  assert.ok((await store.listPlays()).every(p => p.ratingSource === 'unranked'));
  assert.equal(await ctx.store.getRating(md5, 1), null);
});

test('Pause holds the next job at an async checkpoint, then resumes from the committed reading', async t => {
  const ctx = await setup(t);
  const files = ['One', 'Two', 'Three'].map(title => file(`Songs/pack/${title}.osu`, chart(title)));
  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  let waiting = false;
  const job = runUnranked(files, {...ctx, mode:'all', concurrency:1,
    onProgress(s) {
      if (s.phase === 'compute' && s.computed === 1) waiting = true;
    },
    async checkpoint() {
      if (!waiting) return;
      paused.resolve('paused');
      await resume.promise;
    },
  });
  try {
    assert.equal(await Promise.race([paused.promise, job]), 'paused');
    assert.equal(ctx.calls.length, 1);
    await new Promise(resolve => setImmediate(resolve));
    const ratings = await ctx.store.getRatings(['One', 'Two', 'Three'].map(title => ({md5:hash(chart(title))})));
    assert.equal(ratings.filter(Boolean).length, 1);
    assert.equal(ctx.calls.length, 1);
  } finally {
    waiting = false;
    resume.resolve();
  }
  const result = await job;
  assert.deepEqual([result.phase, result.computed, ctx.calls.length], ['done', 3, 3]);
});

test('replacing an account cancels its pending scan before an old .osb can exclude the new player’s play', async t => {
  const ctx = await setup(t), map = chart('Shared');
  const play = row(hash(map), 0);
  await importHistory([scores([play])], ctx);
  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  const job = runUnranked([file('Songs/old/a.osu', map), file('Songs/old/a.osb', 'fx')], {
    ...ctx, checkpoint() { paused.resolve(); return resume.promise; },
  });
  await paused.promise;
  // Keep the local chart pending, alongside a verified play that permits replacement.
  const next = await importHistory([scores([{...play, player:'New'}, {...row(w8, 1, 1, 454), player:'New'}])], {
    ...ctx, choosePlayer:() => ({players:['New'], mode:'replace'}),
  });
  assert.deepEqual([next.matched, next.pending], [1, 1]);
  resume.resolve();
  const result = await job;
  assert.deepEqual(await ctx.store.listPlays(), next.plays);
  assert.equal(result.phase, 'stopped');
});

test('Stop commits finished work, refits immediately, closes workers and resumes without re-computation', async t => {
  const ctx = await setup(t), stop = new AbortController();
  const maps = Array.from({length:5}, (_, i) => chart('Track ' + i));
  const files = maps.map((bytes, i) => file('Songs/pack/' + i + '.osu', bytes));
  await importHistory([scores(maps.map((bytes, i) => row(hash(bytes), i)))], ctx);
  const phases = new Set();
  const partial = await runUnranked(files, {...ctx, concurrency:1, signal:stop.signal, onProgress(s) {
    phases.add(s.phase);
    if (s.phase === 'compute' && s.computed === 1) stop.abort();
  }});
  assert.equal(partial.phase, 'stopped');
  assert.ok(phases.has('scan') && phases.has('compute'));
  assert.equal((await ctx.store.getProfile()).count, 1);
  assert.equal((await ctx.store.getRatings(await ctx.store.listPlays())).filter(Boolean).length, 1);
  assert.ok(ctx.workers.length && ctx.workers.every(w => w.closed));
  const resumed = await runUnranked(files, ctx);
  assert.equal(resumed.computed, 4);
  assert.equal((await ctx.store.getProfile()).count, 5);
  assert.equal(ctx.calls.length, 5);
  assert.ok(ctx.workers.every(w => w.closed));
});

// Additional independently measured references, when the adjacent osu-diff
// checkout or V5_REFERENCE_ROOT is available. The tests above always run s17.
const data = join(process.env.V5_REFERENCE_ROOT ?? fileURLToPath(new URL('../../osu-diff', import.meta.url)), 'data');
const official = join(data, 'crowd-chart-model-20261009/osu/193127.osu');
const w8 = '2af9474cdc00229d9cbc30b7a5d9dd57';
if (existsSync(official)) test('W8 prewarm skips catalog maps but a missing custom rate is computed', async t => {
  const ctx = await setup(t), bytes = await readFile(official);
  assert.equal(hash(bytes), w8);
  const maps = [file('Songs/official/chart.osu', bytes)];
  const all = await runUnranked(maps, {...ctx, mode:'all'});
  assert.deepEqual([all.computed, all.official], [0, 1]);
  const first = await importHistory([scores([row(w8, 0, 1, 454), row(w8, 1, 1.17, 454)])], ctx);
  assert.equal(first.matched, 1);
  assert.equal((await runUnranked(maps, ctx)).computed, 1);
  assert.deepEqual(ctx.calls, [1.17]);
  assert.equal((await ctx.store.getProfile()).count, 2);
});

const sdk = join(data, 'cache/lazer-realm-wasm-r1/v5');
const names = ['client_53.realm', 'e31470b64bc682a60675a79afad2aac9b69d27edf3fe1010eecca48a7dc9cc6b',
  '070e1f5909b818d8427a7cc71fb8a90bb26bb7d477c3a3476b8ce91257671727'];
const linked = existsSync(sdk) && (await readdir(sdk)).find(dir =>
  dir.startsWith('run-') && names.every(name => existsSync(join(sdk, dir, name))));
if (linked) test('W19 client.realm then files/ finds only the map and replay, and upgrades to ScoreV1', async t => {
  const ctx = await setup(t);
  const [db, map, replay] = await Promise.all(names.map(name => readFile(join(sdk, linked, name))));
  const first = await importHistory([new File([db], 'client.realm')], {...ctx, choosePlayer:() => 'Replay fixture'});
  assert.equal(first.pending, 1);
  near(first.plays[0].acc, 200 / 3);
  const {root, listed, opened} = directory([hashed(map), hashed(replay), hashed(chart('Unrelated'))]);
  assert.equal((await runUnranked(root, ctx)).computed, 1);
  assert.deepEqual(listed, []);
  assert.deepEqual([...new Set(opened)].sort(), names.slice(1).sort());
  const [play] = await ctx.store.listPlays();
  assert.equal(play.sourceKind, 'lazer-rejudge');
  near(play.acc, 800 / 9);
  assert.deepEqual(ctx.calls, [.85]);
  assert.doesNotMatch(await ctx.store.exportProfile(), /Replay fixture|FileHash|frames|md5/i);
});

const gold = join(data, 'cache/ssm-cpu-simd-r1/golden20');
const baseline = join(data, 'v5-wasm-build-r1/eval/node.json');
if (existsSync(gold) && existsSync(baseline)) test('Golden20 out11 + W8 score → P1 96% level, four axes, history and export', async t => {
  const ctx = await setup(t), maps = [], rows = [row(w8, 0, 1, 454, 18)];
  const refs = JSON.parse(await readFile(baseline)).simd.golden;
  const charts = JSON.parse(await readFile(join(gold, 'manifest.json'))).charts;
  assert.equal(refs.length, 20);
  for (const [i, ref] of refs.entries()) {
    const bytes = await readFile(join(gold, ref.file));
    assert.equal(hash(bytes, 'sha256'), ref.sha256);
    assert.equal(charts[i].sha256, ref.sha256);
    const total = charts[i].n_actions;
    rows.push(row(hash(bytes), i + 1, 1, total, Math.round(total * (.01 + .007 * (i % 9)))));
    maps.push(file('Songs/' + ref.file, bytes));
  }
  const before = await importHistory([scores(rows)], ctx);
  assert.equal(before.matched, 1);
  await saveCalibration({...ctx, profile:before.profile}, -.2);
  const result = await runUnranked(maps, ctx);
  assert.deepEqual([result.computed, result.failed], [20, 0]);
  const ratings = await ctx.store.getRatings(rows.slice(1));
  for (const [i, r] of ratings.entries()) {
    assert.equal(r.source, 'unranked');
    refs[i].s17.forEach((value, j) => near(vector(r)[j], value));
  }
  const plays = await ctx.store.listPlays(), profile = await ctx.store.getProfile();
  assert.equal(plays.filter(p => p.ratingSource === 'catalog').length, 1);
  assert.equal(plays.filter(p => p.ratingSource === 'unranked').length, 20);
  assert.equal(profile.calibration, undefined);
  assert.equal(profile.count, 21);
  assert.equal(profile.history.length, 6);
  // Replay the same 21 live ratings with L0 to retain the original frozen P1 checks.
  const history = plays.map(({rating, acc, at, md5, rate}) => ({rating, acc:acc / 100, timestamp:at, md5, rate}));
  const l0 = fitProfile(history, params, {loss:'L0'});
  near(publicLevel(l0.level, params), 7.199623791546449);
  [.00874722755, -.00339428597, -.01358779370, -.00062314186].forEach((v, i) => near(l0.u[i], v));
  assert.deepEqual(profile, fitProfile(history, params, {history:true, loss:'L2'}));

  // Python solver.py, loss=2, eps=.005. The W8 row and Golden20 #16
  // downweight at the endpoint. Live WASM readings have their own tolerance.
  const official = plays.find(p => p.ratingSource === 'catalog').rating;
  const archived = rows.map(({at, statistics:{perfect, miss}}, i) => ({
    timestamp:at, acc:perfect / (perfect + miss), rating:i ? refs[i-1].s17 : official,
  }));
  for (const [fit, tol] of [[fitProfile(archived, params), 1e-12], [profile, 1e-5]]) {
    near(publicLevel(fit.level, params), 7.633168243825166, tol);
    near(fit.beta, -.3258794380681526, tol);
    [.005893351809346741, -.0012526098463036817, -.003244216680965206, .003597392273762892]
      .forEach((v, i) => near(fit.u[i], v, tol));
  }
  const shifted = await saveCalibration({...ctx, profile}, .12);
  const warm = await runUnranked(maps, {...ctx, mode:'all'});
  assert.deepEqual([warm.cached, warm.computed, ctx.calls.length], [20, 0, 20]);
  const exported = await ctx.store.exportProfile();
  assert.doesNotMatch(exported, /Private fixture|Songs|md5|FileHash|history|calibrat/i);
  const anonymous = importAnonymousProfile(exported);
  near(anonymous.level, shifted.level, 1e-12);
  assert.deepEqual(anonymous.u, profile.u);
});
