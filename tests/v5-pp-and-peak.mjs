import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {scoreRealm} from './realm-fixture.mjs';
import {zipSync} from '../docs/vendor/fflate/fflate.mjs';
import {
  AXES, createPriorScorer, exportAnonymousProfile, fitProfile, historicalPeak,
  impactLabel, importAnonymousProfile, normalizeParams, predictAccuracy, profileAtPeak, publicLevel,
} from '../docs/js/v5/personal-predictor.js';
import {offsetProfile, recalibrate, restoreProfile} from '../docs/tizhi/js/v5-calibration.js';
import {addManualPlays, importHistory, refreshHistory} from '../docs/tizhi/js/v5-import.js';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createPpLibrary, estimateTotalPp, neutralProfile, playedKeys, rankPp} from '../docs/pp/recommend.js';
import {estimatePersonalDeltaU, liftForParams, UPPER_LIFT} from '../docs/pp/ratio.js';
import {convertV1G2c, expectedGapG2c, lazerAccuracy, localLazerDeltaU} from '../docs/js/v5/rates.js';
import {
  gapCoeffsFor, gapSqrtRaw, hitCountForClient, lazerDisplayAccFromCounts, maniaCustomAccFromCounts,
  maniaPp, resetPpIndexCache, scoreV1AccFromCounts,
} from '../docs/js/pp-math.js';
import {fitProfile as pluginFit} from '../tosu/predictor.js';
import {parseProfile} from '../tosu/profiles.js';

const asset = path => readFile(new URL('../docs/' + path, import.meta.url));
const params = normalizeParams(JSON.parse(await asset('js/v5/model/frozen_v5_plugin_params.json')));
const bridgeUrl = new URL('../../osu-diff/analysis/pp-ratio-pb-r1/bridge.mjs', import.meta.url);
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
    ...(db ? [int(-1)] : [int(1),int(0,1)]), Buffer.alloc(8),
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

test('G2c and B1 match the locked bridge, including clipped charts, both clients and both star scales', t => {
  // Frozen outputs from the sibling experiment also run on stand-alone checkouts.
  const vectors = [
    [1, -1.25, [.8,-.7,2.2,2.07], .89, .003, .8333853740523985, .8491647737484163, .8792891209831911],
    [.75, 7, [-2,1,-.7,.4], .99, -.007, .9832403511020469, .9803312979446288, .9874639470018698],
    [1.5, 16, [4,-3.1,.56,1.01], .94, .04, .8980695836403663, .8986577592683868, .9291561335785932],
  ];
  assert.equal(UPPER_LIFT, .3756876729703927);
  assert.equal(liftForParams(params), UPPER_LIFT);
  const pub = normalizeParams({...params, star_field:'star_pub'});
  near(liftForParams(pub), UPPER_LIFT * pub.pub_scale_a);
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
    const high = estimateTotalPp(groups.flat(), profile, params, {...opts, upper:true});
    check(normal.total, typical);
    check(high.total, upper);
    assert.ok(high.total > normal.total && high.top1.pp > normal.top1.pp);
    assert.deepEqual(estimateTotalPp(groups.flat(), profile, params, {...opts, upper:false}), normal);
    assert.deepEqual(estimateTotalPp(groups.flat(), {...profile,level:5}, pub, {...opts, upper:true}),
      estimateTotalPp(groups.flat(), {...profile,level:5 + UPPER_LIFT * pub.pub_scale_a}, pub, opts));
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
  assert.equal(await library('ht'), ht);
  assert.equal(await library('dt'), dt);
  assert.deepEqual(paths.filter(p => p.includes('by-md5')).map(p => p.split('/').pop()).sort(),
    Array.from('0123456789abcdef', c => c + '.bin.gz'));
  for (const file of ['pp-index.json.gz','lookup.bin.gz','catalog-metadata.json.gz']) {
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
    const grouped = [...Map.groupBy(all, m => m.bid).values()];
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
        const {total} = estimateTotalPp(all, player, params, {client,deltaU:du,upper});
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
      return {bid:map.bid, mod:map.mod, rate:map.rate, acc,
        pp:maniaPp(map.sr, (bridge?.convert ?? convertV1G2c)(acc, map, 'stable').app, map.nObj)};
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
  const normal = await ask({}, {params,profile:base,plays:history});
  assert.equal(normal.ratio.count, 1);
  assert.ok(normal.ratio.deltaU < 0);
  const high = await ask({estimateMode:'upper',estimateOnly:true});
  assert.equal(high.results, undefined);
  assert.ok(high.estimate.total > normal.estimate.total);
  for (const patch of [{page:2}, {query:'absent'}, {boost:true}, {estimateMode:'typical',estimateOnly:true}]) {
    const cached = await ask(patch);
    assert.equal(cached.estimate, normal.estimate);
    assert.equal(cached.ratio, normal.ratio);
  }
  const both = await ask({estimateMode:'upper'});
  assert.equal(both.estimate, high.estimate);
  assert.deepEqual(both.results, normal.results);
  const lazer = await ask({client:'lazer'});
  assert.deepEqual(lazer.ratio, {deltaU:0,count:0});
  assert.notEqual(lazer.estimate.total, normal.estimate.total);
  assert.ok((await ask({peakLevel:base.level + .1})).estimate.total > normal.estimate.total);
  assert.equal((await ask()).estimate, normal.estimate);
  const full = await ask({loadRates:true});
  assert.equal(full.scope, 'all');
  assert.equal(full.ratio.count, 3);
  assert.ok(full.ratio.deltaU > 0);
  assert.equal((await ask({mod:'dt'})).estimate, full.estimate);
  const reset = await ask({}, {params,profile:base,plays:[]});
  assert.deepEqual(reset.ratio, {deltaU:0,count:0});
  assert.ok(reset.estimate.total > full.estimate.total);
});
