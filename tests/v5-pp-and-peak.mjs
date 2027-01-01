import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {scoreRealm} from './realm-fixture.mjs';
import {replayFrames} from './fixtures/v5-scores-db.mjs';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {
  AXES, createPriorScorer, evaluateM1, exportAnonymousProfile, fitProfile, historicalPeak,
  impactLabel, importAnonymousProfile, normalizeParams, predictAccuracy, profileAtPeak, publicLevel,
} from '../docs/js/v5/personal-predictor.js';
import {offsetProfile, recalibrate, restoreProfile} from '../docs/tizhi/js/v5-calibration.js';
import {addManualPlays, importHistory, refreshHistory} from '../docs/tizhi/js/v5-import.js';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {
  buildEarned, createPpLibrary, estimateTotalPp, netGain, neutralProfile, playedKeys, rankPp,
} from '../docs/pp/recommend.js';
import {estimatePersonalDeltaU} from '../docs/pp/ratio.js';
import {performanceSigma} from '../docs/pp/spread.js';
import {buildPpHistory} from '../docs/pp/history.js';
import {predictRetry} from '../docs/js/v5/retry-predictor.js';
import {invertM1} from '../docs/tizhi/js/v5-dan5-engine.js';
import {convertV1G2c, expectedGapG2c, lazerAccuracy, localLazerDeltaU} from '../docs/js/v5/rates.js';
import {
  gapCoeffsFor, gapSqrtRaw, hitCountForClient, lazerDisplayAccFromCounts, maniaCustomAccFromCounts,
  maniaPp, resetPpIndexCache, scoreV1AccFromCounts,
} from '../docs/js/pp-math.js?v=20270101b';
import {fitProfile as pluginFit} from '../tosu/predictor.js';
import {parseProfile} from '../tosu/profiles.js';

const asset = path => readFile(new URL('../docs/' + path, import.meta.url));
const params = normalizeParams(JSON.parse(await asset('js/v5/model/frozen_v5_plugin_params.json')));
// Keep the historical B1 vectors for PP math regression only.
const B1 = .3756876729703927;
const bridgeUrl = process.env.V5_REFERENCE_ROOT
  ? pathToFileURL(join(process.env.V5_REFERENCE_ROOT,'analysis/pp-ratio-pb-r1/bridge.mjs'))
  : new URL('../../osu-diff/analysis/pp-ratio-pb-r1/bridge.mjs', import.meta.url);
const bridge = existsSync(bridgeUrl)
  ? (await import(bridgeUrl)).parameters({gapSqrtRaw, gapCoeffsFor, maniaPp}, createPriorScorer) : null;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, a + ' vs ' + b);
const day = date => Date.parse(date + 'T00:00:00Z') / 86400000;
const plays = [['2025-05-31', 93], ['2025-08-01', 99], ['2025-11-20', 94]]
  .flatMap(([date, acc]) => Array.from({length:20}, () => ({day:day(date), star_pub:5, acc})));
const fit = fitProfile(plays, params, {history:true});

test('all occupied 14-day nodes use the s17 public scale, including a past peak and latest tie', () => {
  assert.equal(fit.history.length, 3);
  const max = Math.max(...fit.history.map(node => publicLevel(node.level, params)));
  assert.equal(fit.peakLevelPub, max);
  assert.equal(fit.peakIndex, 1);
  assert.equal(fit.peakDate, '2025-08-01');
  assert.ok(max > publicLevel(fit.level, params));
  assert.deepEqual(pluginFit(plays, undefined, {history:true}), fit);
  const last = fit.history[1];
  assert.deepEqual(historicalPeak([last, {day:NaN, level:100}, null, {...last, day:last.day + 40}], params),
    {peakIndex:3, peakDate:'2025-09-10', peakLevelPub:max});
  assert.equal(historicalPeak([]), null);
  assert.equal(historicalPeak([{day:1, level:Infinity}]), null);
  assert.equal(fitProfile([], params, {history:true}).peakLevelPub, undefined);
});

test('calibration preserves the true peak and v1 exports only the peak star and month', () => {
  const data = exportAnonymousProfile(fit);
  const {peakLevelPub, peakDate, peakIndex, ...oldCache} = fit;
  assert.deepEqual(exportAnonymousProfile(oldCache), data);
  for (const next of [offsetProfile(fit, -.75, params), recalibrate(fit, [{star_pub:3, acc:93}], params)]) {
    assert.ok(next.level < fit.level);
    assert.equal(next.peakLevelPub, peakLevelPub);
    assert.equal(next.peakDate, peakDate);
    assert.equal(next.peakIndex, peakIndex);
    assert.deepEqual(restoreProfile(next), fit);
    const json = JSON.stringify(exportAnonymousProfile(next));
    assert.doesNotMatch(json, /2025-08-01|peakDate|peakIndex|md5|history|"acc"|calibration/);
    assert.deepEqual(parseProfile(json), {...data, player:{...data.player, theta:next.level}});
    const clean = importAnonymousProfile(json);
    assert.equal(clean.peakMonth, '2025-08');
    assert.equal(clean.peakLevelPub, peakLevelPub);
  }
  const {peakStarPub, peakMonth, ...v1} = data;
  assert.deepEqual(parseProfile(JSON.stringify(v1)), v1);
  for (const patch of [{peakMonth:'2025-13'}, {peakStarPub:-1}, {peakMonth:'2025-08-01'}]) {
    assert.throws(() => importAnonymousProfile({...data, ...patch}));
  }
});

const base = {...neutralProfile(5, params), count:40, beta:.18};
const md5 = 'af'.repeat(16);
function map(i, rate = 1) {
  const v = AXES.map((_, j) => Number(i === j));
  return {
    bid:i + 1, mod:rate === .75 ? 'ht' : rate === 1 ? 'nm' : 'dt', rate, sr:5.3, nObj:800, nLn:350, od:8,
    playedKey:md5 + '@' + rate * 100, text:'artist chart ' + i, item:{title:'Test', creator:'Artist'},
    rating:{star_pub:5, star_hm:base.level, v, s:1.1, rate, md5},
  };
}
const maps = AXES.map((_, i) => map(i));

const counts = {cMax:300, c300:120, c200:18, c100:9, c50:5, cMiss:2};
const statistics = {perfect:300, great:120, good:18, ok:9, meh:5, miss:2};
function stableFile(name = 'scores.db', mods = 0) {
  const int = (n, width = 4) => {
    const bytes = Buffer.alloc(width);
    bytes.writeIntLE(n,0,width);
    return bytes;
  };
  const str = s => Buffer.concat([Buffer.from([11,s.length]),Buffer.from(s)]);
  const ticks = Buffer.alloc(8);
  ticks.writeBigInt64LE(621355968000000000n + BigInt(Date.UTC(2025,0,1)) * 10000n);
  const db = name === 'scores.db';
  const {c300,c100,c50,cMax,c200,cMiss} = counts;
  return new File([
    ...(db ? [int(20250101),int(1),str(md5),int(1)] : []),
    int(3,1), int(20240501), str(md5), str('Fixture'), str('bc'.repeat(16)),
    ...[c300,c100,c50,cMax,c200,cMiss].map(n => int(n,2)),
    int(123456), int(120,2), int(0,1), int(mods), int(0,1), ticks,
    ...(db ? [int(-1)] : [int(replayFrames.length), replayFrames]), Buffer.alloc(8),
  ],name);
}
function checkPair(p, client) {
  assert.equal(p.ratioClient, client);
  assert.equal(p.ratioV1, scoreV1AccFromCounts(counts));
  assert.equal(p.ratioApp, maniaCustomAccFromCounts(counts));
  near(p.ratioV1 - (p.ratioV1 - p.ratioApp) * 16 / 61, lazerDisplayAccFromCounts(counts));
  assert.doesNotMatch(JSON.stringify(p), /"counts"|"statistics"|"ngeki"|"cMax"|"n300"|"c300"/);
}

test('paired six-count accuracy survives stable .osr, collector ZIP and native JSON only for eligible scores', async () => {
  const replay = stableFile('fixture.osr');
  const bytes = Buffer.from(await replay.arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const manifest = {schema_version:1, objects:[{kind:'replay',sha256,size:bytes.length}]};
  const zip = new File([zipSync({'manifest.json':Buffer.from(JSON.stringify(manifest)),['objects/'+sha256]:bytes})], 'demo.zip');
  for (const file of [replay,zip]) checkPair((await readHistory([file])).scores[0], 'stable');
  const entries = [{}, {statistics:{perfect:6,great:4}}, {mods:['CL']}, {is_legacy:true},
    {scoreInfo:{is_legacy:true}}, {scoreInfo:{legacy_score_id:1}}, {mods:['SV2']}, {mods:1<<29},
    {mods:['V2'], scoreInfo:{mods:[]}}, {statistics:null, counts:{n300:1}},
    {statistics:{count300:6}}, {statistics:{great:6,perfect:false}},
    {statistics:{perfect:-1}}, {statistics:{perfect:.5}}, {statistics:{perfect:0}}]
    .map((row,i) => ({player:'Fixture',mode:3,md5,at:Date.UTC(2025,0,1)+i,statistics,...row}));
  const {scores} = await readHistory([new File([JSON.stringify(entries)],'scores.json'), stableFile('scores.db',1<<29)]);
  assert.equal(scores.length, 13);
  checkPair(scores[0], 'lazer');
  assert.equal(scores[1].ratioV1, 1);
  assert.equal(scores[1].ratioApp, .975);
  for (const row of scores.slice(2)) assert.doesNotMatch(JSON.stringify(row), /ratioV1|ratioApp|ratioClient/);
});

for (const client of ['stable','lazer']) {
  const native = client === 'lazer';
  const file = native ? scoreRealm([{stats:JSON.stringify(statistics)}]) : stableFile();
  test(file.name + ' reimport backfills paired accuracy without refitting or resetting calibration', async t => {
    const store = await openProfileStore({name:t.name, indexedDB:null, modelVersion:params.version});
    t.after(() => store.close());
    const ctx = {params,store,client:{lookupMany:async rows => rows.map(() => ({
      star_pub:5, s:1, v:[.3,.1,0,.2], n_obj:native ? 422 : 454, n_ln:native ? 32 : 0, source:'catalog',
    }))}};
    const imported = await importHistory([file], ctx);
    const [before] = imported.plays;
    checkPair(before, client);
    if (native) {
      const rejudged = new Map([[before.id,{before,acc:91.2,total:422}]]);
      const [after] = (await refreshHistory({...ctx,rejudged})).plays;
      assert.equal(after.sourceKind,'lazer-rejudge');
      assert.equal(after.acc,91.2);
      checkPair(after, client);
    }
    const [play] = await store.listPlays();
    const {ratioClient,ratioV1,ratioApp,...old} = play;
    const saved = await store.getProfile();
    const profileReads = t.mock.method(store, 'getProfile');
    for (const profile of [saved, offsetProfile(saved,.28,params)]) {
      await store.saveSnapshot({plays:[old],profile});
      const exported = await store.exportProfile();
      const result = await importHistory([file],ctx);
      // A deterministic refit could be value-equivalent. Require the exact saved object.
      assert.equal(result.profile, await profileReads.mock.calls.at(-1).result);
      assert.deepEqual(await store.getProfile(),profile);
      assert.deepEqual(await store.listPlays(),[play]);
      assert.equal(await store.exportProfile(),exported);
      assert.doesNotMatch(exported,/ratioV1|ratioApp|ratioClient/);
    }
    const manual = await addManualPlays([{md5,rating:{star_pub:5},acc:96}],ctx);
    assert.doesNotMatch(JSON.stringify(manual.plays.find(p => p.source === 'manual')), /ratioV1|ratioApp|ratioClient/);
  });
}

test('G2c and the historical B1 profile match the locked bridge for clipped charts and both clients', t => {
  // Frozen outputs from the sibling experiment also run on stand-alone checkouts.
  const vectors = [
    [1, -1.25, [.8,-.7,2.2,2.07], .89, .003, .8333853740523985, .8491647737484163, .8792891209831911],
    [.75, 7, [-2,1,-.7,.4], .99, -.007, .9832403511020469, .9803312979446288, .9874639470018698],
    [1.5, 16, [4,-3.1,.56,1.01], .94, .04, .8980695836403663, .8986577592683868, .9291561335785932],
  ];
  const groups = [[map(0), map(0,1.5)], [map(1,.75)], [map(2)], [map(3)]];
  const profile = Object.freeze({...base});
  let error = 0;
  const check = (a,b) => { error = Math.max(error, Math.abs(a - b)); };
  for (const [client, typical, upper] of [
    ['stable', 795.5493928445783, 905.3749352153211],
    ['lazer', 818.6162924860363, 930.4480271185909],
  ]) {
    for (const [rate,od,v,v1,du,stable,lazer,display] of vectors) {
      const chart = {rate, od, rating:{v}};
      const result = convertV1G2c(v1, chart, client, du);
      check(result.app, client === 'stable' ? stable : lazer);
      check(result.display, client === 'stable' ? v1 : display);
      for (const delta of [-.03,0,.003,.03]) {
        let previous = -1;
        for (let i = 0; i <= 1000; i++) {
          const a = i / 1000, got = convertV1G2c(a, chart, client, delta);
          assert.ok((a >= .8 ? previous < got.app : previous <= got.app) && got.app <= got.display && got.display <= a);
          assert.equal(got.display, client === 'lazer' ? a - (a - got.app) * 16 / 61 : a);
          previous = got.app;
          if (bridge) {
            const ref = bridge.convert(a, chart, client, delta);
            check(got.app, ref.app);
            check(got.display, ref.display);
          }
        }
      }
    }
    const opts = {client, deltaU:-.003};
    const normal = estimateTotalPp(groups.flat(), profile, params, opts);
    const high = estimateTotalPp(groups.flat(), {...profile, level:profile.level+B1}, params, opts);
    check(normal.total, typical);
    check(high.total, upper);
    assert.ok(high.total > normal.total && high.top1.pp > normal.top1.pp);
    assert.deepEqual(estimateTotalPp(groups.flat(), profile, params, opts), normal);
    if (bridge) {
      check(normal.total, bridge.total(groups, profile, params, client, opts.deltaU, false, 1000));
      check(high.total, bridge.total(groups, profile, params, client, opts.deltaU, true, 1000));
    }
  }
  t.diagnostic('G2c/B1 ' + (bridge ? 'bridge + vectors' : 'frozen vectors') + ' max absolute error = ' + error);
  assert.ok(error < 1e-12);
});

test('personal gap uses the matched client and rate, median, n/(n+10) shrinkage and symmetric clamp', () => {
  const nm = map(0), dt = map(2,1.5);
  const index = new Map([nm,dt].map(m => [m.playedKey,m]));
  const play = (m, du, client = 'stable', a = .96) => ({
    md5, rate:m.rate, ratioClient:client, ratioV1:a, ratioApp:a - expectedGapG2c(a,m,client) - du,
  });
  const one = play(nm,.006);
  const invalid = [{md5:'b'.repeat(32)}, {rate:.75}, {ratioV1:.799,ratioApp:.76}, {ratioV1:1.01},
    {ratioApp:1}, {ratioApp:-.1}, {ratioApp:NaN}, {ratioApp:null}, {ratioApp:undefined}]
    .map(patch => ({...one, ...patch}));
  assert.deepEqual(estimatePersonalDeltaU(invalid, index, 'stable'), {deltaU:0,count:0});
  assert.deepEqual(estimatePersonalDeltaU([], index, 'lazer'), {deltaU:0,count:0});
  const rows = [one, play(dt,-.002), play(dt,.009,'lazer'), ...invalid];
  const stable = estimatePersonalDeltaU(rows, index, 'stable');
  const lazer = estimatePersonalDeltaU(rows, index, 'lazer');
  assert.equal(stable.count, 2);
  near(stable.deltaU, .002 * 2 / 12);
  assert.equal(lazer.count, 1);
  near(lazer.deltaU, .009 / 11);
  if (bridge) {
    const history = rows.slice(0,3).map(p => ({v1:p.ratioV1, app:p.ratioApp, client:p.ratioClient,
      map:p.rate === 1 ? nm : dt}));
    for (const client of ['stable','lazer']) {
      near(estimatePersonalDeltaU(rows, index, client).deltaU, bridge.deltaU(history, client));
    }
  }
  const odd = [one, play(dt,.01,'stable',.8), play(nm,0,'stable',1)];
  near(estimatePersonalDeltaU(odd,index,'stable').deltaU, .006 * 3 / 13);
  for (const sign of [-1,1]) {
    const many = Array(40).fill(play(nm,sign * .02));
    assert.deepEqual(estimatePersonalDeltaU(many,index,'stable'), {deltaU:sign * .012,count:40});
  }
});

test('local lazer ratio only needs paired native scores and four finite axes, without a ranked index', () => {
  const play = (residual, ratioV1 = .96, od, rate) => {
    const rating = {v:[.8,-.7,2.2,2.07]};
    const gap = expectedGapG2c(ratioV1, {rating, od:od ?? 8, rate:rate ?? 1}, 'lazer');
    return {ratioClient:'lazer', ratioV1, ratioApp:ratioV1 - gap - residual, od, rate, rating};
  };
  const first = play(.009);
  const invalid = [{ratioClient:'stable'}, {ratioClient:undefined}, {ratioV1:.799, ratioApp:.7},
    {ratioV1:1.01}, {ratioV1:NaN}, {ratioApp:-.01}, {ratioApp:1}, {ratioApp:NaN}, {ratioApp:null},
    {rating:null}, ...[undefined, [1,2,3], [1,2,3,4,5], [1,2,3,NaN], [1,2,,4]].map(v => ({rating:{v}}))]
    .map(patch => ({...first, ...patch}));
  assert.equal(localLazerDeltaU([]), 0);
  assert.equal(localLazerDeltaU(invalid), 0);
  near(localLazerDeltaU([first, ...invalid]), .009 / 11);
  const second = play(-.002, .8, 0, .75);
  near(localLazerDeltaU([first, second]), .0035 * 2 / 12);
  near(localLazerDeltaU([first, second, play(.005, 1, 10, 1.5)]), .005 * 3 / 13);
  for (const sign of [-1,1]) assert.equal(localLazerDeltaU(Array(40).fill(play(sign * .02))), sign * .012);
});

test('a star-only target uses zero axes, the known OD or 8, and the exact 305 conversion', () => {
  const rating = Object.freeze({star_pub:5}), v1 = .96, deltaU = .004;
  const gap = gapSqrtRaw(v1, gapCoeffsFor({client:'lazer'}));
  near(lazerAccuracy(v1, {rating}, deltaU).acc, v1 - (gap + deltaU) * 16 / 61);
  for (const od of [0, 8, 9.5, 12]) {
    const chart = {od, rate:1, rating:{v:[0,0,0,0]}};
    const expected = convertV1G2c(v1, chart, 'lazer', deltaU);
    assert.equal(lazerAccuracy(v1, {od, rating}, deltaU).acc, expected.display);
  }
});

test('lazer changes each axis and net ACC by comparing both predictions on the same 305 scale', () => {
  const player = {...fit, u:[.12,.19,-.31,-.32]};
  const rating = {...maps[0].rating, v:[.35,-.6,-.8,.24]};
  const chart = {od:9.5, rate:1.5, rating}, deltaU = -.004;
  const display = a => convertV1G2c(a, chart, 'lazer', deltaU).display;
  for (const method of ['P1_prior','P2_prior_gh']) {
    const result = predictAccuracy(player, rating, {params, method});
    const {acc, difference} = lazerAccuracy(result.acc, chart, deltaU);
    assert.equal(acc, display(result.acc));
    for (const [i, effect] of [...result.impacts, result.netImpact].entries()) {
      const u = player.u.map((value, j) => i === j || i === AXES.length ? 0 : value);
      const without = predictAccuracy({...player, u}, rating, {params, method});
      near(difference(effect.acc), acc - display(without.acc));
      assert.notEqual(difference(effect.acc), effect.acc);
    }
  }
});

test('a peak forecast changes only level and never overwrites calibration, v1 or the current forecast', () => {
  const current = offsetProfile(fit, -.3, params);
  const snapshot = structuredClone(current);
  const file = exportAnonymousProfile(current);
  const expected = current.history[current.peakIndex].level;
  const target = maps[0].rating;
  const prior = predictAccuracy(current, target, {params});
  const peak = profileAtPeak(Object.freeze(current), params);
  assert.deepEqual(peak, {...snapshot, level:expected});
  for (const key of ['u', 'beta', 'cov6', 'history', 'calibration']) assert.equal(peak[key], current[key]);
  const higher = predictAccuracy(peak, target, {params});
  assert.ok(higher.acc > prior.acc);
  assert.equal(higher.acc, createPriorScorer(peak, params)(target));
  assert.deepEqual(predictAccuracy(current, target, {params}), prior);
  assert.deepEqual(current, snapshot);
  assert.deepEqual(exportAnonymousProfile(current), file);
  assert.deepEqual(restoreProfile(current), fit);

  const {peakDate, peakIndex, peakLevelPub, ...legacy} = current;
  assert.equal(profileAtPeak(legacy, params).level, expected);
  const anonymous = importAnonymousProfile(file);
  assert.equal(anonymous.history, undefined);
  const byMonth = profileAtPeak(anonymous, params);
  assert.equal(byMonth.level, (peakLevelPub - params.pub_scale_b) / params.pub_scale_a);
  near(byMonth.level, expected);
  near(predictAccuracy(byMonth, target, {params}).acc, higher.acc);
  assert.deepEqual(exportAnonymousProfile(anonymous), file);
});

test('the peak option is disabled without a higher peak, with a 0.005 public-star threshold', () => {
  const pub = normalizeParams({...params, star_field:'star_pub'});
  const current = {...base, level:5};
  for (const p of [null, current, {...current, peakLevelPub:4}, {...current, peakLevelPub:5},
    {...current, peakLevelPub:5.00499}, {...current, count:0, peakLevelPub:6}]) {
    assert.equal(profileAtPeak(p, pub), p);
  }
  assert.equal(profileAtPeak({...current, peakLevelPub:5.005}, pub).level, 5.005);
  assert.equal(profileAtPeak({...current, peakLevelPub:6, peakIndex:0, history:[{level:5.4}]}, pub).level, 5.4);
  const same = {...fit, level:fit.history[fit.peakIndex].level};
  assert.equal(profileAtPeak(same, params), same);
});

test('axis signs explain favourable and unfavourable absences, net ACC removes all axes at once', () => {
  const player = {...fit, u:[.12,.19,-.31,-.32]};
  const rating = {...maps[0].rating, v:[.35,-.6,-.8,.24]};
  for (const method of ['P1_prior','P2_prior_gh']) {
    const result = predictAccuracy(player, rating, {params, method});
    const neutral = predictAccuracy({...player, u:[0,0,0,0]}, rating, {params, method});
    assert.deepEqual(result.impacts.map(x => x.kind), ['strength_hit','strength_absent','weakness_avoid','weakness_hit']);
    assert.deepEqual(result.impacts.map(impactLabel),
      ['长条（强项）','少常规多押叠（没吃到强项）','少四连振指（避短板）','技巧（踩短板）']);
    assert.deepEqual(result.impacts.map(x => x.u), player.u);
    assert.deepEqual(result.impacts.map(x => x.v), rating.v);
    assert.ok(neutral.impacts.every(x => x.kind === 'neutral'));
    assert.deepEqual(neutral.netImpact, {stars:0, acc:0});
    near(result.netImpact.stars, result.impacts.reduce((sum, x) => sum + x.stars, 0));
    near(result.netImpact.acc, result.acc - neutral.acc);
    assert.notEqual(result.netImpact.acc, result.impacts.reduce((sum, x) => sum + x.acc, 0));
  }
});

test('each axis changes PP ordering at fixed official SR and fixed u=0 public stars', () => {
  for (const [i, name] of AXES.entries()) {
    const player = {...base, u:AXES.map((_, j) => i === j ? .17 : 0)};
    const {results} = rankPp(maps, player, params);
    assert.equal(results.length, 4);
    assert.equal(results[0].bid, i + 1);
    assert.ok(results[0].pp > results[1].pp);
    assert.equal(results[0].impact.label, name);
    const exact = predictAccuracy(player, maps[i].rating, {params, method:'P1_prior'});
    near(results[0].acc, exact.acc);
    near(results[0].impact.delta, exact.impacts[i].acc);
    assert.ok(results.every(row => row.star === 5));
    assert.equal(rankPp(maps, player, params, {boost:true}).total, 1);
  }
  const mixed = {...base, u:[.17,-.25,0,0]};
  const candidate = map(0);
  candidate.rating.v = [1,1,0,0];
  assert.equal(rankPp([candidate], mixed, params, {minAcc:90, boost:true}).total, 0);
  assert.equal(rankPp(maps, neutralProfile(5,params), params, {boost:true}).total, 0);
});

test('ranking, projected total, ACC filters and axis effects share the same G2c conversion', () => {
  const player = {...base, u:[.1,0,0,0]};
  for (const speed of [.75,1,1.5]) {
    const candidate = map(0, speed);
    const {acc:v1, impacts} = predictAccuracy(player, candidate.rating, {params});
    const scores = [];
    for (const client of ['stable','lazer']) {
      const opts = {client, deltaU:.004};
      const row = rankPp([candidate], player, params, opts).results[0];
      const hits = hitCountForClient(candidate.nObj, candidate.nLn, client);
      assert.equal(hits, client === 'lazer' ? 1150 : 800);
      const convert = a => convertV1G2c(a, candidate, client, opts.deltaU);
      near(row.pp, maniaPp(candidate.sr, convert(v1).app, hits));
      near(row.acc, convert(v1).display);
      near(row.impact.delta, row.acc - convert(v1 - impacts[0].acc).display);
      const {top1} = estimateTotalPp([candidate], player, params, opts);
      near(top1.acc, row.acc);
      near(top1.pp, row.pp);
      assert.equal(rankPp([candidate], player, params, {...opts,minAcc:row.acc*100 + 1e-6}).total, 0);
      assert.ok(rankPp([candidate], player, params, {client}).results[0].pp > row.pp);
      scores.push(row.pp);
    }
    assert.notEqual(...scores);
  }
});

test('played is exact MD5 × rate for HT, NM and DT', () => {
  const versions = [map(0,.75), map(0,1), map(0,1.5)];
  for (const version of versions) {
    const played = playedKeys([{md5:md5.toUpperCase(), rate:version.rate}, {md5, rate:1.25}]);
    assert.deepEqual([...played], [version.playedKey]);
    const {results} = rankPp(versions, base, params, {played});
    assert.deepEqual(results.map(r => r.mod).sort(), versions.filter(m => m !== version).map(m => m.mod).sort());
  }
  assert.equal(rankPp(versions, base, params, {minAcc:99}).total, 0);
});

test('both rankings and totals enforce the 88% ScoreV1 floor, even with a lower lazer display ACC', () => {
  const hard = map(1);
  hard.rating.star_hm += .88;
  hard.sr = 20;
  const acc = predictAccuracy(base, hard.rating, {params}).acc;
  assert.ok(acc > .87 && acc < .88 && maniaPp(hard.sr, convertV1G2c(acc,hard,'stable').app, hard.nObj) > 0);
  const playable = map(2);
  playable.rating.star_hm += .87;
  for (const client of ['stable','lazer']) {
    assert.equal(rankPp([hard], base, params, {minAcc:0, client}).total, 0);
    assert.deepEqual(estimateTotalPp([hard, {...map(0), sr:NaN}], base, params, {client}), {
      count:0, total:0, weighted:0, bonus:0, top1:null, top100:null, modCounts:{ht:0, nm:0, dt:0},
    });
    const {top1, count} = estimateTotalPp([hard, playable], base, params, {client});
    assert.equal(count, 1);
    assert.equal(top1.bid, playable.bid);
    assert.equal(top1.acc >= .88, client === 'stable');
  }
});

test('total uses the best PP per bid, descending weights from 1, and bonus for distinct bids', () => {
  const ht = {...map(0,.75), sr:7};
  const dt = {...map(0,1.5), sr:8};
  dt.rating.star_hm += .85; // Higher SR than HT but worth less PP.
  const list = [map(1), map(0), ht, map(2,1.5), dt];
  const result = estimateTotalPp(list, base, params);
  const first = maniaPp(7, convertV1G2c(.96,ht,'stable').app, 800);
  const second = maniaPp(5.3, convertV1G2c(.96,list[0],'stable').app, 800);
  const third = maniaPp(5.3, convertV1G2c(.96,list[3],'stable').app, 800);
  assert.equal(result.count, 3);
  assert.deepEqual(result.top1, {pp:first, mod:'ht', bid:ht.bid, title:ht.item.title, acc:.96});
  assert.deepEqual(result.top100, {rank:3, pp:third, mod:'dt'});
  assert.deepEqual(result.modCounts, {ht:1, nm:1, dt:1});
  near(result.weighted, first + .95 * second + .95 ** 2 * third);
  near(result.bonus, 416.6667 * (1 - .995 ** 3));
  near(result.total, result.weighted + result.bonus);
  assert.deepEqual(estimateTotalPp([...list].reverse(), base, params), result);
});

test('BP100 and mod counts stop at 100, bonus stops at 1000 but count keeps growing', () => {
  const list = Array.from({length:1001}, (_, i) => {
    const j = i + AXES.length; // Keep the synthetic loadings neutral within each group.
    return i < 901 ? {...map(j), sr:3} : i === 901 ? map(j,.75) : {...map(j,1.5), sr:6};
  });
  const pp = m => maniaPp(m.sr, convertV1G2c(.96,m,'stable').app, 800);
  const dt = pp(list[902]), bp100 = pp(list[901]), nm = pp(list[900]);
  const weights = n => (1 - .95 ** n) / (1 - .95);
  const expected = dt * weights(99) + bp100 * .95 ** 99 + nm * .95 ** 100 * weights(900);
  for (const n of [1000, 1001]) {
    const result = estimateTotalPp(list.slice(-n), base, params);
    assert.equal(result.count, n);
    assert.ok(Math.abs(result.weighted - expected) < 1e-9);
    near(result.bonus, 416.6667 * (1 - .995 ** 1000));
    assert.deepEqual(result.top100, {rank:100, pp:bp100, mod:'ht'});
    assert.deepEqual(result.modCounts, {ht:1, nm:0, dt:99});
  }
});

test('total ignores list filters and paging, but follows the chosen client and peak profile', () => {
  const current = estimateTotalPp(maps, fit, params);
  assert.equal(current.count, maps.length);
  for (const options of [{query:'absent'}, {minAcc:99}, {boost:true}, {page:2},
    {excludePlayed:true, played:playedKeys([{md5}])}]) {
    assert.deepEqual(estimateTotalPp(maps, fit, params, options), current);
  }
  const lazer = estimateTotalPp(maps, fit, params, {client:'lazer'});
  assert.notEqual(lazer.total, current.total);
  const top = maps.find(m => m.bid === lazer.top1.bid);
  near(lazer.top1.acc, convertV1G2c(createPriorScorer(fit,params)(top.rating), top, 'lazer').display);
  assert.ok(estimateTotalPp(maps, profileAtPeak(fit, params), params).total > current.total);
});

test('real W8 × PP join, exact HT/DT out11, lazy 16 shards, filters, ordered pages and full P1 parity', async t => {
  const paths = [];
  const library = createPpLibrary({fetchImpl:async url => {
    const file = new URL(url);
    paths.push(file.pathname);
    return new Response(await readFile(file));
  }});
  const nm = await library('nm');
  assert.equal(nm.length, 18660);
  // Real NM loadings and representative player coefficients for the two
  // reported cases. No personal score records are embedded in this fixture.
  for (const [bid, u, axis, kind, label, acc, delta] of [
    [429194, [.205,.29,.12,.16], 1, 'strength_absent', '少常规多押叠（没吃到强项）', .9847567184181992, -.0008977127355724868],
    [5823667, [.1,-.05,-.4,.1], 2, 'weakness_avoid', '少四连振指（避短板）', .9534924817304137, .009494385687480511],
  ]) {
    const candidate = nm.find(map => map.bid === bid);
    const player = {...neutralProfile(5,params), count:40, u};
    const single = predictAccuracy(player, candidate.rating, {params});
    assert.equal(single.impacts[axis].kind, kind);
    near(single.acc, acc);
    near(single.impacts[axis].acc, delta);
    const [card] = rankPp([candidate], player, params).results;
    assert.equal(impactLabel(card.impact), label);
    near(card.impact.delta, delta);
    near(card.acc, acc);
  }
  assert.equal(paths.filter(p => p.includes('by-md5')).length, 0);
  const [ht, dt, all] = await Promise.all([library('ht'), library('dt'), library('all')]);
  assert.equal(ht.length, 18664);
  assert.equal(dt.length, 18664);
  assert.equal(all.length, 55988);
  assert.equal(new Set(all.map(m => m.slot)).size, all.length);
  assert.equal(await library('ht'), ht);
  assert.equal(await library('dt'), dt);
  assert.deepEqual(paths.filter(p => p.includes('by-md5')).map(p => p.split('/').pop()).sort(),
    Array.from('0123456789abcdef', c => c + '.bin.gz'));
  for (const file of ['pp-index.json.gz','lookup.bin.gz','catalog-metadata.json.gz',
    'ratio-s1-manifest.json','ratio-s1-int16.bin.gz']) {
    assert.equal(paths.filter(p => p.endsWith(file)).length, 1);
  }
  const target = nm.find(row => row.bid === 193127);
  const binary = gunzipSync(await asset('js/v5/model/catalog/by-md5/' + target.rating.md5[0] + '.bin.gz'));
  const start = binary.indexOf(Buffer.from(target.rating.md5, 'hex'));
  assert.equal(binary.readUInt32LE(start - 4), target.bid);
  for (const [list, mod, rate, index, sr] of [[ht,'ht',.75,1,1.75656], [dt,'dt',1.5,4,2.83352]]) {
    const row = list.find(row => row.bid === target.bid);
    const r = row.rating;
    assert.deepEqual([row.mod, row.rate, row.sr, r.rate, r.md5], [mod, rate, sr, rate, target.rating.md5]);
    assert.equal(binary.readDoubleLE(44 + index * 8), rate);
    const offset = start + 18 + index * 44;
    assert.deepEqual([r.star_pub, r.star_hm, r.star_nat, r.z_dan, r.z_dan_pub, ...r.v, r.s, r.g],
      Array.from({length:11}, (_, i) => binary.readFloatLE(offset + 4*i)));
  }
  const player = {...base, u:[.2,-.05,.08,-.15]};
  const score = createPriorScorer(player, params);
  for (const map of all) {
    near(score(map.rating), predictAccuracy(player, map.rating, {params}).acc);
  }
  if (bridge) {
    // The historical bridge has no S1 residuals. Keep its full-inventory
    // totals as a regression test of the no-table path.
    const g2c = all.map(({ratioS1, ...map}) => map);
    const grouped = [...Map.groupBy(g2c, m => m.bid).values()];
    let error = 0;
    for (const client of ['stable','lazer']) {
      const du = client === 'stable' ? -.003 : .004;
      for (const map of all) {
        const v1 = score(map.rating);
        const {app, display} = convertV1G2c(v1, map, client, du);
        const ref = bridge.convert(v1, map, client, du);
        error = Math.max(error, Math.abs(app - ref.app), Math.abs(display - ref.display));
      }
      for (const upper of [false,true]) {
        const snapshot = upper ? {...player,level:player.level+B1} : player;
        const {total} = estimateTotalPp(g2c, snapshot, params, {client,deltaU:du});
        const ref = bridge.total(grouped, player, params, client, du, upper, 1000);
        error = Math.max(error, Math.abs(total - ref));
      }
    }
    t.diagnostic('bridge G2c × ' + all.length + ' maps × 2 clients and 4 totals, max absolute error = ' + error);
    assert.ok(error < 1e-12);
  }
  const filtered = rankPp(all, player, params, {query:'Ｒａｉｌｇｕｎ  djpop', played:playedKeys([target.rating])});
  assert.ok(filtered.results.some(r => r.bid === 193127 && r.mod === 'ht'));
  assert.ok(filtered.results.some(r => r.bid === 193127 && r.mod === 'dt'));
  assert.ok(!filtered.results.some(r => r.bid === 193127 && r.mod === 'nm'));
  for (const list of [ht, nm, dt, all]) {
    const first = rankPp(list, player, params);
    const second = rankPp(list, player, params, {page:2});
    const rows = first.results.concat(second.results);
    const scores = list.map(map => {
      const acc = score(map.rating);
      // The frozen table has no active guards. Apply its stable residual
      // directly so sorting and totals are checked independently of the scorer.
      const [h0,h1,h2] = map.ratioS1, t = 1 - acc;
      const gap = expectedGapG2c(acc, map, 'stable') + h0 + h1 * Math.sqrt(t) + h2 * t;
      return {bid:map.bid, mod:map.mod, rate:map.rate, acc,
        pp:maniaPp(map.sr, Math.max(0, acc - Math.max(0, gap)), map.nObj)};
    }).filter(r => r.acc >= .88 && r.pp > 0).sort((a,b) => b.pp-a.pp || a.bid-b.bid || a.rate-b.rate);
    const reference = scores.filter(r => r.acc >= .95);
    assert.equal(first.total, reference.length);
    const identity = r => [r.bid, r.mod, r.pp];
    assert.deepEqual(rows.map(identity), reference.slice(0,60).map(identity));
    assert.equal(rows.length, 60);
    assert.equal(new Set(rows.map(r => r.bid + r.mod)).size, 60);
    assert.ok(rows.every((row,i) => row.rank === i+1 && row.acc >= .95 && (!i || row.pp <= rows[i-1].pp)));
    const start = performance.now();
    const estimate = estimateTotalPp(list, player, params);
    const ms = performance.now() - start;
    // Independently rank every score first, then keep the first occurrence of each difficulty.
    const seen = new Set();
    const best = scores.filter(r => !seen.has(r.bid) && seen.add(r.bid));
    assert.equal(estimate.count, best.length);
    const weighted = best.slice(0, 1000).reduce((sum, r, i) => sum + r.pp * .95 ** i, 0);
    assert.ok(Math.abs(estimate.weighted - weighted) < 1e-9);
    const label = list === all ? 'all' : list[0].mod;
    t.diagnostic(label + ': ' + list.length + ' candidates, ' + second.ms.toFixed(2) + ' ms for page 2, '
      + ms.toFixed(2) + ' ms for ' + estimate.count + ' distinct maps (' + estimate.total.toFixed(2) + ' pp)');
  }
});

test('personal spread includes first plays and retries at their historical level, without changing the journal', () => {
  const at = Date.UTC(2026,0,1);
  const profile = {...base,history:[{day:at/86400000,level:base.level}]};
  const make = (i,acc) => ({at:at+i*1000, md5:i.toString(16).padStart(32,'0'), rate:1, acc,
    total:1000,verifiedTotal:1000,rating:maps[0].rating,source:i%2?'stable':'lazer'});
  const narrow = Array.from({length:120},(_,i)=>make(i,96+.1*(i%5-2)));
  const wide = narrow.map((p,i)=>({...p,acc:96+1.9*(i%5-2)}));
  const before = JSON.stringify({profile,wide});
  const sigma = plays => performanceSigma(plays,profile,params);
  const prior = performanceSigma([],null,params);
  assert.equal(prior,.61563647);
  assert.ok(sigma(narrow)<prior && sigma(wide)>prior);
  const retries = wide.map((p,i)=>({...p,md5:narrow[i%60].md5,at:p.at+300000}));
  assert.ok(sigma([...narrow,...retries])>sigma(narrow));
  assert.ok(sigma(wide)>sigma(wide.map(p=>({...p,md5}))));
  assert.equal(sigma(wide.map(p=>({...p,acc:100}))),prior);
  const withPerfect = narrow.map((p,i) => i%4 ? p : {...p,acc:100});
  assert.ok(sigma(withPerfect) > sigma(narrow));
  assert.equal(sigma([wide[0]]),prior);
  const invalid = [{incomplete:true},{verifiedTotal:0},{needsReplay:true},{excluded:true},{source:'manual'},
    {acc:NaN},{acc:105},{rating:null},{at:0},{rate:0}].map(extra=>({...wide[0],...extra}));
  near(sigma(wide.concat(invalid)),sigma(wide));
  near(sigma(wide),performanceSigma(wide,{...profile,level:profile.level+2},params));
  near(sigma(wide),sigma([...wide].reverse()));
  const later = wide.map((p,i) => i%2===0 ? p : {...p,at:p.at+28*86400000,
    rating:{...p.rating,star_hm:base.level+2}});
  near(sigma(wide),performanceSigma(later,{...profile,
    history:[...profile.history,{day:at/86400000+28,level:base.level+2}]},params));
  assert.equal(JSON.stringify({profile,wide}),before);
});

const retryModel = JSON.parse(await asset('js/v5/model/retry-familiarity.json'));
const finish = {md5, rate:1, at:10000, source:'stable', verifiedTotal:800, total:800,
  ratioClient:'stable', ratioV1:.99, ratioApp:.988, acc:99};

function rankedMap(i, rate = 1) {
  const m = map(i, rate), hash = i.toString(16).padStart(32, '0');
  return {...m, playedKey:hash+'@'+rate*100, rating:{...m.rating, md5:hash}};
}

// Rebuild the entire leaderboard on every insertion, independent of its
// production order, prefix sums, cutoff logic and the cached bid index.
function bruteTotal(best, bid, pp) {
  const updated = new Map(best);
  if (pp > (updated.get(bid) ?? 0)) updated.set(bid, pp);
  const top = [...updated.values()].sort((a,b) => b-a).slice(0,1000);
  const bonus = 416.6667 * (1 - .995 ** top.length);
  return top.reduce((sum, value, i) => sum + .95 ** i * value, bonus);
}

test('logarithmic gain matches rebuilding the top 1000, including the bonus and displaced scores', t => {
  let seed = 17, error = 0, cases = 0;
  const random = () => (seed = (1664525 * seed + 1013904223) >>> 0) / 2**32;
  for (const n of [0,1,2,30,999,1000,1001,1379,3200]) {
    const inventory = [], history = new Map(), best = new Map();
    for (let i = 0; i < n; i++) {
      const m = {...rankedMap(i), sr:3+random()*6};
      inventory.push(m);
      history.set(m.playedKey, {stable:{app:.96, v1:.98}});
      best.set(m.bid, maniaPp(m.sr,.96,m.nObj));
    }
    const earned = buildEarned(inventory, history);
    const total = bruteTotal(best);
    assert.equal(earned.count, n);
    assert.equal(earned.rows.length, Math.min(n,1000));
    assert.ok(Math.abs(earned.total-total) < 1e-9);
    near(earned.bonus, 416.6667 * (1 - .995 ** Math.min(n,1000)));
    const sorted = [...best].sort((a,b) => b[1]-a[1]);
    assert.deepEqual(earned.rows.map(r => [r.map.bid,r.pp]), sorted.slice(0,1000));
    function check(m, pp) {
      const want = bruteTotal(best,m.bid,pp) - total;
      const got = netGain(earned,m,pp);
      assert.ok(got >= 0 && Math.abs(got-want) < 1e-9, JSON.stringify({n,bid:m.bid,pp,got,want}));
      if (pp <= (best.get(m.bid) ?? 0)) assert.equal(got,0);
      error = Math.max(error, Math.abs(got-want));
      cases++;
      return got;
    }
    const fresh = rankedMap(n);
    check(fresh,0);
    check(fresh,1200);
    if (n) {
      const [first, top] = sorted[0];
      check(inventory[first-1],top);
      check(fresh,top); // identical PP, different difficulty
      check(rankedMap(first-1,1.5),top + .1);
      check(rankedMap(sorted.at(-1)[0]-1,.75),top + 10);
      if (n >= 1000) {
        const cutoff = sorted[999][1];
        assert.equal(check(fresh,cutoff),0);
        assert.equal(check(fresh,cutoff - .01),0);
        // The weighted increase is positive even when below the total's ULP.
        assert.ok(check(fresh,(cutoff+sorted[998][1])/2) > 0);
        if (n > 1000) assert.equal(check(rankedMap(sorted.at(-1)[0]-1,1.5),cutoff),0);
      }
    }
    for (let j = 0; j < 120; j++) {
      const i = Math.floor(random()*(n+1));
      check(j%3 ? rankedMap(i,1.5) : fresh, random()*900);
    }
  }
  t.diagnostic(cases + ' brute-force inserts, max absolute PP error = ' + error);
});

test('PP history keeps latest V1 across clients but pairs the best native judgement fractions per client and speed', () => {
  const lazer = {...finish,source:'lazer',sourceKind:'lazer-rejudge',ratioClient:'lazer',
    at:14001,acc:90,ratioV1:.98,ratioApp:.974};
  const tie = {...finish,md5:md5.toUpperCase(),at:14999,ratioV1:.94,ratioApp:.923};
  const records = [tie,lazer,finish,{...finish,at:12000,ratioV1:1,ratioApp:.9375},
    {...finish,rate:1.5,ratioV1:.97,ratioApp:.965}];
  const invalid = [{source:'manual'},{sourceKind:'manual'},{splitJudgements:true},{incomplete:true},
    {excluded:true},{verifiedTotal:799},{needsReplay:true},{rate:1.0001},{ratioV1:.8},
    {ratioClient:'lazer'},{at:20000},{at:999999},{at:0},{at:NaN},{ratioApp:NaN}];
  const h = buildPpHistory([...records,...invalid.map(v=>({...finish,at:18000,...v}))],20000);
  assert.deepEqual(h,buildPpHistory(records.toReversed(),20000));
  assert.equal(h.size,2);
  const nm = h.get(map(0).playedKey);
  near(nm.lastAcc,.96);
  assert.equal(nm.lastTs,14);
  assert.deepEqual(nm.stable,{v1:.99,app:.988});
  assert.deepEqual(nm.lazer,{v1:.98,app:.974});
  assert.equal(h.get(map(0,1.5).playedKey).lastAcc,.97);
  const legacy = {md5, rate:1, at:10000, source:'stable',total:800,verifiedTotal:800,acc:97};
  assert.deepEqual(buildPpHistory([legacy],20000).get(map(0).playedKey),{lastAcc:.97,lastTs:10});
  assert.equal(buildPpHistory([{...legacy,source:'lazer'}],20000).size,0);

  const sameSecond = [.97,.99,.98,.93,.96].map((ratioV1,i) =>
    ({...finish,at:15123+i,ratioV1,ratioApp:.93}));
  const tied = buildPpHistory(sameSecond,20000);
  assert.deepEqual(tied,buildPpHistory(sameSecond.toReversed(),20000));
  assert.deepEqual(tied.get(map(0).playedKey).stable,{v1:.99,app:.93});
});

test('earned and displayed PB use the same run, client and scope even on a filtered page', () => {
  const nm = map(0), dt = {...map(0,1.5),sr:7}, ht = map(0,.75);
  const zero = rankedMap(2);
  const history = buildPpHistory([
    {...finish,ratioV1:1,ratioApp:.9375},finish,
    {...finish,rate:1.5,ratioV1:.974,ratioApp:.962},
    {...finish,source:'lazer',ratioClient:'lazer',ratioV1:.969,ratioApp:.961},
    {...finish,md5:zero.rating.md5,ratioV1:.82,ratioApp:.79},
  ],20000);
  const all = [nm,dt,ht,zero];
  const nmPp = maniaPp(nm.sr,.988,nm.nObj), dtPp = maniaPp(dt.sr,.962,dt.nObj);
  const nmOnly = buildEarned([nm,zero],history), earned = buildEarned(all,history);
  const lazer = buildEarned(all,history,'lazer');
  const empty = buildEarned([zero],history);
  assert.equal(empty.count,0);
  assert.equal(empty.total,0);
  assert.equal(rankPp([zero],base,params,{history,sort:'gain'}).sort,'pp');
  assert.equal(nmOnly.count,1);
  near(nmOnly.weighted,nmPp);
  assert.equal(earned.count,1);
  near(earned.weighted,dtPp);
  const [firstPositive] = rankPp([zero],base,params,{history,earned,sort:'gain'}).results;
  assert.deepEqual(firstPositive.pb,{pp:0,acc:.82});
  assert.deepEqual(firstPositive.bidPb,{pp:0,mod:'nm'});
  near(firstPositive.netGain,bruteTotal([[dt.bid,dtPp]],zero.bid,firstPositive.pp)-earned.total);
  assert.equal(lazer.count,1);
  near(lazer.weighted,maniaPp(nm.sr,.961,nm.nObj+nm.nLn));
  for (const [client,board] of [['stable',earned],['lazer',lazer]]) {
    const options = {client,history,earned:board,minAcc:0,nowMs:20000};
    const [r] = rankPp([nm],base,params,options).results;
    near(r.pb.pp,client==='stable' ? nmPp : lazer.weighted);
    near(r.pb.acc,client==='stable' ? .99 : .969-.008*16/61);
    assert.deepEqual(r.bidPb,{pp:board.weighted,mod:client==='stable'?'dt':'nm'});
    assert.equal(r.netGain,0);
    const [unplayed] = rankPp([ht],base,params,options).results;
    assert.equal(unplayed.pb,null);
    assert.deepEqual(unplayed.bidPb,r.bidPb);
    assert.equal(unplayed.netGain,0);
    assert.equal(rankPp([ht],base,params,{...options,sort:'gain'}).total,0);
    for (const lift of [0,.5]) for (const peakLevel of [null,base.level+.1]) {
      for (const inventory of [[nm,zero],all]) {
        const current = buildEarned(inventory,history,client);
        const estimate = estimateTotalPp(inventory,base,params,
          {...options,earned:current,retryModel,lift,peakLevel});
        assert.ok(estimate.total >= current.total);
      }
    }
  }
  const noEarned = rankPp([ht],base,params,{history,sort:'gain'});
  assert.equal(noEarned.sort,'pp');
  assert.equal(noEarned.results[0].netGain,null);
});

test('gain sort retains only positive changes, with PP, bid and speed ties across pages', () => {
  const player = {...base,level:base.level+10}, history = new Map(), best = new Map();
  const maps = [];
  for (let i = 89; i >= 0; i--) {
    for (const rate of [1.5,1,.75]) {
      const m = {...rankedMap(i,rate),sr:5 + i%3*.1};
      maps.push(m);
      if (rate === 1 && i%5 === 0) {
        const app = i%10 === 0 ? 1 : .93;
        history.set(m.playedKey,{stable:{v1:app,app}});
        best.set(m.bid,maniaPp(m.sr,app,m.nObj));
      }
    }
  }
  const options = {history,deltaU:-.012,sort:'gain',earned:buildEarned(maps,history)};
  const total = bruteTotal(best), score = createPriorScorer(player,params);
  const expected = maps.map(m => {
    const app = convertV1G2c(score(m.rating),m,'stable',options.deltaU).app;
    const pp = maniaPp(m.sr,app,m.nObj);
    return {...m,pp,gain:bruteTotal(best,m.bid,pp)-total};
  }).filter(r => r.gain>0).sort((a,b) => b.gain-a.gain || b.pp-a.pp || a.bid-b.bid || a.rate-b.rate);
  assert.ok(expected.length>60 && expected.length<maps.length);
  assert.ok(expected.some((r,i) => i && r.bid===expected[i-1].bid && r.gain===expected[i-1].gain));
  const rows = [];
  for (let page = 1; page <= Math.ceil(expected.length/30); page++) {
    const result = rankPp(maps,player,params,{...options,page});
    assert.equal(result.sort,'gain');
    assert.equal(result.total,expected.length);
    rows.push(...result.results);
  }
  assert.equal(rows.length,expected.length);
  rows.forEach((r,i) => {
    const ref = expected[i];
    assert.deepEqual([r.rank,r.bid,r.mod],[i+1,ref.bid,ref.mod]);
    assert.ok(r.netGain>0 && Math.abs(r.netGain-ref.gain)<1e-9);
  });
  const normal = rankPp(maps,player,params,{history,deltaU:options.deltaU});
  assert.equal(normal.sort,'pp');
  assert.equal(normal.total,maps.length);
  assert.ok(normal.results.some(r => r.netGain===0));
});

test('both PP modes use the last-ACC median before the lift, without borrowing a different speed or client PB', () => {
  const m=map(0), player={...base,u:[.15,0,0,0]};
  const mu=createPriorScorer(player,params)(m.rating);
  const history=buildPpHistory([finish],20000);
  const reference=predictRetry({...retryModel,D:{}},
    {mu,history:{lastAcc:.99,n:1,lastTs:10},nowSec:20}).acc;
  assert.notEqual(reference,mu);
  for (const lift of [0,.8*performanceSigma([],null,params)/params.pub_scale_a]) {
    const v1=lift ? evaluateM1(invertM1(reference,params)+m.rating.s*Math.exp(player.beta)*lift,params) : reference;
    const opts={history,retryModel,lift,minAcc:88,client:'lazer',nowMs:20000};
    const expected=convertV1G2c(v1,m,'lazer');
    const [row]=rankPp([m],player,params,opts).results;
    near(row.acc,expected.display);
    near(row.pp,maniaPp(m.sr,expected.app,m.nObj+m.nLn));
    const {top1}=estimateTotalPp([m],player,params,opts);
    near(top1.pp,row.pp);
    near(top1.acc,row.acc);
    assert.deepEqual(rankPp([m],player,params,{...opts,history:buildPpHistory([finish],1e12)}).results,[row]);
    const otherSpeed=map(0,1.5);
    assert.deepEqual(rankPp([otherSpeed],player,params,opts).results,
      rankPp([otherSpeed],player,params,{...opts,history:null}).results);
    const stable={...opts,client:'stable'};
    assert.deepEqual(estimateTotalPp([otherSpeed],player,params,stable),
      estimateTotalPp([otherSpeed],player,params,{...stable,history:null}));
  }
});

test('only total PP keeps the paired PB, while ranking and filters use current forecasts', () => {
  const m=map(0), player={...base,u:[.15,0,0,0]};
  const weak={...player,level:player.level-5};
  const rivalId='bc'.repeat(16);
  const rival={...m,bid:2,sr:m.sr+.001,playedKey:rivalId+'@100',rating:{...m.rating,md5:rivalId}};
  const history=buildPpHistory([
    {...finish,source:'lazer',ratioClient:'lazer',ratioV1:.995,ratioApp:.993,at:8000},
    {...finish,ratioV1:.999,ratioApp:.997,at:9000},
    // Higher V1 but lower 320 accuracy must not replace the paired stable PB.
    {...finish,ratioV1:1,ratioApp:.9375,at:10000},
    {...finish,ratioV1:.94,ratioApp:.92,at:11000},
  ],20000);
  const last = {lastAcc:.94,lastTs:11};
  const lastOnly=new Map([[m.playedKey,last],[rival.playedKey,last]]);
  history.set(rival.playedKey,last);
  for (const client of ['stable','lazer']) {
    for (const lift of [0,.8*performanceSigma([],null,params)/params.pub_scale_a]) {
      const opts={client,history,retryModel,lift,minAcc:0,nowMs:20000};
      const rows=rankPp([m,rival],player,params,opts).results;
      const forecast = ({pb,bidPb,netGain,...row}) => row;
      assert.deepEqual(rows.map(forecast),
        rankPp([m,rival],player,params,{...opts,history:lastOnly}).results.map(forecast));
      assert.deepEqual(rows.map(r=>r.bid),[rival.bid,m.bid]);
      const row=rows[1];
      assert.notEqual(row.acc,rankPp([m],player,params,{...opts,history:null}).results[0].acc);
      assert.ok(row.impact.delta>0);
      assert.deepEqual(rankPp([m,rival],player,params,{...opts,boost:true}).results,rows);
      const held=estimateTotalPp([m],player,params,opts);
      const stable=client==='stable';
      near(held.top1.pp,maniaPp(m.sr,stable ? .997 : .993,hitCountForClient(m.nObj,m.nLn,client)));
      near(held.top1.acc,stable ? .999 : .995-.002*16/61);
      near(row.pb.acc,held.top1.acc);
      near(row.pb.pp,held.top1.pp);
      assert.deepEqual(row.bidPb,{mod:'nm',pp:held.top1.pp});
      assert.equal(row.netGain,0);
      near(held.weighted,held.top1.pp);
      assert.ok(held.top1.pp>rows[0].pp && held.top1.acc>row.acc);
      assert.equal(rankPp([m],player,params,{...opts,minAcc:100*row.acc+1e-6}).total,0);
      assert.equal(rankPp([m],player,params,{...opts,played:playedKeys([finish])}).total,0);
      // A valid old run cannot bypass the list's 88% V1 gate, even with no display filter.
      for (const model of [retryModel,null]) {
        const cfg={...opts,retryModel:model};
        assert.equal(rankPp([m],weak,params,cfg).total,0);
        assert.deepEqual(estimateTotalPp([m],weak,params,cfg),held);
      }
    }
  }
});

test('earned PP below 88% V1 counts only on its own client and speed when the forecast misses the gate', () => {
  const m=map(0), weak={...base,level:base.level-5};
  for (const client of ['stable','lazer']) {
    const other=client==='stable' ? 'lazer' : 'stable';
    const history=buildPpHistory([{...finish,source:client,ratioClient:client,
      acc:87,ratioV1:.87,ratioApp:.85}],20000);
    for (const lift of [0,.8*performanceSigma([],null,params)/params.pub_scale_a]) {
      const opts={client,history,lift,retryModel,minAcc:0};
      assert.equal(rankPp([m],weak,params,opts).total,0);
      const held=estimateTotalPp([m],weak,params,opts);
      assert.equal(held.count,1);
      near(held.top1.pp,maniaPp(m.sr,.85,hitCountForClient(m.nObj,m.nLn,client)));
      near(held.top1.acc,client==='stable' ? .87 : .87-.02*16/61);
      assert.equal(estimateTotalPp([m],weak,params,{...opts,client:other}).count,0);
      assert.equal(estimateTotalPp([map(0,1.5)],weak,params,opts).count,0);
      const [stronger]=rankPp([m],base,params,opts).results;
      assert.ok(stronger.pp>held.top1.pp);
      near(estimateTotalPp([m],base,params,opts).top1.pp,stronger.pp);
    }
  }
});

test('PP worker reuses estimates across modes and filters, recomputing personal ratios on scope or history changes', async t => {
  const fetch = globalThis.fetch;
  let reply, id = 0;
  // Intercept before structured cloning so cached objects can be tested by identity.
  globalThis.self = {postMessage:message => { reply = message; }};
  globalThis.fetch = async url => new Response(await readFile(new URL(url)));
  resetPpIndexCache();
  t.after(() => { globalThis.fetch = fetch; delete globalThis.self; resetPpIndexCache(); });
  await import('../docs/pp/worker.js');
  async function ask(options = {}, state) {
    await self.onmessage({data:{id:++id, state, options:{client:'stable',mod:'nm',...options}}});
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply;
  }
  const history = [.75,1,1.5].map(rate => ({
    md5:'2af9474cdc00229d9cbc30b7a5d9dd57', rate, ratioClient:'stable', ratioV1:.96,
    ratioApp:rate === 1 ? .95 : .92, hasSource:true,
  }));
  const liftStars = 1.27;
  const normal = await ask({}, {params,profile:base,plays:history,liftStars});
  assert.equal(normal.ratio.count, 1);
  assert.ok(normal.ratio.deltaU < 0);
  assert.equal(normal.earned.count,0);
  assert.equal((await ask({sort:'gain'})).sort,'pp');
  const high = await ask({estimateMode:'upper'});
  const first = normal.results[0];
  const byBid = await ask({estimateMode:'upper',query:String(first.bid)});
  const same = byBid.results.find(row => row.bid === first.bid);
  assert.ok(same.acc > first.acc && same.pp > first.pp);
  assert.equal(same.star, first.star);
  assert.equal(byBid.estimate, high.estimate);
  const unfiltered = await ask({estimateMode:'upper',minAcc:88});
  assert.equal(unfiltered.results[0].pp, high.estimate.top1.pp);
  assert.equal(unfiltered.results[0].acc, high.estimate.top1.acc);
  assert.equal(unfiltered.results[0].bid, high.estimate.top1.bid);
  assert.ok(high.total > normal.total);
  const lifted = await ask({peakLevel:base.level + liftStars/params.pub_scale_a});
  assert.deepEqual(lifted.results, high.results);
  assert.deepEqual(lifted.estimate, high.estimate);
  assert.deepEqual((await ask()).results, normal.results);
  assert.ok(high.estimate.total > normal.estimate.total);
  for (const patch of [{page:2}, {query:'absent'}, {boost:true}, {estimateMode:'typical'}]) {
    const cached = await ask(patch);
    assert.equal(cached.estimate, normal.estimate);
    assert.equal(cached.ratio, normal.ratio);
  }
  const both = await ask({estimateMode:'upper'});
  assert.equal(both.estimate, high.estimate);
  assert.deepEqual(both.results, high.results);
  const peak = await ask({peakLevel:base.level+.1,estimateMode:'upper'});
  const samePeak = await ask({peakLevel:base.level+.1+liftStars/params.pub_scale_a});
  assert.deepEqual(peak.results, samePeak.results);
  assert.deepEqual(peak.estimate, samePeak.estimate);
  const lazer = await ask({client:'lazer'});
  assert.deepEqual(lazer.ratio, {deltaU:0,count:0});
  assert.notEqual(lazer.estimate.total, normal.estimate.total);
  assert.ok((await ask({peakLevel:base.level + .1})).estimate.total > normal.estimate.total);
  assert.equal((await ask()).estimate, normal.estimate);
  const imported = buildPpHistory(history.map(p => ({...finish,...p})),20000);
  const nmOnly = await ask({query:'193127'}, {params,profile:base,plays:history,liftStars,history:imported});
  assert.equal(nmOnly.scope,'nm');
  assert.equal(nmOnly.earned.count,1);
  const nmRow = nmOnly.results.find(row => row.bid===193127);
  assert.equal(nmRow.bidPb.mod,'nm');
  near(nmRow.pb.pp,nmOnly.earned.weighted);
  assert.ok(nmOnly.estimate.total>=nmOnly.earned.total);
  const full = await ask({loadRates:true});
  assert.equal(full.scope, 'all');
  assert.equal(full.ratio.count, 3);
  assert.ok(full.ratio.deltaU > 0);
  assert.equal(full.earned.count,1);
  assert.ok(full.earned.total>nmOnly.earned.total && full.estimate.total>=full.earned.total);
  const loaded = await ask({query:'193127'});
  const nmAfter = loaded.results.find(row => row.bid===193127);
  assert.deepEqual(nmAfter.pb,nmRow.pb);
  assert.deepEqual(nmAfter.bidPb,{pp:full.earned.weighted,mod:'dt'});
  assert.equal(nmAfter.netGain,0);
  const gain = await ask({mod:'all',sort:'gain'});
  const next = await ask({mod:'all',sort:'gain',page:2});
  for (const page of [gain,next]) {
    assert.equal(page.scanned,55988);
    assert.equal(page.sort,'gain');
    assert.equal(page.earned,full.earned);
    assert.equal(page.estimate,full.estimate);
    assert.ok(page.results.every(r => r.netGain>0));
  }
  assert.ok(gain.results.at(-1).netGain>=next.results[0].netGain);
  assert.deepEqual((await ask()).results,full.results);
  const other = await ask({client:'lazer',sort:'gain'});
  assert.equal(other.sort,'pp');
  assert.equal(other.earned.count,0);
  assert.ok(other.results.every(r => r.pb===null && r.bidPb===null && r.netGain===null));
  assert.equal((await ask({estimateMode:'upper'})).earned,full.earned);
  assert.equal((await ask({mod:'dt'})).estimate, full.estimate);
  const reset = await ask({}, {params,profile:base,plays:[],liftStars:.89});
  assert.deepEqual(reset.ratio, {deltaU:0,count:0});
  assert.equal(reset.earned.count,0);
  assert.ok(reset.estimate.total > full.estimate.total);
  const resetUpper = await ask({estimateMode:'upper',client:'lazer',mod:'dt'});
  const resetLifted = await ask({peakLevel:base.level+.89/params.pub_scale_a,client:'lazer',mod:'dt'});
  assert.deepEqual(resetUpper.results,resetLifted.results);
  assert.deepEqual(resetUpper.estimate,resetLifted.estimate);
  // Exercise the actual worker fetch and the pre-lift lookup on a real map.
  const catalogue = await createPpLibrary()('nm');
  const target = catalogue.find(m => m.bid === first.bid);
  const lastAcc = .992;
  const recent = new Map([[target.playedKey, {lastAcc,lastTs:1}]]);
  const query = String(first.bid);
  const updated = await ask({query}, {params,profile:base,plays:[],history:recent,liftStars});
  const median = predictRetry({...retryModel,D:{}}, {mu:first.acc,nowSec:2,history:{n:1,lastTs:1,lastAcc}}).acc;
  const after = updated.results.find(x => x.bid === first.bid);
  near(after.acc, median);
  assert.notEqual(after.acc, first.acc);
  const raised = await ask({query,estimateMode:'upper'});
  near(raised.results.find(x => x.bid === first.bid).acc,
    evaluateM1(invertM1(median, params) + target.rating.s * Math.exp(base.beta) * liftStars / params.pub_scale_a, params));
  assert.equal((await ask({query})).estimate,updated.estimate);
  const sameLevel = await ask({query,peakLevel:base.level});
  near(sameLevel.results.find(x => x.bid===first.bid).acc,first.acc);
  assert.deepEqual(sameLevel.estimate,reset.estimate);
  assert.notEqual(sameLevel.estimate,updated.estimate);
  assert.deepEqual((await ask({query})).results,updated.results);
  const expiry = (10+90*86400+1)*1000;
  const old = new Map([[target.playedKey,{lastAcc:.9,lastTs:10,stable:{v1:.9,app:.86}}]]);
  const before = await ask({query,nowMs:expiry-1},{params,profile:base,plays:[],history:old,liftStars});
  assert.ok(before.results.find(x => x.bid===first.bid).acc<first.acc);
  const beforeLazer = await ask({query,client:'lazer',nowMs:expiry-1});
  assert.deepEqual((await ask({query,nowMs:expiry-1})).results,before.results);
  const afterExpiry = await ask({query,nowMs:expiry});
  assert.equal(afterExpiry.earned,before.earned);
  assert.notEqual(afterExpiry.estimate,before.estimate);
  near(afterExpiry.results.find(x => x.bid===first.bid).acc,first.acc);
  assert.deepEqual(afterExpiry.estimate,reset.estimate);
  const afterLazer = await ask({query,client:'lazer',nowMs:expiry});
  assert.ok(afterLazer.results.find(x => x.bid===first.bid).acc > beforeLazer.results.find(x => x.bid===first.bid).acc);
  assert.equal((await ask({query,nowMs:expiry+1000})).estimate,afterExpiry.estimate);
  const restored = await ask({query},{params,profile:base,plays:[],liftStars});
  near(restored.results.find(x => x.bid === first.bid).acc, first.acc);
  assert.equal(restored.earned.count,0);
  // A populated leaderboard exercises the binary search on every all-Mod candidate.
  const many = new Map(catalogue.slice(0,1200).map(m => [m.playedKey,{stable:{v1:.96,app:.93}}]));
  const scored = await ask({mod:'all'},{params,profile:base,plays:[],history:many,liftStars});
  const sorted = await ask({mod:'all',sort:'gain'});
  const paged = await ask({mod:'all',sort:'gain',page:2});
  assert.equal(scored.earned.count,1200);
  assert.equal(sorted.earned,scored.earned);
  assert.equal(paged.estimate,scored.estimate);
  assert.equal(paged.scanned,55988);
  assert.ok(paged.results.length===30 && paged.results.every(r => r.netGain>0));
  t.diagnostic('55988 candidates, 1200 earned, gain sort ' + sorted.ms.toFixed(2) +
    ' ms, page 2 ' + paged.ms.toFixed(2) + ' ms');
  const pub = normalizeParams({...params,star_field:'star_pub'});
  const state = {params:pub,profile:null,plays:[],liftStars};
  const preview = await ask({estimateMode:'upper',target:4},state);
  const equivalent = await ask({target:4+liftStars});
  assert.deepEqual(preview.results,equivalent.results);
  assert.deepEqual(preview.estimate,equivalent.estimate);
});
