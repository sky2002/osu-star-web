import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Worker as NodeWorker} from 'node:worker_threads';
import {unzipSync, zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {replayFrames as frames} from './fixtures/v5-scores-db.mjs';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createV5Runtime} from '../docs/js/v5/wasm-loader.js';
import {createV5Catalog} from '../docs/js/v5/catalog.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {DEFAULT_PARAMS, fitProfile} from '../docs/js/v5/personal-predictor.js';
import {addManualPlays, importHistory, previewDemo, refreshHistory} from '../docs/tizhi/js/v5-import.js';

const rating = {star_pub: 5.4, star_hm: 4.9, s: .95, g: .4, v: [.6, -.1, .2, .3]};
const chart = Buffer.from(`osu file format v14
[General]
Mode: 3
[Metadata]
Title:V5 Fixture
Version:Sample
[Difficulty]
CircleSize:4
OverallDifficulty:5
[HitObjects]
64,192,1000,1,0,0:0:0:0:
192,192,1500,1,0,0:0:0:0:
`);
const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex');
const md5 = hash('md5', chart);
const railgun = '2af9474cdc00229d9cbc30b7a5d9dd57'; // W8 #193127, 422 objects (32 long notes)
const at = Date.UTC(2025, 3, 1);
const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b; };
const str = s => Buffer.concat([Buffer.from([11, Buffer.byteLength(s)]), Buffer.from(s)]);
const file = (name, content) => new File([content], name);
function header({player = 'A', id = 1, mods = 0, lazer = false, total = 2, map = md5} = {}) {
  return Buffer.concat([Buffer.from([3]), i32(lazer ? 30000019 : 20201101), str(map),
    str(player), str(id.toString(16).padStart(32, '0')),
    ...[total - 1, 0, 0, 0, 1, 0].map(u16), i32(123456), u16(2), Buffer.from([0]), i32(mods),
    Buffer.from([0]), i64(621355968000000000n + BigInt(at + id) * 10000n)]);
}
function database(rows, map = md5) {
  return file('scores.db', Buffer.concat([i32(20250101), i32(1), str(map), i32(rows.length),
    ...rows.flatMap(row => [header({...row, map}), i32(-1), i64(0n)])]));
}
function replay(options = {}) {
  // LZMA-alone fixture with a lazer DC speed of .8.
  const info = Buffer.from('XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKocNNwS1b4hYQuZOEKagd/a53jE9UXu7qWRqE1lgFMUUxi4akqTf//5Wl8A=', 'base64');
  return Buffer.concat([header(options), i32(frames.length), frames, i64(0n),
    ...(options.lazer ? [i32(info.length), info] : [])]);
}
function collector(corrupt = false, osr = replay()) {
  const entries = {}, objects = [];
  for (const [kind, bytes] of [['beatmap', chart], ['replay', osr]]) {
    const sha256 = hash('sha256', bytes);
    entries['objects/' + sha256] = corrupt ? Buffer.alloc(bytes.length) : bytes;
    objects.push({kind, sha256, size: bytes.length});
  }
  entries['manifest.json'] = Buffer.from(JSON.stringify({schema_version: 1, objects}));
  return file('collection.zip', zipSync(entries));
}

// Keep the real Worker protocol, parser, catalog and local store. Inject only
// the weights/ABI, which can be unavailable during the preview rollout.
async function context(t, maps = {}, fail = false, catalogFactory) {
  const store = await openProfileStore({name: t.name, indexedDB: null});
  const calls = [];
  const worker = {terminate() {}};
  const handle = createWorkerHandler({
    catalogFactory,
    postMessage: data => worker.onmessage({data}),
    runtimeFactory: () => {
      if (fail) throw Error('missing .wasm');
      return {prepareChart: () => ({infer: rate => { calls.push(rate); return rating; }})};
    },
  });
  worker.postMessage = message => void handle(message);
  const client = new V5WorkerClient({worker, catalogOptions: {manifest: {model_version: 'v5', maps}}});
  t.after(() => { client.close(); store.close(); });
  return {store, client, calls};
}

test('demo loads assets on demand and cannot replace an existing account', async t => {
  assert.equal(globalThis.TZ?.demoReplayAssets, undefined);
  const ctx = await context(t);
  await ctx.store.setPlayer('Owner');
  const result = await previewDemo(ctx);
  assert.equal(result.demo, true);
  assert.equal(result.profile.count, 8);
  assert.equal(result.profile.history.length, result.profile.nodeCount);
  assert.ok(result.profile.history.length > 1);
  assert.ok(result.plays.every(row => row.source === 'demo'));
  assert.ok(globalThis.TZ.demoReplayAssets.length);
  assert.equal(await ctx.store.getPlayer(), 'Owner');
  assert.deepEqual(await ctx.store.listPlays(), []);
  assert.equal(await ctx.store.getProfile(), null);
});

test('all eight offline demo readings agree with the bundled s17 model at the illustrated speeds', async t => {
  const {plays} = await previewDemo();
  const runtime = await createV5Runtime({fetch: async url => new Response(await readFile(new URL(url)))});
  t.after(() => runtime.dispose());
  const maps = new Map();
  for (const [name, encoded] of globalThis.TZ.demoReplayAssets) {
    if (name.endsWith('.osr')) continue;
    const input = Buffer.from(encoded, 'base64');
    const charts = name.endsWith('.osz') ? Object.values(unzipSync(input)) : [input];
    for (const bytes of charts) maps.set(hash('md5', bytes), bytes);
  }
  for (const row of plays) {
    const actual = await runtime.infer(maps.get(row.md5), row.rate);
    const fields = r => [r.star_pub, r.star_hm, r.g, r.s, ...r.v];
    fields(actual).forEach((x, i) => assert.ok(Math.abs(x - fields(row.rating)[i]) < 1e-5));
  }
});

test('choose one owner, dedupe scores.db and .osr, and match exact rate from V5 catalog', async t => {
  const ctx = await context(t, {[md5]: {n_obj: 2, nm: rating, dt: {...rating, star_hm: 5.4}}});
  const db = database([{}, {id: 2, mods: 64}, {id: 3, player: 'B'}, {id: 4, mods: 2}]);
  const result = await importHistory([db, file('x.osr', replay())], {...ctx, choosePlayer(players) {
    assert.deepEqual(players, [{name: 'A', count: 2}, {name: 'B', count: 1}]);
    return 'A';
  }});
  assert.equal(result.player, 'A');
  assert.equal(result.matched, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.plays[1].rate, 1.5);
  assert.equal(result.plays[1].rating.star_hm, 5.4);
  assert.ok(result.warnings.length);
  assert.ok(result.plays.every(play => !play.player && !play.replayFile));
  assert.deepEqual(ctx.calls, []);
  await assert.rejects(importHistory([database([{player: 'B'}])], ctx), /账号/);
  assert.equal((await importHistory([db], ctx)).total, 2);
});

test('unrelated ZIPs in a stable folder cannot block scores.db or contribute unverified plays', async t => {
  const ctx = await context(t, {[md5]: {n_obj: 2, nm: rating}});
  const skin = file('skins.zip', zipSync({'skin.ini':Buffer.from('skin')}));
  const db = database([{id: 8}]);
  const files = [skin, db];
  for (const f of files) Object.defineProperty(f, 'webkitRelativePath', {value:'osu!/' + f.name});
  const result = await importHistory(files, ctx);
  assert.equal(result.matched, 1);
  assert.equal(result.total, 1);
  assert.match(result.warnings.join(' '), /manifest\.json/);
  await assert.rejects(importHistory([...files, collector(true)], ctx), {integrity:'partial', message:/SHA-256/});
  await assert.rejects(importHistory([collector(true)], ctx), /SHA-256/);
});

test('pending history survives reopening, upgrades from paired charts and caches one rating per rate', async t => {
  const ctx = await context(t);
  const first = await importHistory([database([{}, {id: 2}])], ctx);
  assert.equal(first.profile, null);
  assert.equal(first.pending, 2);
  const store = await openProfileStore({name: t.name, indexedDB: null});
  t.after(() => store.close());
  const {charts} = await ctx.client.importFiles([file('x.osu', chart)]);
  const done = await refreshHistory({...ctx, store, charts});
  assert.equal(done.matched, 2);
  assert.equal(done.profile.count, 2);
  assert.deepEqual(ctx.calls, [1]);
  assert.equal((await store.getRating(md5, 1)).star_hm, rating.star_hm);
  assert.equal((await importHistory([database([{id: 3}])], {store})).matched, 3);
  assert.equal((await ctx.store.getProfile()).count, 3);
});

test('catalog public-only rows use a neutral fit and gain personal features once paired', async t => {
  const ctx = await context(t, {[md5]: {n_obj: 2, nm: {star_pub: 5.4}}});
  const result = await importHistory([database([{}])], ctx);
  assert.equal(result.matched, 1);
  assert.ok(result.warnings.some(msg => msg.includes('只用来估总水平')));
  assert.deepEqual(result.profile.u, [0, 0, 0, 0]);
  const upgraded = await importHistory([file('chart.osu', chart)], ctx);
  assert.deepEqual(upgraded.plays[0].rating, rating);
  assert.deepEqual(ctx.calls, [1]);
  assert.ok(upgraded.profile.u.some(x => x !== 0));
});

test('a star-only row without a count stays pending until a local chart disqualifies the partial play', async t => {
  const ctx = await context(t, {[md5]: {nm: {star_pub: 5.4}}});
  const first = await importHistory([database([{total: 1}])], ctx);
  assert.equal(first.pending, 1);
  assert.equal(first.matched, 0);
  assert.equal(first.profile, null);
  assert.ok(!first.plays[0].incomplete);
  const updated = await importHistory([file('chart.osu', chart)], ctx);
  assert.equal(updated.matched, 0);
  assert.equal(updated.plays[0].incomplete, true);
  assert.equal(await ctx.store.getProfile(), null);
  assert.equal((await refreshHistory(ctx)).matched, 0);
});

test('P1-B: failed W8 metadata keeps even out11 hits pending, retry fits exactly 422 judgements only', async t => {
  let attempts = 0;
  const catalog = createV5Catalog({retries:0, fetchImpl: async url => {
    if (url.includes('catalog-metadata') && ++attempts === 1) return new Response(null, {status: 503});
    return new Response(await readFile(new URL(url)));
  }});
  const ctx = await context(t, {}, false, () => catalog);
  const result = await importHistory([database([{total: 2}, {id: 2, total: 422}], railgun)], ctx);
  assert.equal(result.catalogFailed, true);
  assert.match(result.warnings[0], /谱面目录没下载成功.*重新匹配/);
  assert.doesNotMatch(result.warnings.join(' '), /待补原谱|还没找到对应/);
  assert.equal(result.pending, 2);
  assert.equal(result.profile, null);
  assert.ok(result.plays.every(play => !play.rating && !play.incomplete));
  assert.equal(await ctx.store.getRating(railgun, 1), null);
  const recovered = await refreshHistory(ctx);
  assert.equal(attempts, 2);
  assert.equal(recovered.catalogFailed, false);
  assert.equal(recovered.matched, 1);
  assert.equal(recovered.pending, 0);
  assert.equal(recovered.incomplete, 1);
  assert.equal(recovered.profile.count, 1);
  assert.ok(recovered.warnings.some(msg => msg.includes('判定数')));
  const [partial, cleared] = await ctx.store.listPlays();
  assert.equal(partial.incomplete, true);
  assert.equal(partial.rating, null);
  assert.equal(cleared.verifiedTotal, 422);
  assert.equal((await ctx.store.getRating(railgun, 1)).n_obj, 422);
  const offline = await refreshHistory({store: ctx.store});
  assert.deepEqual(offline.profile, recovered.profile);
  assert.equal((await ctx.store.getProfile()).count, 1);
});

test('failed detail shard keeps verified NM and retries only pending plays without reimporting', async t => {
  let down = true;
  const catalog = createV5Catalog({retries:0, fetchImpl: async url => {
    if (down && url.includes('/by-md5/2.bin.gz')) throw Error('offline');
    return new Response(await readFile(new URL(url)));
  }});
  const ctx = await context(t, {}, false, () => catalog);
  const first = await importHistory([database([{total:422}, {id:2, mods:64, total:422}], railgun)], ctx);
  assert.equal(first.catalogFailed, true);
  assert.deepEqual([first.matched, first.pending, first.profile.count], [1, 1, 1]);
  const saved = await ctx.store.listPlays();
  assert.deepEqual(saved.map(p => [p.rate, !!p.rating]), [[1, true], [1.5, false]]);
  down = false;
  const restored = await refreshHistory(ctx);
  assert.deepEqual([restored.catalogFailed, restored.matched, restored.pending], [false, 2, 0]);
  assert.deepEqual(restored.plays[0], saved[0]);
  assert.notEqual(restored.plays[1].rating.star_pub, saved[0].rating.star_pub);
});

test('a broken worker cannot discard parsed scores or masquerade as an empty catalog', async t => {
  const ctx = await context(t, {[md5]: {n_obj:2, nm:rating}});
  const broken = {async lookupMany() { throw Error('worker closed'); }};
  const first = await importHistory([database([{}])], {...ctx, client:broken});
  assert.equal(first.catalogFailed, false);
  assert.equal(first.workerFailed, true);
  assert.equal(first.pending, 1);
  assert.match(first.warnings[0], /刷新页面后重新匹配/);
  assert.doesNotMatch(first.warnings.join(' '), /没下载成功|待补原谱|还没找到对应/);
  assert.equal((await refreshHistory(ctx)).matched, 1);
});

test('P1-B: old unverified plays and cached out11 cannot bypass validation on refit or manual entry', async t => {
  const ctx = await context(t, {[md5]: {nm: rating, n_obj: 422}});
  const {store} = ctx;
  const old = {id: 'legacy', source: 'stable', total: 2, md5, rate: 1, at, acc: 95, rating};
  await store.putRating(md5, 1, rating);
  await store.saveSnapshot({player: 'A', plays: [old], profile: {count: 1, history: []}});
  const offline = await refreshHistory({store});
  assert.equal(offline.pending, 1);
  assert.equal(await store.getProfile(), null);
  await store.putPlays([old]);
  const added = await addManualPlays([{rating, at, acc: 96.5}], {store});
  assert.equal(added.matched, 1);
  assert.equal(added.profile.count, 1);
  assert.equal(added.plays.find(p => p.id === 'legacy').rating, null);
  const retried = await refreshHistory(ctx);
  assert.equal(retried.plays.find(p => p.id === 'legacy').incomplete, true);
  assert.equal(retried.profile.count, 1);
  assert.equal((await store.getRating(md5, 1)).n_obj, 422);
});

test('P1-B: local chart repairs an uncounted cache entry for later offline imports', async t => {
  const ctx = await context(t);
  const {store} = ctx;
  await store.putRating(md5, 1, rating);
  const pending = await importHistory([database([{total: 1}, {total: 2, id: 2}])], {store});
  assert.equal(pending.pending, 2);
  const repaired = await importHistory([file('chart.osu', chart)], ctx);
  assert.equal(repaired.incomplete, 1);
  assert.equal(repaired.matched, 1);
  assert.deepEqual(ctx.calls, []);
  assert.equal((await store.getRating(md5, 1)).n_obj, 2);
  const next = await importHistory([database([{total: 1, id: 3}, {total: 2, id: 4}])], {store});
  assert.equal(next.profile.count, 2);
  assert.equal(next.pending, 0);
});

test('P1-B: ScoreV2 needs n_ln and counts every release even when sharing a standard rating', async t => {
  const ctx = await context(t, {[md5]: {nm: rating, n_obj: 422}});
  const mods = 1 << 29;
  const db = database([{mods, total: 422}, {id: 2, mods, total: 454}, {id: 3, total: 422}]);
  const initial = await importHistory([db], ctx);
  assert.equal(initial.pending, 2);
  assert.equal(initial.matched, 1);
  assert.equal(initial.profile.count, 1);
  const client = createV5Catalog({manifest: {model_version: 'v5',
    maps: {[md5]: {nm: rating, n_obj: 422, n_ln: 32}}}});
  const result = await refreshHistory({store: ctx.store, client});
  assert.equal(result.matched, 2);
  assert.equal(result.profile.count, 2);
  assert.equal(result.plays[0].incomplete, true);
  assert.equal(result.plays[1].verifiedTotal, 454);
  assert.equal(result.plays[2].verifiedTotal, 422);
});

test('P1-C: cold scores.db NM/DT uses fixed W8 shard order and retains counts in cache', async t => {
  const urls = [];
  const catalog = createV5Catalog({fetchImpl: async url => {
    urls.push(url);
    return new Response(await readFile(new URL(url)));
  }});
  const {store, client} = await context(t, {}, false, () => catalog);
  const rows = [{total: 422}, {total: 422, mods: 64, id: 2}];
  const result = await importHistory([database(rows, railgun)], {store, client});
  assert.ok(urls.every(url => !url.includes(railgun)));
  assert.deepEqual(urls.filter(url => url.includes('/by-md5/')).map(url => new URL(url).pathname.split('/').pop()),
    Array.from('0123456789abcdef', prefix => prefix + '.bin.gz'));
  const [map] = await catalog.search(railgun);
  assert.equal(result.matched, 2);
  assert.equal(result.plays[0].title, map.title);
  assert.equal(result.plays[0].rating.star_pub, map.star_pub);
  assert.ok(result.plays[1].rating.v.every(Number.isFinite));
  assert.notEqual(result.plays[1].rating.star_pub, map.star_pub);
  const partial = database([{total: map.n_obj - 1, id: 3}], map.md5);
  assert.equal((await importHistory([partial], {store})).matched, 2);
});

test('P1-C: a stale local chart reference must not trigger a single-speed lookup during import', async t => {
  const singles = [];
  const ctx = await context(t, {}, false, () => ({
    lookupMany: async () => [null],
    lookup: async id => { singles.push(id); return rating; },
  }));
  const charts = [{md5, chartId: md5, n_obj: 2}];
  const result = await importHistory([database([{mods: 64}])], {...ctx, charts});
  assert.deepEqual(singles, []);
  assert.equal(result.pending, 1);
});

test('cancelled ownership selection or clearing during reads cannot write any plays', async t => {
  const ctx = await context(t);
  const files = [database([{}, {player: 'B', id: 2}])];
  await assert.rejects(importHistory(files, {...ctx, choosePlayer: () => null}), {name: 'AbortError'});
  const db = database([{}]);
  const input = {name: 'scores.db', async arrayBuffer() {
    await ctx.store.clear();
    return db.arrayBuffer();
  }};
  await assert.rejects(importHistory([input], ctx), {name: 'AbortError'});
  assert.equal(await ctx.store.getPlayer(), null);
  assert.deepEqual(await ctx.store.listPlays(), []);
});

test('collector verification is atomic, excludes partial plays, and leaves the main map resident', async t => {
  const ctx = await context(t);
  await ctx.client.registerChart('selected', chart);
  await assert.rejects(importHistory([collector(true)], ctx), /SHA-256/);
  assert.deepEqual(await ctx.store.listPlays(), []);
  const result = await importHistory([collector(), database([{id: 8, total: 1}])], ctx);
  assert.equal(result.matched, 1);
  assert.equal(result.total, 1);
  assert.equal(result.importedCharts.length, 1);
  assert.ok(result.warnings.some(msg => msg.includes('判定数')));
  assert.equal((await ctx.client.search('fixture'))[0].chartId, 'selected');
  assert.ok((await ctx.client.infer('selected', 1)).star_pub);
});

test('collector lazer frames are checked before matching, unsupported mods remain ordinary skips', async () => {
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const options = {lazer:true, mods:256};
  const osr = replay(options);
  const read = bytes => readHistory([database([{id:4}]), collector(false, bytes)]);
  assert.partialDeepStrictEqual(await read(osr), {integrity:'complete', damagedCount:0, completeCount:2});
  osr[header(options).length + 4 + 13] = 1;
  assert.partialDeepStrictEqual(await read(osr), {integrity:'partial', damagedCount:1, completeCount:1});
  for (const mods of [1 << 18, 1 << 21]) for (const lazer of [false,true]) {
    const skipped = replay({mods,lazer});
    assert.partialDeepStrictEqual(await read(skipped), {integrity:'complete', damagedCount:0, completeCount:1});
    skipped[header({mods,lazer}).length + 4 + 13] = 1;
    assert.partialDeepStrictEqual(await read(skipped), {integrity:'partial', damagedCount:1, completeCount:1});
  }
});

test('lazer native judgments are excluded until paired and rejudged at the embedded rate', async t => {
  const ctx = await context(t, {[md5]: {rates: {'0.8': rating}}});
  const osr = file('native.osr', replay({lazer: true, mods: 256}));
  const pending = await importHistory([osr], ctx);
  assert.equal(pending.pending, 1);
  assert.equal(pending.profile, null);
  assert.equal((await ctx.store.listPlays())[0].replayFile, undefined);
  const result = await importHistory([osr, file('chart.osu', chart)], ctx);
  assert.equal(result.matched, 1);
  assert.equal(result.plays[0].rate, .8);
  assert.equal(result.plays[0].acc, 100);
  assert.deepEqual(ctx.calls, []);
});

test('missing engine does not invent V5 results or lose a pending stable replay', async t => {
  const ctx = await context(t, {}, true);
  const result = await importHistory([collector()], ctx);
  assert.equal(result.pending, 1);
  assert.equal(result.profile, null);
  assert.ok(result.warnings.some(msg => msg.includes('wasm')));
});

test('manual entry is atomic, uses percentage points and the same personal fit', async t => {
  const ctx = await context(t);
  const row = {at, rating, acc: 96.5, md5};
  for (const rows of [[], Array(6).fill(row), [row, {...row, acc: 120}], [{...row, rate: 1.009}]]) {
    await assert.rejects(addManualPlays(rows, ctx));
  }
  assert.deepEqual(await ctx.store.listPlays(), []);
  const result = await addManualPlays([row], ctx);
  assert.deepEqual(result.profile, fitProfile([{rating, acc: .965, timestamp: at}], DEFAULT_PARAMS, {history: true}));
  assert.deepEqual(result.profile.history, [{day: at / 86400000, level: result.profile.level}]);
  assert.doesNotMatch(await ctx.store.exportProfile(), /history|day|manual/);
  assert.equal(await ctx.store.getPlayer(), null);
  const next = await importHistory([collector()], ctx);
  assert.equal(next.profile.count, 2);
  assert.equal(next.player, 'A');
});

test('browser import Worker parses a database and fits long histories without loading the demo', async t => {
  const original = globalThis.Worker;
  t.after(() => { globalThis.Worker = original; });
  const jobs = [];
  globalThis.Worker = class {
    constructor(url) {
      const script = `
        import {parentPort} from 'node:worker_threads';
        globalThis.self = {postMessage: data => parentPort.postMessage(data)};
        await import(${JSON.stringify(url.href)});
        parentPort.on('message', ({data, names}) => {
          data.files?.forEach((file, i) => Object.defineProperty(file, 'name', {value: names[i]}));
          self.onmessage({data});
        });`;
      this.thread = new NodeWorker(new URL('data:text/javascript,' + encodeURIComponent(script)));
      this.thread.on('message', data => this.onmessage({data}));
      this.thread.on('error', error => this.onerror(error));
    }
    postMessage(data) {
      jobs.push(data.job);
      this.thread.postMessage({data, names: data.files?.map(f => f.name)});
    }
    terminate() { this.thread.terminate(); }
  };
  const ctx = await context(t, {[md5]: {nm: rating, n_obj: 2}});
  const result = await importHistory([database(Array.from({length: 121}, (_, i) => ({id: i + 1})))],
    {...ctx, params: DEFAULT_PARAMS});
  assert.deepEqual(jobs, ['read', 'fit']);
  assert.equal(result.profile.count, 121);
  assert.ok(Number.isFinite(result.profile.level));
  assert.equal(result.profile.history[0].level, result.profile.level);
});
