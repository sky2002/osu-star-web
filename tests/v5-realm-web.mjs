import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, readFile, readdir} from 'node:fs/promises';
import {createRequire, registerHooks} from 'node:module';
import {dirname, extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {scoreRealm} from './realm-fixture.mjs';
import {createV5Catalog} from '../docs/js/v5/catalog.js';
import {fitProfile, importAnonymousProfile, normalizeParams, predictAccuracy, publicLevel} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createV5Runtime} from '../docs/js/v5/wasm-loader.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {daysAway, offsetProfile, recalibrate, restoreProfile, saveCalibration} from '../docs/tizhi/js/v5-calibration.js';
import {addManualPlays, importHistory, refreshHistory} from '../docs/tizhi/js/v5-import.js';

const params = normalizeParams(JSON.parse(await readFile(
  new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url))));
const at = Date.UTC(2025, 0, 1), day = 86_400_000;
const rating = {star_pub: 5.25, s: .72, v: [.4, -.2, .8, .3], z_dan_pub: 1.234};
const level = profile => publicLevel(profile.level, params);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
async function openStore(t) {
  const store = await openProfileStore({name: t.name, indexedDB: null, modelVersion: params.version});
  t.after(() => store.close());
  return store;
}

// Only the public peak and its UTC month can accompany the v1 player fields.
async function checkExport(store, profile) {
  const text = await store.exportProfile();
  const {level: theta, u, beta, cov6, count: n, nodeCount: nodes} = profile;
  assert.deepEqual(JSON.parse(text), {
    schema: 'osu-star-v5-profile', version: 1, paramsVersion: params.version,
    player: {theta, u, beta, cov6, n, nodes},
    peakStarPub: profile.peakLevelPub, peakMonth: profile.peakDate.slice(0,7),
  });
  assert.equal(importAnonymousProfile(text).level, theta);
}

test('the W19 reader and web adapter match their pinned bytes', async () => {
  for (const [name, length, sha] of [
    ['realm-reader.mjs', 36134, '25e0a9e471bf92fe2b73def18fa254264c68d66b3345a8bbc092266747616808'],
    ['realm-v5-adapter.mjs', 4832, '9504aa215fdb8330d2a74c1f4f7859d1e5aecb1278a3571e8ad79943104dedfc'],
  ]) {
    const bytes = await readFile(new URL('../docs/tizhi/js/' + name, import.meta.url));
    assert.equal(bytes.length, length);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha);
  }
});

test('only a Realm file loads the raw reader, with actionable errors on corrupt input', async t => {
  const loaded = [];
  const hooks = registerHooks({load(url, options, next) {
    if (url.includes('/tizhi/js/realm-')) loaded.push(url.split('/').pop());
    return next(url, options);
  }});
  t.after(() => hooks.deregister());
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const row = {mode: 3, player: 'local', at, md5: 'a'.repeat(32), statistics: {perfect: 10}};
  const json = new File([JSON.stringify([row])], 'scores.json');
  const sidecars = ['client.realm.lock', 'client.realm.note'].map(name => new File(['sidecar'], name));
  assert.equal((await readHistory([json, ...sidecars])).scores.length, 1);
  assert.deepEqual(loaded, []);
  for (const name of ['client.realm', 'client.realm.bak', 'renamed.realm']) {
    await assert.rejects(readHistory([new File([new Uint8Array(24)], name)]), err => {
      assert.match(err.message, /损坏|已加密/);
      assert.match(err.message, /退出游戏/);
      assert.match(err.message, /\.osr|scores\.json/);
      return true;
    });
  }
  assert.deepEqual(loaded, ['realm-reader.mjs']);
});

const withAssets = db => [db, new File(['unreferenced'], 'a'.repeat(64))];
const placeholders = [1, -1, 0, null].map((id, time) => ({name:' nAmE ', id, time}));
const online = {name:'Name', id:2, time:4};
const other = {name:'name', id:87654321, time:5};
const scoresJSON = (id, time) => new File([JSON.stringify([{
  mode:3, username:'Name', user_id:id, at:at + time * 1000,
  md5:'2af9474cdc00229d9cbc30b7a5d9dd57', statistics:{perfect:454},
}])], 'scores.json');
const client = {lookupMany:async rows => rows.map(() => ({...rating, n_obj:454, n_ln:0, source:'catalog'}))};

test('Realm alone and with files/ merge placeholders in either order without treating ID 2 as Guest', async t => {
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const store = await openStore(t);
  for (const rows of [[online, ...placeholders], [...placeholders, online]]) {
    for (const files of [[scoreRealm(rows)], withAssets(scoreRealm(rows))]) {
      const {scores, warnings} = await readHistory(files);
      assert.deepEqual(scores.map(s => s.player), Array(5).fill('Name'));
      assert.deepEqual(scores.map(s => s.userId).filter(Boolean), [2]);
      assert.doesNotMatch(warnings.join(' '), /多个在线/);
      const result = await importHistory(files, {store, params, client, choosePlayer:assert.fail});
      assert.equal(result.profile.count, 5);
      assert.equal(result.player, 'Name');
    }
  }
  const offline = await readHistory([scoreRealm(placeholders), scoresJSON('', 6)]);
  assert.equal(new Set(offline.scores.map(s => s.player)).size, 1);
  assert.equal(offline.scores.length, 5);
  assert.ok(offline.scores.every(s => !s.userId));
});

test('Realm splits real IDs before choosing or deduplicating, with and without an offline group', async t => {
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  for (const offline of [[], placeholders]) {
    const expected = {'Name (#2)':1, 'Name (#87654321)':1};
    if (offline.length) expected['Name (离线/无ID)'] = offline.length;
    for (const rows of [[online, ...offline, other], [other, ...offline, online]]) {
      for (const files of [[scoreRealm(rows)], withAssets(scoreRealm(rows))]) {
        const {scores, warnings} = await readHistory(files);
        assert.match(warnings.join(' '), /同名.*在线 ID.*选择/);
        assert.deepEqual(scores.map(s => s.player), rows.map(r => r.id > 1 ? 'Name (#' + r.id + ')' : 'Name (离线/无ID)'));
      }
    }
    for (const [chosen, count] of Object.entries(expected)) {
      const store = await openStore(t);
      const ctx = {store, params, client, choosePlayer(players, warning) {
        assert.match(warning, /同名.*在线 ID.*选择/);
        assert.deepEqual(Object.fromEntries(players.map(p => [p.name, p.count])), expected);
        return chosen;
      }};
      const files = withAssets(scoreRealm([other, ...offline, online]));
      const result = await importHistory(files, ctx);
      assert.equal(result.player, chosen);
      assert.equal(result.profile.count, count);
      const id = chosen.includes('#2') ? 2 : chosen.includes('#8') ? other.id : undefined;
      assert.ok(result.plays.every(p => p.userId === id));
      assert.equal((await importHistory(files, {...ctx, choosePlayer:assert.fail})).total, count);
      await store.clear();
    }
  }
});

test('a saved owner follows the real ID across mixed drops and cannot be rebound by a duplicate legacy row', async t => {
  const store = await openStore(t), ctx = {store, params, client, choosePlayer:assert.fail};
  const initial = await importHistory([scoreRealm([{id:1, time:4}, online])], ctx);
  assert.equal(initial.total, 1);
  assert.equal(initial.plays[0].userId, 2);
  const next = await importHistory([scoreRealm([other, ...placeholders]), scoresJSON('2', 7)], ctx);
  assert.equal(next.player, 'Name');
  assert.equal(next.matched, 2);
  assert.ok(next.plays.every(p => p.userId === 2));
  assert.match(next.warnings.join(' '), /离线\/无ID/);
  await assert.rejects(importHistory([scoreRealm([other])], ctx), /账号/);
  assert.deepEqual(await store.listPlays(), next.plays);
});

test('older saved placeholder IDs do not bind an account or absorb an ambiguous real ID', async t => {
  const store = await openStore(t), ctx = {store, params, client, choosePlayer:assert.fail};
  const initial = await importHistory([scoreRealm([{id:1}])], ctx);
  await store.saveSnapshot({player:'Name', plays:[{...initial.plays[0], userId:1}]});
  const ambiguous = await importHistory([scoreRealm([online, other])], ctx);
  assert.equal(ambiguous.total, 1);
  assert.match(ambiguous.warnings.join(' '), /已保留原档案/);
  const result = await importHistory([scoreRealm([online, ...placeholders])], ctx);
  assert.equal(result.matched, 5);
  assert.equal(result.plays.filter(p => p.userId === 2).length, 1);
});

test('a literal username resembling a split label cannot take over a real account', async () => {
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const {scores} = await readHistory([scoreRealm([online, other, {name:'Name (#2)', id:55}])]);
  assert.equal(new Set(scores.map(s => s.player.toLowerCase())).size, 3);
  assert.equal(scores[2].player, 'Name (#2)');
});

test('bad score fields skip individual plays, retain Guest and still validate their underlying links', async () => {
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const bad = [{accuracy:1.0000001}, {accuracy:-.2}, {mods:'['}, {mods:'[null]'}, {mods:'{}'},
    {mods:'[{"acronym":"DT","settings":{"speed_change":-1}}]'}, {stats:'{'}, {stats:'[]'},
    {stats:'{"perfect":-1}'}, {stats:'{"Count300":1,"great":2}'}, {max:'bad'}];
  const db = scoreRealm([online, ...bad, {name:'  ', id:5}, {name:'Guest', id:0}, {id:9, mods:'["RD"]'}]);
  for (const files of [[db], withAssets(db)]) {
    const {scores, warnings} = await readHistory(files);
    assert.deepEqual(scores.map(s => [s.player, s.userId]), [['Name',2], ['Guest',undefined]]);
    assert.ok(warnings.some(w => w.includes('跳过 ' + bad.length + ' 条原始准度')));
    assert.match(warnings.join(' '), /跳过 2 条缺少玩家名/);
  }
  await assert.rejects(readHistory([scoreRealm([online, {mods:'[', userLink:42}])]), /成绩玩家链接/);
});

test('P0-03 a readable export cannot hide an unreadable Realm during replacement', async t => {
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const unreadable = {name:'client.realm', arrayBuffer:assert.fail};
  assert.equal((await readHistory([unreadable])).integrity, 'failed');
  const store = await openStore(t);
  const ctx = {store, params, client};
  await importHistory([scoreRealm([{name:'Old', id:71}])], ctx);
  const before = await store.getSnapshot();
  await assert.rejects(importHistory([unreadable, scoresJSON(2, 4)], {
    ...ctx, choosePlayer:() => ({mode:'replace', players:['Name']}),
  }), {integrity:'partial', stopOffset:null, completeCount:1});
  assert.equal(await store.getPlayer(), 'Old');
  assert.deepEqual(await store.getSnapshot(), before);
});

for (const linked of [false, true]) {
  test(`P0-03 Realm ${linked ? 'with files/' : 'alone'} rejects damaged snapshots and mixed drops before replacing a calibrated archive`, async t => {
    const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
    const store = await openStore(t);
    const ctx = {store, params, client, choosePlayer:assert.fail, confirmReplace:assert.fail};
    const first = await importHistory([scoreRealm([{name:'Old', id:71}, {name:'Old', id:71}])], ctx);
    await saveCalibration({...ctx, profile:first.profile}, -.25);
    const snapshot = () => Promise.all([store.getPlayer(), store.getAccounts(), store.getSnapshot()]);
    const before = await snapshot(), events = [];
    store.subscribe(e => events.push(e.type));
    const files = db => linked ? withAssets(db) : [db];
    const valid = scoreRealm([online, {passed:false}, {mods:'["RD"]'}]);
    // The records and root still fit, but the declared logical file length does not.
    const truncated = new File([valid.slice(0, -8)], 'client.realm');
    const changing = scoreRealm([online]);
    const slice = changing.slice.bind(changing);
    let headers = 0;
    changing.slice = (start, end) => start === 0 && end === 24 && ++headers === 2
      ? new Blob([new Uint8Array(24)]) : slice(start, end);
    for (const [db, reason] of [[truncated, /截断/], [changing, /变化/]]) {
      await assert.rejects(importHistory(files(db), ctx), {
        integrity:'failed', stopOffset:null, oldCount:2, completeCount:0, fitCount:0, pendingCount:0, message:reason,
      });
      assert.deepEqual(await snapshot(), before);
    }

    // A sibling database failure used to be reduced to a warning in both adapters.
    const header = Buffer.alloc(8);
    header.writeInt32LE(20250101);
    header.writeInt32LE(1, 4);
    for (const [input, stopOffset] of [
      [files(scoreRealm([online, {stats:'{'}])), null],
      [[...files(valid), new File([header], 'scores.db')], 8],
    ]) {
      const parsed = await readHistory(input);
      assert.equal(parsed.integrity, 'partial');
      assert.equal(parsed.stopOffset, stopOffset);
      assert.equal(parsed.completeCount, 1);
      assert.equal(parsed.scores[0].player, 'Name');
      await assert.rejects(importHistory(input, ctx), {
        integrity:'partial', stopOffset, oldCount:2, completeCount:1, fitCount:0, pendingCount:1,
      });
      assert.deepEqual(await snapshot(), before);
    }
    assert.deepEqual(events, []);

    // Normal eligibility filters (failed plays and unsupported mods) are not damage.
    assert.equal((await readHistory(files(valid))).integrity, 'complete');
    let confirmed;
    const result = await importHistory(files(valid), {
      ...ctx, choosePlayer:() => ({mode:'replace', players:['Name']}),
      confirmReplace(report) { confirmed = report; return true; },
    });
    assert.partialDeepStrictEqual(confirmed, {
      integrity:'complete', stopOffset:null, oldCount:2, completeCount:1, fitCount:1, pendingCount:0,
    });
    assert.equal(result.player, 'Name');
    assert.equal(result.profile.count, 1);
    assert.deepEqual(events, ['save']);
  });
}

// One Score.Files link to a replay, independent of the optional SDK fixtures.
function linkListRealm(format, specType, keyType, attr, specAttr = attr) {
  const db = Buffer.alloc(1024);
  db.write('T-DB', 16);
  db[20] = format;
  let pos = 24;
  function node(flags, values) {
    const ref = pos;
    db[ref + 4] = flags;
    db.writeUIntBE(values.length, ref + 5, 3);
    pos += 8;
    if (Buffer.isBuffer(values)) pos += values.copy(db, pos);
    else {
      for (const v of values) pos = db.writeUInt32LE(v, pos);
    }
    pos = (pos + 7) & ~7;
    return ref;
  }
  const ints = (...values) => node(0x06, values), refs = (...values) => node(0x46, values);
  function strings(...names) {
    let end = 0;
    return refs(ints(...names.map(s => end += s.length + 1)), node(0x10, Buffer.from(names.join('\0') + '\0')));
  }
  function table(index, names, types, attrs, keys, ...columns) {
    const spec = refs(ints(...types), strings(...names), ints(...attrs), 0, 0, ints(...keys));
    return refs(spec, 0, refs(3, ...columns), 2 * index + 1, 0, 0, 0, 0);
  }
  const score = table(0, ['RulesetID', 'Count300', 'Files'], [0, 0, specType], [0, 0, specAttr],
    [0, 1, 2 | keyType << 16 | attr << 22], ints(3), ints(1), refs(ints(0)));
  const usage = table(1, ['Filename', 'File'], [2, 12], [0, 0], [2 << 16, 1 | 12 << 16], strings('a.osr'), ints(1));
  const file = table(2, ['Hash'], [2], [0], [2 << 16], strings('a'.repeat(64)));
  db.writeUInt32LE(refs(strings('Score', 'FileUsage', 'File'), refs(score, usage, file), 2 * db.length + 1), 0);
  return db;
}

test('format 24 preserves LinkList spec type 13 when migrating the column key to Link', async () => {
  const {readLazerClientRealm} = await import('../docs/tizhi/js/realm-reader.mjs');
  const {maniaScores} = await readLazerClientRealm(linkListRealm(24, 13, 12, 32));
  assert.deepEqual(maniaScores.map(s => s.replayFileHash), ['a'.repeat(64)]);
  for (const args of [
    [22, 13, 12, 32], [23, 13, 12, 32], [24, 13, 12, 0], [24, 13, 12, 32 | 16],
    [24, 13, 12, 32 | 64], [24, 13, 12, 32, 0], [24, 13, 10, 32], [24, 65536 + 13, 12, 32],
  ]) await assert.rejects(readLazerClientRealm(linkListRealm(...args)), /（列定义）/, args.join('/'));
});

test('the reminder uses the latest valid play and waits strictly over 14 days', () => {
  const plays = [{at}, {at: at - day}, {at: at + day, incomplete: true}, {at: NaN}];
  assert.equal(daysAway([], at), 0);
  assert.equal(daysAway(plays, at + 14 * day), 0);
  assert.equal(daysAway(plays, at + 14 * day + 1), 14);
  assert.equal(daysAway(plays, at + 30 * day), 30);
  assert.equal(daysAway(plays, at + 30 * day, at + 29 * day), 0);
});

test('calibration inverts the personal P1 curve with the tosu prior and bounds single outliers', () => {
  const base = fitProfile([{rating, at, acc: .945}], params, {history: true});
  const chart = structuredClone(rating);
  const target = {...base, level: base.level - .12 / params.pub_scale_a};
  const acc = predictAccuracy(target, chart, {params}).acc * 100;
  const one = recalibrate(base, [{...chart, acc}], params);
  near(level(one) - level(base), -.12 / 1.30);
  assert.deepEqual(restoreProfile(one), base);
  assert.deepEqual(chart, rating);
  const sample = {star_pub: level(base), acc: 0};
  near(recalibrate(base, [sample], params).calibration.delta, -.60);
  for (const delta of [-1.5, 0, 1.5]) near(level(offsetProfile(one, delta, params)), level(base) + delta);
  for (const delta of [-1.51, 1.51, NaN]) assert.throws(() => offsetProfile(base, delta, params));
  for (const bad of [[], Array(4).fill(sample), [{...sample, acc: 101}], [{...sample, star_pub: -1}], [{}]]) {
    assert.throws(() => recalibrate(base, bad, params));
  }
  assert.throws(() => recalibrate(null, [sample], params));
});

async function exerciseCalibration(store, base) {
  const plays = await store.listPlays();
  assert.ok(daysAway(plays) >= 14);
  const sample = {star_pub: level(base) - .12, acc: 96};
  let profile = base;
  // At 96% the required change is exactly -0.12 public stars. All residuals
  // are in the quadratic part of Huber, so this has a closed-form solution.
  for (const n of [1, 2, 3]) {
    profile = await saveCalibration({store, profile, params}, Array(n).fill(sample));
    near(level(profile) - level(base), -.12 * n / (n + .30));
    assert.deepEqual(restoreProfile(profile), base);
    assert.equal(daysAway(plays, Date.now(), profile.calibration.calibratedAt), 0);
  }
  const shifted = await saveCalibration({store, profile, params}, -.35);
  near(level(shifted), level(base) - .35);
  assert.deepEqual(restoreProfile(shifted), base);
  assert.deepEqual(await store.listPlays(), plays);
  await checkExport(store, shifted);
  return shifted;
}

test('both views see the same theta, stale edits fail, restore and re-fit preserve the original plays', async t => {
  const store = await openStore(t), main = await openStore(t);
  const {profile, plays} = await addManualPlays([{rating, at, acc: 93, title: 'private'}], {store, params});
  const events = [];
  main.subscribe(e => events.push(e.type));
  const shifted = await exerciseCalibration(store, profile);
  assert.deepEqual(events, Array(4).fill('save'));
  assert.deepEqual(await main.getProfile(), shifted);
  await assert.rejects(saveCalibration({store, params, profile}, 1));
  assert.deepEqual((await refreshHistory({store, params})).profile, shifted);
  await saveCalibration({store, params, profile: shifted}, null);
  assert.deepEqual(await main.getProfile(), profile);
  assert.deepEqual(await main.listPlays(), plays);
  await checkExport(main, profile);
  await saveCalibration({store, params, profile}, .2);
  const updated = await addManualPlays([{rating, at: at + day, acc: 99}], {store: main, params});
  assert.equal(updated.profile.count, 2);
  assert.equal(updated.profile.calibration, undefined);
  assert.deepEqual((await store.listPlays())[0], plays[0]);
});

// Set V5_REFERENCE_ROOT to the osu-diff checkout for the official SDK files.
// The production catalog and chart worker run locally. No SDK, server or
// temporary copy of the original database is needed.
const root = process.env.V5_REFERENCE_ROOT;
if (root) {
  const fixtures = join(root, 'data/lazer-realm-wasm-r1/fixtures');
  const file = async (path, name) => new File([await readFile(path)], name);
  const fixture = (key, name = 'client.realm') => file(join(fixtures, key + '.realm'), name);
  const asset = async url => new Response(await readFile(new URL(url)));
  const catalog = createV5Catalog({fetchImpl: asset});
  async function context(t, player) {
    const store = await openStore(t), rates = [];
    let runtime;
    const worker = {terminate() {}, postMessage(message) {
      if (message.op === 'infer') rates.push(message.rate);
      void handle(message);
    }};
    const handle = createWorkerHandler({
      postMessage: data => worker.onmessage({data}), catalogFactory: () => catalog,
      runtimeFactory: async () => runtime = await createV5Runtime({fetch: asset}),
    });
    const client = new V5WorkerClient({worker});
    t.after(() => { client.close(); runtime?.dispose(); });
    return {store, params, client, rates, choosePlayer: () => player};
  }

  test('SDK Realm 22–24 → native 4K catalog fit → calibration → anonymous export → undo', async t => {
    const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
    const ctx = await context(t, 'V5 fixture');
    const gold = JSON.parse(await readFile(join(fixtures, 'standard.expected.json')));
    const eligible = gold.maniaScores.filter(s => s.keys === 4 && s.passed && !s.deleted);
    const rows = await Promise.all(eligible.filter(s => s.playerName === 'V5 fixture').map(async s => ({
      md5: s.beatmapMd5, rate: s.rate, at: s.dateUtcMs, acc: s.accuracyV1,
      rating: await catalog.lookup(s.beatmapMd5, s.rate),
    })));
    near(level(fitProfile(rows, params, {loss:'L0'})), 3.351164169483115);
    const base = fitProfile(rows, params, {history: true});
    // Independent NumPy L2 solve of the three SDK rows and catalog ratings.
    near(level(base), 3.351168397955272);
    assert.deepEqual(base.u.map(x => x.toFixed(3)), ['0.002', '0.002', '0.055', '0.020']);
    const db = await fixture('standard', 'standard.realm');
    for (const input of [db, await fixture('standard22'), await fixture('standard23', 'client_53.realm')]) {
      const {scores} = await readHistory([input]);
      const ordered = [...scores].sort((a, b) => a.at - b.at);
      assert.deepEqual(ordered.map(s => [s.player, s.md5, s.rate, s.at]),
        eligible.map(s => [s.playerName, s.beatmapMd5, s.rate, s.dateUtcMs]));
      ordered.forEach((s, i) => near(s.acc, 100 * eligible[i].accuracyV1));
      const result = await importHistory([input], ctx);
      assert.equal(result.player, 'V5 fixture');
      assert.equal(result.matched, 3);
      assert.ok(result.plays.every(p => p.sourceKind === 'lazer-counts'));
      assert.deepEqual(result.profile, base);
    }
    assert.deepEqual(ctx.rates, []);
    const plays = await ctx.store.listPlays();
    const ratings = await ctx.store.getRatings(plays);
    assert.ok(ratings.every(r => Number.isFinite(r.star_pub) && Number.isFinite(r.z_dan_pub)));
    const shifted = await exerciseCalibration(ctx.store, base);
    assert.deepEqual(await ctx.store.getRatings(plays), ratings);
    assert.deepEqual((await importHistory([db], ctx)).profile, shifted);
    await saveCalibration({store: ctx.store, params, profile: shifted}, null);
    assert.deepEqual(await ctx.store.getProfile(), base);
    assert.deepEqual(await ctx.store.listPlays(), plays);
    await checkExport(ctx.store, base);
  });

  test('encrypted, truncated and changing SDK files fail before writing any score or profile', async t => {
    const ctx = await context(t, 'V5 fixture');
    const db = await fixture('standard');
    await assert.rejects(importHistory([await fixture('encrypted')], ctx), /已加密|T-DB/);
    await assert.rejects(importHistory([new File([db.slice(0, 64)], 'client.realm')], ctx), /损坏|截断/);
    const slice = db.slice.bind(db);
    let headers = 0;
    db.slice = (start, end) => start === 0 && end === 24 && ++headers === 2
      ? new Blob([new Uint8Array(24)]) : slice(start, end);
    await assert.rejects(importHistory([db], ctx), /变化/);
    assert.equal(await ctx.store.getPlayer(), null);
    assert.equal(await ctx.store.getProfile(), null);
    assert.deepEqual(await ctx.store.listPlays(), []);
  });

  // W19's optional --browser run leaves a linked SDK snapshot and two
  // extensionless files. Read only a complete fixture with the known hashes.
  const cache = join(root, 'data/cache/lazer-realm-wasm-r1/v5');
  const names = ['client_53.realm', 'e31470b64bc682a60675a79afad2aac9b69d27edf3fe1010eecca48a7dc9cc6b',
    '070e1f5909b818d8427a7cc71fb8a90bb26bb7d477c3a3476b8ce91257671727'];
  const linked = existsSync(cache) && (await readdir(cache)).find(dir =>
    dir.startsWith('run-') && names.every(name => existsSync(join(cache, dir, name))));
  if (linked) test('SHA-256 linked files upgrade 0.85× counts to ScoreV1 without opening unrelated assets', async t => {
    const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
    const ctx = await context(t, 'Replay fixture');
    const [db, map, replay] = await Promise.all(names.map(name => file(join(cache, linked, name), name)));
    const noise = new File(['unrelated'], '0'.repeat(64));
    let reads = 0;
    noise.slice = noise.arrayBuffer = () => { reads++; throw Error('unrelated'); };
    const bad = await readHistory([db, noise, new File(['mismatch'], replay.name)]);
    assert.match(bad.warnings.join(' '), /未通过校验/);
    assert.ok(bad.scores.every(s => !s.replayFile));
    const before = await importHistory([db], ctx);
    assert.equal(before.pending, 1);
    near(before.plays[0].acc, 200 / 3);
    const after = await importHistory([db, noise, map, replay], ctx);
    assert.equal(reads, 0);
    assert.equal(after.matched, 1);
    assert.equal(after.plays[0].sourceKind, 'lazer-rejudge');
    near(after.plays[0].acc, 800 / 9);
    assert.deepEqual(ctx.rates, [.85]);
    assert.doesNotMatch(JSON.stringify(await ctx.store.listPlays()), /replayFile|frames|Replay fixture/);
  });

  // Optional, no dependency in the site or package.json. Set V5_PLAYWRIGHT_MODULE
  // to "playwright" or the absolute Playwright package directory, with Chrome installed.
  if (process.env.V5_PLAYWRIGHT_MODULE) test('Chrome: real file drop, journal, cross-tab calibration and export', async t => {
    const {chromium} = createRequire(import.meta.url)(process.env.V5_PLAYWRIGHT_MODULE);
    const {createServer} = await import('node:http');
    const {once} = await import('node:events');
    const docs = fileURLToPath(new URL('../docs/', import.meta.url));
    const types = {'.js':'text/javascript', '.mjs':'text/javascript', '.html':'text/html; charset=utf-8',
      '.css':'text/css', '.json':'application/json', '.wasm':'application/wasm'};
    const requests = [], errors = [];
    const server = createServer(async (req, res) => {
      try {
        const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        const target = resolve(docs, '.' + path, path.endsWith('/') ? 'index.html' : '');
        if (req.method !== 'GET' || !target.startsWith(resolve(docs) + sep)) throw Error(path);
        const data = await readFile(target);
        requests.push({path, bytes:data.length});
        res.writeHead(200, {'Content-Type':types[extname(target)] || 'application/octet-stream',
          'Content-Length':data.length, 'Cache-Control':'no-store'}).end(data);
      } catch (err) { errors.push(err.message); res.writeHead(404).end(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let browser;
    t.after(async () => {
      try { await browser?.close(); }
      finally {
        server.closeAllConnections();
        await new Promise(done => server.close(done));
      }
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({channel:'chrome', headless:true, args:['--disable-gpu']});
    const ctx = await browser.newContext({colorScheme:'dark', locale:'zh-CN', viewport:{width:1440,height:1080}});
    ctx.setDefaultTimeout(15000);
    ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)));
    await ctx.route(/^https?:/, route => {
      if (route.request().url().startsWith(origin + '/')) return route.continue();
      errors.push('Unexpected external request');
      return route.abort();
    });
    const page = await ctx.newPage();
    await page.goto(origin + '/tizhi/', {waitUntil:'networkidle'});
    const catalog = requests.filter(r => r.path.includes('/model/catalog'));
    assert.deepEqual(catalog.map(r => r.path).sort(), [
      '/js/v5/model/catalog-metadata.json.gz', '/js/v5/model/catalog/lookup.bin.gz',
      '/js/v5/model/catalog/manifest.json',
    ]);
    assert.ok(await page.isHidden('#catalog-warning'));
    // The empty page and the background worker share wasm-loader.js.
    // Charge the first copy to the page, counting a second fetch only once.
    const worker = new Set([
      '/js/v5/worker.js', '/js/v5/worker-files.js', '/js/v5/catalog.js', '/js/v5/catalog-retry.js',
      '/js/md5.js', '/js/ui-lib.js', '/js/dan-reference.js', '/js/dan-estimate.js',
      '/js/osu.js', '/js/pyutil.js', '/vendor/fflate/fflate.mjs',
    ]);
    const loader = requests.find(r => r.path === '/js/v5/wasm-loader.js');
    const scripts = requests.filter(r => worker.has(r.path) || r !== loader && r.path === loader?.path);
    const size = rows => rows.reduce((sum, r) => sum + r.bytes, 0);
    const pageBytes = size(requests) - size(catalog) - size(scripts);
    t.diagnostic(`Chrome ${browser.version()} · ${requests.length} cold requests · ${pageBytes} page + ` +
      `${size(scripts)} worker + ${size(catalog)} catalog bytes`);
    assert.ok(pageBytes <= 250 * 1024, 'empty journal response body budget including predictor-r1');
    assert.ok(size(scripts) <= 220 * 1024, 'catalog worker script budget');
    assert.ok(!requests.some(r => /realm-|v5-calibration|v5-import|\.wasm$|weights_|worker-(pool|total)|\/pp\/|pp-index/.test(r.path)));
    assert.match(await page.getAttribute('#local-files', 'accept'), /\.realm\b/);

    // CDP supplies native filesystem entries, including Chrome's directory reader.
    const cdp = await ctx.newCDPSession(page);
    async function drop(path, player) {
      const {x, y} = await page.locator('.ingest').boundingBox();
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp.send('Input.dispatchDragEvent', {type, x:x+20, y:y+20,
          data:{items:[], files:[resolve(path)], dragOperationsMask:1}});
      }
      if (player) {
        await page.click('#choose-none');
        await page.locator('#players input[value="' + player + '"]').check();
        await page.click('#choose-confirm');
      }
    }
    const text = selector => page.innerText(selector);
    const axes = () => page.locator('#affinity-bars b').allTextContents();
    await drop(join(fixtures, 'standard.realm'), 'V5 fixture');
    await page.locator('#calibration.away').waitFor();
    assert.deepEqual(requests.filter(r => r.path.includes('/realm-')).map(r => r.bytes), [36134]);
    assert.match(await text('#summary'), /已匹配 3 局/);
    assert.equal(await text('#level'), '3.35');
    const originalAxes = await axes();
    assert.deepEqual(originalAxes, ['0.00★', '0.00★', '+0.03★', '+0.01★']);
    assert.deepEqual(await page.locator('#affinity-bars .impact').evaluateAll(rows => rows.map(row => row.title)),
      ['+0.002', '+0.002', '+0.055', '+0.020'].map(value => '原始系数 u = ' + value));

    const main = await ctx.newPage();
    await main.goto(origin + '/', {waitUntil:'networkidle'});
    await main.waitForFunction(() => document.querySelector('#prediction').textContent.includes('%'));
    const publicValues = () => main.locator('#star, #dan').allTextContents();
    const originalPublic = await publicValues(), prediction = await main.innerText('#prediction');
    const exported = async () => {
      const [download] = await Promise.all([page.waitForEvent('download'), page.click('#tosu')]);
      assert.equal(download.suggestedFilename(), 'profile.json');
      return JSON.parse(await readFile(await download.path()));
    };
    const original = await exported();
    await page.bringToFront();
    await page.click('#cal-toggle');
    for (const [i, star, acc] of [[1,'3.10','95.70'], [2,'3.25','94.50'], [3,'3.40','92.10']]) {
      await page.fill('#cal-star-' + i, star);
      assert.ok(await page.isDisabled('#cal-apply'));
      await page.fill('#cal-acc-' + i, acc);
      assert.ok(await page.isEnabled('#cal-apply'));
    }
    assert.equal(await text('#cal-delta'), '-0.52★');
    const preview = process.env.V5_PREVIEW_DIR || fileURLToPath(new URL('./out/v5-ui-preview/', import.meta.url));
    const png = join(preview, 'web/tizhi-realm-dark.png');
    await mkdir(dirname(png), {recursive:true});
    await page.locator('#cal-title').click();
    await page.screenshot({path:png, fullPage:true, animations:'disabled'});
    await page.click('#cal-apply');
    await page.locator('#cal-reset').waitFor();
    await main.waitForFunction(old => document.querySelector('#prediction').textContent !== old, prediction);
    assert.deepEqual(await publicValues(), originalPublic);
    await page.reload({waitUntil:'networkidle'});
    assert.equal(await text('#level'), '2.83');
    assert.deepEqual(await axes(), originalAxes);
    assert.ok(!await page.isVisible('#calibration.away'));
    await page.click('#cal-toggle');
    await page.click('#cal-slider');
    await page.locator('#cal-offset').fill('-0.35');
    await page.click('#cal-apply');
    await page.waitForFunction(() => document.querySelector('#level').textContent === '3.00');
    const adjusted = await exported();
    near(adjusted.player.theta, original.player.theta - .35 / params.pub_scale_a);
    assert.deepEqual(adjusted, {...original, player:{...original.player, theta:adjusted.player.theta}});
    assert.deepEqual(await publicValues(), originalPublic);
    await page.click('#cal-reset');
    await page.locator('#calibration.away').waitFor();
    await main.waitForFunction(old => document.querySelector('#prediction').textContent === old, prediction);
    assert.equal(await text('#level'), '3.35');
    assert.deepEqual(await exported(), original);
    await drop(join(fixtures, 'encrypted.realm'));
    await page.locator('#status.warn').waitFor();
    assert.match(await text('#status'), /加密.*退出游戏.*\.osr/);
    assert.deepEqual(await exported(), original);
    if (linked) {
      // Clear only the isolated browser context created by this test.
      await page.click('[data-profile]');
      await page.click('#clear');
      await page.click('#erase');
      await page.locator('#starter').waitFor();
      await drop(join(cache, linked), 'Replay fixture');
      await page.locator('#rows b').waitFor();
      assert.match(await text('#sources'), /lazer 重判 1 局/);
      assert.equal(await text('#rows b'), '88.89%');
    }
    assert.deepEqual(errors, []);
  });
}
