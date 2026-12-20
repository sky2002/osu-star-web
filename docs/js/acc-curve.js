// Per-chart monotone cubic accuracy performance curve decoder (pure math, DOM-free).
// Reconstructs acc(dtheta) from shared manifest dtheta offsets and quantized block.ac (0..10000),
// anchored at exact (0, 9600) = 96.00% via Fritsch-Carlson monotone cubic Hermite interpolation.

export const ACC_CURVE_EPS = 0.005;
export const ACC_CURVE_SCALE = 10000;
export const ACC_CURVE_ANCHOR_INT = 9600;
export const ACC_CURVE_ANCHOR_ACC = 0.96;
export const DEFAULT_STAR_B = 1.6089;

const isNum = x => typeof x === 'number' && Number.isFinite(x);
const isInt = x => typeof x === 'number' && Number.isInteger(x);

export function validateAccCurveGrid(dthetaGrid) {
  if (!Array.isArray(dthetaGrid) || dthetaGrid.length < 2 || dthetaGrid.length > 64) return null;
  const out = [];
  for (let i = 0; i < dthetaGrid.length; i++) {
    const v = dthetaGrid[i];
    if (!isNum(v) || Math.abs(v) > 20) return null;
    if (i > 0 && !(v > dthetaGrid[i - 1])) return null;
    out.push(v);
  }
  return out;
}

export function encodeAccCurve(dthetaGrid, accValues) {
  const grid = validateAccCurveGrid(dthetaGrid);
  if (!grid || !Array.isArray(accValues) || accValues.length !== grid.length) return null;
  const out = [];
  for (let i = 0; i < accValues.length; i++) {
    const a = accValues[i];
    if (!isNum(a) || a < 0 || a > 1) return null;
    out.push(Math.round(a * ACC_CURVE_SCALE));
  }
  return out;
}

function buildMonotoneTangents(xs, zs) {
  const count = xs.length;
  const widths = new Float64Array(count - 1);
  const slopes = new Float64Array(count - 1);
  const tangents = new Float64Array(count);

  for (let i = 0; i < count - 1; i++) {
    widths[i] = xs[i + 1] - xs[i];
    slopes[i] = (zs[i + 1] - zs[i]) / widths[i];
  }

  tangents[0] = slopes[0];
  for (let i = 1; i < count - 1; i++) {
    if (slopes[i - 1] * slopes[i] > 0) {
      const wLeft = 2 * widths[i] + widths[i - 1];
      const wRight = widths[i] + 2 * widths[i - 1];
      tangents[i] = (wLeft + wRight) / (wLeft / slopes[i - 1] + wRight / slopes[i]);
    } else {
      tangents[i] = 0;
    }
  }
  tangents[count - 1] = slopes[count - 2];

  for (let i = 0; i < count - 1; i++) {
    const d = slopes[i];
    if (d === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const alpha = tangents[i] / d;
    const beta = tangents[i + 1] / d;
    const norm = Math.hypot(alpha, beta);
    if (norm > 3) {
      const factor = 3 / norm;
      tangents[i] *= factor;
      tangents[i + 1] *= factor;
    }
  }
  return { widths, tangents };
}

export function decodeAccCurve(dthetaGrid, ac, { space = 'log', eps = ACC_CURVE_EPS } = {}) {
  const grid = validateAccCurveGrid(dthetaGrid);
  if (!grid) return null;
  if (!Array.isArray(ac) || ac.length !== grid.length) return null;
  if (space !== 'log' && space !== 'linear') return null;
  if (!isNum(eps) || !(eps > 0) || eps >= 0.5) return null;

  const rawKnots = [];
  let hasZero = false;
  for (let i = 0; i < grid.length; i++) {
    const code = ac[i];
    if (!isInt(code) || code < 0 || code > ACC_CURVE_SCALE) return null;
    const x = grid[i];
    if (Math.abs(x) < 1e-12) {
      if (code !== ACC_CURVE_ANCHOR_INT) return null;
      hasZero = true;
      rawKnots.push({ dtheta: 0, accInt: ACC_CURVE_ANCHOR_INT, acc: ACC_CURVE_ANCHOR_ACC });
    } else {
      rawKnots.push({ dtheta: x, accInt: code, acc: code / ACC_CURVE_SCALE });
    }
  }
  if (!hasZero) {
    rawKnots.push({ dtheta: 0, accInt: ACC_CURVE_ANCHOR_INT, acc: ACC_CURVE_ANCHOR_ACC });
    rawKnots.sort((a, b) => a.dtheta - b.dtheta);
  }
  if (rawKnots.length < 3) return null;

  // Enforce strictly increasing accuracy across sorted dtheta knots (rejects non-monotone or flat corrupt curves).
  for (let i = 1; i < rawKnots.length; i++) {
    if (!(rawKnots[i].dtheta > rawKnots[i - 1].dtheta)) return null;
    if (!(rawKnots[i].accInt > rawKnots[i - 1].accInt)) return null;
  }

  const accToZ = space === 'log'
    ? (acc) => -Math.log(1 - acc + eps)
    : (acc) => acc;
  const zToAcc = space === 'log'
    ? (z) => Math.max(0, Math.min(1, 1 + eps - Math.exp(-z)))
    : (z) => Math.max(0, Math.min(1, z));

  const n = rawKnots.length;
  const xs = new Float64Array(n);
  const zs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = rawKnots[i].dtheta;
    zs[i] = accToZ(rawKnots[i].acc);
  }
  const { widths, tangents } = buildMonotoneTangents(xs, zs);
  const knots = Object.freeze(rawKnots.map(k => Object.freeze({ ...k })));
  const dthetaMin = xs[0];
  const dthetaMax = xs[n - 1];
  const accMin = knots[0].acc;
  const accMax = knots[n - 1].acc;

  function evalZ(dtheta) {
    if (dtheta <= dthetaMin) return zs[0] + tangents[0] * (dtheta - dthetaMin);
    if (dtheta >= dthetaMax) return zs[n - 1] + tangents[n - 1] * (dtheta - dthetaMax);
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= dtheta) lo = mid;
      else hi = mid;
    }
    if (dtheta === xs[lo]) return zs[lo];
    if (dtheta === xs[hi]) return zs[hi];
    const width = widths[lo];
    const t = (dtheta - xs[lo]) / width;
    const s = 1 - t;
    return s * s * (1 + 2 * t) * zs[lo]
      + t * t * (3 - 2 * t) * zs[hi]
      + width * t * s * (s * tangents[lo] - t * tangents[hi]);
  }

  function evalAcc(dtheta) {
    if (!isNum(dtheta)) return NaN;
    for (let i = 0; i < n; i++) {
      if (dtheta === xs[i]) return knots[i].acc;
    }
    return zToAcc(evalZ(dtheta));
  }

  function solveDthetaDetail(targetAcc) {
    if (!isNum(targetAcc) || !(targetAcc > 0) || targetAcc > 1) return null;
    if (targetAcc === ACC_CURVE_ANCHOR_ACC) return { dtheta: 0, extrapolated: false };
    const zTarget = accToZ(targetAcc);
    if (zTarget < zs[0]) {
      const slope = tangents[0];
      if (!(slope > 0)) return null;
      return { dtheta: dthetaMin + (zTarget - zs[0]) / slope, extrapolated: true };
    }
    if (zTarget > zs[n - 1]) {
      const slope = tangents[n - 1];
      if (!(slope > 0)) return null;
      return { dtheta: dthetaMax + (zTarget - zs[n - 1]) / slope, extrapolated: true };
    }
    let idx = 0;
    while (idx + 1 < n - 1 && zs[idx + 1] < zTarget) idx++;
    if (zTarget === zs[idx]) return { dtheta: xs[idx], extrapolated: false };
    if (zTarget === zs[idx + 1]) return { dtheta: xs[idx + 1], extrapolated: false };
    let lo = xs[idx];
    let hi = xs[idx + 1];
    for (let iter = 0; iter < 60; iter++) {
      const mid = 0.5 * (lo + hi);
      if (evalZ(mid) < zTarget) lo = mid;
      else hi = mid;
    }
    return { dtheta: 0.5 * (lo + hi), extrapolated: false };
  }

  function solveDtheta(targetAcc) {
    const out = solveDthetaDetail(targetAcc);
    return out ? out.dtheta : null;
  }

  return Object.freeze({
    space,
    eps,
    knots,
    dthetaMin,
    dthetaMax,
    accMin,
    accMax,
    evalAcc,
    evalAccPct(dtheta) { return evalAcc(dtheta) * 100; },
    solveDtheta,
    solveDthetaDetail,
  });
}

export function chartLadderStar(accCurve, star96, accPct, starB = DEFAULT_STAR_B) {
  if (!accCurve || !isNum(star96) || !isNum(accPct) || !isNum(starB)) return null;
  const solved = accCurve.solveDthetaDetail(accPct / 100);
  if (!solved) return null;
  return {
    star: star96 + starB * solved.dtheta,
    dtheta: solved.dtheta,
    extrapolated: solved.extrapolated,
  };
}
