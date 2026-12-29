import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {
  AXES, createPriorScorer, exportAnonymousProfile, fitProfile, historicalPeak,
  impactLabel, importAnonymousProfile, normalizeParams, predictAccuracy, profileAtPeak, publicLevel,
} from '../docs/js/v5/personal-predictor.js';
import {offsetProfile, recalibrate, restoreProfile} from '../docs/tizhi/js/v5-calibration.js';
import {createPpLibrary, estimateTotalPp, neutralProfile, playedKeys, rankPp} from '../docs/pp/recommend.js';
import {
  hitCountForClient, maniaPp, v1ToLazerDisplayAcc, v1ToPpAcc,
} from '../docs/js/pp-math.js';
import {fitProfile as pluginFit} from '../tosu/predictor.js';
import {parseProfile} from '../tosu/profiles.js';

const asset = path => readFile(new URL('../docs/' + path, import.meta.url));
const params = normalizeParams(JSON.parse(await asset('js/v5/model/frozen_v5_plugin_params.json')));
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

test('both clients use ScoreV1 → 320 accuracy and the matching length bonus and display ACC', () => {
  const player = {...base, u:[.1,0,0,0]};
  for (const speed of [.75,1,1.5]) {
    const candidate = map(0, speed);
    const v1 = predictAccuracy(player, candidate.rating, {params}).acc;
    const scores = [];
    for (const client of ['stable','lazer']) {
      const row = rankPp([candidate], player, params, {client}).results[0];
      const hits = hitCountForClient(candidate.nObj, candidate.nLn, client);
      assert.equal(hits, client === 'lazer' ? 1150 : 800);
      near(row.pp, maniaPp(candidate.sr, v1ToPpAcc(v1, {client, rate:speed}), hits));
      near(row.acc, client === 'lazer' ? v1ToLazerDisplayAcc(v1) : v1);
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
  assert.ok(acc > .87 && acc < .88 && maniaPp(hard.sr, v1ToPpAcc(acc), hard.nObj) > 0);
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
  const first = maniaPp(7, v1ToPpAcc(.96, {rate:.75}), 800);
  const second = maniaPp(5.3, v1ToPpAcc(.96, {rate:1.5}), 800);
  const third = maniaPp(5.3, v1ToPpAcc(.96), 800);
  assert.equal(result.count, 3);
  assert.deepEqual(result.top1, {pp:first, mod:'ht', bid:ht.bid, title:ht.item.title, acc:.96});
  assert.deepEqual(result.top100, {rank:3, pp:third, mod:'nm'});
  assert.deepEqual(result.modCounts, {ht:1, nm:1, dt:1});
  near(result.weighted, first + .95 * second + .95 ** 2 * third);
  near(result.bonus, 416.6667 * (1 - .995 ** 3));
  near(result.total, result.weighted + result.bonus);
  assert.deepEqual(estimateTotalPp([...list].reverse(), base, params), result);
});

test('BP100 and mod counts stop at 100, bonus stops at 1000 but count keeps growing', () => {
  const list = Array.from({length:1001}, (_, i) =>
    i < 901 ? {...map(i), sr:3} : i === 901 ? map(i,.75) : {...map(i,1.5), sr:6});
  const dt = maniaPp(6, v1ToPpAcc(.96, {rate:1.5}), 800);
  const bp100 = maniaPp(5.3, v1ToPpAcc(.96, {rate:.75}), 800);
  const nm = maniaPp(3, v1ToPpAcc(.96), 800);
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
  near(lazer.top1.acc, v1ToLazerDisplayAcc(current.top1.acc));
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
        pp:maniaPp(map.sr, v1ToPpAcc(acc, {rate:map.rate}), map.nObj)};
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
