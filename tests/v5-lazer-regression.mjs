import assert from 'node:assert/strict';
import test from 'node:test';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {DEFAULT_PARAMS as params} from '../docs/js/v5/personal-predictor.js';
import {importHistory, refreshHistory, rejudgeScanned} from '../docs/tizhi/js/v5-import.js';
import {realmPlay} from '../docs/tizhi/js/v5-lazer.js';
import {scoreV2} from '../docs/tizhi/js/v5-dan5-engine.js';
import {scoreRealm} from './realm-fixture.mjs';

const md5 = '2af9474cdc00229d9cbc30b7a5d9dd57';
const at = Date.UTC(2025, 0, 1);
const rating = {star_pub:5, star_hm:4.9, s:1, v:[.1,.2,.3,.4], n_obj:422, n_ln:32, source:'catalog'};
async function context(t) {
  const store = await openProfileStore({name:t.name, indexedDB:null});
  t.after(() => store.close());
  return {params, store, client:{lookupMany:async rows => rows.map(() => rating)}};
}

test('all explicitly native CL exports require LN tails and retain native accuracy only on full plays', async t => {
  const ctx = await context(t);
  const markers = [{is_legacy:false}, {isLegacyScore:false},
    {scoreInfo:{is_legacy:false}}, {scoreInfo:{isLegacyScore:false}}];
  const rows = markers.flatMap((marker,i) => [422,454].map(perfect => ({
    player:'Name', mode:3, md5, at:at + i*1000 + perfect,
    mods:['CL'], statistics:{perfect}, ...marker,
  })));
  const {plays} = await importHistory([new File([JSON.stringify(rows)], 'scores.json')], ctx);
  assert.equal(plays.length, markers.length);
  for (const p of plays) assert.deepEqual([p.total,p.verifiedTotal,p.ratioClient,p.ratioApp], [454,454,'lazer',1]);
});

test('an older Realm score with a legacy online ID uses one judgement per hold and no native ratio', () => {
  const row = {playerName:'Name', dateUtcMs:at, keys:4, beatmapMd5:md5, rate:1, mods:[],
    isLegacyScore:null, legacyOnlineId:12345, passed:true, accuracyV1:1,
    stats:{perfect:422, great:0, good:0, ok:0, meh:0, miss:0}, replayFileHash:'a'.repeat(64)};
  const legacy = realmPlay(row);
  assert.deepEqual([legacy.total,legacy.splitJudgements,legacy.accV2], [422,false,1]);
  assert.equal(legacy.ratioClient, undefined);
  assert.equal(legacy.replayFileHash, undefined);
  assert.equal(realmPlay({...row, legacyOnlineId:null}).ratioClient, 'lazer');
});

test('nested score metadata cannot turn an outer speed mod into NM or merge separate rates', async t => {
  const ctx = await context(t);
  const ht = rate => ({acronym:'HT', settings:{speed_change:rate}});
  const rows = [
    {mods:['HT']}, {mods:['DT']}, {mods:[ht(.85)], scoreInfo:{mods:['MR']}},
    {mods:[ht(1)]}, {mods:['HT'], scoreInfo:{mods:[ht(.9)]}},
    {mods:64, scoreInfo:{mods:['HT']}}, {mods:[ht(.7)], scoreInfo:{mods:[ht(.8)]}},
  ].map(p => ({player:'Name', mode:3, md5, at, statistics:{perfect:454}, scoreInfo:{mods:[]}, ...p}));
  const {plays} = await importHistory([new File([JSON.stringify(rows)], 'scores.json')], ctx);
  assert.deepEqual(plays.map(p => p.rate).sort((a,b) => a-b), [.75,.85,.9,1,1.5]);
  assert.equal(plays.find(p => p.rate === .85).mirror, true);
  assert.equal(plays.find(p => p.rate === 1).speed_mod, true);
});

test('a V1-only replay worker cannot carry original V2 into a rejudged play during rescan', async t => {
  const ctx = await context(t);
  const {plays:[p]} = await importHistory([scoreRealm([{}])], ctx);
  assert.equal(p.accV2, 1);
  p.replayFileHash = 'a'.repeat(64);
  await ctx.store.putPlays([p]);
  const chart = {md5, n_obj:422, n_ln:32, replays:new Map([[p.replayFileHash,new File([], 'replay')]])};
  const rejudged = new Map();
  ctx.client.rejudgeLazer = async () => [{total:422, acc:91}];
  await rejudgeScanned(chart, [p], ctx, rejudged);
  assert.equal(rejudged.get(p.id).accV2, undefined);
  await refreshHistory({...ctx,rejudged});
  const [saved] = await ctx.store.listPlays();
  assert.deepEqual([saved.sourceKind, saved.total, saved.acc, saved.accV2], ['lazer-rejudge',422,91,undefined]);
  assert.deepEqual([saved.ratioClient,saved.ratioV1,saved.ratioApp], ['lazer',1,1]);
  assert.deepEqual(scoreV2(saved), {accV2:.91, usedV1Fallback:true});
});

test('reimporting original Realm counts can backfill PP ratios but cannot substitute the old replay V2', async t => {
  const ctx = await context(t);
  const file = scoreRealm([{stats:'{"perfect":400,"great":54}'}]);
  const {plays:[p]} = await importHistory([file],ctx);
  const {ratioClient,ratioApp,ratioV1,accV2,sourceKind,...legacy} = p;
  for (const marker of [{sourceKind:'lazer-rejudge'}, {}]) {
    await ctx.store.putPlays([{...legacy, ...marker, splitJudgements:false,
      verifiedTotal:422, total:422, acc:94}]);
    await importHistory([file],ctx);
    const [saved] = await ctx.store.listPlays();
    assert.deepEqual([saved.ratioClient,saved.ratioV1,saved.ratioApp], [ratioClient,ratioV1,ratioApp]);
    assert.deepEqual([saved.total,saved.acc,saved.accV2], [422,94,undefined]);
    assert.deepEqual(scoreV2(saved), {accV2:.94, usedV1Fallback:true});
    assert.equal(scoreV2({...saved,accV2:.93}).accV2,.93);
  }
});
