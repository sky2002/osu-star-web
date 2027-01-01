import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {openProfileStore as openTab} from '../docs/js/v5/profile-store.js?other-tab';
import {fitProfile} from '../docs/js/v5/personal-predictor.js';
import {importHistory} from '../docs/tizhi/js/v5-import.js';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {offsetProfile, saveCalibration} from '../docs/tizhi/js/v5-calibration.js';
import '../docs/tizhi/js/demo-assets.js';
import {parseLocalDb, matchScores} from '../tosu/local-db.js';
import {profileRow, transactionFixture, setLocks} from './fixtures/v5-profile-store.mjs';
import {scoreRealm} from './realm-fixture.mjs';
import {at, database, dbFile, fields, full, hashes} from './fixtures/v5-scores-db.mjs';

const stars = {star_pub:5, star_hm:4.8, s:1, g:.2, v:[.4,.1,-.2,.3], n_obj:10, source:'catalog'};
const client = {lookupMany:async rows => rows.map(() => stars)};
const realmClient = {lookupMany:async list => list.map(() => ({...stars, n_obj:454, n_ln:0}))};
const choose = mode => () => ({players:['乙'], mode});
const accounts = [{name:'甲', userId:99, suffix:''}];
const chart = Buffer.from(`osu file format v14
[General]
Mode:3
[Metadata]
Title:Archive
Version:4K
[Difficulty]
CircleSize:4
OverallDifficulty:5
[TimingPoints]
0,500,4,2,0,100,1,0
[HitObjects]
` + Array.from({length:10}, (_,i) => '64,192,' + (1000 + i * 500) + ',1,0,0:0:0:0:').join('\n'));
const chartHash = createHash('md5').update(chart).digest('hex');
const rows = [0,1].map(i => ({
  id:'old-' + i, md5:chartHash, at:at - (i+1)*86400000, acc:97-i, rate:1,
  source:'stable', total:10, verifiedTotal:10, rating:stars,
}));
const fit = plays => fitProfile(plays.map(p => ({...p, acc:p.acc / 100})), undefined, {history:true});

const replay = Buffer.from(globalThis.TZ.demoReplayAssets.find(([name]) => name.endsWith('.osr'))[1], 'base64');
function replayZip(bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const objects = [{kind:'replay', sha256, size:bytes.length}];
  return new File([zipSync({
    'manifest.json':Buffer.from(JSON.stringify({schema_version:1, objects})),
    ['objects/' + sha256]:bytes,
  })], 'collection.zip');
}

test('all bundled .osr samples decode and pass collector frame validation', async () => {
  const assets = globalThis.TZ.demoReplayAssets.filter(([name]) => name.endsWith('.osr'));
  assert.ok(assets.length >= 24);
  for (const [name, encoded] of assets) {
    const bytes = Buffer.from(encoded, 'base64');
    assert.doesNotThrow(() => globalThis.TZ.parseReplay(bytes), name);
    assert.partialDeepStrictEqual(await readHistory([replayZip(bytes)]),
      {integrity:'complete', completeCount:1, damagedCount:0}, name);
  }
});

function corruptCollector(bytes, damage) {
  const end = bytes.length - 22, directory = bytes.readUInt32LE(end+16);
  if (damage === 'truncated') return bytes.subarray(0,-1);
  if (damage === 'empty directory') {
    bytes.fill(0,end+8,end+16);
    bytes.writeUInt32LE(end,end+16);
  } else if (damage === 'local manifest name') bytes[30] ^= 1;
  else if (damage === 'overlapping entries') bytes.writeUInt16LE(1,28);
  else {
    const object = directory + 46 + bytes.readUInt16LE(directory+28) +
      bytes.readUInt16LE(directory+30) + bytes.readUInt16LE(directory+32);
    const entry = damage === 'manifest CRC32' ? directory : object;
    bytes[entry+16] ^= 1;
    // Both copies agree on the wrong checksum. The object's SHA-256 is still valid.
    bytes[bytes.readUInt32LE(entry+42)+14] ^= 1;
  }
  return bytes;
}

async function archive(t, persistent) {
  const indexedDB = persistent ? transactionFixture() : null;
  async function open(modelVersion) {
    const store = await openProfileStore({name:t.name, modelVersion, indexedDB});
    t.after(() => store.close());
    return store;
  }
  const store = await open('official'), prior = await open('previous');
  await prior.saveSnapshot({plays:rows.slice(0,1), profile:fit(rows.slice(0,1))});
  if (indexedDB) await profileRow(indexedDB.db, 'official', {count:2, level:6});
  const profile = fit(rows);
  await store.saveSnapshot({player:'甲', accounts, plays:rows, profile, expect:{owner:null, accounts:null}});
  await saveCalibration({store, profile}, -.25);
  await store.putRating(rows[0].md5, 1, stars);
  const dump = async () => ({
    revision:await store.getRevision(),
    player:await store.getPlayer(), accounts:await store.getAccounts(),
    current:await store.getSnapshot(), previous:await prior.getSnapshot(),
    ratings:await store.getRatings([rows[0].md5,...hashes].map(md5 => ({md5, rate:1}))),
    tables:indexedDB?.dump(),
  });
  const before = await dump(), events = [];
  assert.equal(before.current.profile.calibration.delta, -.25);
  store.subscribe(event => events.push(event));
  const unchanged = async () => {
    assert.deepEqual(await dump(), before);
    assert.deepEqual(events, []);
  };
  return {store, prior, indexedDB, before, events, unchanged, dump,
    options:{store, client, choosePlayer:choose('replace')}};
}

for (const persistent of [false, true]) {
  const label = 'P0-03 ' + (persistent ? 'IndexedDB' : 'memory') + ' · ';
  test(label + 'B2 · empty database with a storyboard cannot run a chart-only recheck', async t => {
    const {store, options, unchanged} = await archive(t, persistent);
    const bytes = Buffer.from(full.subarray(0,8));
    bytes.writeUInt32LE(0, 4);
    const maps = [new File([chart], 'map.osu'), new File(['[Events]'], 'fx.osb')];
    const mixed = [dbFile(bytes), ...maps];
    await assert.rejects(importHistory([dbFile(bytes)], options),
      {integrity:'complete', hasScoreDb:true, oldCount:3, completeCount:0, fitCount:0});
    await unchanged();
    const read = await readHistory(mixed);
    assert.partialDeepStrictEqual(read, {hasScoreDb:true, integrity:'complete', completeCount:0});
    assert.ok(read.excluded.has(chartHash));
    await assert.rejects(importHistory(mixed, {...options, choosePlayer:assert.fail, confirmReplace:assert.fail}),
      {hasScoreDb:true, oldCount:3, completeCount:0, fitCount:0, message:/已保留原档案/});
    await unchanged();
    const expect = {owner:'甲', accounts, revision:await store.getRevision()};
    await assert.rejects(store.saveSnapshot({hasScoreDb:true, integrity:'complete', stopOffset:null, expect,
      completeCount:0, parsedCount:0, fitCount:0, plays:rows.map(p => ({...p, excluded:true, rating:null}))}),
      /已保留原档案/);
    await unchanged();
    assert.equal((await readHistory(maps)).hasScoreDb, false);
    const rechecked = await importHistory(maps, options);
    assert.equal(rechecked.matched, 0);
    assert.equal(await store.getProfile(), null);
    const excluded = await store.listPlays();
    assert.equal(excluded.length, 2);
    assert.ok(excluded.every(p => p.excluded && p.incomplete && p.rating === null));
  });

  for (const damage of ['zero ticks','wrong hash','empty Realm statistics']) {
    test(label + 'M1 · one damaged record prevents replacement · ' + damage, async t => {
      const {options, unchanged} = await archive(t, persistent);
      const bytes = Buffer.from(full);
      if (damage === 'zero ticks') bytes.writeBigInt64LE(0n, fields[0][1]);
      if (damage === 'wrong hash') bytes[bytes.lastIndexOf(hashes[1])] = 99;
      const db = damage.startsWith('empty') ? scoreRealm([{name:'乙'}, {name:'乙', stats:'{}'}]) : dbFile(bytes);
      const report = {integrity:'partial', completeCount:1, damagedCount:1, hasScoreDb:true};
      for (const files of [[db], [db, new File(['noise'], '0'.repeat(64))]]) {
        assert.partialDeepStrictEqual(await readHistory(files), report);
        await assert.rejects(importHistory(files, {...options, choosePlayer:assert.fail, confirmReplace:assert.fail}),
          {...report, oldCount:3});
        await unchanged();
      }
    });
  }

  test(label + 'M1 · a non-4K mod is a normal eligibility filter', async t => {
    const {options, store} = await archive(t, persistent);
    const bytes = Buffer.from(full);
    bytes.writeInt32LE(1 << 18, fields[0][1] - 5); // Key7, before the empty HP string.
    const result = await importHistory([dbFile(bytes)], {...options, confirmReplace:() => true});
    assert.partialDeepStrictEqual(result, {integrity:'complete', damagedCount:0, completeCount:1, fitCount:1});
    assert.equal(await store.getPlayer(), '乙');
    assert.equal((await store.getProfile()).count, 1);
  });

  for (const damage of ['truncated', 'empty directory', 'local manifest name', 'overlapping entries',
    'manifest CRC32', 'object CRC32'])
  test(label + 'collector blocks chart exclusion and Realm replacement · ' + damage, async t => {
    const {options, unchanged} = await archive(t, persistent);
    const original = replayZip(replay);
    assert.partialDeepStrictEqual(await readHistory([original]), {integrity:'complete', completeCount:1});
    const broken = new File([corruptCollector(Buffer.from(await original.arrayBuffer()), damage)], original.name);
    const maps = [new File([chart], 'map.osu'), new File(['[Events]'], 'fx.osb')];
    for (const [files, integrity, completeCount] of [
      [[broken, ...maps], 'failed', 0],
      [[scoreRealm([{name:'乙'}]), broken], 'partial', 1],
    ]) {
      const read = await readHistory(files);
      assert.partialDeepStrictEqual(read, {integrity, completeCount});
      if (!completeCount) assert.ok(read.excluded.has(chartHash));
      await assert.rejects(importHistory(files, {...options, client:realmClient,
        choosePlayer:assert.fail, confirmReplace:assert.fail}), {integrity, completeCount, oldCount:3,
          message:damage.endsWith('CRC32') ? /CRC32/ : /ZIP/});
      await unchanged();
    }
  });

  for (const part of ['start','tail'])
  test(label + 'collector frame corruption with a valid header, length and matching SHA · ' + part, async t => {
    const {options, unchanged} = await archive(t, persistent);
    const bytes = Buffer.from(replay);
    const {parseReplay, replayPayload} = globalThis.TZ;
    const payload = replayPayload(parseReplay(bytes, {lazy:true}));
    if (part === 'start') payload[13] = 1;
    else payload[payload.length-2] ^= 1;
    assert.doesNotThrow(() => parseReplay(bytes, {lazy:true}));
    assert.throws(() => parseReplay(bytes), /压缩流/);
    const bad = replayZip(bytes);
    for (const [files, integrity, completeCount] of [
      [[bad], 'failed', 0],
      [[scoreRealm([{name:'乙'}]), bad], 'partial', 1],
    ]) {
      await assert.rejects(importHistory(files, {...options, client:realmClient,
        choosePlayer:assert.fail, confirmReplace:assert.fail}),
        {integrity, completeCount, damagedCount:1, oldCount:3, message:/回放损坏/});
      await unchanged();
    }
  });

  test(label + 'Web and tosu count inconsistent Realm judgement totals before replacement', async t => {
    const {options, unchanged} = await archive(t, persistent);
    for (const max of ['{"perfect":453}', '{"perfect":455}']) {
      const db = scoreRealm([{name:'乙'}, {name:'乙', max}]);
      const report = {integrity:'partial', completeCount:1, damagedCount:1};
      const offline = await parseLocalDb(db);
      assert.partialDeepStrictEqual(offline, report);
      assert.throws(() => matchScores(offline), /没读全/);
      assert.partialDeepStrictEqual(await readHistory([db]), report);
      await assert.rejects(importHistory([db], {...options, client:realmClient,
        choosePlayer:assert.fail, confirmReplace:assert.fail}), {...report, oldCount:3});
      await unchanged();
    }
    const db = scoreRealm([{name:'乙', max:'{"perfect":454}'}, {name:'乙', max:'{"perfect":453}', passed:false}]);
    for (const report of [await parseLocalDb(db), await readHistory([db])])
      assert.partialDeepStrictEqual(report, {integrity:'complete', completeCount:1, damagedCount:0});
  });

  test(label + 'scores.json distinguishes invalid dates, hashes and judgements from unsupported plays', async t => {
    const {options, unchanged} = await archive(t, persistent);
    const valid = {mode:3, keys:4, passed:true, player:'乙', md5:hashes[0], at, statistics:{perfect:10}};
    const file = (...edits) => new File([JSON.stringify({scores:[valid,
      ...edits.map((edit,i) => ({...valid, at:at+i+1, ...edit}))]})], 'scores.json');
    for (const edit of [{at:0}, {at:Date.UTC(2007,0,1)-1}, {at:Date.now()+86400000}, {at:null},
      {md5:undefined}, {md5:'bad'}, {md5:[hashes[1]]}, {statistics:{perfect:-1, miss:11}},
      {statistics:{perfect:1.5}}, {statistics:{perfect:0}}, {maximum_statistics:{perfect:9}}]) {
      const files = [file(edit)];
      const report = {integrity:'partial', completeCount:1, damagedCount:1};
      assert.partialDeepStrictEqual(await readHistory(files), report);
      await assert.rejects(importHistory(files, {...options, choosePlayer:assert.fail, confirmReplace:assert.fail}),
        {...report, oldCount:3});
      await unchanged();
    }
    const filtered = file({keys:7, at:0}, {mods:['RD'], at:0}, {passed:false, md5:''});
    assert.partialDeepStrictEqual(await readHistory([filtered]), {integrity:'complete', completeCount:1, damagedCount:0});
  });

  test(label + 'Web and tosu reject blank Realm owners and accept Guest', async t => {
    const {options, store, unchanged} = await archive(t, persistent);
    for (const name of ['', '   ']) {
      const db = scoreRealm([{name:'乙'}, {name, id:42}]);
      const report = {integrity:'partial', completeCount:1, damagedCount:1};
      const offline = await parseLocalDb(db);
      assert.partialDeepStrictEqual(offline, report);
      assert.throws(() => matchScores(offline), /没读全/);
      assert.partialDeepStrictEqual(await readHistory([db]), report);
      await assert.rejects(importHistory([db], {...options, client:realmClient,
        choosePlayer:assert.fail, confirmReplace:assert.fail}), {...report, oldCount:3});
      await unchanged();
    }
    const guest = scoreRealm([{name:'Guest', id:0}, {name:' ', passed:false}]);
    for (const read of [await parseLocalDb(guest), await readHistory([guest])]) {
      assert.partialDeepStrictEqual(read, {integrity:'complete', damagedCount:0, completeCount:1});
      assert.equal(read.scores[0].player, 'Guest');
    }
    await importHistory([guest], {...options, client:realmClient,
      choosePlayer:() => ({players:['Guest'], mode:'replace'}), confirmReplace:() => true});
    assert.equal(await store.getPlayer(), 'Guest');
    assert.equal((await store.getProfile()).count, 1);
  });

  test(label + 'M2 · missing or corrupt collector replay blocks Realm, unrelated ZIP does not', async t => {
    const {options, store, unchanged} = await archive(t, persistent);
    const db = scoreRealm([{name:'乙'}]);
    const sha256 = 'a'.repeat(64);
    const manifest = Buffer.from(JSON.stringify({schema_version:1, objects:[{sha256, kind:'replay', size:3}]}));
    const zip = entries => new File([zipSync(entries)], 'data.zip');
    const client = realmClient;
    for (const objects of [{}, {['objects/' + sha256]:Buffer.of(1,2,3)}]) {
      const files = [db, zip({'manifest.json':manifest, ...objects})];
      assert.equal((await readHistory(files)).integrity, 'partial');
      await assert.rejects(importHistory(files, {...options, client, confirmReplace:assert.fail}),
        {integrity:'partial', oldCount:3, completeCount:1, message:/采集对象/});
      await unchanged();
    }
    const validDigest = replayZip(Buffer.of(3,0,0));
    await assert.rejects(importHistory([db,validDigest], {...options, client, confirmReplace:assert.fail}),
      {integrity:'partial', damagedCount:1, message:/回放损坏/});
    await unchanged();
    const skin = zip({'skin.ini':Buffer.from('skin')});
    const badHeader = new Uint8Array(await skin.arrayBuffer());
    badHeader[0] = 0; // The central directory still names a normal skin.
    await assert.rejects(importHistory([db, new File([badHeader], 'skin.zip')],
      {...options, client, choosePlayer:assert.fail, confirmReplace:assert.fail}),
      {integrity:'partial', oldCount:3, completeCount:1, message:/ZIP 本地条目头/});
    await unchanged();
    const documents = zip({'manifest.json':Buffer.from('{"title":"Notes"}'), 'notes.txt':Buffer.from('notes')});
    const empty = zip({});
    assert.equal(empty.size, 22);
    const result = await importHistory([db, skin, documents, empty], {...options, client, confirmReplace:() => true});
    assert.equal(result.integrity, 'complete');
    assert.equal(await store.getPlayer(), '乙');
    assert.equal((await store.getProfile()).count, 1);
  });

  test(label + 'M3 · another model calibrating during confirmation invalidates the transaction without locks', async t => {
    setLocks(t, false);
    const {store, prior, indexedDB, options, before, dump} = await archive(t, persistent);
    const writer = persistent ? await openTab({indexedDB, name:t.name, modelVersion:'previous'}) : prior;
    if (persistent) t.after(() => writer.close());
    let latest, confirmations = 0;
    await assert.rejects(importHistory([dbFile(full)], {...options, async confirmReplace() {
      confirmations++;
      const profile = await writer.getProfile();
      if (persistent) await saveCalibration({store:writer, profile}, .35);
      else await writer.saveProfile(offsetProfile(profile, .35), {expected:profile});
      latest = await dump();
      return true;
    }}), /已更新.*重新确认/);
    assert.equal(confirmations, 1);
    assert.equal(latest.revision, before.revision + 1);
    assert.equal(await store.countPlays(), 3);
    assert.equal(latest.previous.profile.calibration.delta, .35);
    assert.deepEqual(await dump(), latest);
    await store.clear();
    assert.equal(await store.getRevision(), latest.revision + 1);
  });

  for (const mode of ['merge', 'replace']) test(label + 'four cache fills during ' + mode + ' do not expire consent', async t => {
    setLocks(t, false);
    const {store, prior, options, before} = await archive(t, persistent);
    let dialogs = 0;
    const entries = Array.from({length:4}, (_, i) => ({md5:'cache-' + i, rate:1, rating:stars}));
    async function fillCache() {
      dialogs++;
      for (const entry of entries) await prior.putRatings([entry]);
      assert.equal(await store.getRevision(), before.revision);
      return true;
    }
    const result = await importHistory([dbFile(full)], {...options,
      async choosePlayer() {
        if (mode === 'merge') await fillCache();
        return {players:['乙'], mode};
      },
      confirmReplace:mode === 'replace' ? fillCache : assert.fail,
    });
    assert.equal(dialogs, 1);
    assert.equal(result.profile.count, mode === 'merge' ? 4 : 2);
    assert.equal(await store.getRevision(), before.revision + 1);
    assert.deepEqual(await prior.getRatings(entries), entries.map(e => e.rating));
    await store.saveSnapshot({ratings:entries});
    assert.equal(await store.getRevision(), before.revision + 1);
  });

  test(label + 'M3 · even equal-count writes in a different model expire an accepted replacement', async t => {
    setLocks(t, false);
    const {store, prior, options, dump} = await archive(t, persistent);
    for (const update of [
      () => prior.putPlays([rows[0]]),
      () => prior.saveProfile(fit([rows[0]])),
    ]) {
      let accepted;
      const capture = {...store, saveSnapshot:data => { accepted = data; }};
      await importHistory([dbFile(full)], {...options, store:capture, confirmReplace:() => true});
      await update();
      const latest = await dump();
      assert.equal(latest.revision, accepted.expect.revision + 1);
      await assert.rejects(store.saveSnapshot(accepted), /重新确认/);
      assert.deepEqual(await dump(), latest);
    }
  });
  test(label + 'short second score or unreadable database never reaches an account choice or write', async t => {
    const {store, unchanged} = await archive(t, persistent);
    const options = {store, client:{lookupMany:assert.fail}, choosePlayer:assert.fail, confirmReplace:assert.fail};
    for (const [field, offset, size] of fields) {
      for (let n = 0; n < size; n++) {
        await assert.rejects(importHistory([dbFile(full.subarray(0, offset + n))], options), {
          integrity:'partial', stopOffset:offset, completeCount:1, oldCount:3, fitCount:0, pendingCount:1,
          message:/原档共 3 局.*保留原档案.*读取中止/,
        }, field);
        await unchanged();
      }
    }
    await assert.rejects(importHistory([dbFile(full.subarray(0, 3))], options),
      {integrity:'failed', stopOffset:0, completeCount:0});
    await unchanged();
    await assert.rejects(importHistory([dbFile(full), dbFile(full.subarray(0, 3))], options),
      {integrity:'partial', stopOffset:0, completeCount:2});
    await unchanged();
  });

  test(label + 'zero fits, rejected judgements and cancellation preserve every key, including ratings', async t => {
    const {options, unchanged} = await archive(t, persistent);
    for (const [rating, pending] of [[null, 2], [{...stars, n_obj:11}, 0]]) {
      await assert.rejects(importHistory([dbFile(full)], {...options, confirmReplace:assert.fail,
        client:{lookupMany:async () => [rating, rating]}}), {
        integrity:'complete', oldCount:3, completeCount:pending, fitCount:0, pendingCount:pending,
        message:/可拟合 0 局.*保留原档案/,
      });
      await unchanged();
    }
    let shown;
    await assert.rejects(importHistory([dbFile(full)], {...options, client:{lookupMany:async () => [stars, null]},
      confirmReplace(report) { shown = report; return false; }}), {name:'AbortError'});
    assert.match(shown.counts, /原档共 3 局.*完整 2 局.*可拟合 1 局.*待匹配 1 局/);
    await unchanged();
  });

  test(label + 'store independently rejects missing proof, empty fits and inconsistent replacement rows', async t => {
    const {store, options, unchanged} = await archive(t, persistent);
    let change;
    const capture = {...store, saveSnapshot:data => { change = data; }};
    await importHistory([dbFile(full)], {...options, store:capture});
    assert.equal(change.replace, true);
    assert.deepEqual([change.integrity, change.stopOffset, change.completeCount, change.fitCount,
      change.pendingCount, change.oldCount], ['complete', null, 2, 2, 0, 3]);
    for (const invalid of [
      {integrity:'failed'}, {integrity:'partial'}, {integrity:undefined}, {stopOffset:0}, {damagedCount:1},
      {expect:{...change.expect, revision:undefined}}, {parsedCount:0},
      {profile:undefined}, {profile:null}, {profile:{...change.profile, count:0}}, {fitCount:0},
      {completeCount:1}, {pendingCount:1}, {oldCount:2}, {fitPlaysDigest:'wrong'},
      {plays:change.plays.map(p => ({...p, rating:null}))},
      {plays:[change.plays[0],change.plays[0]]},
      {replace:false, integrity:'partial'}, {replace:false, profile:null},
    ]) {
      await assert.rejects(store.saveSnapshot({...change, ...invalid}), /保留原档案|已更新/);
      await unchanged();
    }
    const {integrity, ...legacy} = change;
    await assert.rejects(store.saveSnapshot({...legacy, replace:false, profile:null}), /未读完整/);
    for (const mode of ['preview', 'fallback']) {
      await assert.rejects(store.saveSnapshot({...change, [mode]:true}), /只读/);
    }
    await unchanged();
    await store.saveSnapshot(change);
    assert.equal(await store.getPlayer(), '乙');
  });

  for (const mode of ['merge', 'replace']) test(label + 'complete two-map scores.db can ' + mode, async t => {
    const {store, prior, options, before, events} = await archive(t, persistent);
    let confirmed;
    const result = await importHistory([dbFile(full)], {...options, choosePlayer:choose(mode),
      confirmReplace(info) { confirmed = info; return true; }});
    const replace = mode === 'replace';
    assert.equal(!!confirmed, replace);
    assert.equal(result.integrity, 'complete');
    assert.equal(result.completeCount, 2);
    assert.equal(result.fitCount, 2);
    assert.equal(result.pendingCount, 0);
    assert.equal(await store.getPlayer(), replace ? '乙' : '甲 + 乙');
    assert.deepEqual((await store.getAccounts()).map(a => a.name), replace ? ['乙'] : ['甲','乙']);
    assert.equal(result.profile.count, replace ? 2 : 4);
    assert.deepEqual(result.plays.slice(-2).map(p => p.md5), hashes);
    assert.deepEqual(await store.getSnapshot(), {profile:result.profile, plays:result.plays});
    assert.deepEqual(await prior.getSnapshot(), replace ? {profile:null, plays:[]} : before.previous);
    assert.equal(events.length, 1);
    assert.equal(!!events[0].replaced, replace);
  });
}

test('P0-03 cached Worker results cannot authorize a write without a consistent read report', async t => {
  const {store, unchanged} = await archive(t, true);
  const {readHistory} = await import('../docs/tizhi/js/v5-import-reader.js');
  const parsed = await readHistory([dbFile(full)]);
  const previous = globalThis.Worker;
  t.after(() => {
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  });
  for (const data of [
    {result:{scores:parsed.scores, warnings:['读取中止']}},
    {result:{...parsed, hasScoreDb:undefined}},
    {result:{...parsed, damagedCount:undefined}},
    {result:{...parsed, damagedCount:1}},
    {result:{...parsed, completeCount:3}},
    {error:'读取中止', integrity:'failed', warnings:['读取中止'], stopOffset:8, completeCount:0},
  ]) {
    globalThis.Worker = class {
      postMessage() { this.onmessage({data}); }
      terminate() {}
    };
    await assert.rejects(importHistory([dbFile(full)], {store, choosePlayer:assert.fail}), {
      integrity:'failed', stopOffset:data.stopOffset ?? null, oldCount:3,
    });
    await unchanged();
  }
});

test('P0-03 · ambiguous migrated final IDs offer backup guidance without authorizing writes', async t => {
  const {options, unchanged} = await archive(t, true);
  for (const [version,width] of [[20100101,0],[20130101,4]]) {
    const bytes = database({version,width});
    await assert.rejects(importHistory([dbFile(bytes)], {...options, choosePlayer:assert.fail}), {
      integrity:'partial', stopOffset:bytes.length - width, oldCount:3, completeCount:1,
      message:/旧式短编号.*截断.*未替换.*完整备份/,
    });
    await unchanged();
  }
});

test('P0-03 a late IndexedDB quota abort rolls back all four tables and emits no event', async t => {
  const {indexedDB, options, unchanged} = await archive(t, true);
  for (const mode of ['merge', 'replace']) {
    const writes = indexedDB.profileWrites.length;
    indexedDB.failNextCommit(new DOMException('quota', 'QuotaExceededError'));
    await assert.rejects(importHistory([dbFile(full)], {...options, choosePlayer:choose(mode)}),
      {name:'QuotaExceededError'});
    assert.equal(indexedDB.profileWrites.length, writes + 1);
    await unchanged();
  }
});

test('P0-03 another build appending during confirmation invalidates the replacement', async t => {
  const {store, prior, options, indexedDB} = await archive(t, true);
  let latest;
  await assert.rejects(importHistory([dbFile(full)], {...options, async confirmReplace() {
    await prior.putPlays([rows[1]]);
    latest = indexedDB.dump();
    return true;
  }}), /已更新/);
  assert.equal(await store.getPlayer(), '甲');
  assert.deepEqual(indexedDB.dump(), latest);
});
