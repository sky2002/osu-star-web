import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {
  buildRetryIndex, cleanRetryPlays, formatRetryAge, loadRetryModel, predictFromLastAcc, predictRetry, retryKey,
} from '../docs/js/v5/retry-predictor.js';
import {createChartRetry, retryDisplay} from '../docs/js/v5/chart-retry.js';
import {normalizeParams, predictAccuracy} from '../docs/js/v5/personal-predictor.js';
import {convertV1G2c, playedKey} from '../docs/pp/ratio.js';
import {estimateTotalPp, neutralProfile, rankPp} from '../docs/pp/recommend.js';
import {buildPpHistory} from '../docs/pp/history.js';

const assets = new URL('../docs/js/v5/model/', import.meta.url);
const bytes = await readFile(new URL('retry-familiarity.json', assets));
const model = JSON.parse(bytes);
const params = normalizeParams(JSON.parse(await readFile(new URL('frozen_v5_plugin_params.json', assets))));
const research = file => process.env.V5_REFERENCE_ROOT
  ? pathToFileURL(join(process.env.V5_REFERENCE_ROOT, file))
  : new URL('../../osu-diff/' + file, import.meta.url);
const script = research('analysis/replay-familiarity-r1/familiarity.mjs');
const lookup = research('data/cache/replay-familiarity-r1/lookup-with-probes.json');
const reference = existsSync(script) ? await import(script) : null;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, a + ' vs ' + b);
const nowSec = 1800000000;
const md5 = 'af'.repeat(16);
const finish = {md5, rate:1, at:(nowSec - 900) * 1000, acc:98, source:'stable'};
const history = {n:1, lastTs:nowSec - 900, lastAcc:.98};
const forecast = (mu, lastAcc, age, n = 1) => predictRetry(model, {
  mu, nowSec, history:{lastAcc, lastTs:nowSec - age, n},
});

test('D lookup contains only numeric aggregates and matches frozen 96.50% examples', () => {
  assert.deepEqual(Object.keys(model).sort(), ['B','D','S','ages','edges','prior','scores','source','version']);
  assert.equal(model.version, 'replay-familiarity-r1-d');
  assert.equal(model.source, 'replay-familiarity-r1/lookup-with-probes.json');
  assert.ok(bytes.length < 35 * 1024);
  for (const [table, length] of [[model.B,3], [model.S,4], [model.D,4]]) {
    for (const [key, cell] of Object.entries(table)) {
      assert.match(key, /^\d+,\d+(,\d+)?$/);
      assert.equal(cell.length, length);
      assert.ok(cell.every(Number.isFinite));
    }
  }
  // Predictions from the full research lookup, in percentage points.
  for (const [last, lo, med, hi] of [
    [.94, 92.24407397195054, 95.39232285978372, 97.39930168202521],
    [.96, 95.75475545938714, 96.739143287677, 97.73275624311879],
    [.98, 96.79284082491456, 97.89813488127457, 98.6238233721724],
  ]) {
    const p = forecast(.965, last, 900);
    near(p.lo * 100, lo);
    near(p.acc * 100, med);
    near(p.hi * 100, hi);
    assert.deepEqual(p, {lo:p.lo, acc:p.acc, hi:p.hi, baseAcc:.965, delta:p.acc - .965,
      n:1, lastAcc:last, ageSec:900});
    assert.deepEqual(forecast(.965, last, 900, 50), {...p, n:50});
  }
  assert.equal(forecast(0, 0, 900).lo, 0);
  assert.equal(forecast(1, 1, 900).hi, 1);
});

test('PP last-ACC median and chart D match the research predictor at bucket boundaries', async t => {
  // The frozen examples above also run on standalone checkouts.
  if (!reference || !existsSync(lookup)) return t.skip('Sibling research files unavailable');
  const full = JSON.parse(await readFile(lookup));
  for (const k of ['edges','ages','scores','prior']) assert.deepEqual(model[k], full[k]);
  for (const k of ['B','S','D']) {
    assert.deepEqual(Object.keys(model[k]).sort(), Object.keys(full[k]).sort());
    for (const [key, cell] of Object.entries(full[k])) {
      cell.forEach((value, i) => near(model[k][key][i], value));
    }
  }
  const ages = [1, 900, ...full.ages.flatMap(c => [c - 1, c, c + 1])];
  const mus = [0, .85, .965, 1, ...full.edges.slice(1, -1).flatMap(c => [c - 1e-9, c])];
  let error = 0, count = 0;
  for (const mu of mus) {
    const lasts = new Set([0, .94, .96, .98, 1]);
    for (const cut of full.scores) {
      const at = mu + cut * (1 - mu + .005);
      for (const a of [at - 1e-9, at, at + 1e-9]) if (a >= 0 && a <= 1) lasts.add(a);
    }
    for (const last of lasts) for (const age of ages) {
      const {lo, acc, hi} = forecast(mu, last, age);
      const {S, D:expected} = reference.predict(full, {mu, last, age, n:1});
      near(predictFromLastAcc(model, mu, last) * 100, S[1]);
      for (const [i, value] of [lo, acc, hi].entries()) {
        error = Math.max(error, Math.abs(value * 100 - expected[i]));
        count++;
      }
    }
  }
  t.diagnostic(count + ' D quantiles, max absolute error in percentage points = ' + error);
  assert.ok(error < 1e-12);
});

test('only real finishes enter the index, with exact rates and last-second ties in any order', () => {
  const invalid = [
    {source:'manual'}, {sourceKind:'manual'}, {incomplete:true}, {excluded:true}, {needsReplay:true},
    {total:12}, {total:11, verifiedTotal:12}, {at:0}, {at:-1}, {at:NaN}, {at:Infinity}, {at:'200000'},
    {md5:undefined}, {md5:'g'.repeat(32)}, {md5:md5.slice(1)}, {rate:0}, {rate:NaN}, {rate:-.5},
    {rate:Infinity}, {rate:'1'}, {acc:-.001}, {acc:100.01}, {acc:NaN}, {acc:null}, {acc:'97'},
  ].map(patch => ({...finish, ...patch}));
  assert.deepEqual(cleanRetryPlays([null, ...invalid]), []);
  const rows = [
    {...finish, at:finish.at + 882, md5:md5.toUpperCase(), source:'lazer', total:22, verifiedTotal:22},
    {...finish, at:finish.at - 1000, acc:85}, {...finish, rate:1.00000001, acc:.94},
    {...finish, rate:1.0000001, acc:1}, {...finish, rate:1.5, acc:0},
    {...finish, at:nowSec * 1000}, {...finish, at:(nowSec + 1) * 1000},
  ];
  const clean = cleanRetryPlays([...invalid, ...rows]);
  assert.equal(clean.length, rows.length);
  assert.deepEqual(clean[0], {md5, rate:1, at:finish.at, acc:.98});
  for (const list of [rows, rows.toReversed()]) {
    const index = buildRetryIndex([...invalid, ...list], nowSec * 1000 + 999);
    assert.equal(index.size, 3);
    const h = index.get(md5 + '@10000000');
    assert.deepEqual(h, {n:3, lastTs:nowSec - 900, lastAcc:.96});
    assert.equal(index.get(retryKey(md5, 1.0000001)).lastAcc, 1);
    assert.equal(index.get(retryKey(md5, 1.5)).lastAcc, 0);
    if (reference) {
      const earlier = reference.historyAt(clean.map(p => ({...p, ts:p.at / 1000})), {md5, rate:1, ts:nowSec});
      assert.deepEqual(earlier, {n:h.n, last:h.lastAcc, age:nowSec - h.lastTs});
    }
  }
});

test('verified journal ACC at or below 1% stays a percentage until normalized once', () => {
  for (const acc of [0, 47 * 100 / 4757, 1, 98]) {
    const plays = [{...finish, total:4757, verifiedTotal:4757, acc}];
    const clean = cleanRetryPlays(plays);
    assert.equal(clean[0].acc, acc / 100);
    for (const rows of [plays, clean]) {
      const h = buildRetryIndex(rows, nowSec * 1000).get(retryKey(md5, 1));
      assert.equal(h.lastAcc, acc / 100);
      assert.deepEqual(predictRetry(model, {mu:.965, nowSec, history:h}), forecast(.965, acc / 100, 900));
    }
  }
});

test('missing or invalid history and invalid priors yield no estimate', () => {
  for (const mu of [null, Infinity, NaN, -.01, 1.001, '0.96']) {
    assert.equal(predictRetry(model, {mu, nowSec, history}), null);
  }
  for (const h of [null, undefined, {...history, n:0}, {...history, lastAcc:98},
    {...history, lastTs:nowSec}, {...history, lastTs:nowSec + 1}]) {
    assert.equal(predictRetry(model, {mu:.96, nowSec, history:h}), null);
  }
  assert.equal(predictRetry(null, {mu:.96, nowSec, history}), null);
  assert.deepEqual([10,900,10800,432000,5184000].map(formatRetryAge),
    ['刚刚','15 分钟前','3 小时前','5 天前','2 个月前']);
});

test('model requests are shared and a missing, corrupt or offline response falls back safely', async () => {
  let calls = 0;
  const fetchImpl = async url => {
    calls++;
    assert.equal(String(url), String(new URL('retry-familiarity.json', assets)));
    return new Response(bytes);
  };
  const [a,b] = await Promise.all([loadRetryModel({fetchImpl}), loadRetryModel({fetchImpl})]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.deepEqual(a, model);
  for (const fetchImpl of [async () => { throw Error('offline'); }, async () => new Response(bytes,{status:404}),
    async () => new Response('bad json'), async () => Response.json({...model, D:null})]) {
    assert.equal(await loadRetryModel({fetchImpl}), null);
  }
});

const profile = {...neutralProfile(5, params), count:40, beta:.18, u:[.08,0,0,0]};
function chart(bid, hash = md5, rate = 1) {
  return {bid, mod:rate === .75 ? 'ht' : rate === 1 ? 'nm' : 'dt', rate, sr:5.3, od:8, nObj:800, nLn:350,
    rating:{md5:hash, rate, star_hm:profile.level, star_pub:5, v:[1,0,0,0], s:1.1},
    item:{title:'Fixture ' + bid, artist:'Test', creator:'Test', version:'4K'},
    text:'fixture ' + bid, playedKey:playedKey(hash, rate)};
}
const context = plays => ({model, index:buildRetryIndex(plays, nowSec * 1000), nowSec});

test('PP suppresses only downward corrections from low scores older than 90 whole days', () => {
  const map = chart(1);
  const mu = predictAccuracy(profile,map.rating,{params}).acc;
  const cutoff = 90*86400;
  for (const lastAcc of [.923,.96,.99]) {
    const corrected = predictFromLastAcc(model,mu,lastAcc);
    assert.equal(corrected<mu,lastAcc===.923); // .96 is below mu but raises the median.
    for (const age of [cutoff-1,cutoff,cutoff+1]) {
      const at = (nowSec-age)*1000;
      const history = buildPpHistory([{...finish,at,acc:lastAcc*100,total:800,verifiedTotal:800}],nowSec*1000);
      const options = {history,retryModel:model,nowMs:nowSec*1000+999,minAcc:88};
      const expected = age>cutoff && lastAcc<mu ? Math.max(mu,corrected) : corrected;
      const [row] = rankPp([map],profile,params,options).results;
      near(row.acc,expected);
      near(estimateTotalPp([map],profile,params,options).top1.acc,expected);
      if (age>cutoff && corrected<mu) {
        const raised = {...profile,level:profile.level+.25};
        const [lifted] = rankPp([map],profile,params,{...options,lift:.25}).results;
        near(lifted.acc,predictAccuracy(raised,map.rating,{params}).acc);
      }
    }
  }
});

test('peak forecasts skip the retry table entirely and total PP still keeps the verified score', () => {
  const map = chart(1);
  const history = buildPpHistory([{...finish,total:800,verifiedTotal:800,ratioClient:'stable',
    ratioV1:1,ratioApp:1}],nowSec*1000);
  const unreadable = new Proxy(model,{get:() => assert.fail('peak read the retry model')});
  for (const peakLevel of [profile.level,profile.level+.2]) for (const lift of [0,.25]) {
    const options = {history,retryModel:unreadable,peakLevel,lift,nowMs:nowSec*1000};
    const [row] = rankPp([map],profile,params,options).results;
    const [pure] = rankPp([map],{...profile, level:peakLevel+lift},params,{history}).results;
    assert.deepEqual(row,pure);
    const estimate = estimateTotalPp([map],profile,params,options);
    assert.ok(estimate.top1.pp>row.pp);
    near(estimate.top1.pp,row.pb.pp);
    near(estimate.top1.acc,1);
  }
});

test('PP boost and axis deltas follow V5 even when the last-ACC lookup reverses the sign', () => {
  const map = chart(1);
  // Both sides of a real lookup discontinuity. A lookup on the neutral
  // counterfactual would turn a disadvantage into a boost and vice versa.
  for (const [coeff, lastAcc] of [[-.001,.951], [.001,.96]]) {
    const player = {...profile, u:[coeff,0,0,0]};
    const h = new Map([[map.playedKey,{lastAcc,lastTs:nowSec-900}]]);
    const adjusted = v1 => predictFromLastAcc(model, v1, lastAcc);
    for (const lift of [0,.32]) {
      const raised = {...player, level:player.level + lift};
      const {acc, impacts} = predictAccuracy(raised, map.rating, {params});
      const neutral = predictAccuracy({...raised,u:[0,0,0,0]}, map.rating, {params}).acc;
      if (!lift) assert.ok((adjusted(acc) - adjusted(neutral)) * coeff < 0);
      for (const client of ['stable','lazer']) {
        const options = {client,lift,history:h,retryModel:model,deltaU:.004,minAcc:88,nowMs:nowSec*1000};
        const display = a => convertV1G2c(a,map,client,options.deltaU).display;
        const [row] = rankPp([map],player,params,options).results;
        const boosted = rankPp([map],player,params,{...options,boost:true});
        assert.equal(boosted.total, Number(display(acc) > display(neutral)));
        assert.notEqual(row.acc,display(acc));
        assert.equal(row.impact.label,impacts[0].label);
        near(row.impact.delta,display(acc) - display(neutral));
        if (client === 'lazer') assert.notEqual(row.impact.delta,impacts[0].acc);
      }
    }
  }
});

test('chart retries require a current P1 profile and defer the lookup until an earlier finish matches', () => {
  let reads = 0, loaded = null;
  const opts = {player:profile, method:'P1_prior', usePeak:false, index:context([finish]).index,
    getModel:() => { reads++; return loaded; }};
  for (const patch of [{player:null}, {player:{count:0}}, {index:new Map()}, {usePeak:true},
    {method:'P2_prior_gh'}]) {
    assert.equal(createChartRetry({...opts, ...patch}), null);
  }
  const lookup = createChartRetry(opts);
  for (const hash of [undefined, '', 'bc'.repeat(16)]) assert.equal(lookup(.965, hash, 1, nowSec), null);
  assert.equal(lookup(.965, md5, 1.5, nowSec), null);
  assert.equal(lookup(.965, md5, 1, history.lastTs), null);
  assert.equal(reads, 0);
  assert.equal(lookup(.965, md5, 1, nowSec), null);
  assert.equal(reads, 1);
  loaded = model;
  assert.deepEqual(lookup(.965, md5.toUpperCase(), 1, nowSec), forecast(.965, .98, 900));
});

test('original-speed pack estimates and chart retries agree independently of the selected rate and axes', () => {
  const map = chart(1);
  const prior = predictAccuracy(profile, map.rating, {params, method:'P1_prior'});
  const before = structuredClone(prior);
  const index = context([{...finish, acc:91}, {...finish, rate:1.5, acc:99}]).index;
  const lookup = createChartRetry({player:profile, method:'P1_prior', index, getModel:() => model});
  const pack = lookup(prior.acc, md5, 1, nowSec);
  const dt = lookup(prior.acc, md5, 1.5, nowSec);
  assert.equal(pack.lastAcc, .91);
  assert.equal(dt.lastAcc, .99);
  assert.ok(pack.acc < .96 && prior.acc > .96 && dt.acc > prior.acc);
  assert.deepEqual(lookup(prior.acc, md5, 1, nowSec), pack);
  assert.deepEqual(retryDisplay(pack, map, false), {
    acc:pack.acc, baseAcc:prior.acc, lo:pack.lo, hi:pack.hi,
  });
  assert.deepEqual(prior, before);
});

test('lazer 305 converts the chart median, baseline and both D bounds with the same OD, axes and ratio', () => {
  const repeat = Object.freeze(forecast(.965, .98, 900));
  for (const rate of [.75, 1, 1.5]) {
    const map = chart(1, md5, rate);
    map.od = 9.5;
    map.rating.v = [.8, -.4, .36, -.5];
    for (const deltaU of [-.004, 0, .006]) {
      const shown = retryDisplay(repeat, map, true, deltaU);
      for (const key of ['acc', 'baseAcc', 'lo', 'hi']) {
        near(shown[key], convertV1G2c(repeat[key], map, 'lazer', deltaU).display);
      }
      assert.ok(shown.lo < shown.acc && shown.acc < shown.hi);
      assert.notEqual(shown.hi - shown.lo, repeat.hi - repeat.lo);
    }
  }
  assert.equal(repeat.lastAcc, .98);
});
