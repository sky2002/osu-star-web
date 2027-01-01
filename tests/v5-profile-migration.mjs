import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
// Exercise the same memory store and change bus as the current UI.
import {openProfileStore, playsSummary} from '../docs/js/v5/profile-store.js?v=20270101b';
import {fitProfile, needsSolverUpgrade, normalizeParams, SOLVER_VERSION} from '../docs/js/v5/personal-predictor.js';
import {setup} from '../docs/js/v5/ui.js';
import {offsetProfile, restoreProfile, saveCalibration} from '../docs/tizhi/js/v5-calibration.js';
import {addManualPlays, refreshHistory, upgradeProfile} from '../docs/tizhi/js/v5-import.js';
import {oldCalibration, oldImport, oldPredictor, oldStore, profileRow, setLocks, transactionFixture}
  from './fixtures/v5-profile-store.mjs';

const {setup: oldSetup} = await import('v5-old:/docs/js/v5/ui.js');

const model = await readFile(new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url));
const params = normalizeParams(JSON.parse(model));
const modelVersion = 's17-da70da5a/' + createHash('sha256').update(model).digest('hex');
const plays = Array.from({length:30}, (_, i) => ({
  id:'p' + i, at:Date.UTC(2023, i, 10), md5:'map' + i, rate:1, acc:92 + i % 6,
  source:'stable', total:500, verifiedTotal:500, ratingSource:'unranked',
  rating:{star_pub:5 + (i % 3) / 2, s:.9, v:[i % 2 - .5, .21, .34, -.13]},
}));
const reference = fitProfile(plays.map(p => ({...p, acc:p.acc / 100})), params, {history:true});
const {solverVersion, ...old} = reference;
const legacy = offsetProfile({...old, level:2, u:[0,0,0,0]}, -.42, params);
legacy.calibration.calibratedAt = Date.UTC(2026, 1, 1);

function checkUpgrade(profile) {
  assert.equal(profile.solverVersion, 'ou730-n30-13-l2');
  assert.deepEqual(restoreProfile(profile), reference);
  assert.deepEqual(profile.calibration, {...legacy.calibration, baseLevel:reference.level});
  assert.equal(profile.level, reference.level + legacy.calibration.delta / params.pub_scale_a);
}

function stubShell(t, indexedDB) {
  // Only the shell is stubbed. Exercise setup(), its initial refresh, the
  // shared store notifications and the real pinned parameter loader.
  const stub = {classList:{toggle() {}}, setAttribute() {}, append() {}};
  stub.parentElement = stub;
  const globals = {
    indexedDB,
    document:{getElementById:() => stub, querySelector:() => stub, querySelectorAll:() => [],
      documentElement:{dataset:{}}, body:{insertAdjacentHTML() {}}, addEventListener() {}},
    window:{addEventListener() {}}, matchMedia:() => ({addEventListener() {}}),
    fetch:async url => {
      assert.match(url, /frozen_v5_plugin_params\.json$/);
      return new Response(model);
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  }
}

test('setup and concurrent refreshes migrate once, retaining calibration, pending plays and local stars', async t => {
  stubShell(t);
  const store = await openProfileStore({indexedDB:null, modelVersion});
  t.after(() => store.close());
  const rows = [...plays, {id:'pending', source:'stable', md5:'unknown', rate:1, rating:null}];
  const cached = {...plays[0].rating, source:'unranked', screened:true};
  await store.putRating(plays[0].md5, 1, cached);
  await store.saveSnapshot({player:'Owner', plays:rows, profile:legacy});
  let saves = 0;
  store.subscribe(() => saves++);
  const views = await Promise.all([{}, {journal:true}, {pp:true}].map(async options => {
    let latest;
    const view = await setup({...options, onState:state => { latest = state; }});
    t.after(() => view.store.close());
    checkUpgrade(latest.profile);
    assert.equal(latest.pending, 1);
    return view;
  }));
  await Promise.all(views.flatMap(view => [view.refresh(), view.refresh()]));
  assert.equal(saves, 1);
  checkUpgrade(await store.getProfile());
  assert.equal(await store.getPlayer(), 'Owner');
  assert.deepEqual(await store.listPlays(), rows);
  assert.deepEqual(await store.getRating(plays[0].md5, 1), cached);
  assert.doesNotMatch(await store.exportProfile(), /solverVersion|calibration/);

  // Older previews might also need object-count validation. Leave such a
  // row pending when the cached count is unavailable and keep the offset.
  const {verifiedTotal, ...preview} = {...plays[1], id:'preview', md5:'uncounted'};
  await store.saveSnapshot({plays:[preview], profile:{...legacy, count:31}});
  await views[0].refresh();
  checkUpgrade(await store.getProfile());
  assert.deepEqual(await store.listPlays(), [...rows, {...preview, rating:null}]);
  assert.deepEqual(await store.getRating(plays[0].md5, 1), cached);
});

for (const locks of [true, false]) for (const count of [30, 3, 2]) {
  test(`3d888d7 appends ${count}→${count + 1} after L2 tab calibration, Web Locks ${locks ? 'on' : 'off'}`,
    {timeout:10000}, async t => {
      setLocks(t, locks);
      const indexedDB = transactionFixture({count:true});
      const {db, profileWrites} = indexedDB;
      const profileKey = [modelVersion, SOLVER_VERSION];
      stubShell(t, indexedDB);
      const previous = await oldSetup({onState() {}});
      t.after(() => previous.store.close());
      const rows = Array.from({length:count + 1}, (_, i) => ({
        ...plays[i % plays.length], at:Date.UTC(2023, 0, 1 + i * 5), acc:i ? 99.4 : 96,
        rating:{...plays[0].rating, star_pub:i ? 6 + i % 2 / 4 : 2},
      }));
      for (let i = 0; i < count; i += 5) {
        await oldImport.addManualPlays(rows.slice(i, Math.min(i + 5, count)), previous);
      }
      const original = await previous.store.getProfile();
      assert.equal(original.solverVersion, oldPredictor.SOLVER_VERSION);
      assert.equal(original.count, count);

      // Leave both real UIs subscribed. The new tab must update from the
      // broadcast alone, before any explicit refresh or rematch.
      let latest;
      const appended = Promise.withResolvers();
      const view = await setup({onState(state) {
        latest = state;
        if (state.total === count + 1) appended.resolve(state);
      }});
      const {store} = view;
      t.after(() => store.close());
      assert.equal(store.solverIsolation, SOLVER_VERSION);
      assert.throws(() => { store.solverIsolation = undefined; }, TypeError);
      assert.equal(latest.profile.solverVersion, count < 3 ? original.solverVersion : SOLVER_VERSION);
      const shifted = await saveCalibration({store, params, profile:latest.profile}, -.42);
      await view.refresh();
      assert.deepEqual(latest.profile, shifted);
      assert.deepEqual(await previous.store.getProfile(), original);
      assert.deepEqual(await profileRow(db, profileKey), {
        __v5ProfileSlot:1, profile:shifted, legacy:JSON.stringify(original),
        plays:playsSummary(await store.listPlays()).playsDigest,
      });
      profileWrites.length = 0;
      const added = await oldImport.addManualPlays([rows[count]], previous);
      assert.equal(added.profile.count, count + 1);
      assert.equal(added.profile.solverVersion, oldPredictor.SOLVER_VERSION);
      const expected = fitProfile(added.plays, params, {history:true});
      assert.notEqual(expected.level, added.profile.level);
      const state = await appended.promise;
      assert.equal(state.matched, count + 1);
      assert.equal(state.pending, 0);
      assert.deepEqual(state.profile, expected);
      assert.equal(state.profile.calibration, undefined);
      assert.deepEqual(await profileRow(db, profileKey), {
        __v5ProfileSlot:1, profile:expected, legacy:JSON.stringify(added.profile),
        plays:playsSummary(added.plays).playsDigest,
      });

      // Repeated notifications and rematches from either release must
      // leave each solver's record alone, including after closing the tab.
      await Promise.all([previous.refresh(), view.refresh()]);
      assert.deepEqual((await oldImport.refreshHistory({store:previous.store, params})).profile, added.profile);
      assert.deepEqual((await refreshHistory({store, params})).profile, expected);
      store.close();
      const reopened = await setup({onState:state => { latest = state; }});
      t.after(() => reopened.store.close());
      assert.deepEqual(latest.profile, expected);
      assert.deepEqual(await reopened.store.getProfile(), expected);
      const exported = JSON.parse(await reopened.store.exportProfile());
      assert.equal(exported.version, 1);
      assert.equal(exported.player.n, count + 1);
      assert.equal(exported.player.theta, expected.level);
      assert.deepEqual(await previous.store.getProfile(), added.profile);
      assert.deepEqual(profileWrites, [modelVersion, profileKey]);
    });
}

for (const locks of [true, false]) {
  test(`3d888d7 two-play calibration cannot overwrite a new third play, Web Locks ${locks ? 'on' : 'off'}`,
    {timeout:10000}, async t => {
      setLocks(t, locks);
      const indexedDB = transactionFixture();
      stubShell(t, indexedDB);
      const previous = await oldSetup({onState() {}});
      t.after(() => previous.store.close());
      const {profile} = await oldImport.addManualPlays(plays.slice(0, 2), previous);
      const updated = Promise.withResolvers();
      let waiting = false;
      const view = await setup({onState:state => { if (waiting) updated.resolve(state); }});
      const {store} = view;
      t.after(() => store.close());
      const {profile:expected} = await addManualPlays([plays[2]], view);
      assert.equal(expected.count, 3);
      assert.equal(expected.solverVersion, SOLVER_VERSION);
      await view.refresh();
      indexedDB.profileWrites.length = 0;
      waiting = true;
      const stale = await oldCalibration.saveCalibration({store:previous.store, params, profile}, -.42);
      assert.equal(stale.count, 2);
      assert.deepEqual(await previous.store.getProfile(), stale);
      assert.deepEqual((await updated.promise).profile, expected);
      assert.deepEqual(await store.getProfile(), expected);
      assert.deepEqual((await refreshHistory({store, params})).profile, expected);
      store.close();
      const reopened = await setup({onState() {}});
      t.after(() => reopened.store.close());
      assert.deepEqual(await reopened.store.getProfile(), expected);
      const {player} = JSON.parse(await reopened.store.exportProfile());
      assert.equal(player.n, 3);
      assert.equal(player.theta, expected.level);
      assert.deepEqual(indexedDB.profileWrites, [modelVersion]);
    });
}

for (const count of [30, 2, 1]) {
  test(`delayed 3d888d7 calibration of ${count} plays after clear and one fresh play`,
    {timeout:5000}, async t => {
      setLocks(t, false);
      const options = {name:t.name, indexedDB:transactionFixture(), modelVersion};
      const previous = await oldStore.openProfileStore(options);
      const store = await openProfileStore(options);
      t.after(() => { previous.close(); store.close(); });
      const rows = plays.slice(0, count).map(p => ({...p, source:'manual'}));
      const profile = oldPredictor.fitProfile(rows, params, {history:true});
      await previous.saveSnapshot({player:'Owner', plays:rows, profile});
      await upgradeProfile({store, params});
      let fresh;
      const delayed = {...previous, async saveProfile(next) {
        await store.clear();
        // Even the same count and UTC day must not revive the erased calibration.
        const row = {...plays[0], md5:'fresh', acc:99};
        fresh = await addManualPlays([row], {store, params});
        assert.equal((await profileRow(options.indexedDB.db, [modelVersion, SOLVER_VERSION])).legacy, null);
        await previous.saveProfile(next);
      }};
      const ghost = await oldCalibration.saveCalibration({store:delayed, params, profile}, -.42);
      assert.equal(ghost.calibration.delta, -.42);
      assert.deepEqual(await previous.getProfile(), ghost);
      assert.equal(await store.getPlayer(), null);
      assert.deepEqual(await store.listPlays(), fresh.plays);
      assert.deepEqual(await store.getProfile(), fresh.profile);
      assert.equal((await refreshHistory({store, params})).profile.calibration, undefined);
      const {player} = JSON.parse(await store.exportProfile());
      assert.equal(player.n, 1);
      assert.equal(player.theta, fresh.profile.level);
    });
}

test('a calibration-only change in 3d888d7 supersedes the L2 slot at both sides of the threshold', async t => {
  for (const count of [2, 3]) {
    const options = {name:t.name + count, indexedDB:transactionFixture(), modelVersion};
    const previous = await oldStore.openProfileStore(options);
    const store = await openProfileStore(options);
    t.after(() => { previous.close(); store.close(); });
    const {profile} = await oldImport.addManualPlays(plays.slice(0, count), {store:previous, params});
    await upgradeProfile({store, params});
    await saveCalibration({store, params, profile:await store.getProfile()}, -.42);
    const updated = await oldCalibration.saveCalibration({store:previous, params, profile}, .25);
    assert.deepEqual(await store.getProfile(), updated);
    const {profileWrites} = options.indexedDB;
    profileWrites.length = 0;
    const refreshed = (await refreshHistory({store, params})).profile;
    assert.equal(refreshed.calibration.delta, .25);
    assert.equal(refreshed.solverVersion, count < 3 ? updated.solverVersion : SOLVER_VERSION);
    assert.deepEqual(await store.getProfile(), refreshed);
    assert.deepEqual(await previous.getProfile(), updated);
    assert.deepEqual(profileWrites, count < 3 ? [] : [[modelVersion, SOLVER_VERSION]]);
  }
});

test('3d888d7 history dates distinguish different plays even in one fortnight', async t => {
  const options = {name:t.name, indexedDB:transactionFixture(), modelVersion};
  const previous = await oldStore.openProfileStore(options);
  const store = await openProfileStore(options);
  t.after(() => { previous.close(); store.close(); });
  const start = Math.floor(plays[0].at / (14 * 86400000)) * 14;
  const rows = [1, 2, 2].map((d, i) => ({...plays[i], at:(start + d) * 86400000}));
  const {profile} = await oldImport.addManualPlays(rows, {store:previous, params});
  assert.deepEqual(profile.history.map(h => h.day), [(start * 3 + 5) / 3]);
  await upgradeProfile({store, params});
  const shifted = await oldCalibration.saveCalibration({store:previous, params, profile}, .25);
  assert.deepEqual(await store.getProfile(), shifted);
  await upgradeProfile({store, params});
  const latest = await store.getProfile();
  assert.equal(latest.calibration.delta, .25);
  const otherDays = rows.map(p => ({...p, at:p.at + 86400000}));
  await previous.saveProfile(oldPredictor.fitProfile(otherDays, params, {history:true}));
  assert.deepEqual(await store.getProfile(), latest);
});

test('only isolated callers upgrade a 3d888d7 profile at the three-play threshold', () => {
  for (const count of [2, 3, 30]) {
    const profile = oldPredictor.fitProfile(plays.slice(0, count), params);
    assert.equal(needsSolverUpgrade(profile), false);
    assert.equal(needsSolverUpgrade(profile, {isolated:true}), count >= 3);
    const current = {...profile, solverVersion:SOLVER_VERSION};
    assert.equal(needsSolverUpgrade(current), false);
    assert.equal(needsSolverUpgrade(current, {isolated:true}), false);
  }
});

for (const locks of [true, false]) {
  test(`predictor-only update and 3d888d7 coexist with zero writes, Web Locks ${locks ? 'on' : 'off'}`,
    {timeout:10000}, async t => {
      setLocks(t, locks);
      const indexedDB = transactionFixture();
      stubShell(t, indexedDB);
      const previous = await oldSetup({onState() {}});
      t.after(() => previous.store.close());
      const profile = oldPredictor.fitProfile(plays, params, {history:true});
      await previous.store.saveSnapshot({plays:plays.map(p => ({...p, source:'manual'})), profile});
      await previous.refresh();
      indexedDB.profileWrites.length = indexedDB.transactions.length = 0;

      // Give this cached graph a separate store and bus. Keep all old sources,
      // including dynamic imports, except the current predictor.
      const query = '?predictor-only-' + locks;
      const redirected = new Set();
      const hook = registerHooks({
        resolve(specifier, context, nextResolve) {
          const result = nextResolve(specifier, context);
          if (!context.parentURL?.endsWith(query) || !result.url.startsWith('v5-old:/')) return result;
          if (result.url.endsWith('/personal-predictor.js')) {
            redirected.add(new URL(context.parentURL).pathname);
            return {...result, url:new URL('../docs/js/v5/personal-predictor.js', import.meta.url).href};
          }
          return {...result, url:result.url + query};
        },
      });
      t.after(() => hook.deregister());
      const mixed = await import('v5-old:/docs/js/v5/ui.js' + query);
      const importer = await import('v5-old:/docs/tizhi/js/v5-import.js' + query);
      assert.ok(redirected.has('/docs/js/v5/ui.js') && redirected.has('/docs/tizhi/js/v5-import.js'));
      const states = [], notified = Promise.withResolvers();
      const view = await mixed.setup({onState:({profile}) => {
        states.push(profile);
        if (states.length === 2) notified.resolve();
      }});
      t.after(() => view.store.close());
      assert.equal(view.store.solverIsolation, undefined);
      assert.deepEqual(states, [profile]);
      await previous.store.saveSnapshot({}); // Real broadcast without writing any store.
      await notified.promise;
      await Promise.all([previous.refresh(), view.refresh()]);
      assert.deepEqual(states, [profile, profile, profile]);
      assert.deepEqual((await importer.refreshHistory({store:view.store, params})).profile, profile);
      assert.deepEqual(await previous.store.getProfile(), profile);
      assert.deepEqual(indexedDB.profileWrites, []);
      assert.ok(indexedDB.transactions.every(tx => tx.mode === 'readonly'));
    });
}

for (const locks of [true, false]) {
  test(`a cached 3d888d7 importer upgrades once in the isolated UI, Web Locks ${locks ? 'on' : 'off'}`,
    {timeout:10000}, async t => {
      setLocks(t, locks);
      const indexedDB = transactionFixture();
      const {db, profileWrites, transactions} = indexedDB;
      stubShell(t, indexedDB);
      const previous = await oldStore.openProfileStore({indexedDB, modelVersion});
      t.after(() => previous.close());
      const original = await oldImport.addManualPlays(plays.slice(0, 3), {store:previous, params});
      const expected = fitProfile(original.plays, params, {history:true});
      assert.notEqual(original.profile.solverVersion, expected.solverVersion);
      profileWrites.length = transactions.length = 0;
      // A microtask-only refresh loop can starve the test timeout. Abort by
      // the eighth attempt (three state reads and a refit check each time).
      const transaction = db.transaction;
      db.transaction = (...args) => {
        assert.ok(transactions.length < 31, 'unbounded importer refresh');
        return transaction(...args);
      };
      const ui = new URL('../docs/js/v5/ui.js?old-importer-' + locks, import.meta.url);
      const current = new URL('../docs/tizhi/js/v5-import.js', import.meta.url);
      const cached = 'v5-old:/docs/tizhi/js/v5-import.js?alone-' + locks;
      let predictorRequested = false;
      const hook = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (context.parentURL === ui.href && specifier.split('?')[0].endsWith('/v5-import.js'))
            return {url:cached, shortCircuit:true};
          // Only the importer is cached. Resolve all its dependencies locally.
          if (context.parentURL === cached) {
            if (specifier.endsWith('/personal-predictor.js')) predictorRequested = true;
            return nextResolve(specifier, {...context, parentURL:current.href});
          }
          return nextResolve(specifier, context);
        },
      });
      t.after(() => hook.deregister());
      let latest;
      const mixed = await import(ui.href);
      const view = await mixed.setup({onState:state => { latest = state; }});
      t.after(() => view.store.close());
      assert.equal(predictorRequested, true);
      assert.equal(view.store.solverIsolation, SOLVER_VERSION);
      assert.deepEqual(latest.profile, expected);
      assert.deepEqual(profileWrites, [[modelVersion, SOLVER_VERSION]]);
      const committed = transactions.length;
      await view.refresh();
      await view.refresh();
      assert.deepEqual(latest.profile, expected);
      assert.deepEqual(await previous.getProfile(), original.profile);
      assert.ok(transactions.slice(committed).every(tx => tx.mode === 'readonly'));
    });
}

test('mixed cache with the 3d888d7 store disables automatic upgrades and unchanged rematches', async t => {
  const indexedDB = transactionFixture();
  stubShell(t, indexedDB);
  const previous = await oldStore.openProfileStore({indexedDB, modelVersion});
  t.after(() => previous.close());
  const profile = oldPredictor.fitProfile(plays, params, {history:true});
  await previous.saveSnapshot({plays:plays.map(p => ({...p, source:'manual'})), profile});
  indexedDB.transactions.length = 0;

  // Load today's UI against the actual cached store, with today's importer.
  const ui = new URL('../docs/js/v5/ui.js?mixed-cache', import.meta.url);
  let importerRequested = false;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === ui.href && specifier.split('?')[0] === './profile-store.js') {
        return {url:'v5-old:/docs/js/v5/profile-store.js', shortCircuit:true};
      }
      if (context.parentURL === ui.href && specifier.split('?')[0].endsWith('/v5-import.js')) importerRequested = true;
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const mixed = await import(ui.href);
  let latest;
  const view = await mixed.setup({onState:state => { latest = state; }});
  t.after(() => view.store.close());
  assert.equal(view.store.solverIsolation, undefined);
  assert.equal(importerRequested, false);
  assert.deepEqual(latest.profile, profile);
  assert.equal(await upgradeProfile(view), false);
  assert.deepEqual((await refreshHistory({store:view.store, params})).profile, profile);
  assert.deepEqual(await previous.getProfile(), profile);
  assert.ok(indexedDB.transactions.every(tx => tx.mode === 'readonly'));
});

test('explicit history refresh also upgrades an unchanged calibrated snapshot', async t => {
  const store = await openProfileStore({name:t.name, indexedDB:null, modelVersion});
  t.after(() => store.close());
  await store.saveSnapshot({plays, profile:{...legacy, solverVersion:'static'}});
  checkUpgrade((await refreshHistory({store, params})).profile);
  checkUpgrade(await store.getProfile());
  assert.deepEqual(await store.listPlays(), plays);
});

test('three matched plays upgrade a previous OU release once and refit the L2 posterior', async t => {
  const store = await openProfileStore({name:t.name, indexedDB:null, modelVersion});
  t.after(() => store.close());
  const rows = [2, 6, 6.25].map((star_pub, i) => ({
    ...plays[i], at:Date.UTC(2023, 0, 10 + i), acc:i ? 99.4 : 96,
    rating:{...plays[i].rating, star_pub},
  }));
  const input = rows.map(p => ({...p, acc:p.acc / 100}));
  const previous = fitProfile(input, params, {history:true, loss:'L0'});
  const expected = fitProfile(input, params, {history:true, loss:'L2'});
  assert.equal(previous.solverVersion, 'ou730-n30-13');
  assert.notEqual(expected.level, previous.level);
  assert.notDeepEqual(expected.cov6, previous.cov6);
  const calibrated = offsetProfile(previous, -.42, params);
  calibrated.calibration.calibratedAt = Date.UTC(2026, 1, 1);
  await store.saveSnapshot({plays:rows, profile:calibrated});
  let saves = 0;
  store.subscribe(() => saves++);
  await upgradeProfile({store, params});
  await upgradeProfile({store, params});
  assert.equal(saves, 1);
  const upgraded = await store.getProfile();
  assert.deepEqual(restoreProfile(upgraded), expected);
  assert.deepEqual(upgraded.calibration, {...calibrated.calibration, baseLevel:expected.level});
  assert.equal(upgraded.level, expected.level + calibrated.calibration.delta / params.pub_scale_a);
  assert.deepEqual(await store.listPlays(), rows);
  assert.doesNotMatch(await store.exportProfile(), /solverVersion|ou730-n30-13/);
});

test('a failed or outdated worker cannot replace a valid local profile with a stale fit', async t => {
  const store = await openProfileStore({name:t.name, indexedDB:null, modelVersion});
  t.after(() => store.close());
  const rows = Array.from({length:120}, (_, i) => ({...plays[i % plays.length], id:'row' + i}));
  const saved = {...old, count:rows.length, level:2};
  await store.saveSnapshot({plays:rows, profile:saved});
  const originalWorker = globalThis.Worker;
  t.after(() => {
    if (originalWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = originalWorker;
  });
  let attempts = 0;
  globalThis.Worker = class {
    terminate() {}
    postMessage({job}) {
      assert.equal(job, 'fit');
      if (++attempts === 1) this.onerror({message:'blocked'});
      else this.onmessage({data:{result:saved}});
    }
  };
  await assert.rejects(upgradeProfile({store, params}), /blocked/);
  assert.deepEqual(await store.getProfile(), saved);
  await upgradeProfile({store, params});
  assert.equal(attempts, 2);
  assert.deepEqual(await store.getProfile(), fitProfile(rows.map(p => ({...p, acc:p.acc / 100})), params, {history:true}));
  assert.deepEqual(await store.listPlays(), rows);
});

test('short, current or unmatched profiles cause no migration writes', async t => {
  for (const [i, profile] of [{...old, count:2}, reference, old].entries()) {
    const store = await openProfileStore({name:t.name + i, indexedDB:null, modelVersion});
    t.after(() => store.close());
    const rows = i < 2 ? plays : [{...plays[0], incomplete:true}, {...plays[1], rating:null}];
    await store.saveSnapshot({plays:rows, profile});
    let saves = 0;
    store.subscribe(() => saves++);
    await upgradeProfile({store, params});
    assert.equal(saves, 0);
    assert.deepEqual(await store.getProfile(), profile);
  }
});
