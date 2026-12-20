import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from '../docs/vendor/fflate/fflate.mjs';
import { md5Hex } from '../docs/js/md5.js';
import { chartLadderStar, decodeAccCurve, encodeAccCurve, validateAccCurveGrid } from '../docs/js/acc-curve.js';
import { ladder, ladderAccAtSkill, ladderStar, ladderWithCurve } from '../docs/js/acc-ladder.js';
import { buildRateCurve } from '../docs/js/rate-curve.js';
import {
  buildCatalogOnlyResult,
  decodeRateStars,
  decodeSeg10s,
  encodeSeg10sDiff,
  isCatalogEligible,
  lookupV4Catalog,
  resetCatalogCache,
  sha256Hex,
  validManifest,
} from '../docs/js/v4-catalog.js';
import { availableCatalogRates, buildSearchIndex, lookupCatalogBeatmap, resetSearchCache } from '../docs/js/v4-search.js';
import {
  DURATION_SLIDER_MAX_S,
  DURATION_SLIDER_STEP_S,
  GAP_SQRT_COEFFS,
  PERSONAL_RATIO_CLAMP,
  PERSONAL_RATIO_K0,
  PP_FLAG_OOR_DT,
  PP_FLAG_OOR_HT,
  PP_FLAG_OOR_NM,
  PP_FLAG_RELIABLE,
  PP_FLAG_SB,
  PP_FLAG_SV,
  PP_INDEX_COLS,
  PP_INDEX_SCALE,
  PP_SKILL_MAX,
  PP_SKILL_MIN,
  RICE_LN_MAX_FRAC,
  SHORT_CHART_MAX_S,
  aggregateCalibration,
  buildPpCandidates,
  checkJudgementTotal,
  clampSkillStar,
  decodePpQueryParams,
  encodePpQueryParams,
  evaluateCalibrationPlay,
  expectedAccGap,
  gapCoeffsFor,
  gapSqrtRaw,
  hitCountForClient,
  lazer305ToPpAcc,
  lazerDisplayAccFromCounts,
  lazerDisplayToV1Acc,
  lengthBonus,
  loadPpIndex,
  maniaCustomAccFromCounts,
  maniaMaxPp,
  maniaPp,
  maniaPpFromCounts,
  parseSixJudgements,
  ppAccToLazer305,
  ppAccToV1Acc,
  ppToV1Acc,
  queryPpCandidates,
  requiredPpAccForTargetPp,
  resetPpIndexCache,
  scoreV1AccFromCounts,
  v1ToLazerDisplayAcc,
  v1ToPpAcc,
  validatePpIndexDoc,
} from '../docs/js/pp-math.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LADDER_PARAMS = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/model/acc-ladder.json'), 'utf8'));

function makeChartBytes({ od = 8, n = 40 } = {}) {
  const lines = [
    'osu file format v14',
    '[General]', 'Mode:3',
    '[Metadata]', 'Title:Curve Test', 'Artist:Tester', 'Creator:Mapper', 'Version:4K MX', 'BeatmapID:888001',
    '[Difficulty]', 'CircleSize:4', `OverallDifficulty:${od}`,
    '[TimingPoints]', '0,500,4,2,1,50,1,0',
    '[HitObjects]',
  ];
  for (let i = 0; i < n; i++) {
    const t = i * 500, x = 64 + (i % 4) * 128;
    lines.push(i % 4 === 0 ? `${x},192,${t},128,0,${t + 200}:0:0:0:0:` : `${x},192,${t},1,0,0:0:0:0:`);
  }
  return new Uint8Array(Buffer.from(lines.join('\n'), 'utf8'));
}

function makeGzResponse(obj) {
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const raw = gzipSync(new Uint8Array(plain));
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  return {
    raw,
    sha,
    resp: {
      ok: true,
      arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    },
  };
}

// ---------------------------------------------------------------- 1. Official PP parity
test('maniaPp matches osu.Game ManiaPerformanceCalculator bit-for-bit including edge cases and Lazer vs Stable length bonus', () => {
  const refManiaPp = (sr, counts, mult = 1) => {
    const total = counts.cMax + counts.c300 + counts.c200 + counts.c100 + counts.c50 + counts.cMiss;
    const acc = total === 0 ? 0
      : (counts.cMax * 320 + counts.c300 * 300 + counts.c200 * 200 + counts.c100 * 100 + counts.c50 * 50) / (total * 320);
    return 8.0 * Math.pow(Math.max(sr - 0.15, 0.05), 2.2)
      * Math.max(0, 5 * Math.min(1, Math.max(0, acc)) - 4)
      * (1 + 0.1 * Math.min(1, total / 1500))
      * mult;
  };

  const cases = [
    { sr: 5.42, counts: { cMax: 900, c300: 300, c200: 40, c100: 8, c50: 2, cMiss: 5 }, mult: 1.0 },
    { sr: 0.10, counts: { cMax: 200, c300: 50, c200: 0, c100: 0, c50: 0, cMiss: 0 }, mult: 1.0 },
    { sr: 7.85, counts: { cMax: 1800, c300: 400, c200: 30, c100: 10, c50: 0, cMiss: 12 }, mult: 1.0 },
    { sr: 4.50, counts: { cMax: 500, c300: 200, c200: 50, c100: 10, c50: 5, cMiss: 10 }, mult: 0.75 }, // NF
    { sr: 6.10, counts: { cMax: 100, c300: 100, c200: 100, c100: 100, c50: 100, cMiss: 100 }, mult: 1.0 }, // <80% -> 0pp
    { sr: 3.20, counts: { cMax: 0, c300: 0, c200: 0, c100: 0, c50: 0, cMiss: 0 }, mult: 1.0 }, // 0 hits
  ];
  for (const tc of cases) {
    const got = maniaPpFromCounts(tc.sr, tc.counts, { modMultiplier: tc.mult });
    const want = refManiaPp(tc.sr, tc.counts, tc.mult);
    assert.ok(Math.abs(got - want) < 1e-12, `mismatch got=${got} want=${want}`);
  }

  // Exact inversion: requiredPpAccForTargetPp -> maniaPp reproduces targetPp
  // On 5.5★ with 1200 hits, maxPp is ~345.7pp -> 300pp is reachable, 350pp is above maxPp.
  const reqAcc = requiredPpAccForTargetPp(300, 5.5, 1200);
  assert.ok(reqAcc > 0.8 && reqAcc < 1.0);
  assert.ok(Math.abs(maniaPp(5.5, reqAcc, 1200) - 300) < 1e-11);
  assert.equal(requiredPpAccForTargetPp(350, 5.5, 1200), null);
  assert.equal(requiredPpAccForTargetPp(maniaMaxPp(5.5, 1200) + 1, 5.5, 1200), null);

  // Lazer vs Stable length bonus on LN-heavy chart (nObj=900, nLn=600)
  const hitsStable = hitCountForClient(900, 600, 'stable');
  const hitsLazer = hitCountForClient(900, 600, 'lazer');
  assert.equal(hitsStable, 900);
  assert.equal(hitsLazer, 1500);
  assert.ok(Math.abs(lengthBonus(hitsStable) - 1.06) < 1e-12);
  assert.ok(Math.abs(lengthBonus(hitsLazer) - 1.10) < 1e-12);
  const ppStable = maniaPp(5.0, 0.96, hitsStable);
  const ppLazer = maniaPp(5.0, 0.96, hitsLazer);
  assert.ok(Math.abs(ppLazer / ppStable - 1.10 / 1.06) < 1e-12);
  // Capped at 1500 hits on both clients
  assert.equal(lengthBonus(2000), 1.1);
  assert.equal(lengthBonus(2600), 1.1);
});

// ---------------------------------------------------------------- 2. empirical gap_sqrt ScoreV1 <-> PP 320-acc & Lazer 305-acc
test('gap_sqrt v1ToPpAcc / ppAccToV1Acc and Lazer 305 curves match empirical constants and invert to < 1e-11', () => {
  // Exact empirical coefficients from calibration_study.json
  assert.deepEqual([...GAP_SQRT_COEFFS.stableNm], [0.006233, 0.136526, -0.175263]);
  assert.deepEqual([...GAP_SQRT_COEFFS.stableDt], [0.007534, 0.110501, -0.136718]);
  assert.deepEqual([...GAP_SQRT_COEFFS.lazerV1], [0.007025, 0.121700, -0.146835]);
  assert.deepEqual([...GAP_SQRT_COEFFS.lazer305], [0.001677, 0.109118, -0.136002]);
  assert.equal(PERSONAL_RATIO_K0, 3.0);
  assert.equal(PERSONAL_RATIO_CLAMP, 0.012);
  assert.equal(ppAccToV1Acc, ppToV1Acc);

  // Coefficient routing: Stable HT/NM share stableNm; Stable DT uses stableDt; Lazer uses lazerV1
  assert.deepEqual([...gapCoeffsFor({ client: 'stable', rate: 0.75 })], [...GAP_SQRT_COEFFS.stableNm]);
  assert.deepEqual([...gapCoeffsFor({ client: 'stable', rate: 1.0 })], [...GAP_SQRT_COEFFS.stableNm]);
  assert.deepEqual([...gapCoeffsFor({ client: 'stable', rate: 1.5 })], [...GAP_SQRT_COEFFS.stableDt]);
  assert.deepEqual([...gapCoeffsFor({ client: 'lazer', rate: 0.75 })], [...GAP_SQRT_COEFFS.lazerV1]);
  assert.deepEqual([...gapCoeffsFor({ client: 'lazer', rate: 1.5 })], [...GAP_SQRT_COEFFS.lazerV1]);

  const sampleAccs = [0, 0.15, 0.32, 0.5, 0.75, 0.85, 0.90, 0.94, 0.96, 0.98, 0.99, 0.995, 0.9985, 0.9995, 1.0];
  const curveSpecs = [
    { label: 'stable-nm', opts: { client: 'stable', rate: 1 }, coeffs: GAP_SQRT_COEFFS.stableNm },
    { label: 'stable-ht', opts: { client: 'stable', rate: 0.75 }, coeffs: GAP_SQRT_COEFFS.stableNm },
    { label: 'stable-dt', opts: { client: 'stable', rate: 1.5 }, coeffs: GAP_SQRT_COEFFS.stableDt },
    { label: 'lazer-v1', opts: { client: 'lazer', rate: 1 }, coeffs: GAP_SQRT_COEFFS.lazerV1 },
  ];

  for (const spec of curveSpecs) {
    for (const deltaU of [-0.012, -0.006, 0, 0.006, 0.012]) {
      const opts = { ...spec.opts, deltaU };
      let prev = -1;
      for (const a of sampleAccs) {
        const accPp = v1ToPpAcc(a, opts);
        const wantGap = Math.max(0, spec.coeffs[0] + spec.coeffs[1] * Math.sqrt(1 - a) + spec.coeffs[2] * (1 - a) + deltaU);
        const wantPp = Math.max(0, Math.min(1, a - wantGap));
        assert.ok(Math.abs(accPp - wantPp) < 1e-14, `${spec.label} du=${deltaU} a=${a}: got ${accPp} want ${wantPp}`);
        assert.ok(Math.abs(expectedAccGap(a, opts) - wantGap) < 1e-14);
        assert.ok(accPp > prev, `${spec.label} du=${deltaU} not strictly increasing at a=${a}`);
        assert.ok(accPp <= a + 1e-12, `accPp must not exceed accV1`);

        const inv = ppAccToV1Acc(accPp, opts);
        assert.equal(inv.reachable, true);
        assert.ok(Math.abs(inv.accV1 - a) < 1e-11, `${spec.label} du=${deltaU} a=${a} round-trip err=${Math.abs(inv.accV1 - a)}`);
        assert.ok(Math.abs(v1ToPpAcc(inv.accV1, opts) - accPp) < 1e-12);
        prev = accPp;
      }
      const topPp = v1ToPpAcc(1, opts);
      if (topPp < 1 - 1e-6) {
        assert.equal(ppAccToV1Acc(Math.min(1, topPp + 0.001), opts).reachable, false);
      } else {
        assert.equal(ppAccToV1Acc(1, opts).reachable, true);
        assert.equal(ppAccToV1Acc(1, opts).accV1, 1);
      }
    }
  }

  // Lazer 305 forward & inverse exact parity
  for (const deltaU of [-0.012, 0, 0.012]) {
    let prev = -1;
    for (const a of sampleAccs) {
      const app = lazer305ToPpAcc(a, { deltaU });
      assert.ok(app > prev);
      const inv = ppAccToLazer305(app, { deltaU });
      assert.equal(inv.reachable, true);
      assert.ok(Math.abs(inv.accV1 - a) < 1e-11);
      prev = app;
    }
  }

  // Sign convention & clamping: negative deltaU = higher rainbow ratio = smaller gap = higher A_pp
  assert.ok(v1ToPpAcc(0.96, { deltaU: -0.008 }) > v1ToPpAcc(0.96, { deltaU: 0 }));
  assert.ok(v1ToPpAcc(0.96, { deltaU: +0.008 }) < v1ToPpAcc(0.96, { deltaU: 0 }));
  assert.equal(v1ToPpAcc(0.96, { deltaU: -0.05 }), v1ToPpAcc(0.96, { deltaU: -PERSONAL_RATIO_CLAMP }));
  assert.equal(v1ToPpAcc(0.96, { deltaU: +0.05 }), v1ToPpAcc(0.96, { deltaU: +PERSONAL_RATIO_CLAMP }));

  // Lazer 305 displayed accuracy <-> ScoreV1 self-consistency
  for (const a of [0.85, 0.90, 0.94, 0.96, 0.985, 0.992]) {
    const laz = v1ToLazerDisplayAcc(a);
    const appFromV1 = v1ToPpAcc(a, { client: 'lazer' });
    assert.ok(laz < a && laz > appFromV1, `expected app(${appFromV1}) < laz(${laz}) < a(${a})`);
    const backV1 = lazerDisplayToV1Acc(laz);
    assert.ok(Math.abs(backV1 - a) < 1e-11);
    assert.ok(Math.abs(lazer305ToPpAcc(laz) - appFromV1) < 1e-12);
  }
  // Extreme high Lazer 305 acc saturates cleanly to V1 = 1
  assert.equal(lazerDisplayToV1Acc(0.9995), 1);

  // Lazer % calibration converts 305 display acc -> A_pp & V1 consistently
  const lazPctRes = evaluateCalibrationPlay({
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 200, client: 'lazer', inputMode: 'pct', accPct: '96.50',
  }, LADDER_PARAMS);
  assert.equal(lazPctRes.ok, true);
  assert.ok(Math.abs(lazPctRes.accPp - lazer305ToPpAcc(0.965)) < 1e-12);
  assert.ok(Math.abs(lazPctRes.accV1 - lazerDisplayToV1Acc(0.965)) < 1e-12);
  assert.ok(Math.abs(v1ToPpAcc(lazPctRes.accV1, { client: 'lazer' }) - lazPctRes.accPp) < 1e-12);

  // Closed-form ladderAccAtSkill matches ladderStar inverse
  for (const rate of [0.75, 1, 1.5]) {
    for (const accPct of [88, 93, 96, 98.5]) {
      const skill = ladderStar(LADDER_PARAMS, 5.25, accPct, rate);
      const backAcc = ladderAccAtSkill(LADDER_PARAMS, 5.25, skill, rate) * 100;
      assert.ok(Math.abs(backAcc - accPct) < 1e-10, `rate=${rate} accPct=${accPct} back=${backAcc}`);
    }
  }
});

// ---------------------------------------------------------------- 3. Six-judgement parsing & offline calibration
test('parseSixJudgements, gap_sqrt median EB shrinkage, and non-blocking smart client-mismatch hint', () => {
  const samples = [
    '850 / 320 / 45 / 12 / 3 / 5',
    '850 320 45 12 3 5',
    '850,320,45,12,3,5',
    '850／320，45|12\t3;5',
  ];
  for (const s of samples) {
    const p = parseSixJudgements(s);
    assert.deepEqual(p, { cMax: 850, c300: 320, c200: 45, c100: 12, c50: 3, cMiss: 5, total: 1235 });
  }
  assert.equal(parseSixJudgements('100 200 300 400 500'), null);
  assert.equal(parseSixJudgements('100 200 300 400 500 600 700'), null);
  assert.equal(parseSixJudgements('100 -1 0 0 0 0'), null);
  assert.equal(parseSixJudgements('0 0 0 0 0 0'), null);
  assert.equal(parseSixJudgements('100 20.5 0 0 0 0'), null);

  // Exact ScoreV1, 320, and 305 accuracy from counts
  const c = parseSixJudgements('900 / 200 / 30 / 10 / 5 / 5');
  assert.ok(Math.abs(scoreV1AccFromCounts(c) - ((1100 * 300 + 30 * 200 + 10 * 100 + 5 * 50) / (1150 * 300))) < 1e-15);
  assert.ok(Math.abs(maniaCustomAccFromCounts(c) - ((900 * 320 + 200 * 300 + 30 * 200 + 10 * 100 + 5 * 50) / (1150 * 320))) < 1e-15);
  assert.ok(Math.abs(lazerDisplayAccFromCounts(c) - ((900 * 305 + 200 * 300 + 30 * 200 + 10 * 100 + 5 * 50) / (1150 * 305))) < 1e-15);

  // Soft judgement-total checks (exact -> null, minor -> info, client mismatch -> switch, large diff -> warn, never hard-block)
  assert.equal(checkJudgementTotal(1000, 1000, 400, 'stable'), null);
  assert.equal(checkJudgementTotal(1400, 1000, 400, 'lazer'), null);

  const minorInfo = checkJudgementTotal(1002, 1000, 400, 'stable');
  assert.equal(minorInfo.level, 'info');
  assert.equal(minorInfo.suggestedClient, null);

  const swToLazer = checkJudgementTotal(1403, 1000, 400, 'stable');
  assert.equal(swToLazer.level, 'switch');
  assert.equal(swToLazer.suggestedClient, 'lazer');
  assert.ok(swToLazer.text.includes('Lazer'));

  const swToStable = checkJudgementTotal(1003, 1000, 400, 'lazer');
  assert.equal(swToStable.level, 'switch');
  assert.equal(swToStable.suggestedClient, 'stable');
  assert.ok(swToStable.text.includes('Stable'));

  // Requires n_ln >= 5 before proposing client switch
  const lowLnInfo = checkJudgementTotal(1003, 1000, 3, 'stable');
  assert.equal(lowLnInfo.level, 'info');
  assert.equal(lowLnInfo.suggestedClient, null);

  const bigWarn = checkJudgementTotal(2500, 1000, 0, 'stable');
  assert.equal(bigWarn.level, 'warn');
  assert.equal(bigWarn.suggestedClient, null);
  assert.ok(bigWarn.text.includes('选错难度'));

  // Large count mismatch still evaluates ok (never hard-blocks valid 6 counts)
  const nonBlockRes = evaluateCalibrationPlay({
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 0, client: 'stable',
    inputMode: 'counts', countsRaw: '2000 / 400 / 60 / 20 / 10 / 10',
  }, LADDER_PARAMS);
  assert.equal(nonBlockRes.ok, true);
  assert.equal(nonBlockRes.hitCheck.level, 'warn');

  // gap_sqrt residual sign & median + EB shrinkage k / (k + 3.0) clamped to +-0.012
  const highPlay = {
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 0, client: 'stable',
    inputMode: 'counts', countsRaw: '880 / 60 / 30 / 15 / 5 / 10',
  };
  const lowPlay = {
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 0, client: 'stable',
    inputMode: 'counts', countsRaw: '450 / 490 / 30 / 15 / 5 / 10',
  };
  const midPlay = {
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 0, client: 'stable',
    inputMode: 'counts', countsRaw: '700 / 240 / 30 / 15 / 5 / 10',
  };
  const singleHigh = evaluateCalibrationPlay(highPlay, LADDER_PARAMS);
  const singleLow = evaluateCalibrationPlay(lowPlay, LADDER_PARAMS);
  const singleMid = evaluateCalibrationPlay(midPlay, LADDER_PARAMS);
  assert.equal(singleHigh.ok, true);
  // Exact residual identity: (A_V1 - A_pp) - gap_hat(A_V1)
  const expectedHighRes = (singleHigh.accV1 - singleHigh.accPp) - Math.max(0, gapSqrtRaw(singleHigh.accV1, GAP_SQRT_COEFFS.stableNm));
  assert.ok(Math.abs(singleHigh.gapResidual - expectedHighRes) < 1e-14);
  assert.ok(singleHigh.gapResidual < 0, 'high rainbow ratio has negative gapResidual (higher PP)');
  assert.ok(singleLow.gapResidual > 0, 'low rainbow ratio has positive gapResidual (lower PP)');

  const agg1 = aggregateCalibration([highPlay], LADDER_PARAMS);
  const agg3 = aggregateCalibration([highPlay, highPlay, highPlay], LADDER_PARAMS);
  const aggLow = aggregateCalibration([lowPlay, lowPlay], LADDER_PARAMS);
  assert.ok(Math.abs(agg1.deltaU - (1 / (1 + 3.0)) * singleHigh.gapResidual) < 1e-12);
  assert.ok(Math.abs(agg3.deltaU - (3 / (3 + 3.0)) * singleHigh.gapResidual) < 1e-12);
  assert.ok(agg3.deltaU < agg1.deltaU && agg1.deltaU < 0);
  assert.ok(aggLow.deltaU > 0);

  // Median aggregation resists single extreme residual outlier
  const aggMixed = aggregateCalibration([highPlay, midPlay, lowPlay], LADDER_PARAMS);
  assert.ok(Math.abs(aggMixed.deltaU - (3 / (3 + 3.0)) * singleMid.gapResidual) < 1e-12);

  // Clamp saturation at +-0.012
  const extremeLow = {
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 0, client: 'stable',
    inputMode: 'counts', countsRaw: '0 / 980 / 10 / 5 / 3 / 2',
  };
  const extremeHigh = {
    v4Star: 5.0, mod: 'nm', od: 8, nObj: 1000, nLn: 0, client: 'stable',
    inputMode: 'counts', countsRaw: '940 / 0 / 30 / 15 / 5 / 10',
  };
  const aggClampHi = aggregateCalibration([extremeLow, extremeLow, extremeLow, extremeLow, extremeLow], LADDER_PARAMS);
  const aggClampLo = aggregateCalibration([extremeHigh, extremeHigh, extremeHigh, extremeHigh, extremeHigh], LADDER_PARAMS);
  assert.equal(aggClampHi.deltaU, +PERSONAL_RATIO_CLAMP);
  assert.equal(aggClampLo.deltaU, -PERSONAL_RATIO_CLAMP);

  // Median skill across 3 plays ignores outlier
  const pA = { v4Star: 4.5, mod: 'nm', od: 8, nObj: 800, nLn: 0, client: 'stable', inputMode: 'pct', accPct: '96.0' };
  const pB = { v4Star: 5.0, mod: 'nm', od: 8, nObj: 800, nLn: 0, client: 'stable', inputMode: 'pct', accPct: '96.0' };
  const pOutlier = { v4Star: 8.0, mod: 'nm', od: 8, nObj: 800, nLn: 0, client: 'stable', inputMode: 'pct', accPct: '96.0' };
  const aggMed = aggregateCalibration([pA, pOutlier, pB], LADDER_PARAMS);
  assert.equal(aggMed.ok, true);
  assert.equal(aggMed.skillStar, 5.0);
  assert.equal(aggMed.deltaU, 0);
});

// ---------------------------------------------------------------- 4. Curve A: Lossless differential seg_10s & HT catalog
test('Curve A: differential seg_10s lossless round-trip, strict corruption rejection, and HT catalog lookup', async () => {
  const flatCodes = [320, 488, -510, 0, 440, 0, -210];
  const encoded = encodeSeg10sDiff(flatCodes);
  assert.deepEqual(encoded, {
    d: [320, 168, 22, -70, -230],
    e: [3, 5],
    sp: [2, 6],
  });

  // Synthetic window decode matches flat int[] bit-for-bit
  const decFlat = decodeSeg10s(flatCodes, 40.0, 4.882, null, { allowSyntheticWindows: true });
  const decDiff = decodeSeg10s(encoded, 40.0, 4.882, null, { allowSyntheticWindows: true });
  assert.deepEqual(decDiff, decFlat);
  assert.equal(decDiff.segments[2].sparse, true);
  assert.equal(decDiff.segments[2].star, 5.10);
  assert.equal(decDiff.segments[3].star, null);
  assert.equal(decDiff.hardest.startS, 5);
  assert.equal(decDiff.hardest.star, 4.882);

  // Strict corruption rejection on differential seg_10s
  assert.equal(decodeSeg10s({ d: [300, 10], e: [5] }, 20, 3.1, null, { allowSyntheticWindows: true }), null, 'out-of-bounds e');
  assert.equal(decodeSeg10s({ d: [300, 10], sp: [5] }, 20, 3.1, null, { allowSyntheticWindows: true }), null, 'out-of-bounds sp');
  assert.equal(decodeSeg10s({ d: [300, 10], e: [2, 1] }, 25, 3.1, null, { allowSyntheticWindows: true }), null, 'non-ascending e');
  assert.equal(decodeSeg10s({ d: [300, 10], e: [1, 1] }, 25, 3.1, null, { allowSyntheticWindows: true }), null, 'duplicate e');
  assert.equal(decodeSeg10s({ d: [300, 10], sp: [1, 0] }, 15, 3.1, null, { allowSyntheticWindows: true }), null, 'non-ascending sp');
  assert.equal(decodeSeg10s({ d: [300, 10], e: [1], sp: [1] }, 20, 3.1, null, { allowSyntheticWindows: true }), null, 'overlap e and sp');
  assert.equal(decodeSeg10s({ d: [100, -100] }, 15, 1.0, null, { allowSyntheticWindows: true }), null, 'reconstructed centi-star < 1 (0)');
  assert.equal(decodeSeg10s({ d: [100, -150] }, 15, 1.0, null, { allowSyntheticWindows: true }), null, 'reconstructed centi-star < 1 (neg)');
  assert.equal(decodeSeg10s({ d: [0, 200] }, 15, 2.0, null, { allowSyntheticWindows: true }), null, 'initial centi-star < 1');
  assert.equal(decodeSeg10s({ d: [300, 10, 20] }, 50.0, 3.3, null, { allowSyntheticWindows: true }), null, 'window count vs duration mismatch');
  assert.equal(decodeSeg10s({ d: [300, 10], extra: 1 }, 15, 3.1, null, { allowSyntheticWindows: true }), null, 'unexpected extra key');

  // HT catalog hit on both lookupV4Catalog (local .osu) and buildCatalogOnlyResult (search-only)
  resetCatalogCache();
  resetSearchCache();
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 0.75 }), true);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1 }), true);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1.5 }), true);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1.25 }), false);

  const bytes = makeChartBytes({ od: 8, n: 40 });
  const md5 = md5Hex(bytes);
  const prefix = md5.slice(0, 2);
  // makeChartBytes(n=40): press times 0..19500ms -> at 0.75x: 0..26000ms -> 5 windows: [0,10],[5,15],[10,20],[15,25],[16,26]
  const htCodes = [301, 345, 330, 318, 312];
  const dtCodes = [580, 622]; // at 1.5x: dur = 13.0s -> 2 windows: [0,10], [3,13]
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-curves-abc',
    source_cutoff: '2026-12-01',
    count: 1,
    acc_curve_dtheta: [-1.5, -0.75, 0.75, 1.5],
  };
  const record = {
    beatmap_id: 888001,
    beatmapset_id: 88800,
    md5,
    approved: 1,
    set_sb: 0,
    status: 'ok',
    warnings: [],
    sv_frac: 0,
    sb_lines: 0,
    n_obj: 40,
    n_ln: 10,
    od: 8,
    dur_s: 19.5,
    rs: [215, 340, 456, 540, 618, 705, 790],
    ht: {
      total: 3.4012,
      theta: -0.62,
      oor: false,
      peak_10s: 3.452,
      seg_10s: encodeSeg10sDiff(htCodes),
      ac: [7820, 8950, 9870, 9965],
    },
    nm: {
      total: 4.5612,
      theta: -0.21,
      oor: false,
      peak_10s: 4.91,
      seg_10s: encodeSeg10sDiff([412, 491, 440]),
      ac: [7650, 8880, 9860, 9960],
    },
    dt: {
      total: 6.1823,
      theta: 0.42,
      oor: false,
      peak_10s: 6.221,
      seg_10s: encodeSeg10sDiff(dtCodes),
      ac: [7400, 8750, 9840, 9950],
    },
  };

  assert.deepEqual(availableCatalogRates(record), [0.75, 1, 1.5]);

  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return { ok: true, json: async () => manifest };
    if (href.includes(`/md5/${prefix}.json`)) return { ok: true, json: async () => ({ [md5]: record }) };
    return { ok: false, status: 404 };
  };

  const hitHt = await lookupV4Catalog({ bytes, rate: 0.75, mode: 'v4', fetchImpl: mockFetch, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(hitHt.ok, true);
  assert.equal(hitHt.rate, 0.75);
  assert.equal(hitHt.v4.star, 3.4012);
  assert.equal(hitHt.v4.untested, true, 'HT matches local v4 untested flag');
  assert.equal(hitHt.v4.segments.length, 5);
  assert.equal(hitHt.v4.hardest.star, 3.452);
  assert.equal(hitHt.v4.rateStars.points.length, 7);
  assert.ok(hitHt.v4.accCurve);
  assert.equal(hitHt.v4.accCurve.evalAcc(0), 0.96);

  const catHt = buildCatalogOnlyResult({ record, manifest, rate: 0.75 });
  assert.equal(catHt.ok, true);
  assert.equal(catHt.v4.segments.length, 5);
  assert.equal(catHt.v4.hardest.startS, 5);
  assert.equal(catHt.v4.rateStars.points.length, 7);
  assert.equal(catHt.v4.accCurve.evalAcc(-0.75), 0.895);

  const catDt = buildCatalogOnlyResult({ record, manifest, rate: 1.5 });
  assert.equal(catDt.ok, true);
  assert.equal(catDt.v4.segments.length, 2);
  assert.equal(catDt.v4.hardest.star, 6.221);

  // Backward compatibility: record without ht returns null cleanly for 0.75 without poisoning cache
  const legacyRec = { ...record };
  delete legacyRec.ht;
  delete legacyRec.rs;
  const legacyFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return { ok: true, json: async () => manifest };
    if (href.includes(`/md5/${prefix}.json`)) return { ok: true, json: async () => ({ [md5]: legacyRec }) };
    return { ok: false, status: 404 };
  };
  assert.equal(await lookupV4Catalog({ bytes, rate: 0.75, mode: 'v4', fetchImpl: legacyFetch, baseUrl: 'http://local/catalog/v4/', useCache: false }), null);
  assert.equal(buildCatalogOnlyResult({ record: legacyRec, manifest, rate: 0.75 }), null);
  assert.deepEqual(availableCatalogRates(legacyRec), [1, 1.5]);
});

// ---------------------------------------------------------------- 5. Curve B: 7-anchor rate stars
test('Curve B: decodeRateStars restores 7-anchor PCHIP curve and rejects corrupt arrays', () => {
  const rec = {
    ht: { total: 3.4012 },
    nm: { total: 4.5612 },
    dt: { total: 6.1823 },
  };
  const decoded = decodeRateStars([215, 340, 456, 540, 618, 705, 790], rec);
  assert.ok(decoded);
  assert.equal(decoded.points.length, 7);
  assert.equal(decoded.points[1].star, 3.4012, 'uses exact block.total when available');
  assert.equal(decoded.points[2].star, 4.5612);
  assert.equal(decoded.points[4].star, 6.1823);

  const curve = buildRateCurve(decoded.points);
  assert.equal(curve.length, 151);
  assert.equal(curve.find(p => p.rate === 0.5).star, 2.15);
  assert.equal(curve.find(p => p.rate === 1.0).star, 4.5612);
  assert.equal(curve.find(p => p.rate === 2.0).star, 7.90);
  // Monotone between anchors
  for (let i = 1; i < curve.length; i++) {
    assert.ok(curve[i].star >= curve[i - 1].star - 1e-12);
  }

  // Partial null anchors allowed
  const partial = decodeRateStars([null, 340, 456, null, 618, null, null], rec);
  assert.equal(partial.points.length, 3);

  // Strict rejection of corrupt rs (including P2-10 tightened 0.006★ anchor tolerance)
  assert.equal(decodeRateStars(undefined), null);
  assert.equal(decodeRateStars([1, 2, 3, 4, 5, 6]), false, 'wrong length 6');
  assert.equal(decodeRateStars([1, 2, 3, 4, 5, 6, 7, 8]), false, 'wrong length 8');
  assert.equal(decodeRateStars([215, -1, 456, 540, 618, 705, 790]), false, 'negative');
  assert.equal(decodeRateStars([215, 340.5, 456, 540, 618, 705, 790]), false, 'non-integer');
  assert.equal(decodeRateStars([215, 340, 999, 540, 618, 705, 790], rec), false, 'contradicts nm.total');
  assert.equal(decodeRateStars([215, 340, 460, 540, 618, 705, 790], rec), false, 'P2-10 rejects 0.04★ tamper (> 0.006★)');
  assert.equal(decodeRateStars([93, 139, 197, 246, 311, 384, 479], { nm: { total: 1.93119 } }), false, 'P2-10 rejects 193->197 tamper');
  assert.ok(decodeRateStars([93, 139, 193, 246, 311, 384, 479], { nm: { total: 1.93119 } }), 'accepts rounding within 0.006★');
});

// ---------------------------------------------------------------- 6. Curve C: Per-chart accuracy curve
test('Curve C: decodeAccCurve restores strictly monotone cubic acc(dtheta), inverts via solveDtheta, and rejects corrupt data', () => {
  const grid = [-1.5, -0.75, 0.75, 1.5];
  const ac = [7800, 8950, 9870, 9965];
  assert.deepEqual(encodeAccCurve(grid, [0.78, 0.895, 0.987, 0.9965]), ac);

  for (const space of ['log', 'linear']) {
    const curve = decodeAccCurve(grid, ac, { space });
    assert.ok(curve, `space=${space}`);
    assert.equal(curve.knots.length, 5);
    assert.equal(curve.evalAcc(-1.5), 0.78);
    assert.equal(curve.evalAcc(-0.75), 0.895);
    assert.equal(curve.evalAcc(0), 0.96);
    assert.equal(curve.evalAcc(0.75), 0.987);
    assert.equal(curve.evalAcc(1.5), 0.9965);

    // Dense strict monotonicity & round-trip solveDtheta
    const xStart = space === 'log' ? -2.2 : -1.5;
    const xEnd = space === 'log' ? 2.0 : 1.5;
    let prevAcc = -1;
    for (let x = xStart; x <= xEnd + 1e-9; x += 0.05) {
      const xc = Math.min(xEnd, x);
      const a = curve.evalAcc(xc);
      assert.ok(a > prevAcc, `not strictly increasing at x=${xc} (space=${space})`);
      prevAcc = a;
      if (a > 0.05 && a < 0.9999) {
        const solvedX = curve.solveDtheta(a);
        assert.ok(Math.abs(solvedX - xc) < 1e-9, `invert mismatch at x=${xc}: got ${solvedX}`);
      }
    }
    assert.equal(curve.solveDtheta(0.96), 0);
  }

  // Explicit 0 in grid must equal 9600
  assert.ok(decodeAccCurve([-1.5, 0, 1.5], [7800, 9600, 9965]));
  assert.equal(decodeAccCurve([-1.5, 0, 1.5], [7800, 9550, 9965]), null);

  // Reject non-monotone, flat, out-of-range, length mismatch, bad grid
  assert.equal(decodeAccCurve(grid, [7800, 8950, 9500, 9965]), null, 'dip below 9600 at +0.75');
  assert.equal(decodeAccCurve(grid, [9100, 8950, 9870, 9965]), null, 'decreasing left side');
  assert.equal(decodeAccCurve(grid, [7800, 9600, 9870, 9965]), null, 'flat knot equal to anchor');
  assert.equal(decodeAccCurve(grid, [-10, 8950, 9870, 9965]), null, 'negative acc');
  assert.equal(decodeAccCurve(grid, [7800, 8950, 9870, 10001]), null, 'acc > 10000');
  assert.equal(decodeAccCurve(grid, [7800, 8950, 9870]), null, 'length mismatch');
  assert.equal(validateAccCurveGrid([0.5, -0.5]), null, 'unsorted grid');

  // Bridge to acc-ladder opt-in switch
  const curve = decodeAccCurve(grid, ac);
  const pop = ladderWithCurve(LADDER_PARAMS, 5.0, 98.7, 1, { accCurve: curve, useChartCurve: false });
  const chart = ladderWithCurve(LADDER_PARAMS, 5.0, 98.7, 1, { accCurve: curve, useChartCurve: true });
  assert.equal(pop.source, 'population');
  assert.equal(pop.star, ladder(LADDER_PARAMS, 5.0, 98.7, 1).star);
  assert.equal(chart.source, 'chart');
  assert.ok(Math.abs(chart.star - (5.0 + LADDER_PARAMS.star_b * 0.75)) < 1e-9);
  assert.ok(Math.abs(chartLadderStar(curve, 5.0, 96).star - 5.0) < 1e-12);
});

// ---------------------------------------------------------------- 7. pp-index.json.gz contract, SHA-256 & recovery
test('loadPpIndex validates manifest rev/count/sha256, rejects corrupt payloads, and recovers cleanly', async () => {
  resetCatalogCache();
  resetPpIndexCache();

  assert.equal(PP_INDEX_SCALE, 100000);
  const ppDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    rev: '20261221',
    source_cutoff: '2026-12-01',
    official_sr_version: '20241007',
    scale: PP_INDEX_SCALE,
    cols: [...PP_INDEX_COLS],
    rows: [
      [193127, 152000, 215000, 312000, 134000, 193119, 310551, 412, 18, 70, 94.12, PP_FLAG_RELIABLE],
      [193128, 240000, 330000, 490000, 220000, 315000, 518000, 620, 40, 80, 94.12, PP_FLAG_RELIABLE],
    ],
  };
  const goodGz = makeGzResponse(ppDoc);
  const forgedDoc = { ...ppDoc, rows: [[193127, 999999, 215000, 312000, 134000, 193119, 310551, 412, 18, 70, 94.12, PP_FLAG_RELIABLE], ppDoc.rows[1]] };
  const forgedGz = makeGzResponse(forgedDoc);

  // Verify both WebCrypto and pure-JS SHA-256 parity
  assert.equal(await sha256Hex(goodGz.raw), goodGz.sha);
  assert.equal(await sha256Hex(goodGz.raw, { forceSync: true }), goodGz.sha);
  assert.equal(await sha256Hex(new Uint8Array(0), { forceSync: true }), crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));

  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: '20261221',
    source_cutoff: '2026-12-01',
    count: 2,
    pp_index: {
      path: 'pp-index.json.gz',
      encoding: 'gzip',
      count: 2,
      size_bytes: goodGz.raw.length,
      sha256: goodGz.sha,
    },
  };
  assert.ok(validManifest(manifest));
  assert.equal(validManifest({ ...manifest, pp_index: { path: '../evil.json.gz' } }), null);
  assert.equal(validManifest({ ...manifest, pp_index: { path: 'pp-index.json.gz', sha256: 'not-hex' } }), null);

  let serveForged = true;
  let fetches = 0;
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return { ok: true, json: async () => manifest };
    if (href.includes('pp-index.json.gz')) {
      fetches++;
      return serveForged ? forgedGz.resp : goodGz.resp;
    }
    return { ok: false, status: 404 };
  };

  // Forged SHA-256 rejected and NOT cached
  const bad = await loadPpIndex({ fetchImpl: mockFetch, useCache: true });
  assert.equal(bad.status, 'error');
  assert.equal(fetches, 1);

  // Next call recovers immediately without manual reset
  serveForged = false;
  const good = await loadPpIndex({ fetchImpl: mockFetch, useCache: true });
  assert.equal(good.status, 'ok');
  assert.equal(good.index.count, 2);
  assert.equal(good.index.byBid.get(193127).offNm, 2.15);
  assert.equal(good.index.byBid.get(193127).v4Nm, 1.93119);
  assert.equal(good.index.byBid.get(193127).durS, 94.12);
  assert.equal(fetches, 2);

  // Backward compatibility: legacy scale=10000 docs also decode accurately
  const legacyScaleIdx = validatePpIndexDoc({ ...ppDoc, scale: 10000, rows: [[193127, 15200, 21500, 31200, 13400, 19312, 31100, 412, 18, 70, 94, PP_FLAG_RELIABLE]] });
  assert.equal(legacyScaleIdx?.byBid.get(193127).v4Nm, 1.9312);

  // Corrupt pp-index rows rejected strictly
  assert.equal(validatePpIndexDoc({ ...ppDoc, rev: 'wrong' }, { expectedRev: '20261221' }), null);
  assert.equal(validatePpIndexDoc(ppDoc, { expectedCount: 99 }), null);
  assert.equal(validatePpIndexDoc({ ...ppDoc, rows: [[193127, 15200, 21500, 31200, 13400, 19312, 31100, 100, 120, 70, 94, 1]] }), null, 'n_ln > n_obj');
  assert.equal(validatePpIndexDoc({ ...ppDoc, rows: [[193127, -5, 21500, 31200, 13400, 19312, 31100, 412, 18, 70, 94, 1]] }), null, 'negative star');
  assert.equal(validatePpIndexDoc({ ...ppDoc, rows: [ppDoc.rows[0], ppDoc.rows[0]] }), null, 'duplicate bid');

  resetCatalogCache();
  resetPpIndexCache();
});

// ---------------------------------------------------------------- 8. Filter / sort / 3 sub-tabs / 68,000-row performance
test('queryPpCandidates handles all 3 sub-tabs, Loved rules, aligned rice/short thresholds, marks, stress -1%, and runs 68,000 rows in < 30 ms', () => {
  assert.equal(RICE_LN_MAX_FRAC, 0.15);
  assert.equal(SHORT_CHART_MAX_S, 180);
  assert.equal(DURATION_SLIDER_MAX_S, 600);
  assert.equal(DURATION_SLIDER_STEP_S, 15);

  const searchDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      // Farm rice ranked map (13% LN -> must PASS riceOnly <= 15%!)
      [101, 10, '11111111111111111111111111111111', 'ArtistA', 'Farm Rice Map', '4K MX', 'MapperA', 1, 4.20, 6.20, 0],
      // LN-heavy ranked map (long, 60% LN)
      [102, 11, '22222222222222222222222222222222', 'ArtistB', 'Long LN Marathon', '4K Hard', 'MapperB', 1, 4.50, 6.50, 0],
      // Loved map (must never appear on target/skill tabs, hidden by default on diff tab)
      [103, 12, '33333333333333333333333333333333', 'ArtistC', 'Loved Farm Map', '4K EX', 'MapperC', 4, 4.00, 6.00, 0],
      // Low v4 star map (< 2.00) to test ratio_high filter & 18% LN to verify > 15% exclusion
      [104, 13, '44444444444444444444444444444444', 'ArtistD', 'Easy Ratio Trap', '4K Easy', 'MapperD', 1, 1.20, 1.80, 0],
      // Unreliable SV map
      [105, 14, '55555555555555555555555555555555', 'ArtistE', 'SV Gimmick', '4K SV', 'MapperE', 1, 4.80, 7.00, 1],
    ],
  };
  const ppDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    rev: 'test-q',
    scale: 10000,
    rows: [
      // 101: short 110s, 13% LN (<=15% rice!), off_nm=5.80 vs v4_nm=4.20
      [101, 41000, 58000, 78000, 31000, 42000, 62000, 1000, 130, 80, 110, PP_FLAG_RELIABLE],
      // 102: long 260s, 60% LN, off_nm=5.10 vs v4_nm=4.50
      [102, 36000, 51000, 71000, 33000, 45000, 65000, 1000, 600, 80, 260, PP_FLAG_RELIABLE],
      // 103: Loved, huge official 7.00 vs v4 4.00
      [103, 50000, 70000, 95000, 30000, 40000, 60000, 1200, 0, 80, 120, PP_FLAG_RELIABLE],
      // 104: Easy v4=1.20, off=3.60 (3.0x ratio, must be excluded from ratio_high!), 18% LN (>15% rice!)
      [104, 24000, 36000, 50000, 9000, 12000, 18000, 500, 90, 70, 90, PP_FLAG_RELIABLE],
      // 105: SV unreliable
      [105, 42000, 60000, 85000, 34000, 48000, 70000, 900, 50, 80, 120, PP_FLAG_SV | PP_FLAG_OOR_DT],
    ],
  };
  const sIdx = buildSearchIndex(searchDoc);
  const pIdx = validatePpIndexDoc(ppDoc);
  const ds = buildPpCandidates(pIdx, sIdx);
  assert.equal(ds.count, 15);

  // Target PP: excludes Loved (103) even if includeLoved: true, excludes SV (105) by default
  const tOut = queryPpCandidates(ds, { subtab: 'target', targetPp: 300, includeLoved: true }, LADDER_PARAMS);
  assert.ok(tOut.rows.length > 0);
  assert.equal(tOut.rows.some(r => r.c.bid === 103), false, 'Loved must be forced off on target PP');
  assert.equal(tOut.rows.some(r => r.c.bid === 105), false, 'SV unreliable hidden by default');
  assert.equal(tOut.rows[0].c.bid, 101, 'easiest farm map ranks #1');
  // Sorted ascending by required skill
  for (let i = 1; i < tOut.rows.length; i++) {
    assert.ok(tOut.rows[i].primaryValue >= tOut.rows[i - 1].primaryValue);
  }

  // Stress -1% raises required skill on target PP & lowers predicted PP on my skill
  const tStress = queryPpCandidates(ds, { subtab: 'target', targetPp: 300, stressMinusOne: true }, LADDER_PARAMS);
  const row101Base = tOut.rows.find(r => r.c.key === '101:nm');
  const row101Stress = tStress.rows.find(r => r.c.key === '101:nm');
  assert.ok(row101Stress.primaryValue > row101Base.primaryValue);

  // My Skill: excludes Loved, sorted descending by expected PP
  const sOut = queryPpCandidates(ds, { subtab: 'skill', mySkill: 4.5, includeLoved: true }, LADDER_PARAMS);
  assert.equal(sOut.rows.some(r => r.c.bid === 103), false, 'Loved must be forced off on my skill');
  assert.equal(sOut.rows[0].c.bid, 101);
  for (let i = 1; i < sOut.rows.length; i++) {
    assert.ok(sOut.rows[i].primaryValue <= sOut.rows[i - 1].primaryValue);
  }

  // Rice-only (<=15% LN aligned with DAN_LN_FEW) & Short-only (<=3:00 actual playtime!)
  const riceOut = queryPpCandidates(ds, { subtab: 'diff', mods: ['nm'], riceOnly: true }, LADDER_PARAMS);
  assert.equal(riceOut.rows.some(r => r.c.bid === 101), true, '13% LN must pass <=15% rice filter');
  assert.equal(riceOut.rows.some(r => r.c.bid === 104), false, '18% LN excluded by <=15% rice filter');
  assert.equal(riceOut.rows.some(r => r.c.bid === 102), false, '60% LN excluded by riceOnly');

  // 102 NM is 260s (>180s), but 102 DT is 260/1.5 = 173.3s (<=180s)!
  const shortNm = queryPpCandidates(ds, { subtab: 'diff', mods: ['nm'], shortOnly: true }, LADDER_PARAMS);
  assert.equal(shortNm.rows.some(r => r.c.key === '102:nm'), false);
  const shortDt = queryPpCandidates(ds, { subtab: 'diff', mods: ['dt'], shortOnly: true }, LADDER_PARAMS);
  assert.equal(shortDt.rows.some(r => r.c.key === '102:dt'), true);

  // Star Diff views: ratio_high enforces v4 >= 2.00; Loved default OFF and opt-in ON
  const diffDefault = queryPpCandidates(ds, { subtab: 'diff', diffView: 'off_higher' }, LADDER_PARAMS);
  assert.equal(diffDefault.rows.some(r => r.c.bid === 103), false);
  const diffWithLoved = queryPpCandidates(ds, { subtab: 'diff', diffView: 'off_higher', includeLoved: true }, LADDER_PARAMS);
  assert.equal(diffWithLoved.rows[0].c.bid, 103);

  const ratioOut = queryPpCandidates(ds, { subtab: 'diff', diffView: 'ratio_high', mods: ['nm'] }, LADDER_PARAMS);
  assert.equal(ratioOut.rows.some(r => r.c.bid === 104), false, 'v4=1.20 must be gated out by v4>=2.00');
  assert.equal(ratioOut.rows[0].c.bid, 101);

  const bandOut = queryPpCandidates(ds, { subtab: 'diff', diffView: 'band_residual', mods: ['nm'] }, LADDER_PARAMS);
  assert.ok(bandOut.rows.length >= 2);

  // Local marks: hidden excluded from all, shown in hidden; hideDone excludes done; fav filters fav
  const marks = {
    '101:nm': { hidden: true },
    '102:nm': { done: true, fav: true },
  };
  const mAll = queryPpCandidates(ds, { subtab: 'diff', mods: ['nm'] }, LADDER_PARAMS, { marks });
  assert.equal(mAll.rows.some(r => r.c.key === '101:nm'), false);
  const mHideDone = queryPpCandidates(ds, { subtab: 'diff', mods: ['nm'], hideDone: true }, LADDER_PARAMS, { marks });
  assert.equal(mHideDone.rows.some(r => r.c.key === '102:nm'), false);
  const mFav = queryPpCandidates(ds, { subtab: 'diff', mods: ['nm'], markFilter: 'fav' }, LADDER_PARAMS, { marks });
  assert.deepEqual(mFav.rows.map(r => r.c.key), ['102:nm']);
  const mHidden = queryPpCandidates(ds, { subtab: 'diff', mods: ['nm'], markFilter: 'hidden' }, LADDER_PARAMS, { marks });
  assert.deepEqual(mHidden.rows.map(r => r.c.key), ['101:nm']);

  // Performance test: 68,004 synthetic candidates (22,668 charts x 3 mods) must filter & sort in < 30 ms
  const bigCandidates = [];
  for (let i = 0; i < 22668; i++) {
    const bid = i + 1;
    const baseV4 = 1.5 + (i % 70) * 0.1;
    const baseOff = baseV4 + ((i % 19) - 9) * 0.08;
    const durNm = 60 + (i % 240);
    const nObj = 300 + (i % 1500);
    const nLn = Math.floor(nObj * ((i % 10) * 0.08));
    for (let m = 0; m < 3; m++) {
      const mod = m === 0 ? 'ht' : m === 1 ? 'nm' : 'dt';
      const rate = m === 0 ? 0.75 : m === 1 ? 1 : 1.5;
      const v4Star = Math.max(0.5, baseV4 * (0.7 + 0.3 * rate));
      const offStar = Math.max(0.5, baseOff * (0.7 + 0.3 * rate));
      bigCandidates.push({
        key: `${bid}:${mod}`, bid, bsid: bid, md5: '0'.repeat(32), mod, modBit: 1 << m, rate,
        approved: (i % 9 === 0) ? 4 : 1, isRanked: (i % 9 !== 0), isLoved: (i % 9 === 0),
        artist: 'a', title: 't', displayArtist: 'a', displayTitle: 't', version: 'v', creator: 'c',
        _hay: 'a t v c', bidStr: String(bid), bsidStr: String(bid),
        offStar, v4Star, diffOffMinusV4: offStar - v4Star, band: Math.floor(v4Star * 2),
        nObj, nLn, lnFrac: nLn / nObj, od: 8, durNmS: durNm, durS: durNm / rate,
        flags: PP_FLAG_RELIABLE, reliable: true, oor: false, sv: false, sb: false,
        srBase: 8.0 * Math.pow(Math.max(offStar - 0.15, 0.05), 2.2),
        lenBonusStable: lengthBonus(nObj), lenBonusLazer: lengthBonus(nObj + nLn),
        bandDevRanked: offStar - v4Star, bandDevAll: offStar - v4Star, bandMedRanked: 0, bandMedAll: 0,
      });
    }
  }
  const bigDs = { candidates: bigCandidates, count: bigCandidates.length, chartCount: 22668 };
  // Warm up JIT for all 3 branches, then verify median of 3 runs stays strictly < 30 ms
  const benchTab = (opts) => {
    queryPpCandidates(bigDs, opts, LADDER_PARAMS);
    const runs = [
      queryPpCandidates(bigDs, opts, LADDER_PARAMS),
      queryPpCandidates(bigDs, opts, LADDER_PARAMS),
      queryPpCandidates(bigDs, opts, LADDER_PARAMS),
    ];
    const times = runs.map(r => r.elapsedMs).sort((a, b) => a - b);
    return { ...runs[0], medianMs: times[1] };
  };
  const perfTarget = benchTab({ subtab: 'target', targetPp: 300 });
  const perfSkill = benchTab({ subtab: 'skill', mySkill: 4.8 });
  const perfDiff = benchTab({ subtab: 'diff', diffView: 'off_higher' });
  assert.ok(perfTarget.total > 1000 && perfTarget.rows.length === 50);
  assert.ok(perfSkill.total > 1000 && perfSkill.rows.length === 50);
  assert.ok(perfDiff.total > 1000 && perfDiff.rows.length === 50);
  assert.ok(perfTarget.medianMs < 30, `68k targetPp query median ${perfTarget.medianMs.toFixed(1)}ms (expected < 30ms)`);
  assert.ok(perfSkill.medianMs < 30, `68k mySkill query median ${perfSkill.medianMs.toFixed(1)}ms (expected < 30ms)`);
  assert.ok(perfDiff.medianMs < 30, `68k diff query median ${perfDiff.medianMs.toFixed(1)}ms (expected < 30ms)`);
});

// ---------------------------------------------------------------- 9. URL round-trip & XSS safety
test('URL share query round-trip preserves filters, omits local-only state, sanitizes invalid params, and escapes XSS strings', async () => {
  const input = {
    subtab: 'skill',
    mySkill: 5.35,
    client: 'lazer',
    stressMinusOne: true,
    mods: ['nm', 'dt'],
    durMin: 45,
    durMax: 180,
    riceOnly: true,
    shortOnly: true,
    includeUnreliable: true,
    offMin: 4.5,
    offMax: 7.5,
    v4Min: 4.0,
    v4Max: 6.5,
    odMin: 7,
    odMax: 9,
    query: 'railgun',
    // Local-only fields must NOT appear in encoded URL
    hideDone: true,
    markFilter: 'fav',
    deltaU: 0.77,
  };
  const qs = encodePpQueryParams(input);
  assert.ok(qs.includes('tab=pp'));
  assert.ok(qs.includes('client=lazer'));
  assert.equal(qs.includes('delta'), false);
  assert.equal(qs.includes('hideDone'), false);
  assert.equal(qs.includes('fav'), false);

  // Explicit client=stable is always encoded in share URLs so recipient's local Lazer calib cannot override it
  const stableQs = encodePpQueryParams({ subtab: 'target', targetPp: 350, client: 'stable' });
  assert.ok(stableQs.includes('client=stable'), stableQs);
  const stableDec = decodePpQueryParams(stableQs);
  assert.equal(stableDec.hasExplicitClient, true);
  assert.equal(stableDec.state.client, 'stable');

  const decoded = decodePpQueryParams(qs);
  assert.equal(decoded.isPpTab, true);
  assert.equal(decoded.state.subtab, 'skill');
  assert.equal(decoded.state.mySkill, 5.35);
  assert.equal(decoded.state.client, 'lazer');
  assert.equal(decoded.state.stressMinusOne, true);
  assert.deepEqual(decoded.state.mods, ['nm', 'dt']);
  assert.equal(decoded.state.durMin, 45);
  assert.equal(decoded.state.durMax, 180);
  assert.equal(decoded.state.riceOnly, true);
  assert.equal(decoded.state.shortOnly, true);
  assert.equal(decoded.state.includeUnreliable, true);
  assert.equal(decoded.state.offMin, 4.5);
  assert.equal(decoded.state.offMax, 7.5);
  assert.equal(decoded.state.v4Min, 4.0);
  assert.equal(decoded.state.v4Max, 6.5);
  assert.equal(decoded.state.odMin, 7);
  assert.equal(decoded.state.odMax, 9);
  assert.equal(decoded.state.query, 'railgun');
  assert.equal(decoded.state.deltaU, 0);

  // Hostile / out-of-range URL params sanitize safely (P2-12 snaps dmin/dmax to 15s step)
  const hostile = decodePpQueryParams('?tab=pp&sub=evil&pp=-999&skill=999&mods=xx&dmin=400&dmax=100&view=bad');
  assert.equal(hostile.isPpTab, true);
  assert.equal(hostile.state.subtab, 'target');
  assert.equal(hostile.state.targetPp, 300);
  assert.equal(hostile.state.mySkill, 4.5);
  assert.deepEqual(hostile.state.mods, ['ht', 'nm', 'dt']);
  assert.equal(hostile.state.durMin, 105);
  assert.equal(hostile.state.durMax, 105);
  assert.equal(hostile.state.diffView, 'off_higher');

  const snapped = decodePpQueryParams('?tab=pp&dmin=10&dmax=100');
  assert.equal(snapped.state.durMin, 15);
  assert.equal(snapped.state.durMax, 105);

  // Duration open upper bound
  const openEnd = decodePpQueryParams(encodePpQueryParams({ subtab: 'target', durMin: 30, durMax: DURATION_SLIDER_MAX_S }));
  assert.equal(openEnd.state.durMin, 30);
  assert.equal(openEnd.state.durMax, DURATION_SLIDER_MAX_S);

  // XSS strings in metadata never turn into raw HTML when rendered by pp-workbench DOM nodes
  const xssTitle = '<img src=x onerror=alert(1)>';
  const xssCreator = '"><script>alert(2)</script>';
  const idx = buildSearchIndex({
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [[555001, 55500, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Art', xssTitle, '<b>Diff</b>', xssCreator, 1, 4.5, 6.5, 0]],
  });
  const pp = validatePpIndexDoc({
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    rev: 'xss',
    scale: 10000,
    rows: [[555001, 35000, 52000, 72000, 32000, 45000, 65000, 1000, 0, 80, 120, PP_FLAG_RELIABLE]],
  });
  const ds = buildPpCandidates(pp, idx);
  const out = queryPpCandidates(ds, { subtab: 'diff', query: 'onerror=alert' }, LADDER_PARAMS);
  assert.equal(out.rows.length, 3);
  assert.equal(out.rows[0].c.displayTitle, xssTitle);
  assert.equal(out.rows[0].c.creator, xssCreator);
});

test('mountPpWorkbench renders safely with XSS strings, canonical osu! links, detail jump, and graceful unavailable state', async () => {
  resetCatalogCache();
  resetSearchCache();
  resetPpIndexCache();

  const savedGlobals = new Map(
    ['document', 'window', 'location', 'localStorage', 'fetch'].map(k => [
      k, { exists: Object.hasOwn(globalThis, k), value: globalThis[k] },
    ])
  );

  function makeEl(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      style: {},
      hidden: false,
      disabled: false,
      checked: false,
      open: false,
      value: '',
      textContent: '',
      children: [],
      classList: {
        add(...cs) { for (const c of cs) classes.add(c); },
        contains(c) { return classes.has(c); },
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      append(...kids) {
        for (const kid of kids) {
          if (kid && kid.nodeType === 11) this.children.push(...kid.children);
          else if (kid && kid.nodeType) this.children.push(kid);
          else this.children.push({ nodeType: 3, textContent: String(kid) });
        }
      },
      replaceChildren(...kids) { this.children = []; this.append(...kids); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {} });
      },
      querySelector(sel) {
        return walk(this).find(node => matchSel(node, sel)) || null;
      },
      querySelectorAll(sel) {
        return walk(this).filter(node => matchSel(node, sel));
      },
    };
    return el;
  }

  function matchSel(node, sel) {
    if (!node || node.nodeType !== 1) return false;
    if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
    return node.tagName.toLowerCase() === sel.toLowerCase();
  }

  function walk(rootNode) {
    const out = [];
    for (const child of rootNode.children || []) {
      out.push(child);
      if (child.children) out.push(...walk(child));
    }
    return out;
  }

  const xssTitle = '<img src=x onerror=alert(1)>';
  const ppDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    rev: 'dom-test',
    scale: 10000,
    rows: [[555001, 35000, 58000, 78000, 31000, 42000, 62000, 1000, 20, 80, 110, PP_FLAG_RELIABLE]],
  };
  const sDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [[555001, 55500, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Artist', xssTitle, '4K MX', 'Mapper', 1, 4.2, 6.2, 0]],
  };
  const ppGz = makeGzResponse(ppDoc);
  const sGz = makeGzResponse(sDoc);
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'dom-test',
    source_cutoff: '2026-12-01',
    count: 1,
    search_index: { path: 'search-index.json.gz', encoding: 'gzip' },
    pp_index: { path: 'pp-index.json.gz', encoding: 'gzip', count: 1, sha256: ppGz.sha },
  };

  const memStore = new Map();
  // Pre-seed a saved 6-judgement calibration play with Lazer hit count (1400 vs Stable 1000) to verify smart one-click switch UI
  memStore.set('osu-star-web.pp.calib.v2', JSON.stringify({
    plays: [{
      id: 'seed-1',
      bid: 555001,
      title: 'Seed LN [4K MX]',
      mod: 'nm',
      v4Map: { ht: 3.1, nm: 4.2, dt: 6.2 },
      v4Star: 4.2,
      od: 8,
      nObj: 1000,
      nLn: 400,
      inputMode: 'counts',
      accPct: '96.00',
      countsRaw: '1000 / 350 / 30 / 10 / 5 / 5',
      countsArr: ['1000', '350', '30', '10', '5', '5'],
    }],
    appliedSkill: null,
    appliedDeltaU: 0,
  }));
  globalThis.localStorage = {
    getItem: k => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => { memStore.set(k, String(v)); },
  };
  globalThis.location = { href: 'https://example.test/osu-star-web/?tab=pp&sub=target&pp=300', search: '?tab=pp&sub=target&pp=300' };
  globalThis.window = { isSecureContext: false, confirm: () => true };
  globalThis.document = {
    activeElement: null,
    createElement: makeEl,
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => ({ nodeType: 11, children: [], append(...k) { this.children.push(...k); } }),
  };
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return { ok: true, json: async () => manifest };
    if (href.includes('pp-index.json.gz')) return ppGz.resp;
    if (href.includes('search-index.json.gz')) return sGz.resp;
    return { ok: false, status: 404 };
  };

  try {
    const { mountPpWorkbench } = await import('../docs/js/pp-workbench.js');
    const root = makeEl('section');
    let openedDetail = null;
    const wb = mountPpWorkbench(root, {
      getLadder: () => LADDER_PARAMS,
      initialSearch: '?tab=pp&sub=target&pp=300',
      openBeatmapDetail(info) { openedDetail = info; },
    });
    // Wait for async index fetches to settle
    await new Promise(r => setTimeout(r, 40));

    const rows = root.querySelectorAll('.pp-row');
    assert.ok(rows.length >= 1, 'PP workbench should render candidate rows');
    const titleEl = rows[0].querySelector('.pp-row-title');
    assert.equal(titleEl.textContent, `${xssTitle} [4K MX]`, 'XSS string must remain literal textContent');
    const link = rows[0].querySelector('.pp-osu-link');
    assert.equal(link.getAttribute('href'), 'https://osu.ppy.sh/b/555001');
    const detailBtn = rows[0].querySelectorAll('button').find(b => b.textContent === '详情');
    assert.ok(detailBtn);
    detailBtn.dispatch('click');
    assert.equal(openedDetail?.beatmapId, 555001);
    assert.equal(openedDetail?.md5, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.ok([0.75, 1, 1.5].includes(openedDetail?.rate));

    // Dual duration slider uses 15s step & 600s max; rice filter displays <=15%
    const ranges = root.querySelectorAll('.pp-dual-input');
    assert.equal(ranges.length, 2);
    assert.equal(ranges[0].getAttribute('step'), '15');
    assert.equal(ranges[1].getAttribute('max'), '600');
    const spans = root.querySelectorAll('span').map(s => s.textContent);
    assert.ok(spans.some(t => t.includes('米图（长条 ≤15%）')));
    assert.ok(spans.some(t => t.includes('该倍速实际时长')));

    // Honest boundary notes present (HT NoMod slope & Lazer CL)
    const notesText = root.querySelector('.pp-method-notes')?.querySelectorAll('li').map(li => li.textContent).join('\n') || '';
    assert.ok(notesText.includes('0.3★') && notesText.includes('NoMod'));
    assert.ok(notesText.includes('Lazer') && notesText.includes('CL') && notesText.includes('305'));

    // One-click smart client switch button switches Stable -> Lazer cleanly
    assert.equal(wb.getState().client, 'stable');
    const swBtn = root.querySelector('.pp-switch-client-btn');
    assert.ok(swBtn && swBtn.textContent.includes('Lazer'));
    swBtn.dispatch('click');
    assert.equal(wb.getState().client, 'lazer');
    assert.equal(root.querySelector('.pp-switch-client-btn'), null);
  } finally {
    resetCatalogCache();
    resetSearchCache();
    resetPpIndexCache();
    for (const [k, desc] of savedGlobals) {
      if (desc.exists) globalThis[k] = desc.value;
      else delete globalThis[k];
    }
  }
});

// ---------------------------------------------------------------- 11. Audit P1 & P2 regression suite
test('P1-1, P1-3, P1-4, P2-3, P2-4, P2-6, P2-7, P2-8 regressions: Lazer 305 round-trip, corrupt calib storage, low-star belowScale, anti-pingpong, stress contrast, pagination > 1000, ladder retry', async () => {
  // P1-1: #4983215 WACCA NM at 350 pp on Lazer -> display 305-acc (~96.55%) round-trips via Lazer % calibration back to ~4.88★ & 350 pp
  const waccaSearch = buildSearchIndex({
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      [4983215, 2299000, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'USAO & Kobaryo', 'WACCA ULTRA DREAM MEGAMIX', 'FANTASY', 'ler1211', 1, 4.49, 6.96, 0],
      [193127, 63089, '2af9474cdc00229d9cbc30b7a5d9dd57', 'fripSide', 'only my railgun', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
    ],
  });
  const waccaPp = validatePpIndexDoc({
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    rev: 'p1-reg',
    scale: PP_INDEX_SCALE,
    rows: [
      [4983215, 525880, 626160, 822460, 346833, 449348, 695777, 4757, 840, 80, 348.40, PP_FLAG_RELIABLE],
      [193127, 175660, 216390, 283350, 139290, 193119, 310551, 422, 32, 70, 94.12, PP_FLAG_RELIABLE],
    ],
  });
  const waccaDs = buildPpCandidates(waccaPp, waccaSearch);
  const laz350 = queryPpCandidates(waccaDs, { subtab: 'target', targetPp: 350, client: 'lazer', mods: ['nm'] }, LADDER_PARAMS);
  const wRow = laz350.rows.find(r => r.c.bid === 4983215);
  assert.ok(wRow);
  assert.ok(wRow.reqDisplayAcc < wRow.reqAccV1, 'Lazer 305 display acc must be below ScoreV1 acc');
  const shownPct = (wRow.reqDisplayAcc * 100).toFixed(2);
  assert.equal(shownPct, '96.55');
  assert.equal(wRow.primaryValue.toFixed(2), '4.88');

  // Feed shown Lazer % back into Lazer calibration -> recovers exact skill 4.88★ & 350 pp
  const calBack = evaluateCalibrationPlay({
    v4Star: wRow.c.v4Star, mod: 'nm', od: 8, nObj: 4757, nLn: 840,
    client: 'lazer', inputMode: 'pct', accPct: shownPct,
  }, LADDER_PARAMS);
  assert.equal(calBack.ok, true);
  assert.ok(Math.abs(calBack.skillStar - wRow.primaryValue) < 0.01, `skill mismatch ${calBack.skillStar} vs ${wRow.primaryValue}`);
  const skillBack = queryPpCandidates(waccaDs, { subtab: 'skill', mySkill: calBack.skillStar, client: 'lazer', mods: ['nm'] }, LADDER_PARAMS);
  const sRow = skillBack.rows.find(r => r.c.bid === 4983215);
  assert.ok(sRow && Math.abs(sRow.primaryValue - 350) < 1.0, `expected ~350pp back, got ${sRow?.primaryValue}`);
  assert.equal((sRow.expDisplayAcc * 100).toFixed(2), shownPct);

  // P1-4: 10 pp target sets belowScale = true (< 0.50★); #193127 at 90% calibration sets belowScale & clamps to 0.50★
  const lowTarget = queryPpCandidates(waccaDs, { subtab: 'target', targetPp: 10, mods: ['nm'], includeUnreliable: true }, LADDER_PARAMS);
  const lowRow = lowTarget.rows.find(r => r.c.bid === 193127);
  assert.ok(lowRow && lowRow.primaryValue < PP_SKILL_MIN && lowRow.belowScale === true);
  const lowCal = aggregateCalibration([{
    v4Star: 1.93119, mod: 'nm', od: 7, nObj: 422, nLn: 32, client: 'stable', inputMode: 'pct', accPct: '90.0',
  }], LADDER_PARAMS);
  assert.equal(lowCal.ok, true);
  assert.equal(lowCal.belowScale, true);
  assert.equal(lowCal.clampedSkillStar, PP_SKILL_MIN);
  assert.equal(clampSkillStar(0.1), PP_SKILL_MIN);
  assert.equal(clampSkillStar(14.0), PP_SKILL_MAX);
  const lowShare = encodePpQueryParams({ subtab: 'skill', mySkill: lowCal.clampedSkillStar });
  assert.equal(decodePpQueryParams(lowShare).state.mySkill, PP_SKILL_MIN);

  // P2-3: Anti-pingpong on #425725 (nObj=986, nLn=6, total=987) & exact midpoint 989
  const stable425 = checkJudgementTotal(987, 986, 6, 'stable');
  assert.equal(stable425.level, 'info');
  assert.equal(stable425.suggestedClient, null);
  const lazer425 = checkJudgementTotal(987, 986, 6, 'lazer');
  assert.equal(lazer425.level, 'switch');
  assert.equal(lazer425.suggestedClient, 'stable');
  assert.equal(checkJudgementTotal(989, 986, 6, 'stable').suggestedClient, null);
  assert.equal(checkJudgementTotal(989, 986, 6, 'lazer').suggestedClient, null);

  // P2-6: Stress -1% on My Skill provides distinct normalPp > ppMinus1
  const stressSkill = queryPpCandidates(waccaDs, { subtab: 'skill', mySkill: 5.0, stressMinusOne: true, mods: ['nm'] }, LADDER_PARAMS);
  const wStress = stressSkill.rows.find(r => r.c.bid === 4983215);
  assert.ok(wStress && wStress.normalPp > wStress.ppMinus1 + 10);
  assert.ok(Math.abs(wStress.primaryValue - wStress.ppMinus1) < 1e-9);

  // P2-7: Query pagination genuinely breaks past 1,000 candidates
  const rows1120 = [];
  const search1120 = [];
  for (let i = 0; i < 400; i++) {
    const bid = 700000 + i;
    const hex = String(i).padStart(32, '0');
    search1120.push([bid, bid, hex, 'Art', `Song ${i}`, 'MX', 'Map', 1, 4.2, 6.2, 0]);
    rows1120.push([bid, 400000, 560000, 760000, 300000, 420000, 620000, 1000, 50, 80, 120, PP_FLAG_RELIABLE]);
  }
  const ds1200 = buildPpCandidates(
    validatePpIndexDoc({ schema_version: 1, model_version: 'v4-2026-11-23', rev: 'p27', scale: PP_INDEX_SCALE, rows: rows1120 }),
    buildSearchIndex({ schema_version: 1, model_version: 'v4-2026-11-23', source_cutoff: '2026-12-01', rows: search1120 }),
  );
  const sliceBeyond1k = queryPpCandidates(ds1200, { subtab: 'diff', startOffset: 1050, pageSize: 50 }, LADDER_PARAMS);
  assert.equal(sliceBeyond1k.total, 1200);
  assert.equal(sliceBeyond1k.rows.length, 50);

  // P1-3 + P2-4 + P2-7 + P2-8 DOM checks (corrupt localStorage, client persistence, last-page shrink, ladder retry)
  resetCatalogCache();
  resetSearchCache();
  resetPpIndexCache();
  const savedGlobals = new Map(
    ['document', 'window', 'location', 'localStorage', 'fetch'].map(k => [
      k, { exists: Object.hasOwn(globalThis, k), value: globalThis[k] },
    ])
  );
  function makeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    return {
      nodeType: 1, tagName: tag.toUpperCase(), style: {}, hidden: false, disabled: false,
      checked: false, open: false, value: '', textContent: '', children: [],
      classList: { add(...cs) { for (const c of cs) classes.add(c); }, contains(c) { return classes.has(c); } },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      append(...kids) {
        for (const kid of kids) {
          if (kid && kid.nodeType === 11) this.children.push(...kid.children);
          else if (kid && kid.nodeType) this.children.push(kid);
          else this.children.push({ nodeType: 3, textContent: String(kid) });
        }
      },
      replaceChildren(...kids) { this.children = []; this.append(...kids); },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      dispatch(type) { for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {} }); },
      querySelector(sel) { return walk(this).find(n => (sel.startsWith('.') ? n.classList.contains(sel.slice(1)) : n.tagName.toLowerCase() === sel.toLowerCase())) || null; },
      querySelectorAll(sel) { return walk(this).filter(n => (sel.startsWith('.') ? n.classList.contains(sel.slice(1)) : n.tagName.toLowerCase() === sel.toLowerCase())); },
    };
  }
  function walk(rootNode) {
    const out = [];
    for (const child of rootNode.children || []) {
      out.push(child);
      if (child.children) out.push(...walk(child));
    }
    return out;
  }

  // 51 ranked candidates (17 charts x 3 mods) to test page 2 -> page 1 auto-clamp when 51st item hidden
  const pRows = [];
  const sRows = [];
  for (let i = 0; i < 17; i++) {
    const bid = 800000 + i;
    sRows.push([bid, bid, String(bid).padStart(32, 'a'), 'Art', `Map ${i}`, 'MX', 'Map', 1, 0.95, 1.50, 0]);
    pRows.push([bid, 175660, 216390, 283350, 75000, 95000, 150000, 422, 32, 70, 94.12, PP_FLAG_RELIABLE]);
  }
  const pGz = makeGzResponse({ schema_version: 1, model_version: 'v4-2026-11-23', rev: 'dom-p2', scale: PP_INDEX_SCALE, rows: pRows });
  const sGz = makeGzResponse({ schema_version: 1, model_version: 'v4-2026-11-23', source_cutoff: '2026-12-01', rows: sRows });
  const mf = {
    schema_version: 1, model_version: 'v4-2026-11-23', enabled: true, rev: 'dom-p2',
    source_cutoff: '2026-12-01', count: 17,
    search_index: { path: 'search-index.json.gz', encoding: 'gzip' },
    pp_index: { path: 'pp-index.json.gz', encoding: 'gzip', count: 17, sha256: pGz.sha },
  };
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); } };
  globalThis.location = { href: 'https://example.test/osu-star-web/?tab=pp&pp=10', search: '?tab=pp&pp=10' };
  globalThis.window = { isSecureContext: false, confirm: () => true };
  globalThis.document = {
    activeElement: null, createElement: makeNode,
    createTextNode: t => ({ nodeType: 3, textContent: String(t) }),
    createDocumentFragment: () => ({ nodeType: 11, children: [], append(...k) { this.children.push(...k); } }),
  };
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return { ok: true, json: async () => mf };
    if (href.includes('pp-index.json.gz')) return pGz.resp;
    if (href.includes('search-index.json.gz')) return sGz.resp;
    return { ok: false, status: 404 };
  };

  try {
    const { mountPpWorkbench } = await import('../docs/js/pp-workbench.js');

    // P1-3: Corrupt calibration payloads never crash workbench mount
    for (const badJson of ['{"plays":[null, 42, {"bid":-1}, {"bid":100,"v4Map":{}}]}', '[]', '"bad"', '{not-json']) {
      mem.set('osu-star-web.pp.calib.v2', badJson);
      const rCorrupt = makeNode('section');
      mountPpWorkbench(rCorrupt, { getLadder: () => LADDER_PARAMS, initialSearch: '?tab=pp&pp=10&unrel=1' });
      await new Promise(r => setTimeout(r, 35));
      const cards = rCorrupt.querySelectorAll('.pp-row');
      assert.ok(cards.length >= 1, `Workbench must recover from corrupt calib: ${badJson}`);
      // P1-4: 10 pp low-star hero renders "低于刻度" (never negative star!)
      assert.equal(cards[0].querySelector('.pp-hero-val').textContent, '低于刻度');
    }

    // P2-4: Persisted Lazer client + deltaU restores automatically on fresh mount
    mem.set('osu-star-web.pp.calib.v2', JSON.stringify({
      plays: [], appliedSkill: 4.24, appliedDeltaU: -0.0046, client: 'lazer',
    }));
    const rPersist = makeNode('section');
    const wbPersist = mountPpWorkbench(rPersist, { getLadder: () => LADDER_PARAMS, initialSearch: '?tab=pp&pp=10&unrel=1' });
    await new Promise(r => setTimeout(r, 35));
    assert.equal(wbPersist.getState().client, 'lazer');
    assert.equal(wbPersist.getState().deltaU, -0.0046);
    assert.ok(rPersist.querySelector('.pp-row-tol').textContent.includes('(Lazer)'));

    // Also verify default (empty search) restores appliedSkill + client + deltaU
    const rPersistEmpty = makeNode('section');
    const wbPersistEmpty = mountPpWorkbench(rPersistEmpty, { getLadder: () => LADDER_PARAMS, initialSearch: '' });
    await new Promise(r => setTimeout(r, 35));
    assert.equal(wbPersistEmpty.getState().client, 'lazer');
    assert.equal(wbPersistEmpty.getState().mySkill, 4.24);
    assert.equal(wbPersistEmpty.getState().deltaU, -0.0046);

    // Final P2 #2: Explicit client=stable share URL overrides recipient's persisted Lazer calibration
    const stableShareUrl = encodePpQueryParams({ subtab: 'target', targetPp: 10, client: 'stable', includeUnreliable: true });
    assert.ok(stableShareUrl.includes('client=stable'));
    const rStableShare = makeNode('section');
    const wbStableShare = mountPpWorkbench(rStableShare, { getLadder: () => LADDER_PARAMS, initialSearch: stableShareUrl });
    await new Promise(r => setTimeout(r, 35));
    assert.equal(wbStableShare.getState().client, 'stable');
    assert.equal(rStableShare.querySelector('.pp-row-tol').textContent.includes('(Lazer)'), false);

    // Final P2 #3: My Skill range slider & number input both use step="0.01" and preserve 4.88★ exactly
    const rSkillStep = makeNode('section');
    mountPpWorkbench(rSkillStep, { getLadder: () => LADDER_PARAMS, initialSearch: '?tab=pp&sub=skill&skill=4.88&client=stable' });
    await new Promise(r => setTimeout(r, 35));
    const skillSlider = rSkillStep.querySelector('.pp-skill-range');
    const skillInput = rSkillStep.querySelector('.pp-num-input');
    assert.equal(skillSlider.getAttribute('step'), '0.01');
    assert.equal(skillSlider.value, '4.88');
    assert.equal(skillInput.getAttribute('step'), '0.01');
    assert.equal(skillInput.value, '4.88');

    // P2-8: Failed acc-ladder.json renders retry button and recovers when clicked
    let curLadder = null;
    let curPhase = 'error';
    let retried = 0;
    const rRetry = makeNode('section');
    const wbRetry = mountPpWorkbench(rRetry, {
      getLadder: () => curLadder,
      getLadderPhase: () => curPhase,
      retryLadder() {
        retried++;
        curLadder = LADDER_PARAMS;
        curPhase = 'ready';
        wbRetry.notifyLadderReady();
      },
      initialSearch: '?tab=pp&pp=10&unrel=1',
    });
    await new Promise(r => setTimeout(r, 35));
    const retryBtn = rRetry.querySelector('.pp-retry-ladder-btn');
    assert.ok(retryBtn, 'Expected ladder retry button on error');
    retryBtn.dispatch('click');
    assert.equal(retried, 1);
    assert.ok(rRetry.querySelectorAll('.pp-row').length >= 1);

    // P2-7: Last-page shrink auto-clamps page 2 (1 row) back to page 1 (50 rows, never "第 51–50 条")
    mem.clear();
    const rPage = makeNode('section');
    const wbPage = mountPpWorkbench(rPage, { getLadder: () => LADDER_PARAMS, initialSearch: '?tab=pp&sub=diff' });
    await new Promise(r => setTimeout(r, 35));
    assert.equal(rPage.querySelectorAll('.pp-row').length, 50);
    const nextBtn = rPage.querySelectorAll('button').find(b => b.textContent === '下一页');
    nextBtn.dispatch('click');
    assert.equal(wbPage.getState().page, 2);
    assert.equal(rPage.querySelectorAll('.pp-row').length, 1);
    // Hide the sole item on page 2 -> total drops 51 -> 50 -> must auto-clamp to page 1!
    const hideBtn = rPage.querySelector('.pp-row').querySelectorAll('button').find(b => b.textContent === '隐藏');
    hideBtn.dispatch('click');
    assert.equal(wbPage.getState().page, 1);
    assert.equal(rPage.querySelectorAll('.pp-row').length, 50);
    const sumTxt = rPage.querySelector('.pp-summary').textContent;
    assert.ok(sumTxt.includes('显示第 1–50 条'), sumTxt);
    // Final P2 #5: Last page never appends null into pager DOM (no "下一页null" text node!)
    const pagerNode = rPage.querySelector('.pp-pager');
    const pagerAllText = walk(pagerNode).map(n => n.textContent || '').join('');
    assert.equal(pagerAllText.includes('null'), false, `Pager leaked null text: ${pagerAllText}`);
    assert.equal(pagerNode.querySelector('.pp-load-more-btn'), null);

    // Final P2 #4: Rate plot restores selected rate on blur after focused hover
    const savedCe = globalThis.customElements;
    const savedHtmlEl = globalThis.HTMLElement;
    const ceReg = new Map();
    globalThis.HTMLElement = class {};
    globalThis.customElements = { get: k => ceReg.get(k), define: (k, v) => ceReg.set(k, v) };
    globalThis.document.createElementNS = (_ns, tag) => {
      const n = makeNode(tag);
      n.isConnected = true;
      n.getBoundingClientRect = () => ({ left: 0, width: 400, top: 0, height: 220 });
      return n;
    };
    const { createPlot } = await import('../docs/js/chart-plot.js');
    const movedRates = [];
    const plot = createPlot({
      title: 'rate', yTitle: 'star', min: 0.5, max: 2, step: 0.01,
      ticks: [0.5, 0.75, 1, 1.5, 2], tickLabel: v => `${v}×`,
      describe: (v, s) => `${v} ${s}`,
      lines: [{ points: [{ x: 0.5, star: 2 }, { x: 0.75, star: 3 }, { x: 1.5, star: 6 }, { x: 2, star: 8 }] }],
      tiers: [], selected: 1.5, initial: 1.5, resetOnLeave: true,
      valueAt: v => v * 4,
      onMove: v => movedRates.push(v),
    });
    const svgEl = plot.host.querySelector('svg');
    globalThis.document.activeElement = svgEl;
    plot.move(0.75);
    assert.equal(movedRates[movedRates.length - 1], 0.75);
    svgEl.dispatch('pointerleave');
    assert.equal(movedRates[movedRates.length - 1], 0.75, 'pointerleave keeps preview while focused');
    globalThis.document.activeElement = null;
    svgEl.dispatch('blur');
    assert.equal(movedRates[movedRates.length - 1], 1.5, 'blur must restore selected rate 1.5');
    if (savedCe === undefined) delete globalThis.customElements; else globalThis.customElements = savedCe;
    if (savedHtmlEl === undefined) delete globalThis.HTMLElement; else globalThis.HTMLElement = savedHtmlEl;

    // Final P2 #1: app.js shareUrlForBeatmap explicitly writes rate=1 for NM cards
    const appSrc = fs.readFileSync(new URL('../docs/js/app.js', import.meta.url), 'utf8');
    const shareMatch = appSrc.match(/function shareUrlForBeatmap[\s\S]*?\n\}/);
    assert.ok(shareMatch && shareMatch[0].includes('norm === 0.75 || norm === 1 || norm === 1.5'));
  } finally {
    resetCatalogCache();
    resetSearchCache();
    resetPpIndexCache();
    for (const [k, desc] of savedGlobals) {
      if (desc.exists) globalThis[k] = desc.value;
      else delete globalThis[k];
    }
  }
});
