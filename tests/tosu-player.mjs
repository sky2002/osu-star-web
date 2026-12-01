// Unit tests for level from finished plays and expected accuracy.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { validateLadder, ladderStar } from '../docs/js/acc-ladder.js';
import { player } from './tosu-source.mjs';
const { scoreV1Acc, playLevel, expectedAcc, estimateLevel, fmtExpectedAcc, predictView, TOO_HARD, kmReadings, historyCutoff } = player;

const P = validateLadder(JSON.parse(fs.readFileSync(new URL('../docs/model/acc-ladder.json', import.meta.url), 'utf8')));

test('ScoreV1 acc from tosu hit counts', () => {
  assert.equal(scoreV1Acc({ geki: 10, 300: 0, katu: 0, 100: 0, 50: 0, 0: 0 }), 100);
  assert.equal(scoreV1Acc({ geki: 1, 300: 1, katu: 1, 100: 1, 50: 1, 0: 1 }), (300 * 2 + 200 + 100 + 50) / (300 * 6) * 100);
  assert.equal(scoreV1Acc({}), null);
});

test('96 % on a chart reads as the chart star; forward and backward ladder agree', () => {
  for (const rate of [1, 1.5, 0.75]) {
    for (const star of [2, 4.5, 6.3, 8]) {
      assert.ok(Math.abs(playLevel(P, star, 96, rate) - star) < 1e-12);
      for (const t of [86, 90, 93, 97, 98.5]) {
        const L = playLevel(P, star, t, rate);
        assert.ok(Math.abs(L - ladderStar(P, star, t, rate)) < 1e-12);
        assert.ok(Math.abs(expectedAcc(P, L, star, rate) - t) < 1e-9, `${rate} ${star} ${t}`);
      }
    }
  }
});

test('higher level -> higher expected acc; harder chart -> lower expected acc', () => {
  assert.ok(expectedAcc(P, 6, 5) > expectedAcc(P, 5, 5));
  assert.ok(expectedAcc(P, 6, 6) < expectedAcc(P, 6, 5));
});

test('ties, all censored, exact half, and missing upper tail', () => {
  const km = pairs => kmReadings(pairs.map(([level, censored]) => ({level, censored})));
  const mix = km([[3,false],[3,true],[4,false],[5,true]]);
  assert.deepEqual(mix, [{value:3,bound:false},{value:4,bound:false},{value:5,bound:true}]);
  assert.deepEqual(km([[2,true],[8,true]])[1], {value:8,bound:true});
  assert.equal(km([[2,false],[3,false]])[1].value, 2);
});

test('full precision at 99.8%, poor runs, 60 days, 20-play extension, minimum 3, and shared timestamp', () => {
  const day = 86400000;
  const row = (n, acc=96) => ({at:n*day, star:5, acc});
  const played = Array.from({length:40}, (_, i) => row(i));
  assert.equal(historyCutoff(played), -21*day);
  assert.equal(estimateLevel(P, played, 2*day).level, null);
  assert.equal(estimateLevel(P, [...played,row(25,100),row(26,100)], 25*day).used.length, 25);
  const distant = [...played.slice(0,26),row(200),row(7,99.7999)];
  const e = estimateLevel(P, distant);
  assert.equal(e.used.length, 21);
  assert.equal(e.used.filter(p => p.at === 7*day).length, 2);
  assert.equal(e.used.find(p => p.acc === 99.7999).censored, false);
  assert.equal(estimateLevel(P, [...played,row(45,99.8)]).used.find(p => p.acc === 99.8).censored, true);
  assert.equal(estimateLevel(P, [row(8,82),row(9,99.2)]).used.length, 2);
  assert.equal(estimateLevel(P, [{star:5, acc:96}, {...row(1),reliable:false},row(1,101)]).used.length, 0);
  const capped = estimateLevel(P, played.map(p => ({...p,acc:100})));
  assert.equal(capped.lowerBound, true);
  assert.equal(capped.hi, null);
});

test('expected acc text', () => {
  assert.equal(fmtExpectedAcc(P, 94.26), '94.3%');
  assert.equal(fmtExpectedAcc(P, 80), '低于 85%');
  assert.equal(fmtExpectedAcc(P, 99.9), '高于 99.5%');
});

test('uneven histories retain two different radii and give the same point as before', () => {
  const history = [4, 4, 4.1, 4.2, 4.3, 4.4, 6, 6].map((star, i) => ({star, acc: 96, at: 1000*i}));
  const band = estimateLevel(P, history);
  const previous = estimateLevel(P, history, Infinity, 'C2');
  assert.equal(band.level, previous.level);
  assert.ok(band.hi - band.level > band.level - band.lo);
  assert.ok(band.hi - band.lo < previous.hi - previous.lo);
});

test('gap guard includes exact equality and omits all numeric accuracy fields', () => {
  const est = { level: 5.5, lo: 4.8, hi: null };
  assert.equal(predictView(P, est, 5.5+TOO_HARD-.001).hi, 100);
  assert.deepEqual(predictView(P, est, 6.5), { gap: 1, tooHard: true });
});
