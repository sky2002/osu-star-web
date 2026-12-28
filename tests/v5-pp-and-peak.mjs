import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {
  AXES, createPriorScorer, exportAnonymousProfile, fitProfile, historicalPeak,
  importAnonymousProfile, normalizeParams, predictAccuracy, publicLevel,
} from '../docs/js/v5/personal-predictor.js';
import {offsetProfile, recalibrate, restoreProfile} from '../docs/tizhi/js/v5-calibration.js';
import {createPpLibrary, neutralProfile, playedKeys, rankPp} from '../docs/pp/recommend.js';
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
    bid:i + 1, mod:rate === 1 ? 'nm' : 'dt', rate, sr:5.3, nObj:800, nLn:350, od:8,
    playedKey:md5 + '@' + rate * 100, text:'artist chart ' + i, item:{title:'Test', creator:'Artist'},
    rating:{star_pub:5, star_hm:base.level, v, s:1.1, rate, md5},
  };
}
const maps = AXES.map((_, i) => map(i));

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
  for (const speed of [1,1.5]) {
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

test('played is exact MD5 × rate, and the 88% safety floor survives a relaxed caller threshold', () => {
  const pair = [map(0,1), map(0,1.5)];
  const played = playedKeys([{md5:md5.toUpperCase(),rate:1}, {md5,rate:1.25}]);
  const {results} = rankPp(pair, base, params, {played});
  assert.deepEqual(results.map(r => r.mod), ['dt']);
  assert.equal(rankPp(pair, base, params, {minAcc:99}).total, 0);
  const hard = map(1);
  hard.rating.star_hm += .88;
  hard.sr = 20;
  const acc = predictAccuracy(base, hard.rating, {params}).acc;
  assert.ok(acc > .87 && acc < .88 && maniaPp(hard.sr, v1ToPpAcc(acc), hard.nObj) > 0);
  for (const client of ['stable','lazer']) {
    assert.equal(rankPp([hard], base, params, {minAcc:0, client}).total, 0);
  }
});

test('real W8 × PP join, exact DT out11, lazy 16 shards, filters, ordered pages and full P1 parity', async t => {
  const paths = [];
  const library = createPpLibrary({fetchImpl:async url => {
    const file = new URL(url);
    paths.push(file.pathname);
    return new Response(await readFile(file));
  }});
  const nm = await library('nm');
  assert.equal(nm.length, 18660);
  assert.equal(paths.filter(p => p.includes('by-md5')).length, 0);
  const [dt, all] = await Promise.all([library('dt'), library('all')]);
  assert.equal(dt.length, 18664);
  assert.equal(all.length, 37324);
  assert.equal(await library('dt'), dt);
  assert.equal(paths.filter(p => p.includes('by-md5')).length, 16);
  for (const file of ['pp-index.json.gz','lookup.bin.gz','catalog-metadata.json.gz']) {
    assert.equal(paths.filter(p => p.endsWith(file)).length, 1);
  }
  const target = dt.find(row => row.bid === 193127);
  const binary = gunzipSync(await asset('js/v5/model/catalog/by-md5/' + target.rating.md5[0] + '.bin.gz'));
  const offset = binary.indexOf(Buffer.from(target.rating.md5, 'hex')) + 18 + 4 * 44;
  const values = Array.from({length:11}, (_, i) => binary.readFloatLE(offset + 4*i));
  assert.deepEqual(target.rating.v, values.slice(5,9));
  assert.equal(target.rating.star_hm, values[1]);
  assert.equal(target.rating.star_pub, values[0]);
  assert.equal(target.rating.s, values[9]);
  assert.equal(target.sr, 2.83352);
  const player = {...base, u:[.2,-.05,.08,-.15]};
  const score = createPriorScorer(player, params);
  for (const map of all) {
    near(score(map.rating), predictAccuracy(player, map.rating, {params}).acc);
  }
  const filtered = rankPp(all, player, params, {query:'Ｒａｉｌｇｕｎ  djpop', played:playedKeys([nm[0].rating])});
  assert.ok(filtered.results.some(r => r.bid === 193127 && r.mod === 'dt'));
  assert.ok(!filtered.results.some(r => r.bid === 193127 && r.mod === 'nm'));
  for (const list of [nm, dt, all]) {
    const first = rankPp(list, player, params);
    const second = rankPp(list, player, params, {page:2});
    const rows = first.results.concat(second.results);
    const reference = list.map(map => {
      const acc = score(map.rating);
      return {bid:map.bid, mod:map.mod, rate:map.rate, acc,
        pp:maniaPp(map.sr, v1ToPpAcc(acc, {rate:map.rate}), map.nObj)};
    }).filter(r => r.acc >= .95).sort((a,b) => b.pp-a.pp || a.bid-b.bid || a.rate-b.rate);
    assert.equal(first.total, reference.length);
    const identity = r => [r.bid, r.mod, r.pp];
    assert.deepEqual(rows.map(identity), reference.slice(0,60).map(identity));
    assert.equal(rows.length, 60);
    assert.equal(new Set(rows.map(r => r.bid + r.mod)).size, 60);
    assert.ok(rows.every((row,i) => row.rank === i+1 && row.acc >= .95 && (!i || row.pp <= rows[i-1].pp)));
    t.diagnostic(list.length + ' candidates, ' + second.ms.toFixed(2) + ' ms including sorting and explanations');
  }
});
