import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { solveFastRoots } from '../docs/js/v4-fast-root.js';
import { gridRootEngine } from '../docs/js/v4-kernel-grid.js';
import { supportValues } from '../docs/js/v4-gpu-stage-b-support.js';
import { createEngine } from '../docs/js/engine.js';
import { V4Score } from '../docs/js/v4-score.js';

const DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs');

const NON_MONOTONE_75_NOTES = [
  [0,0,2,0],[6281,6281,1,0],[6333,6333,2,0],[6385,6385,0,0],[6436,6436,3,0],
  [6488,6488,1,0],[6488,6488,2,0],[6539,6539,0,0],[6591,6591,2,0],[6643,6643,3,0],
  [6695,6901,0,1],[6695,6695,1,0],[7107,7107,0,0],[7107,7107,2,0],[7107,7107,3,0],
  [7159,7159,1,0],[7211,7211,2,0],[7263,7263,1,0],[7315,7315,2,0],[7366,7366,0,0],
  [7417,7417,1,0],[7469,7469,2,0],[7521,7521,0,0],[7521,7521,1,0],[7590,7590,3,0],
  [7659,7659,2,0],[7727,7727,0,0],[7779,7779,1,0],[7779,7779,2,0],[7831,7831,3,0],
  [7883,7883,2,0],[7935,7935,0,0],[7935,7935,1,0],[7986,7986,3,0],[8037,8037,2,0],
  [8089,8089,3,0],[8141,8141,1,0],[8193,8193,0,0],[8193,8193,2,0],[8244,8244,3,0],
  [8296,8296,1,0],[8347,8554,0,1],[8347,8347,2,0],[8761,8761,0,0],[8761,8761,1,0],
  [8761,8761,3,0],[8812,8812,2,0],[8864,8864,3,0],[8916,8916,0,0],[8967,8967,1,0],
  [9019,9019,2,0],[9071,9071,1,0],[9122,9122,3,0],[9174,9174,0,0],[9174,9174,2,0],
  [9226,9226,1,0],[9277,9277,2,0],[9329,9329,3,0],[9380,9380,1,0],[9432,9432,0,0],
  [9432,9432,2,0],[9484,9484,3,0],[9536,9536,1,0],[9587,9587,2,0],[9587,9587,3,0],
  [9639,9639,0,0],[9690,9690,3,0],[9742,9742,2,0],[9794,9794,0,0],[9846,9846,1,0],
  [9846,9846,2,0],[9897,9897,3,0],[9948,9948,1,0],[10000,10240,0,1],[22500,22500,0,0],
];

const RETAINED_GRID = [
  -4, -3.75, -3.5, -3.25, -3, -2.75, -2.5, -2.25, -2, -1.75, -1.5, -1.25,
  -1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2,
  1.903622577824008,
];
const TOP = 1.903622577824008;

function makeMockScorer(fnPerNote, n) {
  const scorer = {
    n,
    canProgress: () => true,
    at(i, t) { return Math.fround(fnPerNote(i, t)); },
    async progression(levels) {
      const out = new Float32Array((levels.length - 1) * n);
      for (let k = 0; k < levels.length - 1; k++) {
        const t = Math.fround(levels[k]);
        for (let i = 0; i < n; i++) out[k * n + i] = Math.fround(fnPerNote(i, t));
      }
      return out;
    },
  };
  async function readLevels(levels) {
    const out = new Float32Array(levels.length * n);
    for (let k = 0; k < levels.length; k++) {
      const t = Math.fround(levels[k]);
      for (let i = 0; i < n; i++) out[k * n + i] = Math.fround(fnPerNote(i, t));
    }
    return out;
  }
  return { scorer, readLevels };
}

test('solveFastRoots preserves first-crossing semantics on non-monotone curves and reports truthful residuals (P0-1 & P2-3)', async () => {
  // Note 0..9: monotone curve crossing around theta = 0.50.
  // Note 10..11: non-monotone hump crossing 0.96 around theta = 1.085, peaking at 1.50 (0.9636),
  // then dipping back to 0.9595 < 0.96 at top = 1.9036.
  const hump = t => {
    if (t <= 1.0) return 0.957882 - 0.12 * (1.0 - t);
    return 0.963649 - 0.024 * (t - 1.5) ** 2;
  };
  const mono = t => 0.96 + 0.06 * Math.tanh(t - 0.5);
  const { scorer, readLevels } = makeMockScorer((i, t) => (i < 10 ? mono(t) : hump(t)), 12);

  // Also test double-crossing wiggle in [0, 1]: crosses at ~0.35, dips below 0.96 at 0.75, recrosses at ~0.92.
  const wiggle = t => {
    if (t < 0) return 0.80 + 0.14 * (t + 1);
    return 0.94 + 0.03 * t + 0.015 * Math.sin(Math.PI * 2 * t);
  };
  const { scorer: wigScorer, readLevels: wigRead } = makeMockScorer((_i, t) => wiggle(t), 4);

  // 1) Segment 10..12 has hump above 0.96 inside (1.0, top) and < 0.96 at top -> MUST NOT extrap_high!
  const axisWeights = new Float64Array(12 * 10);
  for (let i = 10; i < 12; i++) axisWeights[i * 10 + 0] = 1; // axis 0 = hump
  for (let i = 0; i < 10; i++) axisWeights[i * 10 + 1] = 1;  // axis 1 = mono
  const solved = await solveFastRoots({
    grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
    scorer, readLevels,
    weights: null, axisWeights,
    windows: [{ from: 0, to: 10 }, { from: 10, to: 12 }],
    withItems: false,
  });
  // Expected exact root of hump(t) = 0.96 is 1.5 - sqrt(0.003649 / 0.024) = 1.11007...
  const expectedHumpTheta = 1.5 - Math.sqrt((0.963649 - 0.96) / 0.024);
  assert.equal(solved.axisResults[0].flag, '', 'Hump axis must find interior first crossing, not extrap_high');
  assert.ok(Math.abs(solved.axisResults[0].theta - expectedHumpTheta) < 1e-4,
    `Expected hump axis theta ~${expectedHumpTheta}, got ${solved.axisResults[0].theta}`);
  assert.ok(Math.abs(solved.windowRoots[1] - expectedHumpTheta) < 1e-4,
    `Expected hump segment theta ~${expectedHumpTheta}, got ${solved.windowRoots[1]}`);

  // Residual truthfulness (P2-3): must be null when unmeasured, or exact f(round(theta)) - 0.96 when measured
  if (solved.totalResidual !== null) {
    let mean = 0;
    const rt = Math.fround(solved.theta);
    for (let i = 0; i < 12; i++) mean += scorer.at(i, rt);
    assert.ok(Math.abs(solved.totalResidual - (mean / 12 - 0.96)) < 1e-12);
  }
  for (const ax of solved.axisResults) {
    if (ax.status === 'absent' || ax.status === 'lower_tangent' || ax.status === 'upper_common_slope') {
      assert.equal(ax.residual, null);
    }
  }

  // 2) Whole-chart non-monotone hump: must also find interior crossing instead of extrap_high!
  const { scorer: humpAll, readLevels: readHumpAll } = makeMockScorer((_i, t) => hump(t), 4);
  const solvedAll = await solveFastRoots({
    grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
    scorer: humpAll, readLevels: readHumpAll,
    weights: null, axisWeights: null, windows: [], withItems: false,
  });
  assert.equal(solvedAll.flag, '', 'Whole-chart hump must not fall into extrap_high');
  assert.ok(Math.abs(solvedAll.theta - expectedHumpTheta) < 1e-4);

  // 3) Double-crossing wiggle in [0, 1]: must find first crossing (< 0.50), not later crossing (> 0.75)
  const wigSolved = await solveFastRoots({
    grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
    scorer: wigScorer, readLevels: wigRead,
    weights: null, axisWeights: null, windows: [{ from: 0, to: 4 }], withItems: false,
  });
  assert.equal(wigSolved.flag, '');
  assert.ok(wigSolved.theta > 0 && wigSolved.theta < 0.50, `Expected first crossing in (0, 0.50), got ${wigSolved.theta}`);
  assert.ok(wigSolved.windowRoots[0] > 0 && wigSolved.windowRoots[0] < 0.50);

  // 4) Non-original-grid phantom hump must NEVER fabricate a crossing (Bug 1):
  // All original retainedGrid nodes stay < 0.96, while a narrow hump between 1.25 and 1.50
  // (around t = 1.375, where midpoint/Newton can land) pokes slightly above 0.96.
  const phantom = t => {
    const base = t <= 1.0 ? 0.954 - 0.10 * (1.0 - t) : 0.959 - 0.004 * (t - 1.5) ** 2;
    const bump = 0.0018 * Math.exp(-(((t - 1.375) / 0.03) ** 2));
    return base + bump;
  };
  // Note 0..9 cross near 1.375 so whole-chart theta lands right on the phantom hump!
  const steer = t => 0.96 + 0.05 * Math.tanh(t - 1.375);
  const { scorer: phScorer, readLevels: phRead } = makeMockScorer((i, t) => (i < 10 ? steer(t) : phantom(t)), 12);
  const phSolved = await solveFastRoots({
    grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
    scorer: phScorer, readLevels: phRead,
    weights: null, axisWeights: null,
    windows: [{ from: 0, to: 10 }, { from: 10, to: 12 }],
    withItems: false,
  });
  const expectedExtrapTop = TOP + (Math.log(1 - Math.fround(phantom(TOP))) - Math.log(1 - 0.96)) / 0.90376;
  assert.ok(phSolved.windowRoots[1] > TOP,
    `Phantom non-grid hump must NOT create interior root; expected extrap_high > ${TOP}, got ${phSolved.windowRoots[1]}`);
  assert.ok(Math.abs(phSolved.windowRoots[1] - expectedExtrapTop) < 1e-6);

  // 5) P1-1A: Non-grid cached point (0.375) must NEVER split a wide original interval [0, 1]
  // before narrowing on original regular nodes [0.25, 0.50, 0.75] -> locks [0.75, 1.00] (~0.85000)!
  const mCurve = (t, c) => 1 / (1 + Math.exp(-1.3 * (t - c)) / 24);
  const bumped = t => mCurve(t, 0.85) + 0.035 * Math.exp(-(((t - 0.375) / 0.033) ** 2));
  for (const guide of [0.375, 0.6]) {
    const { scorer: s64, readLevels: r64 } = makeMockScorer((i, t) => (i < 63 ? mCurve(t, guide) : bumped(t)), 64);
    const out64 = await solveFastRoots({
      grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
      scorer: s64, readLevels: r64,
      weights: null, axisWeights: null,
      windows: [{ from: 63, to: 64 }],
      withItems: false,
    });
    assert.ok(Math.abs(out64.windowRoots[0] - 0.850002) < 1e-4,
      `P1-1A guide=${guide}: expected ~0.850002, got ${out64.windowRoots[0]}`);
  }

  // 6) P1-1B: Tail-splice semantics matching v4-kernel-grid.js:
  // If ALL 25 regular nodes (-4..2.0) stay < 0.96, even when f(TOP) >= 0.96,
  // both whole-chart and aux MUST return extrap_high with theta = TOP (1.903623), NEVER interior (1.82)!
  const tailPeak = t => 1 / (1 + (0.85 / 24) * Math.cosh(7 * (t - TOP)));
  const { scorer: tailScorer, readLevels: tailRead } = makeMockScorer((_i, t) => tailPeak(t), 4);
  const tailAxisW = new Float64Array(4 * 10);
  for (let i = 0; i < 4; i++) tailAxisW[i * 10 + 0] = 1;
  const tailOut = await solveFastRoots({
    grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
    scorer: tailScorer, readLevels: tailRead,
    weights: null, axisWeights: tailAxisW,
    windows: [{ from: 0, to: 4 }],
    withItems: false,
  });
  assert.equal(tailOut.flag, 'extrap_high', 'P1-1B whole-chart tail peak must return extrap_high');
  assert.ok(Math.abs(tailOut.theta - TOP) < 1e-12, `Expected TOP=${TOP}, got ${tailOut.theta}`);
  assert.equal(tailOut.axisResults[0].flag, 'extrap_high');
  assert.ok(Math.abs(tailOut.axisResults[0].theta - TOP) < 1e-12);
  assert.ok(Math.abs(tailOut.windowRoots[0] - TOP) < 1e-12);

  // 7) Earlier regular-grid hump between coarse anchors (-1 and 0) peaking at -0.50 (~0.9703):
  // Must lock [-0.75, -0.50] (~-0.583570) on BOTH whole-chart and segment, NEVER skip to ~0.809665!
  // Tested under canProgress=true, canProgress=false (mock), AND real WASM V4Score (both progression & logitEnvelope fallback).
  const earlyHump = t => {
    const a = 1 + Math.exp(14 * t - 1.68);
    return a / (a + Math.exp(-11 * t - 9.9) + Math.exp(8 * t));
  };
  for (const allowProg of [true, false]) {
    const { scorer: ehScorer, readLevels: ehRead } = makeMockScorer((_i, t) => earlyHump(t), 64);
    ehScorer.canProgress = () => allowProg;
    const ehSolved = await solveFastRoots({
      grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
      scorer: ehScorer, readLevels: ehRead,
      weights: null, axisWeights: null,
      windows: [{ from: 0, to: 64 }],
      withItems: false,
    });
    assert.equal(ehSolved.flag, '');
    assert.ok(Math.abs(ehSolved.theta - (-0.583570)) < 1e-4,
      `Early regular hump (canProgress=${allowProg}) whole expected -0.583570, got ${ehSolved.theta}`);
    assert.ok(Math.abs(ehSolved.windowRoots[0] - (-0.583570)) < 1e-4,
      `Early regular hump (canProgress=${allowProg}) seg expected -0.583570, got ${ehSolved.windowRoots[0]}`);
  }
  for (const bgLogit of [-60, -70]) {
    const nReal = 64;
    const Ap = new Float32Array(nReal * 402).fill(bgLogit);
    const Bp = new Float32Array(nReal * 402);
    for (let i = 0; i < nReal; i++) {
      const off = i * 402;
      Ap[off + 200] = 0;     Bp[off + 200] = 0;
      Ap[off + 201] = -1.68; Bp[off + 201] = 14;
      Ap[off + 0]   = -9.9;  Bp[off + 0]   = -11;
      Ap[off + 401] = 0;     Bp[off + 401] = 8;
    }
    const outputs = { Ap, Bp, Ar: new Float32Array(0), Br: new Float32Array(0), rho: new Float32Array(0) };
    const layout = { nNotes: nReal, nActions: nReal, heads: Int32Array.from({ length: nReal }, (_, i) => i), lnH: new Int32Array(0), D: new Float32Array(0) };
    const realScorer = new V4Score(outputs, layout, 8, 1, '');
    const realRead = lv => realScorer.readRows(lv);
    const refMode = realScorer.canProgress(RETAINED_GRID) ? 'recurrence' : 'exact';
    const refEng = gridRootEngine(RETAINED_GRID, TOP, realScorer, realRead, null, refMode);
    await refEng.fill();
    const refWhole = await refEng.solve(refEng.aggregate(0, nReal, null), 0.90376, null);
    const fastReal = await solveFastRoots({
      grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
      scorer: realScorer, readLevels: realRead,
      weights: null, axisWeights: null,
      windows: [{ from: 0, to: nReal }],
      withItems: false,
    });
    assert.equal(fastReal.flag, refWhole.flag);
    assert.ok(Math.abs(fastReal.theta - refWhole.theta) < 1e-4,
      `Real V4Score bg=${bgLogit} (${refMode}) whole: ref=${refWhole.theta} fast=${fastReal.theta}`);
    assert.ok(Math.abs(fastReal.windowRoots[0] - refWhole.theta) < 1e-4,
      `Real V4Score bg=${bgLogit} (${refMode}) seg: ref=${refWhole.theta} fast=${fastReal.windowRoots[0]}`);
    assert.ok(Math.abs(fastReal.theta - (-0.583570)) < 5e-4,
      `Real V4Score bg=${bgLogit} expected ~-0.583570, got ${fastReal.theta}`);
  }

  // 8) True extrap_high must report residual === null (never fake 0)
  const { scorer: lowScorer, readLevels: readLow } = makeMockScorer((_i, t) => 0.80 + 0.01 * t, 4);
  const lowAxisW = new Float64Array(4 * 10);
  for (let i = 0; i < 4; i++) lowAxisW[i * 10 + 0] = 1;
  const extrap = await solveFastRoots({
    grid: RETAINED_GRID, top: TOP, u0: 0.90376, u1: 0.90314,
    scorer: lowScorer, readLevels: readLow,
    weights: null, axisWeights: lowAxisW, windows: [], withItems: false,
  });
  assert.equal(extrap.flag, 'extrap_high');
  assert.equal(extrap.totalResidual, null);
  assert.equal(extrap.axisResults[0].residual, null);
});

test('supportValues covers both webgpu and fastRoot boundary checks (P0-2)', async () => {
  const range = { th: { min: -1.0994715250959535, max: 3.8483422860775134 }, star: { max: 10.960401028704643 } };
  let calls = 0;
  const evaluate = async () => { calls++; return { theta: range.th.min, flag: '', star: 1.5 }; };

  // Non-fastRoot plain wasm skips reference check
  const plain = await supportValues({ backend: 'wasm', fastRoot: false, theta: range.th.min - 1e-8, star: 1.5, flag: '' }, range, evaluate);
  assert.equal(calls, 0);
  assert.equal(plain.theta, range.th.min - 1e-8);

  // fastRoot wasm near th.min triggers reference check and restores exact endpoint
  const fast = await supportValues({ backend: 'wasm', fastRoot: true, theta: range.th.min - 1e-8, star: 1.5, flag: '' }, range, evaluate);
  assert.equal(calls, 1);
  assert.equal(fast.theta, range.th.min);

  // webgpu near th.min triggers reference check
  const gpu = await supportValues({ backend: 'webgpu', theta: range.th.min - 1e-8, star: 1.5, flag: '' }, range, evaluate);
  assert.equal(calls, 2);
  assert.equal(gpu.theta, range.th.min);

  // fastRoot far from boundaries pays 0 extra calls
  await supportValues({ backend: 'wasm', fastRoot: true, theta: 0.25, star: 5.0, flag: '' }, range, evaluate);
  assert.equal(calls, 2);
});

test('real v4 engine matches 26-grid reference on 75-note non-monotone chart and keeps checkSupport untouched (P0-1 & P0-2)', async () => {
  const eng = await createEngine({
    loadBytes: async key => new Uint8Array(fs.readFileSync(path.join(DOCS_DIR, key))),
    loadJson: async key => JSON.parse(fs.readFileSync(path.join(DOCS_DIR, key), 'utf8')),
    getOrt: async () => { throw new Error('Unexpected ORT load'); },
  });
  const { model, support } = await eng.ensureV4();
  const opts = { od: 10, rate: 1, hit: '', odOverride: null, flags: {} };

  // Reference 26-grid run via debug: true (bypasses fast-root)
  const ref = await model.run(NON_MONOTONE_75_NOTES, { ...opts, debug: true });
  // Fast-root CPU WASM run
  const fast = await model.run(NON_MONOTONE_75_NOTES, opts);

  assert.equal(fast.fastRoot, true);
  assert.ok(Math.abs(fast.star - ref.star) <= 5e-5, `Whole star diff ${Math.abs(fast.star - ref.star)}`);
  assert.equal(fast.segments.length, ref.segments.length);
  for (let i = 0; i < ref.segments.length; i++) {
    const d = Math.abs(fast.segments[i].star - ref.segments[i].star);
    assert.ok(d <= 5e-5, `Segment ${i} (${ref.segments[i].startS}-${ref.segments[i].endS}s) diff ${d}: ref=${ref.segments[i].star} fast=${fast.segments[i].star}`);
  }
  // Specifically verify the 10-20 s sparse segment stays at ~7.25* (never 8.58*)
  assert.ok(Math.abs(fast.segments[2].star - 7.251837) < 1e-3, `Unexpected 10-20s star: ${fast.segments[2].star}`);

  // Bug 1: Shortening the LN tail by 14 ms (10240 -> 10226) keeps every original 26-grid node < 0.96
  // on the 10-20 s segment (extrap_high ~8.810*); cached non-grid nodes must NOT fabricate an interior root (~7.86*)!
  const shortenedNotes = NON_MONOTONE_75_NOTES.map((row, idx) => (idx === 73 ? [10000, 10226, 0, 1] : row));
  const refShort = await model.run(shortenedNotes, { ...opts, debug: true });
  const fastShort = await model.run(shortenedNotes, opts);
  assert.ok(Math.abs(fastShort.star - refShort.star) <= 5e-5,
    `Shortened-tail star diff ${Math.abs(fastShort.star - refShort.star)}`);
  assert.equal(fastShort.segments.length, refShort.segments.length);
  for (let i = 0; i < refShort.segments.length; i++) {
    const d = Math.abs(fastShort.segments[i].star - refShort.segments[i].star);
    assert.ok(d <= 5e-5, `Shortened-tail seg ${i} diff ${d}: ref=${refShort.segments[i].star} fast=${fastShort.segments[i].star}`);
  }
  assert.ok(Math.abs(fastShort.segments[2].star - 8.810322) < 1e-3,
    `Unexpected shortened-tail 10-20s star: ${fastShort.segments[2].star}`);

  // P1-2: Shifting note index 71 by 2 ms ([9897 -> 9895]) on the shortened-tail chart creates
  // a shallow concave cell [1.25, 1.50]; candidate must match baseline 7.808166* (< 5e-5*), NOT 7.779*.
  const shallowNotes = shortenedNotes.map((row, idx) => (idx === 71 ? [9895, 9895, 3, 0] : row));
  const refShallow = await model.run(shallowNotes, { ...opts, debug: true });
  const fastShallow = await model.run(shallowNotes, opts);
  assert.ok(Math.abs(fastShallow.star - refShallow.star) <= 5e-5,
    `P1-2 star diff ${Math.abs(fastShallow.star - refShallow.star)}`);
  assert.equal(fastShallow.segments.length, refShallow.segments.length);
  for (let i = 0; i < refShallow.segments.length; i++) {
    const d = Math.abs(fastShallow.segments[i].star - refShallow.segments[i].star);
    assert.ok(d <= 5e-5, `P1-2 seg ${i} diff ${d}: ref=${refShallow.segments[i].star} fast=${fastShallow.segments[i].star}`);
  }
  assert.ok(Math.abs(fastShallow.segments[2].star - 7.808166) < 1e-3,
    `Unexpected P1-2 10-20s star: ${fastShallow.segments[2].star}`);

  // P0-2a: checkSupport() must run the full 26-row reference grid (NOT fast-root 7-row progression)
  const origProg = V4Score.prototype.progression;
  const seenLengths = [];
  V4Score.prototype.progression = async function(levels, ...rest) {
    seenLengths.push(levels.length);
    return origProg.call(this, levels, ...rest);
  };
  try {
    const nearGpu = { backend: 'webgpu', star: ref.star, theta: support.th.min + 1e-4, flag: '' };
    const checked = await model.checkSupport(nearGpu, support, opts, NON_MONOTONE_75_NOTES);
    assert.ok(seenLengths.length >= 1 && seenLengths.every(len => len === 26),
      `checkSupport() must use 26-row reference grid, got ${JSON.stringify(seenLengths)}`);
    assert.equal(checked.fastRoot, undefined, 'checkSupport() must bypass fastRoot');
    assert.ok(Math.abs(checked.theta - ref.theta) < 1e-12);
  } finally {
    V4Score.prototype.progression = origProg;
  }

  // P0-2b: Boundary OOR invariance when a chart's reference theta sits right on th.min
  const exactRange = {
    th: { min: ref.theta, max: support.th.max },
    star: { max: support.star.max },
  };
  const checkedFast = await model.checkSupport(fast, exactRange, opts, NON_MONOTONE_75_NOTES);
  assert.equal(checkedFast.theta < exactRange.th.min, false, 'Boundary fastRoot must match reference OOR=false');
});
