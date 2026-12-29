import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {fitProfile, normalizeParams} from '../docs/js/v5/personal-predictor.js';
import {setup} from '../docs/js/v5/ui.js';
import {offsetProfile, restoreProfile} from '../docs/tizhi/js/v5-calibration.js';
import {refreshHistory, upgradeProfile} from '../docs/tizhi/js/v5-import.js';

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
  assert.equal(profile.solverVersion, 'ou730-n30-13');
  assert.deepEqual(restoreProfile(profile), reference);
  assert.deepEqual(profile.calibration, {...legacy.calibration, baseLevel:reference.level});
  assert.equal(profile.level, reference.level + legacy.calibration.delta / params.pub_scale_a);
}

test('setup and concurrent refreshes migrate once, retaining calibration, pending plays and local stars', async t => {
  // Only the shell is stubbed. Exercise setup(), its initial refresh, the
  // shared store notifications and the real pinned parameter loader.
  const stub = {classList:{toggle() {}}, setAttribute() {}, append() {}};
  stub.parentElement = stub;
  const globals = {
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

test('explicit history refresh also upgrades an unchanged calibrated snapshot', async t => {
  const store = await openProfileStore({name:t.name, indexedDB:null, modelVersion});
  t.after(() => store.close());
  await store.saveSnapshot({plays, profile:{...legacy, solverVersion:'static'}});
  checkUpgrade((await refreshHistory({store, params})).profile);
  checkUpgrade(await store.getProfile());
  assert.deepEqual(await store.listPlays(), plays);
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
  for (const [i, profile] of [{...old, count:29}, reference, old].entries()) {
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
