import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {createV5Catalog} from '../docs/js/v5/catalog.js';
import {exampleBytes} from '../docs/js/v5/example.js';
import {fitProfile, importAnonymousProfile, normalizeParams, predictAccuracy, publicLevel} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createV5Runtime} from '../docs/js/v5/wasm-loader.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {importHistory, refreshHistory} from '../docs/tizhi/js/v5-import.js';

const params = normalizeParams(JSON.parse(await readFile(
  new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url), 'utf8')));
const asset = async url => new Response(await readFile(new URL(url)));
const hash = (bytes, algo = 'md5') => createHash(algo).update(bytes).digest('hex');
const file = (name, bytes) => new File([bytes], name);
const json = data => file('scores.json', JSON.stringify(data));
const at = Date.UTC(2025, 5, 16), player = 'TestLazer';
const w8 = '2af9474cdc00229d9cbc30b7a5d9dd57'; // 422 notes including 32 LN
const map = Buffer.from(`osu file format v14
[General]
Mode:3
[Metadata]
Title:Mirrored
Version:4K
[Difficulty]
CircleSize:4
OverallDifficulty:5
[TimingPoints]
0,500,4,2,0,100,1,0
[HitObjects]
64,192,1000,1,0,0:0:0:0:
192,192,1500,1,0,0:0:0:0:
320,192,2000,1,0,0:0:0:0:
`);
const md5 = hash(map);
const api = (i, overrides = {}) => ({
  ruleset_id: 3, user: {username: player}, beatmap: {checksum: md5, cs: 4},
  ended_at: new Date(at + 1000 * i).toISOString(), mods: [], statistics: {perfect: 3},
  passed: true, accuracy: .123, ...overrides,
});
const speed = rate => [{acronym: rate < 1 ? 'HT' : 'DT', settings: {speed_change: rate}}];

// LZMA-alone fixtures. The presses on lanes 3, 2, 1 occur at 1045, 1500, 2000 ms.
const frames = 'XQAAgAD//////////wAYHx8EWDEQe20aAwg856TnPNSW4EdXig/FAx4fRY3mMChiIxb//mtAAA==';
// DC 0.85 + MR, two perfect and one miss. Also exercise the header-only count fallback.
const native = 'XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKocNNwS1b4hYQuZOEKagd/a53jE9UXu7qWRqE1lgFMELdhSVgh9g0uqLry9qJm99ALiQCoLyrjDZQUoeRjOC+aKOUaRusapAUn03P2pDmvvdcMCEHD9SI//hMsAA';
const noStats = 'XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKocNNwS1b4hYQuZOEKagd/a53jE9UXu7qWRqE1lgFMELdhSVgh9g0uqLrf0A9oxX/0c1gAA=';
// CL + NC 1.35 + DA OD8.5. Six grades (2,1,3,2,1,1) plus eight non-accuracy ticks.
const classic = 'XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKeOKvpCVvVVum6sXPuZZsDrow2phAzxgX3AO6vd5WIltPP4JpIJmjF/BqN15uRua60GbH67oXrSyI2sd+sqbJVFsA5GkzmtgAwFetQj+6xxlNsAbzL/khGnIVk3KGEs9L+AsXUn3kuj6ntAWFs6ktFEZTt6nMDNiTLQ0uvtpS9Tc1lFeNNOgVEEZ9e0JRiHkYLVlFP5xS8A=';
function osr(info = native, counts = [0, 0, 0, 2, 0, 1], mask = info === classic ? 576 : 256,
             {checksum = md5, input = frames} = {}) {
  const num = (n, size = 4) => { const b = Buffer.alloc(size); b.writeUIntLE(n, 0, size); return b; };
  const str = s => Buffer.concat([Buffer.from([11, s.length]), Buffer.from(s)]);
  const packed = s => { const bytes = Buffer.from(s, 'base64'); return Buffer.concat([num(bytes.length), bytes]); };
  const ticks = Buffer.alloc(8);
  ticks.writeBigInt64LE(621355968000000000n + BigInt(at) * 10000n);
  return Buffer.concat([Buffer.from([3]), num(info ? 30000019 : 20240501), str(checksum), str(player), str(hash(info ?? 'stable')),
    ...counts.map(n => num(n, 2)), num(723456), num(2, 2), Buffer.from([0]),
    num(mask), Buffer.from([0]), ticks, packed(input), Buffer.alloc(8), ...(info ? [packed(info)] : [])]);
}

// Keep the production chart worker, catalog and WASM. Only the transport and asset reads are local.
async function context(t, maps) {
  const store = await openProfileStore({name: t.name, indexedDB: null});
  const catalog = createV5Catalog({fetchImpl: asset, manifest: maps && {model_version: 'v5', maps}});
  const calls = [];
  let runtime;
  const worker = {terminate() {}, postMessage(message) {
    if (message.op === 'infer') calls.push(message.rate);
    void handle(message);
  }};
  const handle = createWorkerHandler({
    postMessage: data => worker.onmessage({data}), catalogFactory: () => catalog,
    runtimeFactory: async () => runtime = await createV5Runtime({fetch: asset}),
  });
  const client = new V5WorkerClient({worker});
  t.after(() => { client.close(); runtime?.dispose(); store.close(); });
  return {client, store, catalog, calls, params};
}

test('lazer .osr reads CL, DA, NC/DC speed and six ScoreV1 weights including MAX = 300', async () => {
  const {scores} = await readHistory([file('classic.osr', osr(classic)), file('native.osr', osr()),
    file('legacy.osr', osr(noStats, [1, 0, 1, 1, 0, 0]))]);
  assert.deepEqual(scores.map(p => [p.source, p.sourceKind, p.rate, p.total, p.acc, p.at]), [
    ['lazer', 'lazer-counts', 1.35, 10, (3 * 300 + 3 * 200 + 2 * 100 + 50) / 30, at],
    ['lazer', 'lazer-counts', .85, 3, 200 / 3, at],
    ['lazer', 'lazer-counts', .85, 3, 650 / 9, at],
  ]);
  await assert.rejects(readHistory([file('broken.osr', osr().subarray(0, -1))]));
});

test('an .osr alone fits by counts, adding just the chart upgrades it once without persisting frames', async t => {
  const reading = {star_pub: 4, star_hm: 4, s: 1, g: .2, v: [.5, -.1, .1, .2]};
  const ctx = await context(t, {[md5]: {n_obj: 3, n_ln: 0, rates: {'.85': reading}}});
  const replay = file('play.osr', osr());
  const first = await importHistory([replay], ctx);
  assert.equal(first.profile.count, 1);
  assert.equal(first.plays[0].acc, 200 / 3);
  assert.equal(first.plays[0].sourceKind, 'lazer-counts');
  const paired = await importHistory([file('pair.osu', map)], ctx);
  assert.equal(paired.plays[0].sourceKind, 'lazer-rejudge');
  // OD5 at 0.85× has a 41 ms 300 window. MR and the 45 ms delay must produce one 200.
  assert.equal(paired.plays[0].acc, 800 / 9);
  const again = await importHistory([replay], ctx);
  assert.equal(again.profile.count, 1);
  assert.equal(again.plays[0].acc, 800 / 9);
  const stored = await ctx.store.listPlays();
  // Two native MAXs and one miss. The replay's new 200 is only for the journal.
  assert.equal(first.plays[0].accV2, 2 / 3);
  for (const p of [paired.plays[0], again.plays[0], stored[0]]) {
    assert.equal(p.accV2, (2 * 305 + 200) / (3 * 305));
  }
  for (const {ratioClient, ratioV1, ratioApp} of [first.plays[0], paired.plays[0], again.plays[0], stored[0]]) {
    assert.deepEqual([ratioClient, ratioV1, ratioApp], ['lazer', 2 / 3, 2 / 3]);
  }
  assert.doesNotMatch(JSON.stringify(stored), /replayFile|frames|TestLazer/);
});

test('files/ recognizes extensionless chart/replay by bounded prefix, never reading full media', async t => {
  const ctx = await context(t, {});
  const media = file('a'.repeat(64), Buffer.alloc(1 << 20));
  let inspected = 0;
  media.slice = (...args) => {
    const header = Blob.prototype.slice.apply(media, args);
    inspected += header.size;
    return header;
  };
  media.arrayBuffer = () => { inspected += media.size; throw Error('media'); };
  const result = await importHistory([media, file('x', Buffer.from([3, 147, 195, 201, 1, 11, 32])),
    ...[osr(), map].map(bytes => file(hash(bytes, 'sha256'), bytes))], ctx);
  assert.ok(inspected > 0 && inspected <= 4096);
  assert.deepEqual(ctx.calls, [.85]);
  assert.equal(result.matched, 1);
  assert.equal(result.plays[0].sourceKind, 'lazer-rejudge');
  assert.equal(result.plays[0].acc, 800 / 9);
});

test('maps-first files/ drop registers only the requested chart with the model worker', async t => {
  const ctx = await context(t, {});
  const charts = Array.from({length:129}, (_,i) => {
    const bytes = i ? Buffer.from(map.toString().replace('Mirrored','Other ' + i)) : map;
    return file(hash(bytes, 'sha256'), bytes);
  });
  const batches = [], load = ctx.client.importFiles.bind(ctx.client);
  ctx.client.importFiles = (files, options) => { batches.push(files.length); return load(files, options); };
  const library = await importHistory(charts, ctx);
  assert.equal(library.importedCharts.length, 129);
  assert.deepEqual(batches, []);
  const paired = await importHistory([file('later.osr', osr())], {...ctx, charts:library.importedCharts});
  assert.deepEqual(batches, [1]);
  assert.equal(paired.plays[0].sourceKind, 'lazer-rejudge');
  assert.equal((await ctx.store.listPlays())[0].historyFile, undefined);
});

test('PascalCase extension settings preserve the 0.25 and 4.00 limits through frame judgement', async t => {
  const ctx = await context(t, {});
  // Same mirrored frames, DC 0.25 / NC 4.00. The first key is late enough to miss only at 0.25.
  const slow = 'XQAAgAD//////////wA9iIWm81w/HshPnwoLxiG/M50v74R3HwZ5fgrDJgagxOCjPS3Adn5Pcuu7xhxHtMUTAPtsIEWVgh4JuX7Iee0hdOhFV3DWi4GP8ezvThWWz9LbJnBl2E0S0Cuki2jQRwkM+P8U7cAA';
  const fast = 'XQAAgAD//////////wA9iIWm81w/HshPnwoLxiG/M50v74R3IU6Ms2AnHXo8PznYOIzA71GlsK5jGDeu6kWqfnUdBCywmyI/uIZzJtiCFc26LJS8UHw+vZ4qjc/CdRL+/2z7j2twKAZ77QOT1P4syMA=';
  const counts = [1, 1, 0, 0, 0, 1];
  const {plays} = await importHistory([file('slow.osr', osr(slow, counts)),
    file('fast.osr', osr(fast, counts, 576)), file('pair.osu', map)], ctx);
  assert.deepEqual(plays.map(p => [p.rate, p.sourceKind, p.acc]).sort(), [
    [.25, 'lazer-rejudge', 200 / 3], [4, 'lazer-rejudge', 100],
  ]);
});

test('modern CL checks both ends of an LN before collapsing four native judgements to three V1 notes', async t => {
  const ctx = await context(t, {});
  const bytes = Buffer.from(map.toString().replace('1000,1,0,0:', '1000,128,0,1250:'));
  const checksum = hash(bytes);
  // Hold lane 1 at 1000–1250, tap lanes 2 and 3 at 1500 and 2000. CL + DT 1.25×.
  const input = 'XQAAgAD//////////wAYHx8EWDEQ8Pf9oJauuCA8EdTfhXlbcl6vnHyJ5Sg/NI8NaHn//+T7AAA=';
  const full = 'XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKeOKvpCVvVUdENcZ5AA1A7ek3AV0uq0AUiXiEp90xOf3efy4TltPYhuGeUSn/nbaASonVwu1s1mPFl52GpiicHGv44Ty0QV0Jqk8mW+UagFoyMaTnkOOCKgd6rSVoO9OHX4tm//jiMAA';
  const short = 'XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKeOKvpCVvVUdENcZ5AA1A7ek3AV0uq0AUiXiEp90xOf3efy4TltPYhuGeUSn/nbaASonVwu1s1mPFl52GpiicGBMXlO97k906a+zxlHiTAaUB+LL/Cjx95T2k1P/potAAA==';
  const chart = file('hold.osu', bytes);
  const partial = file('partial.osr', osr(short, [0,0,0,3,0,0], 64, {checksum,input}));
  assert.equal((await importHistory([partial, chart], ctx)).matched, 0);
  const good = file('full.osr', osr(full, [0,1,0,3,0,0], 64, {checksum,input}));
  const {plays} = await importHistory([good, chart], ctx);
  assert.deepEqual(plays.map(p => [p.sourceKind,p.verifiedTotal,p.total,p.acc]), [['lazer-rejudge',3,3,100]]);
});

test('collector ZIP pairs validated lazer objects and deduplicates the corresponding loose .osr', async t => {
  const ctx = await context(t, {}), entries = {};
  const objects = [['replay', osr()], ['beatmap', map]].map(([kind, bytes]) => {
    const sha256 = hash(bytes, 'sha256');
    entries['objects/' + sha256] = bytes;
    return {kind, sha256, size: bytes.length};
  });
  entries['manifest.json'] = Buffer.from(JSON.stringify({schema_version: 1, objects}));
  const bundle = file('collector.zip', zipSync(entries));
  const {plays} = await importHistory([bundle], ctx);
  assert.deepEqual(plays.map(p => [p.sourceKind, p.rate, p.acc]), [['lazer-rejudge', .85, 800 / 9]]);
  const loose = await importHistory([file('loose.osr', osr())], ctx);
  assert.equal(loose.total, 1);
  assert.equal(loose.plays[0].sourceKind, 'lazer-rejudge');
});

test('stable and both lazer paths retain distinct provenance in one profile', async t => {
  const ctx = await context(t, {});
  const files = [file('stable.osr', osr(null, [3, 0, 0, 0, 0, 0], 0)), file('native.osr', osr()),
    file('local.osu', map), json([api(1, {mods: ['HD']})])];
  const {profile, plays} = await importHistory(files, ctx);
  assert.equal(profile.count, 3);
  assert.deepEqual(plays.map(p => p.sourceKind).sort(), ['lazer-counts', 'lazer-rejudge', 'stable']);
  assert.deepEqual(ctx.calls.sort(), [.85, 1]);
});

test('scores.json accepts API v2, legacy count fields and collector rows, isolating players and mods', async t => {
  const ctx = await context(t, {});
  const modern = api(1, {mods: speed(1.2), statistics: {perfect: 1, good: 1, ok: 1}});
  const legacy = {mode: 'mania', username: player, beatmap_md5: md5.toUpperCase(), mods: 'DT',
    speed_change: 1.10, created_at: new Date(at + 2000).toISOString(),
    count_geki: 1, count_300: 0, count_katu: 0, count_100: 0, count_50: 1, count_miss: 1};
  const collector = {mode: 3, source: 'lazer', player, version: 30000019, md5, at: at + 3000,
    score: 1234, combo: 3, counts: {ngeki: 2, n300: 1, nkatu: 0, n100: 0, n50: 0, nmiss: 0},
    mods: 256, scoreInfo: {mods: [{acronym: 'HT', settings: {speed_change: .9}}]}};
  const invalid = [{mods: ['7K']}, {mods: [{acronym: 'RD'}]}, {mods: ['HT', 'DT']},
    {mods: speed(4.01)}, {mods: speed(.24)}, {mods: [{acronym: 'DA', settings: {circle_size: 7}}]},
    {ruleset_id: 0}, {beatmap: {checksum: md5, cs: 7}}, {passed: false}, {rank: 'F'}];
  const damaged = [api(20, {statistics: {perfect: -1, great: 4}}), api(21, {maximum_statistics: {perfect: 4}})];
  await assert.rejects(importHistory([json([modern, ...damaged])], ctx),
    {integrity:'partial', completeCount:1, damagedCount:2});
  const rows = [modern, legacy, api(4, {user: {username: 'Other'}}), ...invalid.map((x, i) => api(i + 10, x))];
  const result = await importHistory([json(rows), json({schema_version: 1, scores: [collector]}), file('a.osu', map)],
    {...ctx, choosePlayer: () => player});
  assert.equal(result.matched, 3);
  assert.deepEqual(result.plays.map(p => [p.at, p.rate, p.acc]).sort(), [
    [at + 1000, 1.2, 600 / 9], [at + 2000, 1.1, 350 / 9], [at + 3000, .9, 100],
  ]);
  await assert.rejects(importHistory([json([api(5, {user: {username: 'Other'}})])], ctx), /账号/);
});

test('a user_id-only export joins its named account without merging unknown or unrelated users', async t => {
  const ctx = await context(t, {});
  const unnamed = i => api(i, {user: undefined, user_id: 321});
  const named = api(1, {user: {id: 321, username: player}});
  const others = [api(3, {user: {username: 'Other', id: 991}}), api(4, {user: undefined})];
  const result = await importHistory([json([unnamed(1), unnamed(2)]), json([named, ...others]), file('a.osu', map)],
    {...ctx, choosePlayer(players) {
      assert.deepEqual(players, [{name: player, count: 2}, {name: 'Other', count: 1}]);
      return player;
    }});
  assert.equal(result.player, player);
  assert.deepEqual(result.plays.map(p => p.at).sort(), [at + 1000, at + 2000]);
  await assert.rejects(importHistory([json([api(5, {user: {id: 991, username: player}})])], ctx), /账号/);
  assert.equal((await ctx.store.getProfile()).count, 2);
});

test('API score without a replay hash upgrades in place even when the .osr arrives later', async t => {
  const ctx = await context(t, {});
  const data = json([api(0, {mods: [...speed(.85), 'MR'], statistics: {perfect: 2, miss: 1}})]);
  const first = await importHistory([data], ctx);
  assert.equal(first.pending, 1);
  const replay = file('play.osr', osr());
  const next = await importHistory([replay, file('a.osu', map)], ctx);
  assert.equal(next.profile.count, 1);
  assert.equal(next.plays[0].id, first.plays[0].id);
  assert.equal(next.plays[0].acc, 800 / 9);
  const again = await importHistory([replay, data], ctx);
  assert.equal(again.total, 1);
  assert.equal(again.plays[0].sourceKind, 'lazer-rejudge');
});

test('legacy perfect is an FC flag, and nested mods cannot hide conflicting speed or key masks', async () => {
  const valid = api(1, {statistics: undefined, perfect: false, count_geki: 1, count_300: 1,
    count_katu: 0, count_100: 0, count_50: 0, count_miss: 1});
  const invalid = [api(2, {mods: 1 << 18, scoreInfo: {mods: []}}),
    api(3, {mods: 64 | 256, scoreInfo: {mods: speed(.85)}}),
    api(4, {mods: speed(1.15), speed_change: 1.30})];
  const {scores} = await readHistory([json([valid, ...invalid]),
    file('7k.osr', osr(native, undefined, 1 << 18)), file('conflict.osr', osr(native, undefined, 64 | 256))]);
  assert.deepEqual(scores.map(s => [s.at, s.total, s.acc]), [[at + 1000, 3, 200 / 3]]);
});

test('client.realm gives three alternatives without opening the file or dropping valid siblings', async () => {
  let reads = 0;
  const realm = {name: 'client.realm', arrayBuffer() { reads++; throw Error('must not read realm'); }};
  const result = await readHistory([realm]);
  assert.equal(result.realm, true);
  assert.deepEqual(result.scores, []);
  assert.deepEqual(result.chartFiles, []);
  for (const word of ['osu-diff-collector', '.osr', 'scores.json', '文件夹']) assert.ok(result.warnings.join('').includes(word));
  assert.equal((await readHistory([realm, json([api(1)])])).scores.length, 1);
  assert.equal(reads, 0);
});

test('all seven exact W8 rates use measured out11, native LN releases count, absent speeds stay pending', async t => {
  const ctx = await context(t);
  const rates = [.5, .75, 1, 1.25, 1.5, 1.75, 2];
  const row = (i, rate, n) => api(i, {beatmap: {checksum: w8}, mods: speed(rate), statistics: {perfect: n}});
  const result = await importHistory([json({scores: [...rates.map((r, i) => row(i, r, 454)),
    row(7, 1.15, 454), row(8, 1, 422), row(9, 1, 2)]})], ctx);
  assert.equal(result.matched, 7);
  assert.equal(result.pending, 1);
  assert.equal(result.plays.find(p => p.rate === 1.15).rating, null);
  assert.deepEqual(ctx.calls, []);
  for (const rate of rates) {
    const actual = result.plays.find(p => p.rate === rate && p.rating).rating;
    const expected = await ctx.catalog.lookup(w8, rate);
    for (const k of ['star_hm', 's', 'v']) assert.deepEqual(actual[k], expected[k]);
  }
});

test('P1-B keeps missing metadata pending, and rejudgement cannot complete a partial replay', async t => {
  const ctx = await context(t, {[md5]: {nm: {star_pub: 6}}});
  const short = api(1, {statistics: {perfect: 2}, maximum_statistics: {perfect: 2}});
  const pending = await importHistory([json([short])], ctx);
  assert.equal(pending.pending, 1);
  assert.equal(pending.profile, null);
  const next = await importHistory([file('short.osr', osr(noStats, [0, 0, 0, 2, 0, 0])), file('a.osu', map)], ctx);
  assert.equal(next.matched, 0);
  assert.equal((await refreshHistory(ctx)).profile, null);
});

test('P1-B requires native n_ln and accepts unsplit legacy CL only when the original totals match', async t => {
  const ctx = await context(t, {[w8]: {n_obj: 422, nm: {star_pub: 5}}});
  const row = (i, n, mods = []) => api(i, {beatmap: {checksum: w8}, mods, statistics: {perfect: n}});
  const first = await importHistory([json([row(1, 454), row(2, 422)])], ctx);
  assert.equal(first.pending, 2);
  assert.equal(first.profile, null);
  const fixed = await importHistory([json([row(3, 422, ['CL'])])],
    {store: ctx.store, client: createV5Catalog({fetchImpl: asset}), params});
  assert.deepEqual(fixed.plays.filter(p => p.rating).map(p => p.at).sort(), [at + 1000, at + 3000]);
  assert.equal(fixed.profile.count, 2);
});

test('an unscreened main-site cache or a wrong-rate response cannot stand in for a custom rate', async t => {
  const ctx = await context(t, {});
  const reading = {star_pub:5, star_hm:4.8, v:[0,0,0,1], s:1, g:.2, n_obj:3, n_ln:0};
  await ctx.store.putRating(md5, 1.15, reading);
  const rows = json([api(0, {mods:speed(1.15)})]);
  const waiting = await importHistory([rows], {...ctx, client:{
    lookupMany: async () => [{...reading, md5, rate:1, source:'catalog'}],
  }});
  assert.equal(waiting.pending, 1);
  assert.equal(waiting.profile, null);
  assert.ok(waiting.warnings.some(w => w.includes('待补原谱')));
  const done = await importHistory([file('map.osu', map)], ctx);
  assert.equal(done.matched, 1);
  assert.equal(done.plays[0].rate, 1.15);
  assert.equal((await ctx.store.getRating(md5, 1.15)).screened, true);
  const withStoryboard = await importHistory([file('map.osu', map), file('fx.osb', '[Events]')], ctx);
  assert.equal(withStoryboard.matched, 0);
  assert.equal(withStoryboard.plays[0].excluded, true);
  assert.equal(await ctx.store.getProfile(), null);
});

test('exclude local SV, storyboard, non-4K and catalog flags even when all counts would match', async t => {
  const ctx = await context(t);
  const change = (from, to) => Buffer.from(map.toString().replace(from, to));
  const sv = change('[HitObjects]', '1250,-50,4,2,0,100,0,0\n[HitObjects]');
  const embedded = change('[TimingPoints]', '[Events]\nSprite,Background,Centre,"bg.png",320,240\n[TimingPoints]');
  const seven = change('CircleSize:4', 'CircleSize:7');
  const pack = zipSync({'story.osu': map, 'story.osb': Buffer.from('[Events]\n')});
  const rows = [map, sv, embedded, seven].map((bytes, i) => api(i, {beatmap: {checksum: hash(bytes)}}));
  for (const [checksum, perfect] of [['b6918e2d49b442d792230a68976f9890', 272], ['627c28a203db310514c80bc88a41b428', 753]]) {
    rows.push(api(rows.length, {beatmap: {checksum}, statistics: {perfect}}));
  }
  const result = await importHistory([json(rows), file('pack.osz', pack), file('sv.osu', sv),
    file('bg.osu', embedded), file('7.osu', seven)], ctx);
  assert.equal(result.matched, 0);
  assert.equal(result.profile, null);
  assert.deepEqual(ctx.calls, []);
});

test('custom rates from .osz run real s17, fit 96% and four axes, and predict unseen maps anonymously', async t => {
  const ctx = await context(t, {}), bytes = exampleBytes();
  const rates = [.25, .85, 1.15, 1.30, 4];
  const rows = rates.map((rate, i) => api(i, {beatmap: {checksum: hash(bytes)}, mods: speed(rate),
    statistics: {perfect: 1308 - i * 40, good: i * 40}}));
  const {profile, plays} = await importHistory([json(rows), file('local.osz', zipSync({'example.osu': bytes}))], ctx);
  assert.deepEqual(ctx.calls.sort((a, b) => a - b), rates);
  const rt = await createV5Runtime({fetch: asset});
  t.after(() => rt.dispose());
  const expected = [];
  for (const [i, rate] of rates.entries()) {
    const rating = await rt.infer(bytes, rate);
    const actual = plays.find(p => p.rate === rate).rating;
    for (const k of ['star_hm', 's', 'v']) assert.deepEqual(actual[k], rating[k]);
    expected.push({rating, timestamp: at + 1000 * i, rate, md5: hash(bytes), acc: (1 - i * 40 / (3 * 1308))});
  }
  const reference = fitProfile(expected, params);
  assert.ok(Math.abs(reference.level - profile.level) < 1e-9);
  assert.ok(publicLevel(profile.level, params) > 0);
  assert.equal(profile.u.length, 4);
  profile.u.forEach((v, i) => assert.ok(Math.abs(v) > 1e-6 && Math.abs(v - reference.u[i]) < 1e-9));
  const text = await ctx.store.exportProfile();
  assert.doesNotMatch(text, /TestLazer|Neon Skyline|history|md5|scores|lazer|frames|timestamp/);
  const target = await createV5Catalog({fetchImpl: asset}).lookup(w8, 1.25);
  const prediction = predictAccuracy(importAnonymousProfile(text), target, {params});
  assert.deepEqual(prediction, predictAccuracy(profile, target, {params}));
  assert.ok(prediction.acc > 0 && prediction.acc < 1);
  assert.deepEqual(prediction.impacts.map(x => x.label), ['长条', '常规多押叠', '四连振指', '技巧']);
});
