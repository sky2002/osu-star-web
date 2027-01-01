import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';
import {setup} from '../docs/js/v5/ui.js';
import {openProfileStore as openTab} from '../docs/js/v5/profile-store.js?other-tab';
import {fitProfile} from '../docs/js/v5/personal-predictor.js';
import {addManualPlays, importHistory, refreshHistory} from '../docs/tizhi/js/v5-import.js';
import {transactionFixture} from './fixtures/v5-profile-store.mjs';
import {dbFile, full} from './fixtures/v5-scores-db.mjs';

const ui = new URL('../docs/js/v5/ui.js', import.meta.url);
// Share the page's actual module instance, including the memory-only backend.
const dependency = (await readFile(ui, 'utf8')).match(/from '(\.\/profile-store\.js[^']*)'/)[1];
const {openProfileStore} = await import(new URL(dependency, ui));
const model = await readFile(new URL('./model/frozen_v5_plugin_params.json', ui));
const fallback = 's17-da70da5a/future-plugin-r1';
const at = Date.UTC(2025, 0, 1);
const rating = {star_pub:5, star_hm:4.6, s:1, v:[.1,.2,.3,.4]};
const plays = [0,1].map(i => ({id:'p' + i, at:at + i * 86400000, acc:95 + i,
  source:'stable', md5:'a'.repeat(32), rate:1, verifiedTotal:10, total:10, rating}));
const profile = fitProfile(plays.map(p => ({...p, acc:p.acc / 100})), undefined, {history:true});
const accounts = [{name:'甲', suffix:'', userId:42}];
const incoming = new File([JSON.stringify([{player:'乙', user_id:51, mode:3, md5:'b'.repeat(32),
  at, statistics:{perfect:10}}])], 'scores.json');

async function inspect(store) {
  return {player:await store.getPlayer(), accounts:await store.getAccounts(),
    ...await store.getSnapshot(), rating:await store.getRating(plays[0].md5)};
}

// Model separate IDBDatabase connections while using the regular transaction
// fixture for the tables. The old module must close its own handle on upgrade.
function versionedDatabase() {
  const {db, dump} = transactionFixture();
  const live = new Set(), changes = [], errors = [];
  let version = 0;
  return {dump, changes, errors, open(name, next) {
    const req = {};
    queueMicrotask(() => {
      if (next < version) {
        req.error = new DOMException('Lower database version', 'VersionError');
        errors.push(req.error.name);
        return req.onerror();
      }
      const connection = req.result = {
        createObjectStore:db.createObjectStore,
        transaction(...args) {
          if (!live.has(connection)) throw new DOMException('Closed', 'InvalidStateError');
          return db.transaction(...args);
        },
        close() { live.delete(connection); },
      };
      if (next > version) {
        const event = {oldVersion:version, newVersion:next};
        for (const peer of live) {
          changes.push(event);
          peer.onversionchange?.(event);
        }
        assert.equal(live.size, 0, 'every previous connection closed');
        req.onupgradeneeded(event);
        version = next;
      }
      live.add(connection);
      req.onsuccess();
    });
    return req;
  }};
}

for (const preview of [false, true]) test('B1 · d7755bb loses write access after v2 opens in ' +
    (preview ? 'preview' : 'official mode'), {timeout:10000}, async t => {
  const legacy = await import('v5-v1:/docs/js/v5/profile-store.js');
  const oldImporter = await import('v5-v1:/docs/tizhi/js/v5-import.js');
  const {saveCalibration} = await import('v5-v1:/docs/tizhi/js/v5-calibration.js');
  const indexedDB = versionedDatabase();
  const options = {name:t.name, modelVersion:'official', indexedDB};
  const open = async (api, extra) => {
    const store = await api({...options,...extra});
    t.after(() => store.close());
    return store;
  };
  const seed = await open(legacy.openProfileStore);
  await seed.saveSnapshot({player:'甲', accounts, plays, profile, expect:{owner:null, accounts:null}});
  await saveCalibration({store:seed, profile}, -.25);
  await seed.putRating(plays[0].md5, 1, rating);
  const old = await open(legacy.openProfileStore, {modelVersion:fallback});
  assert.equal(await old.getPlayer(), '甲');
  const before = indexedDB.dump(), expected = await inspect(seed);
  assert.equal(expected.profile.calibration.delta, -.25);
  const upgraded = await open(openProfileStore, {preview});
  assert.equal(upgraded.persistent, !preview);
  assert.deepEqual(indexedDB.changes, Array(2).fill({oldVersion:1, newVersion:2}));
  await assert.rejects(oldImporter.importHistory([dbFile(full.subarray(0,-1))], {
    store:old, choosePlayer:() => ({players:['乙'], mode:'replace'}),
  }), {name:'InvalidStateError'});
  await assert.rejects(old.clear(), {name:'InvalidStateError'});
  const reopened = await open(legacy.openProfileStore, {modelVersion:fallback});
  assert.deepEqual(indexedDB.errors, ['VersionError']);
  assert.equal(reopened.persistent, false);
  await reopened.clear();
  const restored = await open(openTab);
  assert.equal(await restored.getRevision(), 0);
  assert.deepEqual(await inspect(restored), expected);
  assert.deepEqual(indexedDB.dump(), before);
});

if (process.env.V5_PLAYWRIGHT_MODULE) test('B1 · Chrome fences live d7755bb tabs without rewriting any v1 key',
  {timeout:30000}, async t => {
    const {chromium} = createRequire(import.meta.url)(process.env.V5_PLAYWRIGHT_MODULE);
    const browser = await chromium.launch({channel:'chrome', headless:true, args:['--disable-gpu']});
    t.after(() => browser.close());
    const context = await browser.newContext();
    const legacy = execFileSync('git', ['show','d7755bb:docs/js/v5/profile-store.js']);
    await context.route('**/*', async route => {
      const {origin, pathname} = new URL(route.request().url());
      if (origin !== 'http://localhost') return route.abort();
      if (pathname === '/') return route.fulfill({contentType:'text/html', body:'<!doctype html>'});
      if (!/^\/[\w-]+\.js$/.test(pathname)) return route.abort();
      const body = pathname === '/legacy.js' ? legacy : await readFile(new URL('.' + pathname, ui));
      await route.fulfill({contentType:'text/javascript', body});
    });
    const old = await context.newPage(), current = await context.newPage();
    await Promise.all([old.goto('http://localhost'), current.goto('http://localhost')]);
    const seeded = await old.evaluate(async ({plays, profile, accounts, fallback}) => {
      const {openProfileStore} = await import('/legacy.js');
      const seed = await openProfileStore({modelVersion:'official'});
      window.preview = await openProfileStore({modelVersion:fallback});
      await seed.saveSnapshot({player:'甲', accounts, plays, profile, expect:{owner:null, accounts:null}});
      await seed.putRating(plays[0].md5, 1, plays[0].rating);
      return preview.getPlayer();
    }, {plays, profile:{...profile, calibration:{delta:-.25}}, accounts, fallback});
    assert.equal(seeded, '甲');
    const dump = () => current.evaluate(async () => {
      const request = r => new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const db = await request(indexedDB.open('osu-star-v5-local'));
      try {
        const names = [...db.objectStoreNames], tx = db.transaction(names);
        const tables = await Promise.all(names.map(name => {
          const table = tx.objectStore(name);
          return Promise.all([name, request(table.getAllKeys()), request(table.getAll())]);
        }));
        return {version:db.version, tables};
      } finally { db.close(); }
    });
    const before = await dump();
    assert.equal(before.version, 1);
    assert.equal(await current.evaluate(async () => {
      const {openProfileStore} = await import('/profile-store.js');
      const store = await openProfileStore({modelVersion:'official'});
      return (await store.getProfile()).calibration.delta;
    }), -.25);
    const outcome = await old.evaluate(async () => {
      const closed = await preview.clear().then(() => 'unexpected', e => e.name);
      const reopen = await new Promise(resolve => {
        const r = indexedDB.open('osu-star-v5-local', 1);
        r.onerror = () => resolve(r.error.name);
        r.onsuccess = () => { r.result.close(); resolve('unexpected'); };
      });
      return [closed, reopen];
    });
    assert.deepEqual(outcome, ['InvalidStateError', 'VersionError']);
    assert.deepEqual(await dump(), {version:2, tables:before.tables});
  });

// Exercise setup's shared controls, real calibration loader and refresh handlers.
function shell(t, indexedDB) {
  const nodes = new Map(), listeners = new Map();
  const get = id => {
    if (!nodes.has(id)) {
      const node = {classList:{toggle() {}}, dataset:{}, setAttribute() {}, append() {}};
      node.parentElement = node;
      nodes.set(id, node);
    }
    return nodes.get(id);
  };
  const addEventListener = (event, fn) => listeners.set(event, fn);
  const globals = {
    indexedDB, window:{addEventListener}, matchMedia:() => ({addEventListener() {}}),
    document:{getElementById:get, querySelector:get, documentElement:get('root'), addEventListener,
      body:{insertAdjacentHTML() {}}, querySelectorAll:selector => selector.split(',').map(s => s.trim())
        .filter(s => s.startsWith('#') || s === '[data-history]').map(s => get(s.replace(/^#/, '')))},
    fetch:async () => new Response(model),
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
  }
  return {get, listeners, nodes};
}

for (const released of [false, true]) test('v2 blocked upgrade · ' +
    (released ? 'resumes when v1 closes promptly' : 'warns, returns memory storage and closes a late connection'),
    {timeout:5000}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const blocked = Promise.withResolvers();
  const {db} = transactionFixture();
  for (const name of ['players','plays','ratings','profiles']) db.createObjectStore(name);
  let closed = 0;
  db.close = () => { closed++; };
  const {get} = shell(t, {open(name, version) {
    assert.equal(version, 2);
    const request = {result:db};
    queueMicrotask(() => {
      request.onblocked();
      blocked.resolve(() => {
        request.onupgradeneeded({oldVersion:1, newVersion:2});
        request.onsuccess();
      });
    });
    return request;
  }});
  const opening = setup({pp:true, onState() {}});
  const release = await blocked.promise;
  t.mock.timers.tick(500);
  if (released) release();
  t.mock.timers.tick(5000);
  const {store} = await opening;
  t.after(() => store.close());
  assert.equal(store.persistent, released);
  assert.equal(closed, 0);
  if (released) {
    assert.equal(store.openWarning, undefined);
    await store.putRating('a', 1, rating);
    assert.deepEqual(await store.getRating('a'), rating);
  } else {
    assert.match(store.openWarning, /旧版标签页.*关闭旧标签页后刷新重试/);
    for (const id of ['storage','local-info','status'])
      assert.match(get(id).textContent, /旧版标签页.*暂用内存/);
    release();
    assert.equal(closed, 1);
  }
});

test('v2 queued open times out independently even without its own blocked event', {timeout:5000}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const requests = [];
  let closed = 0;
  const indexedDB = {open() {
    const request = {result:{close() { closed++; }}};
    requests.push(request);
    return request;
  }};
  const open = () => openTab({name:t.name, indexedDB});
  const first = open();
  requests[0].onblocked();
  t.mock.timers.tick(400);
  let finished = false;
  const queued = open().then(store => { finished = true; return store; });
  t.mock.timers.tick(2600);
  const a = await first;
  t.after(() => a.close());
  assert.equal(finished, false);
  t.mock.timers.tick(400);
  const b = await queued;
  t.after(() => b.close());
  for (const store of [a,b]) {
    assert.equal(store.persistent, false);
    assert.match(store.openWarning, /旧版标签页.*关闭旧标签页后刷新重试/);
  }
  for (const request of requests) request.onsuccess();
  assert.equal(closed, 2);
});

for (const persistent of [false, true]) {
  test('P0-02: fallback cannot change any saved build, including after reload (' +
      (persistent ? 'IndexedDB' : 'memory') + ')', {timeout:10000}, async t => {
    const indexedDB = persistent ? transactionFixture() : null;
    const {get, listeners, nodes} = shell(t, indexedDB);
    async function page(options = {}) {
      nodes.clear();
      let state;
      const view = await setup({...options, onState:s => { state = s; }});
      t.after(() => view.store.close());
      return {view, get state() { return state; }};
    }
    const main = await page(), official = main.view.store;
    const {modelVersion} = official;
    assert.notEqual(modelVersion, fallback);
    await official.saveSnapshot({player:'甲', accounts, plays, profile, expect:{owner:null, accounts:null}});
    await official.putRating(plays[0].md5, 1, rating);
    const earlier = await openProfileStore({indexedDB, modelVersion:'earlier'});
    t.after(() => earlier.close());
    await earlier.saveSnapshot({plays:[plays[0]], profile:{count:1, level:3}});
    await earlier.putRating(plays[0].md5, 1, {star_pub:3});
    const before = await inspect(official), old = await inspect(earlier);
    assert.deepEqual(before, {player:'甲', accounts, plays, profile, rating});
    const oldCount = await official.countPlays();
    assert.equal(oldCount, 3);
    const events = [], previews = [], previewEvents = [];
    official.subscribe(event => events.push(event));
    const online = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, {status:503});
    const tables = indexedDB?.dump();
    for (const options of [{}, {journal:true}, {pp:true}]) {
      const current = await page(options), {view} = current;
      assert.equal(view.preview, true);
      assert.equal(view.store.readOnly, true);
      view.store.subscribe(event => previewEvents.push(event));
      const controls = ['[data-history]', 'history-folder', 'clear', 'erase', 'choose-merge', 'choose-replace'];
      if (!options.journal && !options.pp) controls.push('manual', 'shortcut');
      for (const id of controls) assert.ok(get(id).disabled, id);
      assert.match(get('account').textContent, /只读/);
      get('status').textContent = '';
      await view.history([incoming]);
      assert.match(get('status').textContent, /只读/);
      get('status').textContent = '';
      listeners.get('drop')({preventDefault() {}, dataTransfer:{files:[incoming]}});
      assert.match(get('status').textContent, /只读/);
      listeners.get('pageshow')({persisted:true});
      await view.refresh();
      assert.equal(current.state.player, null);
      assert.deepEqual(current.state.plays, []);
      previews.push({current, state:current.state});
    }
    const open = persistent ? openTab : openProfileStore;
    for (const options of [{modelVersion:fallback}, {modelVersion, preview:true}, {modelVersion, fallback:true}]) {
      const store = await open({...options, indexedDB});
      t.after(() => store.close());
      assert.equal(store.readOnly, true);
      assert.equal(await store.countPlays(), 0);
      assert.deepEqual(await inspect(store), {player:null, accounts:null, profile:null, plays:[], rating:null});
      for (const mode of ['merge', 'replace']) {
        await assert.rejects(importHistory([incoming], {store,
          choosePlayer:() => ({players:['乙'], mode})}), /只读/);
        await assert.rejects(store.saveSnapshot({player:'乙', accounts:[{name:'乙'}], plays, profile,
          expect:{owner:'甲', accounts}, replace:mode === 'replace', integrity:'complete', stopOffset:null,
          oldCount, completeCount:2, fitCount:2, pendingCount:0,
          fitPlaysDigest:store.playsSummary(plays).playsDigest}), /只读/);
      }
      await assert.rejects(async () => refreshHistory({store}), /只读/);
      await assert.rejects(addManualPlays([plays[0]], {store}), /只读/);
      await assert.rejects(store.setPlayer('乙'), /只读/);
      await assert.rejects(store.putPlays(plays), /只读/);
      await assert.rejects(store.putRating(plays[0].md5, 1, rating), /只读/);
      await assert.rejects(store.saveProfile(null), /只读/);
      await assert.rejects(store.saveProfile(profile, {expected:null}), /只读/);
      await assert.rejects(store.refitIfNeeded(() => true, assert.fail), /只读/);
      await assert.rejects(store.clear(), /只读/);
    }
    assert.deepEqual(events, []);
    if (persistent) {
      assert.deepEqual(indexedDB.dump(), tables);
      // A real BroadcastChannel between module graphs. Re-save one identical
      // row so we can still compare every original key and value afterwards.
      const peer = await openTab({indexedDB, modelVersion});
      t.after(() => peer.close());
      const delivered = new Promise(resolve => official.subscribe(resolve));
      await peer.putPlays([plays[1]]);
      const players = tables.get('players'), key = JSON.stringify('revision');
      players.set(key, players.get(key) + 1);
      await delivered;
      await main.view.refresh();
      assert.deepEqual(previewEvents, []);
      for (const {current, state} of previews) assert.equal(current.state, state);
    }
    globalThis.fetch = online;
    const restored = await page();
    assert.equal(restored.state.player, '甲');
    assert.deepEqual(restored.state.plays, plays);
    assert.deepEqual(restored.state.profile, profile);
    assert.deepEqual(await inspect(restored.view.store), before);
    assert.deepEqual(await inspect(earlier), old);
    assert.deepEqual(indexedDB?.dump(), tables);
    assert.deepEqual(events, persistent ? [{type:'save', modelVersion}] : []);
  });
}
