import assert from 'node:assert/strict';
import test from 'node:test';
import { oldCalibration, oldImport, oldPredictor, oldStore, profileRow, setLocks, transactionFixture }
  from './fixtures/v5-profile-store.mjs';
import { DB_NAME, openProfileStore, playsSummary } from '../docs/js/v5/profile-store.js';
import { openProfileStore as openOtherTab } from '../docs/js/v5/profile-store.js?other-tab';
import { DEFAULT_PARAMS, fitProfile, SOLVER_VERSION } from '../docs/js/v5/personal-predictor.js';
import { offsetProfile, saveCalibration } from '../docs/tizhi/js/v5-calibration.js';
import { addManualPlays, importHistory, refreshHistory, upgradeProfile } from '../docs/tizhi/js/v5-import.js';

async function memory(t, modelVersion = 'v5') {
  const store = await openProfileStore({name: t.name, indexedDB: null, modelVersion});
  t.after(() => store.close());
  return store;
}

test('unavailable IndexedDB exposes session-only storage and isolates returned values', async t => {
  const store = await openProfileStore({
    name: t.name, indexedDB: {open() { throw new Error('Not allowed'); }},
  });
  t.after(() => store.close());
  assert.equal(store.persistent, false);
  assert.equal(await store.getProfile(), null);
  await assert.rejects(store.exportProfile(), /尚无/);
  const profile = {level: 4.2, covariance: [[1]]};
  await store.saveProfile(profile);
  profile.covariance[0][0] = 2;
  const snapshot = await store.getProfile();
  assert.deepEqual(snapshot.covariance, [[1]]);
  snapshot.covariance[0][0] = 3;
  assert.deepEqual((await store.getProfile()).covariance, [[1]]);
  store.close();
  await assert.rejects(store.listPlays(), /关闭/);
  assert.equal((await (await memory(t)).getProfile()).level, 4.2);
});

test('anonymous plays bind to one player and conflicting or invalid imports roll back', async t => {
  const main = await memory(t);
  const journal = await memory(t);
  const notifications = [];
  const unsubscribe = main.subscribe(event => notifications.push(event));
  await main.putPlays([{id: 'manual', acc: .91}]);
  assert.equal(await main.getPlayer(), null);
  await journal.saveSnapshot({player: ' Alice ', plays: [{id: 'A', acc: .95}], profile: {level: 5}});
  await journal.setPlayer('ALICE');
  await assert.rejects(journal.saveSnapshot({player: 'Bob', plays: [{id: 'B'}], profile: {level: 2}}), /账号/);
  await assert.rejects(journal.putPlays([{id: 'B'}, {}]), /成绩编号/);
  assert.equal(await main.getPlayer(), 'Alice');
  assert.deepEqual(await main.getProfile(), {level: 5});
  assert.deepEqual((await main.listPlays()).map(p => p.id).sort(), ['A', 'manual']);
  assert.deepEqual(notifications, Array(3).fill({type: 'save', modelVersion: 'v5'}));
  unsubscribe();
  await journal.saveSnapshot({plays: [{id: 'A', acc: .96}], profile: null});
  assert.equal(await main.getProfile(), null);
  assert.equal((await main.listPlays()).length, 2);
  assert.equal((await main.listPlays()).find(p => p.id === 'A').acc, .96);
  assert.equal(notifications.length, 3);
});

test('model versions and rates are separate, clear removes all versions and allows a new owner', async t => {
  const a = await memory(t, 's17.1');
  const b = await memory(t, 's17.2');
  await a.saveSnapshot({player: 'A', plays: [{id: 'one'}], profile: {level: 7}});
  assert.equal(await b.getPlayer(), 'A');
  assert.equal(await b.getProfile(), null);
  assert.deepEqual(await b.listPlays(), []);
  const records = [.25, 1, 1.01, 4].map(rate => ({md5: 'map', rate, rating: {star_pub: rate * 4}}));
  await a.putRatings(records);
  assert.deepEqual(await a.getRatings([records[1], {md5: 'other'}, records[3], records[0]]),
    [{star_pub: 4}, null, {star_pub: 16}, {star_pub: 1}]);
  assert.equal(await b.getRating('map', 1), null);
  await b.putRating('map', 1, {star_pub: 9});
  assert.deepEqual(await a.getRating('map'), {star_pub: 4});
  await assert.rejects(a.putRating('map', 1.005, {star_pub: 42}), RangeError);
  assert.deepEqual(await a.getRating('map', 1.01), {star_pub: 4.04});
  const changes = [];
  b.subscribe(message => changes.push(message.type));
  await a.clear();
  assert.deepEqual(changes, ['clear']);
  assert.equal(await a.getProfile(), null);
  assert.deepEqual(await a.listPlays(), []);
  assert.equal(await b.getPlayer(), null);
  assert.equal(await b.getRating('map'), null);
  assert.equal(await a.getRating('map'), null);
  await b.setPlayer('B');
  assert.equal(await a.getPlayer(), 'B');
});

test('profile.json exports only the predictor whitelist and imports without scores', async t => {
  const {importAnonymousProfile} = await import('../docs/js/v5/personal-predictor.js');
  const store = await memory(t);
  const play = {id: 'local-id', star_pub: 4.5, s: 1, v: [1, 0, 1, 0], acc: .94, day: 20010, chartId: 'private-map'};
  const profile = fitProfile([play]);
  await store.saveSnapshot({
    player: 'private-player', plays: [play],
    profile: {...profile, player: 'private-player', plays: [play], file: 'private-file'},
  });
  const text = await store.exportProfile();
  assert.doesNotMatch(text, /private-|local-id|"plays"|"chartId"|"acc"|"day"|solverVersion/);
  const {solverVersion, ...anonymous} = profile;
  assert.equal(solverVersion, 'ou730-n30-13-l2');
  assert.deepEqual(JSON.parse(text), {
    schema: 'osu-star-v5-profile', version: 1, paramsVersion: profile.paramsVersion,
    player: {theta: profile.level, u: profile.u, beta: profile.beta, cov6: profile.cov6,
      n: profile.count, nodes: profile.nodeCount},
  });
  assert.deepEqual(importAnonymousProfile(text), anonymous);
});

test('IndexedDB opens exactly four stores and does not announce a failed commit', async t => {
  // Model a request that succeeds but fails at commit, e.g. a quota error.
  const names = [];
  let writes = 0;
  const db = {
    createObjectStore(name) {
      names.push(name);
      return {createIndex(index, key) { assert.deepEqual([name, index, key], ['plays', 'byModel', 'modelVersion']); }};
    },
    transaction(tables, mode) {
      assert.deepEqual([tables, mode], [['profiles','players'], 'readwrite']);
      const requests = [];
      const tx = {
        objectStore: name => name === 'players' ? {
          get(key) { const req = {key}; requests.push(req); return req; },
          put(value, key) { assert.deepEqual([key, value], ['revision', 1]); },
        } : ({put(value, key) {
          writes++;
          assert.deepEqual(key, ['v5', SOLVER_VERSION]);
          assert.deepEqual(value, {__v5ProfileSlot:1, profile:{level:9}, legacy:null, plays:null});
        }}),
        error: new Error('quota'),
      };
      queueMicrotask(() => {
        for (const req of requests) req.onsuccess?.();
        tx.onabort();
      });
      return tx;
    },
    close() {},
  };
  const indexedDB = {
    open(name, version) {
      assert.deepEqual([name, version], [DB_NAME, 2]);
      const req = {result: db};
      queueMicrotask(() => { req.onupgradeneeded(); req.onsuccess(); });
      return req;
    },
  };
  const store = await openProfileStore({indexedDB});
  t.after(() => store.close());
  assert.equal(store.persistent, true);
  assert.deepEqual(names.sort(), ['players', 'plays', 'profiles', 'ratings']);
  const changes = [];
  store.subscribe(event => changes.push(event));
  await assert.rejects(store.saveProfile({level: 9}), /quota/);
  assert.equal(writes, 1);
  assert.deepEqual(changes, []);
});

function manualPlays(count) {
  return Array.from({length:count}, (_, i) => ({
    id:'p' + i, source:'manual', at:Date.UTC(2023, 0, 1 + i * 5), acc:i ? 99.4 : 96,
    rating:{star_pub:i ? 6 + i % 2 / 4 : 2, s:.9, v:[.1, .21, .34, -.13]},
  }));
}

test('playsSummary tracks fit inputs in ID order and only finite days of matched plays', () => {
  const [a, b] = manualPlays(2);
  const extra = [{incomplete:true}, {excluded:true}, {needsReplay:true}, {rating:null},
    {rating:{star_pub:-1}}, {rating:{star_pub:Infinity}}].map((fields, i) => ({...a, id:'x' + i, ...fields}));
  const rows = [b, a, {...a, id:'c', at:a.at + 1}, {...a, id:'d', at:NaN, rating:{star_pub:0}}];
  const summary = playsSummary([...extra, ...rows]);
  assert.equal(summary.rawCount, rows.length + extra.length);
  assert.equal(summary.matchedCount, 4);
  assert.deepEqual(summary.days, [a, b].map(p => Math.floor(p.at / 86_400_000)));
  const digest = play => playsSummary([play, ...rows.slice(1)].reverse()).playsDigest;
  assert.equal(digest({...b, title:'new'}), summary.playsDigest);
  for (const patch of [{id:'new'}, {acc:90}, {at:b.at + 1}, {md5:'new'}, {rate:1.5},
    {verifiedTotal:500}, {source:'stable'}, {excluded:true}])
    assert.notEqual(digest({...b, ...patch}), summary.playsDigest);
  for (const patch of [{star_pub:7}, {star_hm:5}, {s:.8}, {v:[0, 0, 1, 0]}])
    assert.notEqual(digest({...b, rating:{...b.rating, ...patch}}), summary.playsDigest);
});

for (const locks of [true, false]) for (const count of [30, 3, 2]) {
  test(`OU and L2 tabs share ${count} plays without refit loops, Web Locks ${locks ? 'on' : 'off'}`,
    {timeout:5000}, async t => {
      setLocks(t, locks);
      const indexedDB = transactionFixture(), {db, profileWrites} = indexedDB;
      const modelVersion = 'v5', profileKey = [modelVersion, SOLVER_VERSION];
      const options = {name:t.name, indexedDB, modelVersion};
      const oldTab = await oldStore.openProfileStore(options);
      t.after(() => oldTab.close());
      const plays = manualPlays(count);
      const fit = solver => {
        const profile = offsetProfile(solver(plays, DEFAULT_PARAMS, {history:true}), -.42);
        profile.calibration.calibratedAt = Date.UTC(2026, 1, 1);
        return profile;
      };
      const legacy = fit(oldPredictor.fitProfile), expected = fit(fitProfile);
      assert.equal(legacy.solverVersion, 'ou730-n30-13');
      await oldTab.saveSnapshot({player:'Owner', plays, profile:legacy});
      await oldTab.putRating('map', 1, plays[0].rating);
      const store = await openProfileStore(options);
      t.after(() => store.close());
      assert.deepEqual(await store.getProfile(), legacy);
      profileWrites.length = 0;

      const event = {type:'save', modelVersion};
      const refresh = () => upgradeProfile({store, params:DEFAULT_PARAMS});
      const notifications = [];
      let refreshed;
      const unsubscribe = store.subscribe(message => {
        notifications.push(message);
        // Bound the feedback even if a regression starts another refit.
        refreshed ??= refresh();
      });
      const notified = new Promise(resolve => oldTab.subscribe(resolve));
      await Promise.all([refresh(), refresh()]);
      if (count === 2) {
        // Below the migration threshold only an explicit save may create L2.
        assert.deepEqual(profileWrites, []);
        assert.deepEqual(await store.getProfile(), legacy);
        await store.saveProfile(expected);
      }
      assert.deepEqual(await notified, event);
      await oldImport.upgradeProfile({store:oldTab, params:DEFAULT_PARAMS});
      await refreshed;
      unsubscribe();
      assert.deepEqual(profileWrites, [profileKey]);
      assert.deepEqual(notifications, [event]);
      assert.deepEqual(await oldTab.getProfile(), legacy);
      assert.deepEqual(await profileRow(db, profileKey), {
        __v5ProfileSlot:1, profile:expected, legacy:JSON.stringify(legacy), plays:playsSummary(plays).playsDigest,
      });
      assert.deepEqual(await store.getProfile(), expected);
      assert.equal(await store.getPlayer(), 'Owner');
      assert.deepEqual(await store.listPlays(), plays);
      assert.deepEqual(await store.getRating('map', 1), plays[0].rating);
    });
}

test('a later OU calibration invalidates an explicit two-play slot even at the same count', async t => {
  const indexedDB = transactionFixture({count:true}), options = {name:t.name, indexedDB};
  const old = await oldStore.openProfileStore(options), store = await openProfileStore(options);
  t.after(() => { old.close(); store.close(); });
  const plays = manualPlays(2), legacy = oldPredictor.fitProfile(plays);
  await old.saveSnapshot({plays, profile:legacy});
  const isolated = offsetProfile(legacy, -.3);
  await store.saveProfile(isolated);
  const latest = await oldCalibration.saveCalibration({store:old, profile:legacy}, .25);
  indexedDB.profileWrites.length = 0;
  assert.deepEqual(await store.getProfile(), latest);
  await upgradeProfile({store, params:DEFAULT_PARAMS});
  assert.deepEqual(indexedDB.profileWrites, []);
  assert.equal(JSON.parse(await store.exportProfile()).player.theta, latest.level);
  const differentDays = plays.map(p => ({...p, at:p.at + 86_400_000}));
  await old.saveProfile(oldPredictor.fitProfile(differentDays, DEFAULT_PARAMS, {history:true}));
  assert.deepEqual(await store.getProfile(), isolated);
  await old.saveProfile(null);
  assert.deepEqual(await store.getProfile(), isolated);
});

test('unwrapped compound profiles still load but cannot bypass the empty-history check', async t => {
  const indexedDB = transactionFixture();
  const store = await openProfileStore({name:t.name, indexedDB});
  t.after(() => store.close());
  const plays = manualPlays(3), profile = fitProfile(plays);
  await profileRow(indexedDB.db, ['v5', SOLVER_VERSION], profile);
  assert.equal(await store.getProfile(), null);
  await store.putPlays(plays);
  assert.deepEqual(await store.getProfile(), profile);
});

for (const previous of [true, false]) {
  test(`without Web Locks, clear wins against a delayed ${previous ? 'OU' : 'L2'} calibration`,
    {timeout:5000}, async t => {
      setLocks(t, false);
      const indexedDB = transactionFixture({count:previous});
      const {db, transactions, profileWrites} = indexedDB;
      const options = {name:t.name, indexedDB};
      const store = await openProfileStore(options);
      const tab = await (previous ? oldStore.openProfileStore : openOtherTab)(options);
      t.after(() => { store.close(); tab.close(); });
      const plays = manualPlays(30);
      const profile = (previous ? oldPredictor.fitProfile : fitProfile)(plays, DEFAULT_PARAMS, {history:true});
      await tab.saveSnapshot({player:'Owner', plays, profile});
      await upgradeProfile({store, params:DEFAULT_PARAMS});
      assert.equal((await store.getProfile()).count, 30);

      // Clear after the dialog has validated the profile but before its put.
      const delayed = {...tab, async saveProfile(next, options) {
        await store.clear();
        profileWrites.length = transactions.length = 0;
        await tab.saveProfile(next, options);
      }};
      const calibrate = previous ? oldCalibration.saveCalibration : saveCalibration;
      const pending = calibrate({store:delayed, profile}, -.42);
      if (previous) {
        const ghost = await pending;
        assert.equal(ghost.count, 30);
        assert.deepEqual(await profileRow(db, 'v5'), ghost);
      } else {
        await assert.rejects(pending, {message:'本机档案已更新，请基于最新档案重新校准。'});
        assert.deepEqual(transactions, [{names:['profiles', 'plays', 'players'], mode:'readwrite'}]);
        assert.deepEqual(profileWrites, []);
      }
      assert.equal(await profileRow(db, ['v5', SOLVER_VERSION]), null);
      assert.equal(await store.getPlayer(), null);
      assert.deepEqual(await store.listPlays(), []);
      transactions.length = 0;
      assert.equal(await store.getProfile(), null);
      assert.deepEqual(transactions, [{names:['profiles', 'plays'], mode:'readonly'}]);
      await assert.rejects(store.exportProfile(), /尚无可导出的个人档案/);
      await store.refitIfNeeded(saved => {
        assert.equal(saved, null);
        return false;
      }, () => assert.fail('empty history must not be refitted'));
      const fresh = await addManualPlays([plays[0]], {store, params:DEFAULT_PARAMS});
      assert.equal(fresh.profile.count, 1);
      assert.equal(fresh.profile.calibration, undefined);
      assert.deepEqual(await store.getProfile(), fresh.profile);
      assert.equal(JSON.parse(await store.exportProfile()).player.n, 1);
    });
}

for (const locks of [true, false, null]) {
  const backend = locks == null ? 'memory' : 'Web Locks ' + (locks ? 'on' : 'off');
  test(`saveProfile(null) completes inside withProfileLock, ${backend}`, {timeout:5000}, async t => {
    setLocks(t, locks);
    const store = await openProfileStore({name:t.name, indexedDB:locks == null ? null : transactionFixture()});
    t.after(() => store.close());
    const plays = manualPlays(3);
    await store.saveSnapshot({plays, profile:fitProfile(plays)});
    await store.withProfileLock(() => store.saveProfile(null));
    assert.equal(await store.getProfile(), null);
    assert.deepEqual(await store.listPlays(), plays);
  });
}

for (const persistent of [true, false]) {
  const backend = persistent ? 'IndexedDB' : 'memory';
  test(`${backend} calibration compares its explicit source despite an unrelated same-handle read`, async t => {
    setLocks(t, false);
    const options = {name:t.name, indexedDB:persistent ? transactionFixture() : null};
    const store = await openProfileStore(options);
    const peer = await (persistent ? openOtherTab : openProfileStore)(options);
    t.after(() => { store.close(); peer.close(); });
    const plays = manualPlays(3), first = fitProfile(plays), latest = offsetProfile(first, .25);
    await store.saveSnapshot({plays, profile:first});
    const interleaved = {...store, async getProfile() {
      assert.deepEqual(await store.getProfile(), first);
      await peer.saveProfile(latest);
      return store.getProfile();
    }};
    const next = await saveCalibration({store:interleaved, profile:latest}, -.42);
    assert.equal(next.calibration.delta, -.42);
    await assert.rejects(store.saveProfile(first, {expected:latest}), /本机档案已更新/);
    assert.deepEqual(await peer.getProfile(), next);
    await store.withProfileLock(async () => {
      await store.getProfile();
      await peer.saveProfile(first);
      await store.saveProfile(latest);
    });
    assert.deepEqual(await peer.getProfile(), latest);
  });

  test(`${backend} rejects stale profile-only writes atomically even with plays in another model`, async t => {
    const options = {name:t.name, indexedDB:persistent ? transactionFixture({count:true}) : null};
    const store = await openProfileStore(options);
    const other = await openProfileStore({...options, modelVersion:'next'});
    t.after(() => { store.close(); other.close(); });
    const plays = manualPlays(3), profile = fitProfile(plays);
    await other.saveSnapshot({plays, profile});
    const events = [];
    store.subscribe(event => events.push(event));
    await assert.rejects(store.saveSnapshot({player:'Stale', profile}),
      {message:'本机档案已更新，请基于最新档案重新校准。'});
    assert.equal(await store.getPlayer(), null);
    assert.equal(await store.getProfile(), null);
    assert.deepEqual(events, []);
    assert.deepEqual(await other.getProfile(), profile);
  });

  for (const direct of [false, true]) {
    const reset = direct ? 'saveSnapshot({profile:null})' : 'saveProfile(null)';
    test(`${backend} ${reset} survives a concurrent locked async refit`, {timeout:5000}, async t => {
      setLocks(t, true);
      const options = {name:t.name, indexedDB:persistent ? transactionFixture() : null};
      const store = await openProfileStore(options), peer = await openProfileStore(options);
      t.after(() => { store.close(); peer.close(); });
      const plays = manualPlays(3), profile = oldPredictor.fitProfile(plays);
      await store.saveSnapshot({plays, profile});
      if (persistent) options.indexedDB.profileWrites.length = 0;
      const entered = Promise.withResolvers(), resume = Promise.withResolvers();
      const refit = store.refitIfNeeded(Boolean, async (saved, rows, {sync}) => {
        entered.resolve();
        assert.equal(sync, false);
        assert.deepEqual(saved, profile);
        await resume.promise;
        return fitProfile(rows);
      });
      await entered.promise;
      await (direct ? peer.saveSnapshot({profile:null}) : peer.saveProfile(null));
      assert.equal(await store.getProfile(), null);
      resume.resolve();
      assert.equal(await refit, false);
      if (persistent) assert.deepEqual(options.indexedDB.profileWrites, []);
      assert.equal(await store.getProfile(), null);
      assert.deepEqual(await store.listPlays(), plays);
    });
  }
}

for (const sameBus of [true, false]) {
  test(`async refit rechecks the ${sameBus ? 'local epoch after delete and restore' : 'snapshot from another tab'}`,
    {timeout:5000}, async t => {
      setLocks(t, true);
      const indexedDB = transactionFixture(), options = {name:t.name, indexedDB};
      const store = await openProfileStore(options);
      const peer = await (sameBus ? openProfileStore : openOtherTab)(options);
      t.after(() => { store.close(); peer.close(); });
      const plays = manualPlays(3), profile = oldPredictor.fitProfile(plays);
      await store.saveSnapshot({plays, profile});
      const updated = await store.refitIfNeeded(Boolean, async (_, rows) => {
        await peer.saveSnapshot({profile:null});
        if (sameBus) await peer.saveSnapshot({profile});
        indexedDB.profileWrites.length = 0;
        return fitProfile(rows);
      });
      assert.equal(updated, false);
      assert.deepEqual(indexedDB.profileWrites, []);
      assert.deepEqual(await store.getProfile(), sameBus ? profile : null);
    });
}

test('an async refit cannot commit after a same-day ACC correction with an unchanged bare profile', async t => {
  setLocks(t, true);
  const indexedDB = transactionFixture(), options = {name:t.name, indexedDB};
  const store = await openProfileStore(options), old = await oldStore.openProfileStore(options);
  t.after(() => { store.close(); old.close(); });
  const plays = manualPlays(3), profile = oldPredictor.fitProfile(plays);
  await old.saveSnapshot({plays, profile});
  indexedDB.profileWrites.length = 0;
  const updated = await store.refitIfNeeded(Boolean, async (_, rows) => {
    await old.putPlays([{...plays[0], acc:85}]);
    assert.deepEqual(await store.getProfile(), profile);
    return fitProfile(rows);
  });
  assert.equal(updated, false);
  assert.deepEqual(indexedDB.profileWrites, []);
  await upgradeProfile({store, params:DEFAULT_PARAMS});
  assert.deepEqual(await store.getProfile(), fitProfile(await store.listPlays(), DEFAULT_PARAMS, {history:true}));
});

test('async refit loses to a peer deletion between its final read and write transaction', async t => {
  setLocks(t, true);
  const indexedDB = transactionFixture({count:true}), options = {name:t.name, indexedDB};
  const {db, profileWrites} = indexedDB;
  const store = await openProfileStore(options), peer = await openOtherTab(options);
  t.after(() => { store.close(); peer.close(); });
  const plays = manualPlays(3), profile = oldPredictor.fitProfile(plays);
  await store.saveSnapshot({plays, profile});
  profileWrites.length = 0;
  let deletion;
  const updated = await store.refitIfNeeded(Boolean, async (_, rows) => {
    // Queue the peer's deletion immediately before the refit opens its
    // write transaction, after any standalone verification reads.
    const transaction = db.transaction;
    db.transaction = (names, mode) => {
      if (mode === 'readwrite' && names.includes('profiles')) {
        db.transaction = transaction;
        deletion = peer.saveSnapshot({profile:null});
      }
      return transaction(names, mode);
    };
    return fitProfile(rows);
  });
  assert.ok(deletion);
  await deletion;
  assert.equal(updated, false);
  assert.deepEqual(profileWrites, []);
  assert.equal(await store.getProfile(), null);
  assert.deepEqual(await store.listPlays(), plays);
});

test('without Web Locks, a 3d888d7 append wins against a pending L2 calibration', async t => {
  setLocks(t, false);
  const indexedDB = transactionFixture({count:true}), options = {name:t.name, indexedDB};
  const store = await openProfileStore(options), old = await oldStore.openProfileStore(options);
  t.after(() => { store.close(); old.close(); });
  const plays = manualPlays(4), params = DEFAULT_PARAMS;
  await oldImport.addManualPlays(plays.slice(0, 3), {store:old, params});
  await upgradeProfile({store, params});
  const profile = await store.getProfile();
  assert.equal(profile.count, 3);
  assert.equal(profile.solverVersion, SOLVER_VERSION);
  indexedDB.profileWrites.length = 0;
  const delayed = {...store, async saveProfile(next, options) {
    await oldImport.addManualPlays([plays[3]], {store:old, params});
    await store.saveProfile(next, options);
  }};
  await assert.rejects(saveCalibration({store:delayed, profile, params}, -.42),
    {message:'本机档案已更新，请基于最新档案重新校准。'});
  assert.deepEqual(indexedDB.profileWrites, ['v5']);
  const latest = await old.getProfile();
  assert.equal(latest.count, 4);
  assert.deepEqual(await store.getProfile(), latest);
  await upgradeProfile({store, params});
  const expected = fitProfile(await old.listPlays(), params, {history:true});
  assert.deepEqual(await store.getProfile(), expected);
  assert.equal(JSON.parse(await store.exportProfile()).player.n, 4);
  assert.deepEqual(indexedDB.profileWrites, ['v5', ['v5', SOLVER_VERSION]]);
});

for (const [count, first, last] of [
  [3, 'L2', 'L2'], [3, '3d888d7', 'L2'], [3, 'L2', '3d888d7'], [1, 'L2', '3d888d7'],
]) {
  test(`without Web Locks, simultaneous appends ${count}→${count + 2} commit ${first} then ${last}`,
    {timeout:5000}, async t => {
      setLocks(t, false);
      const indexedDB = transactionFixture(), options = {name:t.name, indexedDB};
      const store = await openProfileStore(options), params = DEFAULT_PARAMS;
      const mixed = first !== last;
      const peer = await (mixed ? oldStore.openProfileStore : openOtherTab)(options);
      t.after(() => { store.close(); peer.close(); });
      const rows = manualPlays(count + 2);
      const append = version => version === 'L2' ? addManualPlays : oldImport.addManualPlays;
      await append(mixed ? '3d888d7' : 'L2')(rows.slice(0, count), {store:peer, params});
      await upgradeProfile({store, params});
      indexedDB.profileWrites.length = indexedDB.transactions.length = 0;
      const [early, late] = last === 'L2' ? [peer, store] : [store, peer];
      // Both fits start with the same rows. Hold one just before its transaction.
      const attempts = [];
      const delayed = {...late, async saveSnapshot(change) {
        attempts.push(change.profile.count);
        if (attempts.length === 1) {
          const added = await append(first)([rows[count]], {store:early, params});
          assert.equal(added.profile.count, count + 1);
        }
        return late.saveSnapshot(change);
      }};
      const result = await append(last)([rows[count + 1]], {store:delayed, params});
      if (last === 'L2') {
        assert.deepEqual(attempts, [count + 1, count + 2]);
        assert.equal(result.profile.count, count + 2);
      } else {
        assert.equal(result.profile.count, count + 1);
        const stale = await store.getProfile();
        assert.equal(stale.count, count + 1);
        assert.equal(stale.solverVersion, 'stale-plays');
        await assert.rejects(store.exportProfile(), /尚无可导出的个人档案/);
        await upgradeProfile({store, params});
      }
      assert.ok(indexedDB.transactions.some(({mode, names}) => mode === 'readwrite' &&
        ['players', 'plays', 'profiles'].every(name => names.includes(name))));
      assert.equal(indexedDB.profileWrites.length, last === 'L2' ? 2 : 3);
      const plays = await store.listPlays();
      assert.equal(plays.length, count + 2);
      assert.deepEqual(await store.getProfile(), fitProfile(plays, params, {history:true}));
      assert.equal(JSON.parse(await store.exportProfile()).player.n, count + 2);
    });
}

test('importHistory retries a memory conflict without reading scores.json again', async t => {
  const store = await memory(t), rows = manualPlays(4), plays = rows.slice(0, 3);
  await store.saveSnapshot({plays, profile:fitProfile(plays)});
  const md5 = 'a'.repeat(32);
  await store.putRating(md5, 1, {...rows[0].rating, source:'catalog', n_obj:3, n_ln:0});
  const file = new File([JSON.stringify([{
    ruleset_id:3, user:{username:'Owner'}, beatmap:{checksum:md5, cs:4},
    ended_at:'2025-01-01T00:00:00Z', mods:[], statistics:{perfect:3}, passed:true, accuracy:1,
  }])], 'scores.json');
  const read = t.mock.method(file, 'arrayBuffer');
  let attempts = 0;
  const delayed = {...store, async saveSnapshot(change) {
    if (++attempts === 1) await store.putPlays([rows[3]]);
    return store.saveSnapshot(change);
  }};
  const result = await importHistory([file], {store:delayed, params:DEFAULT_PARAMS});
  assert.equal(read.mock.callCount(), 1);
  assert.equal(attempts, 2);
  assert.equal(result.profile.count, 5);
  assert.equal(await store.getPlayer(), 'Owner');
  assert.equal(JSON.parse(await store.exportProfile()).player.n, 5);
});

test('a retry reuses the registered chart and replay judgement for the same play', async t => {
  const store = await memory(t), [original, concurrent] = manualPlays(2);
  const md5 = 'b'.repeat(32), replayFileHash = 'a'.repeat(64);
  const play = {...original, source:'lazer', sourceKind:'lazer-counts', md5, replayFileHash,
    rate:1, total:3, verifiedTotal:3, rating:{...original.rating, z_dan_pub:5}};
  await store.saveSnapshot({plays:[play], profile:fitProfile([play])});
  const historyFile = new File(['map'], 'chart.osu'), replay = new File(['frames'], 'replay');
  const mapRead = t.mock.method(historyFile, 'arrayBuffer'), replayRead = t.mock.method(replay, 'arrayBuffer');
  const client = {
    async importFiles([file]) {
      await file.arrayBuffer();
      return {charts:[{md5, chartId:md5, n_obj:3, replays:new Map([[replayFileHash, replay]])}]};
    },
    async rejudgeLazer(id, [{file}]) {
      assert.equal(id, md5);
      await file.arrayBuffer();
      return [{acc:91, total:3}];
    },
  };
  let attempts = 0;
  const delayed = {...store, async saveSnapshot(change) {
    if (++attempts === 1) await store.putPlays([concurrent]);
    return store.saveSnapshot(change);
  }};
  const result = await refreshHistory({store:delayed, params:DEFAULT_PARAMS, charts:[{md5, historyFile}], client});
  assert.equal(attempts, 2);
  assert.equal(mapRead.mock.callCount(), 1);
  assert.equal(replayRead.mock.callCount(), 1);
  assert.equal(result.profile.count, 2);
  const saved = (await store.listPlays()).find(p => p.id === play.id);
  assert.equal(saved.acc, 91);
  assert.equal(saved.sourceKind, 'lazer-rejudge');
  assert.equal(saved.replayFile, undefined);
});

test('refreshHistory stops after three retries without committing a stale fit', async t => {
  setLocks(t, false);
  const indexedDB = transactionFixture(), store = await openProfileStore({name:t.name, indexedDB});
  t.after(() => store.close());
  const rows = manualPlays(7), plays = rows.slice(0, 3);
  await store.saveSnapshot({plays, profile:oldPredictor.fitProfile(plays)});
  indexedDB.profileWrites.length = 0;
  let attempts = 0;
  const delayed = {...store, async saveSnapshot(change) {
    await store.putPlays([rows[3 + attempts++]]);
    return store.saveSnapshot(change);
  }};
  await assert.rejects(refreshHistory({store:delayed, params:DEFAULT_PARAMS}), {code:'V5_PLAYS_CONFLICT'});
  assert.equal(attempts, 4);
  assert.deepEqual(indexedDB.profileWrites, []);
  assert.equal((await store.listPlays()).length, 7);
});

for (const scenario of ['bound', 'anonymous', 'different owner', 'clear notification']) {
  test(`without Web Locks, clear during a 101-play worker fit aborts the import (${scenario})`,
    {timeout:5000}, async t => {
      setLocks(t, false);
      const indexedDB = transactionFixture(), options = {name:t.name, indexedDB};
      const store = await openProfileStore(options), peer = await openOtherTab(options);
      t.after(() => { store.close(); peer.close(); });
      const plays = manualPlays(101), added = plays.pop();
      const player = scenario === 'anonymous' ? null : 'Owner';
      const initial = {player, plays, profile:fitProfile(plays)};
      await store.saveSnapshot(initial);
      const entered = Promise.withResolvers(), original = globalThis.Worker;
      t.after(() => {
        if (original === undefined) delete globalThis.Worker;
        else globalThis.Worker = original;
      });
      globalThis.Worker = class {
        terminate() {}
        postMessage({job, rows, params}) {
          assert.equal(job, 'fit');
          assert.equal(rows.length, 101);
          entered.resolve(() => this.onmessage({data:{result:fitProfile(rows, params, {history:true})}}));
        }
      };
      // Simulate a lost broadcast to force the commit-time checks. In the notification
      // case restore identical data, so only the delivered clear can cancel the fit.
      const notified = scenario === 'clear notification';
      const importer = notified ? store : {...store, subscribe:() => () => {}};
      const pending = addManualPlays([added], {store:importer, params:DEFAULT_PARAMS});
      const finish = await entered.promise;
      const cleared = new Promise(resolve => store.subscribe(({type}) => { if (type === 'clear') resolve(); }));
      await peer.clear();
      if (notified) await cleared;
      const rebound = notified || scenario === 'different owner';
      const nextOwner = notified ? player : 'Other';
      if (rebound) await peer.saveSnapshot({...initial, player:nextOwner});
      indexedDB.profileWrites.length = 0;
      finish();
      await assert.rejects(pending, {name:'AbortError', message:'档案已清除，导入已取消。'});
      assert.deepEqual(indexedDB.profileWrites, []);
      assert.equal(await store.getPlayer(), rebound ? nextOwner : null);
      assert.deepEqual(await store.listPlays(), rebound ? plays : []);
      if (rebound) assert.equal(JSON.parse(await store.exportProfile()).player.n, 100);
      else await assert.rejects(store.exportProfile(), /尚无可导出的个人档案/);
    });
}

test('saveProfile(null) and clear each remove both profile keys without reviving the old fit', async t => {
  const indexedDB = transactionFixture(), modelVersion = 'v5';
  const store = await openProfileStore({name:t.name, indexedDB, modelVersion});
  t.after(() => store.close());
  for (const reset of [() => store.saveProfile(null), () => store.clear()]) {
    await profileRow(indexedDB.db, modelVersion, {level:3});
    await store.saveProfile({level:4});
    assert.deepEqual(await store.getProfile(), {level:4});
    assert.deepEqual(await profileRow(indexedDB.db, modelVersion), {level:3});
    await reset();
    assert.equal(await profileRow(indexedDB.db, [modelVersion, SOLVER_VERSION]), null);
    assert.equal(await profileRow(indexedDB.db, modelVersion), null);
    assert.equal(await store.getProfile(), null);
  }
});

test('without Web Locks, concurrent tabs refit the same IndexedDB snapshot only once', async t => {
  setLocks(t, false);
  // Distinct buses stand in for two tabs sharing one transactional backend.
  const indexedDB = transactionFixture();
  const tabs = await Promise.all(['main', 'pp'].map(name => openProfileStore({indexedDB, name})));
  t.after(() => tabs.forEach(tab => tab.close()));
  const plays = [{id:'local', acc:96}];
  await tabs[0].saveSnapshot({profile:{level:3}, plays});
  let fits = 0;
  const refit = tab => tab.refitIfNeeded(p => p.level === 3, (stored, rows, {sync}) => {
    assert.equal(sync, true);
    assert.deepEqual(rows, plays);
    fits++;
    return {level:stored.level + 1};
  });
  assert.deepEqual(await Promise.all(tabs.map(refit)), [true, true]);
  assert.equal(fits, 1);
  assert.deepEqual(await tabs[1].getProfile(), {level:4});
  assert.deepEqual(await tabs[0].listPlays(), plays);
});

test('IndexedDB adapter checks the owner in the same transaction as plays and profile', async t => {
  const options = {indexedDB: transactionFixture(), name: t.name};
  const main = await openProfileStore(options);
  const journal = await openProfileStore(options);
  const other = await openProfileStore({...options, modelVersion: 'v-next'});
  t.after(() => { main.close(); journal.close(); other.close(); });
  const attempts = await Promise.allSettled([
    main.saveSnapshot({player: 'A', plays: [{id: 'A-play'}], profile: {level: 3}}),
    journal.saveSnapshot({player: 'B', plays: [{id: 'B-play'}], profile: {level: 6}}),
  ]);
  assert.deepEqual(attempts.map(r => r.status), ['fulfilled', 'rejected']);
  assert.match(attempts[1].reason.message, /账号/);
  assert.equal(await journal.getPlayer(), 'A');
  assert.deepEqual(await journal.listPlays(), [{id: 'A-play'}]);
  assert.deepEqual(await journal.getProfile(), {level: 3});
  await main.putRating('map', 1, {star_pub: 5});
  assert.deepEqual(await journal.getRating('map'), {star_pub: 5});
  assert.equal(await other.getRating('map'), null);
  assert.equal(await other.getProfile(), null);
  assert.deepEqual(await other.listPlays(), []);
  await main.saveProfile(null);
  assert.equal(await journal.getProfile(), null);
  await other.clear();
  assert.equal(await main.getPlayer(), null);
  assert.deepEqual(await main.listPlays(), []);
  assert.equal(await journal.getRating('map'), null);
});
