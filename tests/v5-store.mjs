import assert from 'node:assert/strict';
import test from 'node:test';
import { DB_NAME, openProfileStore } from '../docs/js/v5/profile-store.js';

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
  const {fitProfile, importAnonymousProfile} = await import('../docs/js/v5/personal-predictor.js');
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
  assert.equal(solverVersion, 'ou730-n30-13');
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
      assert.deepEqual([tables, mode], [['profiles'], 'readwrite']);
      const tx = {
        objectStore: () => ({put() { writes++; }}),
        error: new Error('quota'),
      };
      queueMicrotask(() => tx.onabort());
      return tx;
    },
    close() {},
  };
  const indexedDB = {
    open(name, version) {
      assert.deepEqual([name, version], [DB_NAME, 1]);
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

// Node does not expose IndexedDB. Queue requests by transaction, including any
// queued from onsuccess, so two overlapping writers observe commit order.
function transactionFixture() {
  let rows = new Map();
  const db = {
    createObjectStore(name) {
      rows.set(name, new Map());
      return {createIndex() {}};
    },
    close() {},
    transaction(names, mode) {
      let tables, aborted = false;
      const queue = [];
      const request = run => {
        const req = {};
        queue.push(() => { req.result = structuredClone(run()); req.onsuccess?.(); });
        return req;
      };
      const tx = {
        objectStore(name) {
          assert.ok(names.includes(name));
          const data = () => tables.get(name);
          return {
            get: key => request(() => data().get(JSON.stringify(key))),
            put: (value, key) => request(() => { data().set(JSON.stringify(key), structuredClone(value)); }),
            delete: key => request(() => data().delete(JSON.stringify(key))),
            clear: () => request(() => data().clear()),
            index: () => ({getAll: version => request(() =>
              [...data().values()].filter(row => row.modelVersion === version))}),
          };
        },
        abort() { aborted = true; },
      };
      queueMicrotask(() => {
        tables = structuredClone(rows);
        for (const task of queue) {
          if (aborted) break;
          task();
        }
        if (aborted) return tx.onabort();
        if (mode === 'readwrite') rows = tables;
        tx.oncomplete();
      });
      return tx;
    },
  };
  return {
    open() {
      const req = {result: db};
      queueMicrotask(() => {
        if (!rows.size) req.onupgradeneeded();
        req.onsuccess();
      });
      return req;
    },
  };
}

test('without Web Locks, concurrent tabs refit the same IndexedDB snapshot only once', async t => {
  const navigator = globalThis.navigator ?? {};
  Object.defineProperty(navigator, 'locks', {configurable:true, value:undefined});
  t.after(() => { delete navigator.locks; });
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
