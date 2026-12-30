import test from 'node:test';
import assert from 'node:assert/strict';
import { accuracyTicks, buildAccCurve, curveSegments } from '../docs/js/v5/acc-curve.js';
import { exampleRating } from '../docs/js/v5/example.js';
import {
  DEFAULT_PARAMS, evaluateM1, predictAccuracy, profileAtPeak, publicLevel,
} from '../docs/js/v5/personal-predictor.js';
import { lazerAccuracy } from '../docs/js/v5/rates.js';

const {pub_scale_a:a, pub_scale_b:b} = DEFAULT_PARAMS;
const internal = stars => (stars - b) / a;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' vs ' + expected);
const rating = {star_hm:internal(6), star_pub:6, s:.84, v:[.8, -.5, .3, .2]};
const player = {
  paramsVersion:DEFAULT_PARAMS.version, count:20, level:internal(5.4),
  u:[.2, -.1, .1, -.2], beta:.25,
  cov6:Array.from({length:36}, (_, i) => i % 7 === 0 ? .04 : 0),
};

test('published ScoreV1 anchor is exactly 96% for measured, rounded and star-only readings', () => {
  for (const map of [exampleRating(.5), exampleRating(1), exampleRating(2),
    {...rating, star_pub:6.000001}, {star_pub:6}, {star_hm:internal(6)}]) {
    const curve = buildAccCurve({rating:map, player:{count:0}});
    assert.equal(curve.anchor, map.star_pub ?? publicLevel(map.star_hm));
    assert.equal(curve.publicAcc(curve.anchor), .96);
    assert.equal(curve.personalAcc, null);
    assert.equal(curve.band, null);
    near(curve.publicAcc(curve.anchor + 1), evaluateM1((map.s ?? 1) / a));
  }
  assert.equal(buildAccCurve({rating:null}), null);
});

test('public and personal ACC rise with level and the domain includes the public tails', () => {
  for (const rate of [.25, .75, 1, 1.5, 4]) {
    const {min, max, publicAcc, personalAcc} = buildAccCurve({rating:exampleRating(rate), player});
    assert.ok(min >= 0 && (min === 0 || publicAcc(min) <= .88));
    assert.ok(publicAcc(max) >= .995);
    for (const acc of [publicAcc, personalAcc]) {
      let last = acc(min);
      for (let i = 1; i <= 200; i++) {
        const next = acc(min + (max - min) * i / 200);
        assert.ok(next >= last && next <= 1);
        last = next;
      }
    }
  }
});

test('ACC labels stay legible on the 196px axis even when a weak skill pulls the floor down', () => {
  assert.deepEqual(accuracyTicks(.88), [100,98,96,94,92,90,88]);
  assert.deepEqual(accuracyTicks(.60), [100,95,90,85,80,75,70,65,60]);
  for (let bottom = 0; bottom <= 88; bottom += 2) {
    const ticks = accuracyTicks(bottom / 100);
    assert.equal(ticks[0], 100);
    assert.ok(ticks.includes(90) && ticks.at(-1) >= bottom);
    for (let i = 1; i < ticks.length; i++) {
      assert.ok((ticks[i-1] - ticks[i]) * 196 / (100 - bottom) >= 19);
    }
  }
});

test('a steeper chart rotates the public curve around the same 96% anchor', () => {
  const shallow = buildAccCurve({rating:{...rating, s:.45}});
  const steep = buildAccCurve({rating:{...rating, s:1.3}});
  assert.equal(steep.publicAcc(6), shallow.publicAcc(6));
  assert.ok(steep.publicAcc(5) < shallow.publicAcc(5));
  assert.ok(steep.publicAcc(7) > shallow.publicAcc(7));
  assert.ok(shallow.max > steep.max);
});

test('the four-axis dot product shifts the personal crossing, beta changes its slope only', () => {
  const curve = buildAccCurve({rating, player});
  const flat = buildAccCurve({rating, player:{...player, beta:0}});
  const shift = .8 * .2 + (-.5) * (-.1) + .3 * .1 + .2 * (-.2);
  const center = 6 - a * shift;
  near(curve.personalAcc(center), .96);
  near(flat.personalAcc(center), .96);
  assert.ok(curve.personalAcc(center + .5) > flat.personalAcc(center + .5));
  assert.ok(curve.personalAcc(center - .5) < flat.personalAcc(center - .5));
  near(curve.personalAcc(6), evaluateM1(rating.s * Math.exp(player.beta) * shift));
  assert.equal(curve.publicAcc(6), .96);
  const fallback = buildAccCurve({rating:{...rating, star_hm:undefined}, player});
  near(fallback.personalAcc(5), curve.personalAcc(5));
});

test('current and peak pins agree with the selected card predictor, including raw star_hm', () => {
  const map = {...rating, star_pub:6.001};
  const peak = profileAtPeak({...player, peakLevelPub:8.7});
  for (const method of ['P1_prior', 'P2_prior_gh']) {
    for (const profile of [player, peak]) {
      const curve = buildAccCurve({rating:map, player:profile, method});
      near(curve.level, profile === peak ? 8.7 : 5.4);
      assert.equal(curve.personalAcc(curve.level), predictAccuracy(profile, map, {method}).acc);
      near(curve.personalAcc(7), predictAccuracy({...profile, level:internal(7)}, map, {method}).acc);
    }
  }
});

test('the single-play band spans ±0.28 public stars and clips at zero', () => {
  for (const level of [0, .12, 5.4, 15]) {
    const curve = buildAccCurve({rating, player:{...player, level:internal(level)}});
    near(curve.band[0], Math.max(0, level - .28));
    near(curve.band[1], level + .28);
    assert.ok(curve.min >= 0 && curve.min <= curve.band[0] && curve.max >= curve.band[1]);
    if (level < .28) assert.equal(curve.min, 0);
  }
});

test('lazer 305 converts both lines at every inspected level without moving the star scale', () => {
  const map = {od:10.5, rate:1.5, rating};
  const deltaU = .006;
  const v1 = buildAccCurve({...map, player});
  const lazer = buildAccCurve({...map, player, useLazer:true, deltaU});
  assert.deepEqual([lazer.min, lazer.max, lazer.band], [v1.min, v1.max, v1.band]);
  for (const x of [v1.min, v1.anchor, v1.level, 7.35, v1.max]) {
    for (const key of ['publicAcc', 'personalAcc']) {
      assert.equal(lazer[key](x), lazerAccuracy(v1[key](x), map, deltaU).acc);
      assert.ok(lazer[key](x) < v1[key](x));
    }
  }
});

test('solid strokes meet dashed tails exactly at the displayed 90% and 98% on each line', () => {
  for (const useLazer of [false, true]) {
    const curve = buildAccCurve({rating, player, useLazer, od:7, deltaU:.003});
    for (const acc of [curve.publicAcc, curve.personalAcc]) {
      const parts = curveSegments(acc, curve.min, curve.max);
      assert.deepEqual(parts.map(p => p.dashed), [true, false, true]);
      const [left, core, right] = parts;
      assert.equal(left.from, curve.min);
      assert.equal(left.to, core.from);
      near(acc(core.from), .90);
      near(acc(core.to), .98);
      assert.equal(core.to, right.from);
      assert.equal(right.to, curve.max);
    }
  }
  const identity = value => value;
  assert.deepEqual(curveSegments(identity, .90, .98), [{from:.90, to:.98, dashed:false}]);
  assert.deepEqual(curveSegments(identity, .80, .89), [{from:.80, to:.89, dashed:true}]);
  assert.deepEqual(curveSegments(identity, .99, 1), [{from:.99, to:1, dashed:true}]);
});
