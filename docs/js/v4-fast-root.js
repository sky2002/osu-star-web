import { checkpoint } from './task-control.js';

const round = Math.fround;
const target = 0.96;
const cap = 1.000001;
const logTargetLoss = Math.log(1 - target);
const logloss = a => Math.log(Math.max(1 - a, 1e-12)) - logTargetLoss;
const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);

function logitEnvelope(a, b, start, count, extent) {
  let lo = Infinity, hi = -Infinity, m = 0;
  for (let k = start; k < start + count; k++) {
    lo = Math.min(lo, b[k]);
    hi = Math.max(hi, b[k]);
    m = Math.max(m, Math.abs(a[k]) + extent * Math.abs(b[k]));
  }
  return { range: hi - lo, roundoff: m * 2 ** -21 + 1e-42 };
}

function buildEnvelope(scorer, regular, top) {
  const out = scorer?.outputs;
  const which = scorer?.which;
  const n = scorer?.n | 0;
  if (!out || !which || !out.Ap || !out.Bp || out.Ap.length < n * 402 || out.Bp.length < n * 402 || which.length < n) {
    return null;
  }
  const { Ap, Bp, Ar, Br } = out;
  let extent = Math.abs(top);
  for (let i = 0; i < regular.length; i++) extent = Math.max(extent, Math.abs(regular[i]));
  const widths = new Float64Array(n);
  const noise = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = logitEnvelope(Ap, Bp, i * 402, 402, extent);
    const j = which[i];
    if (j >= 0 && (!Ar || !Br || (j + 1) * 602 > Ar.length || (j + 1) * 602 > Br.length)) return null;
    const q = j < 0 ? { range: 0, roundoff: 0 } : logitEnvelope(Ar, Br, j * 602, 602, extent);
    const w = (p.range + q.range) ** 2 / 32;
    const ns = 4 * (p.roundoff + q.roundoff);
    if (!Number.isFinite(w) || !Number.isFinite(ns)) return null;
    widths[i] = w;
    noise[i] = ns;
  }
  return { widths, noise };
}

function prefixSums(scores, n, levels) {
  const out = new Float64Array((n + 1) * levels);
  for (let k = 0; k < levels; k++) {
    const src = k * n;
    const dst = k * (n + 1);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += scores[src + i];
      out[dst + i + 1] = sum;
    }
  }
  return out;
}

function makeRangeQuery(gg, sums, scorer, rowCache, getBound, from, to, isCancelled) {
  const count = to - from;
  if (count <= 0) return null;
  const stride = scorer.n + 1;
  const fixed = Float64Array.from(gg, (_, k) => (sums[k * stride + to] - sums[k * stride + from]) / count);
  const localCache = new Map();
  async function at(t) {
    const rt = round(t);
    if (localCache.has(rt)) return localCache.get(rt);
    const cached = rowCache.get(rt);
    let sum = 0;
    if (cached) {
      for (let i = from; i < to; i++) sum += cached[i];
    } else {
      for (let i = from; i < to; i++) {
        if (isCancelled && ((i - from) & 255) === 0) await checkpoint(isCancelled);
        sum += scorer.at(i, rt);
      }
    }
    const v = sum / count;
    if (!Number.isFinite(v)) throw new Error('读数异常');
    localCache.set(rt, v);
    return v;
  }
  function excluded(loKey, hiKey) {
    const b = getBound(loKey, hiKey);
    return b ? (cap - (b.sums[to] - b.sums[from]) / count) < target - 1e-9 : false;
  }
  return { fixed, weight: count, at, excluded };
}

function makeWeightedQuery(gg, scores, scorer, rowCache, getBound, weights, stride, col, isCancelled) {
  const n = scorer.n;
  const ids = [], w = [];
  let total = 0;
  let uniform = true, firstW = 0;
  for (let i = 0; i < n; i++) {
    const a = weights[i * stride + col];
    if (!(a > 0)) { uniform = false; continue; }
    if (ids.length === 0) firstW = a;
    else if (a !== firstW) uniform = false;
    ids.push(i);
    w.push(a);
    total += a;
  }
  if (!(total > 0)) return null;
  const isUniformAll = uniform && ids.length === n;
  const len = ids.length;
  const fixed = new Float64Array(gg.length);
  for (let k = 0; k < gg.length; k++) {
    const off = k * n;
    let sum = 0;
    for (let j = 0; j < len; j++) sum += w[j] * scores[off + ids[j]];
    fixed[k] = sum / total;
  }
  const localCache = new Map();
  async function at(t) {
    const rt = round(t);
    if (localCache.has(rt)) return localCache.get(rt);
    const cached = rowCache.get(rt);
    let sum = 0;
    if (cached) {
      for (let j = 0; j < len; j++) sum += w[j] * cached[ids[j]];
    } else {
      for (let j = 0; j < len; j++) {
        if (isCancelled && (j & 255) === 0) await checkpoint(isCancelled);
        sum += w[j] * scorer.at(ids[j], rt);
      }
    }
    const v = sum / total;
    if (!Number.isFinite(v)) throw new Error('读数异常');
    localCache.set(rt, v);
    return v;
  }
  function excluded(loKey, hiKey) {
    const b = getBound(loKey, hiKey);
    if (!b) return false;
    const arr = b.out;
    let sum = 0;
    for (let j = 0; j < len; j++) sum += w[j] * arr[ids[j]];
    return (cap - sum / total) < target - 1e-9;
  }
  return { fixed, weight: len, at, excluded, isUniformAll };
}

function selectNodes(bank, lowKey, highKey, regKeys, priorityKeys) {
  const chosen = [lowKey, highKey];
  const tryAdd = (key, minGap) => {
    if (key < lowKey || key > highKey || !bank.has(key)) return;
    for (const kept of chosen) if (Math.abs(key - kept) < minGap) return;
    chosen.push(key);
  };
  for (const key of regKeys) tryAdd(key, 1e-6);
  for (const key of priorityKeys) tryAdd(key, 0.01);
  chosen.sort((a, b) => a - b);
  return chosen;
}

function packGrid(gg, bank, n) {
  const scores = new Float32Array(gg.length * n);
  for (let k = 0; k < gg.length; k++) scores.set(bank.get(gg[k]), k * n);
  return { scores, sums: prefixSums(scores, n, gg.length) };
}

function skippedRegularNodes(regular, lo, hi) {
  const out = [];
  for (let i = 0; i < regular.length; i++) {
    const t = regular[i];
    if (t > lo + 1e-6 && t < hi - 1e-6) out.push(t);
  }
  return out;
}

// Exact baseline 8-step regula-falsi root solver from v4-kernel-grid.js.
// Guarantees identical convergence on flat, shallow, concave, or non-monotone cells.
async function solveBaselineBracket(dat, loInit, hiInit, floInit, fhiInit) {
  let lo = loInit, hi = hiInit, flo = floInit, fhi = fhiInit;
  let theta = lo, f = null;
  for (let j = 0; j < 8; j++) {
    const dx = Math.max(hi - lo, 1e-16), dy = Math.max(fhi - flo, 1e-16);
    theta = lo - flo * dx / dy;
    f = (await dat.at(theta)) - target;
    if (Math.abs(f) <= 2e-6 * dy / dx) break;
    if (f >= 0) { hi = theta; fhi = f; } else { lo = theta; flo = f; }
  }
  return { theta, flag: '', status: 'interior', residual: f };
}

async function solveAux(dat, gg, approxLevels, regular, regSet, top, u, alwaysCorrect) {
  if (!dat) return { theta: null, flag: '', status: 'absent', residual: null };
  const f = dat.fixed;
  if (!f.every(Number.isFinite)) throw new Error('读数异常');
  let f0 = f[0];
  if (f0 >= target - 1.5e-4 && approxLevels.has(gg[0])) {
    f0 = await dat.at(gg[0]);
    f[0] = f0;
  }
  if (f0 >= target) {
    const f1 = await dat.at(gg[0] + 0.004);
    const slope = Math.max((f1 - f0) / 0.004, 0.01);
    return { theta: gg[0] - (f0 - target) / slope, flag: 'extrap_low', status: 'lower_tangent', residual: null };
  }
  for (let j = 1; j < gg.length; j++) {
    if (approxLevels.has(gg[j]) && Math.abs(f[j] - target) < 1.5e-4) {
      f[j] = await dat.at(gg[j]);
    }
  }

  const highResult = async () => {
    const fTop = await dat.at(top);
    return {
      theta: top + Math.max(logloss(fTop), 0) / u,
      flag: 'extrap_high', status: 'upper_common_slope', residual: null,
    };
  };

  // Match v4-kernel-grid.js: crossings are strictly determined on regular = grid.slice(0, -1)
  // (never on the tail splice top and never on cached non-grid Newton points).
  const origIdx = [];
  for (let j = 0; j < gg.length; j++) {
    if (regSet.has(gg[j])) origIdx.push(j);
  }
  let ok = 1;
  while (ok < origIdx.length && f[origIdx[ok]] < target) ok++;

  const scanRegular = async (leftT, leftV, nodes) => {
    let prevT = leftT, prevV = leftV;
    for (let i = 0; i < nodes.length; i++) {
      const t = nodes[i];
      const v = await dat.at(t);
      if (v >= target) {
        if (approxLevels.has(prevT)) prevV = await dat.at(prevT);
        return { hit: true, lo: prevT, hi: t, vlo: prevV, vhi: v };
      }
      prevT = t;
      prevV = v;
    }
    return { hit: false, prevT, prevV };
  };

  const finishCell = async (cellLo, cellHi, vlo, vhi) => {
    const exactLo = approxLevels.has(cellLo) ? await dat.at(cellLo) : vlo;
    const exactHi = approxLevels.has(cellHi) ? await dat.at(cellHi) : vhi;
    if (cellLo >= top) return highResult();
    const res = await solveBaselineBracket(dat, cellLo, cellHi, exactLo - target, exactHi - target);
    return res.theta > top ? highResult() : res;
  };

  const goingHigh = ok === origIdx.length;
  const priorOrigLimit = goingHigh ? origIdx.length - 1 : ok - 1;
  for (let r = 0; r < priorOrigLimit; r++) {
    const iLo = origIdx[r], iHi = origIdx[r + 1];
    const loJ = gg[iLo], hiJ = gg[iHi];
    const nodes = skippedRegularNodes(regular, loJ, hiJ);
    if (!nodes.length) continue;
    if (dat.excluded(loJ, hiJ)) continue;
    const found = await scanRegular(loJ, f[iLo], nodes);
    if (found.hit) return finishCell(found.lo, found.hi, found.vlo, found.vhi);
  }

  if (goingHigh) return highResult();

  const oLoIdx = origIdx[ok - 1], oHiIdx = origIdx[ok];
  const oLo = gg[oLoIdx], oHi = gg[oHiIdx];
  const vOLo = f[oLoIdx], vOHi = f[oHiIdx];
  if (oLo >= top) return highResult();

  // P1-1A: If [oLo, oHi] spans skipped original regular grid nodes (> 0.25 step),
  // ALWAYS narrow strictly on the original regular grid FIRST; never split with
  // a non-grid cached point before locking the adjacent 0.25-wide original cell.
  const skipped = skippedRegularNodes(regular, oLo, oHi);
  if (skipped.length) {
    const inner = await scanRegular(oLo, vOLo, skipped);
    if (inner.hit) return finishCell(inner.lo, inner.hi, inner.vlo, inner.vhi);
    return finishCell(inner.prevT, oHi, inner.prevV, vOHi);
  }

  // [oLo, oHi] is now guaranteed to be the exact adjacent original regular cell.
  let subMonotone = true;
  for (let m = oLoIdx; m < oHiIdx; m++) {
    if (f[m + 1] < f[m] - 1e-4) { subMonotone = false; break; }
  }
  const nonMonoAdj = (ok >= 2 && f[oLoIdx] <= f[origIdx[ok - 2]] && f[origIdx[ok - 2]] > 1e-4) ||
    (ok + 1 < origIdx.length && f[origIdx[ok + 1]] <= f[oHiIdx] && f[oHiIdx] < 0.999);
  const shallow = (vOHi - vOLo) < 0.006 || (vOHi - target) < 5e-4 || (target - vOLo) < 5e-4;
  if (!subMonotone || nonMonoAdj || shallow || gg.length < 4) {
    return finishCell(oLo, oHi, vOLo, vOHi);
  }

  // Smooth, steep, monotone adjacent original cell: refine inside [oLo, oHi] using
  // cached sub-nodes and 4-point cubic + exact local correction.
  let k = oLoIdx + 1;
  while (k < oHiIdx && f[k] < target) k++;
  const lo = gg[k - 1], hi = gg[k];
  const vlo = f[k - 1], vhi = f[k];
  const a = logloss(vlo), b = logloss(vhi);
  let x = clamp(lo + (hi - lo) * a / Math.max(a - b, 1e-12), lo, hi);

  const p = Math.max(0, Math.min(k - 2, gg.length - 4));
  const x0 = gg[p], x1 = gg[p + 1], x2 = gg[p + 2], x3 = gg[p + 3];
  const y0 = logloss(f[p]), y1 = logloss(f[p + 1]), y2 = logloss(f[p + 2]), y3 = logloss(f[p + 3]);
  const d0 = (y1 - y0) / (x1 - x0), d1 = (y2 - y1) / (x2 - x1), d2 = (y3 - y2) / (x3 - x2);
  const e0 = (d1 - d0) / (x2 - x0), e1 = (d2 - d1) / (x3 - x1), h = (e1 - e0) / (x3 - x0);
  for (let j = 0; j < 2; j++) {
    const u0 = e0 + (x - x2) * h;
    const v0 = d0 + (x - x1) * u0;
    const deriv = v0 + (x - x0) * (u0 + (x - x1) * h);
    if (!(deriv < -0.001)) return finishCell(oLo, oHi, vOLo, vOHi);
    x = clamp(x - (y0 + (x - x0) * v0) / deriv, lo, hi);
  }
  let measuredTheta = NaN, measuredRes = null;
  const needCorrection = alwaysCorrect || hi - lo > 0.10 ||
    approxLevels.has(lo) || approxLevels.has(hi);
  if (needCorrection) {
    const u0 = e0 + (x - x2) * h;
    const v0 = d0 + (x - x1) * u0;
    const deriv = v0 + (x - x0) * (u0 + (x - x1) * h);
    if (!(deriv < -0.001)) return finishCell(oLo, oHi, vOLo, vOHi);
    const valA = await dat.at(x);
    measuredTheta = round(x);
    measuredRes = valA - target;
    const yA = logloss(valA);
    const dx = yA / deriv;
    if (!Number.isFinite(dx) || Math.abs(dx) > 0.05) return finishCell(oLo, oHi, vOLo, vOHi);
    const xB = clamp(x - dx, lo, hi);
    const polishTol = alwaysCorrect ? 0.001 : 0.0025;
    if (Math.abs(dx) > polishTol) {
      const valB = await dat.at(xB);
      measuredTheta = round(xB);
      measuredRes = valB - target;
      const yB = logloss(valB);
      const stepAB = xB - x;
      const secSlope = Math.abs(stepAB) > 1e-8 ? (yA - yB) / stepAB : -deriv;
      if (!(secSlope > 0.005)) return finishCell(oLo, oHi, vOLo, vOHi);
      const dx2 = yB / secSlope;
      if (!Number.isFinite(dx2) || Math.abs(dx2) > 0.005) return finishCell(oLo, oHi, vOLo, vOHi);
      x = clamp(xB + dx2, lo, hi);
    } else {
      x = xB;
    }
  }
  if (x > top) return highResult();
  const residual = round(x) === measuredTheta ? measuredRes : null;
  return { theta: x, flag: '', status: 'interior', residual };
}

export async function solveFastRoots({
  grid, top, u0, u1, scorer, readLevels, weights, axisWeights, windows, withItems, isCancelled,
}) {
  const n = scorer.n;
  const regular = Array.isArray(grid) && grid.length > 2 ? grid.slice(0, -1) : [-4, -3, -2, -1, 0, 1, 2];
  const regSet = new Set(regular.map(round));
  const coarseReg = [];
  for (let j = 0; j < regular.length; j += 4) coarseReg.push(regular[j]);
  if (coarseReg[coarseReg.length - 1] !== regular[regular.length - 1]) {
    coarseReg.push(regular[regular.length - 1]);
  }
  const lowKey = round(regular[0]);
  const highRegKey = round(regular[regular.length - 1]);

  const bank = new Map();
  const approxLevels = new Set();
  const regKeysInBank = [];
  const markReg = key => { if (!regKeysInBank.includes(key)) regKeysInBank.push(key); };
  let envelope, envelopeReady = false;
  const boundCache = new Map();
  function getBound(loKey, hiKey) {
    if (!envelopeReady) {
      envelope = buildEnvelope(scorer, regular, top);
      envelopeReady = true;
    }
    if (!envelope) return null;
    const rowA = bank.get(loKey), rowB = bank.get(hiKey);
    if (!rowA || !rowB) return null;
    const isApprox = approxLevels.has(loKey) || approxLevels.has(hiKey);
    const cacheKey = `${loKey}|${hiKey}|${isApprox ? 1 : 0}`;
    const hit = boundCache.get(cacheKey);
    if (hit) return hit;
    const { widths, noise } = envelope;
    const d2 = (hiKey - loKey) ** 2;
    const eps = isApprox ? 2e-4 : 1e-7;
    const out = new Float64Array(n);
    const sums = new Float64Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const l = Math.max(0, cap - Math.max(rowA[i], rowB[i]) - eps);
      const b = l * Math.exp(-widths[i] * d2 - noise[i]) - 1e-7;
      out[i] = b;
      acc += b;
      sums[i + 1] = acc;
    }
    const entry = { out, sums };
    boundCache.set(cacheKey, entry);
    return entry;
  }
  function excludedFull(loKey, hiKey) {
    const b = getBound(loKey, hiKey);
    return b ? (cap - b.sums[n] / n) < target - 1e-9 : false;
  }

  const fullProgGrid = [...regular, top];
  let g;
  if (scorer.canProgress(fullProgGrid)) {
    const stream = await scorer.progression(fullProgGrid, isCancelled);
    g = regular.map(round);
    for (let k = 0; k < regular.length; k++) {
      const key = g[k];
      bank.set(key, stream.subarray(k * n, (k + 1) * n));
      approxLevels.add(key);
      markReg(key);
    }
  } else {
    const rows = await readLevels(coarseReg);
    g = coarseReg.map(round);
    for (let k = 0; k < coarseReg.length; k++) {
      const key = g[k];
      bank.set(key, rows.subarray(k * n, (k + 1) * n));
      markReg(key);
    }
    if (scorer.stats) scorer.stats.gridAt += coarseReg.length * n;
  }

  function meanFull(row) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += row[i];
    const v = sum / n;
    if (!Number.isFinite(v)) throw new Error('读数异常');
    return v;
  }

  async function ensureExactFull(levels) {
    const keys = levels.map(round);
    const missing = [];
    for (const key of keys) {
      if ((!bank.has(key) || approxLevels.has(key)) && !missing.includes(key)) missing.push(key);
    }
    if (missing.length) {
      const rows = await readLevels(missing);
      for (let k = 0; k < missing.length; k++) {
        bank.set(missing[k], rows.subarray(k * n, (k + 1) * n));
        approxLevels.delete(missing[k]);
        if (regSet.has(missing[k])) markReg(missing[k]);
      }
      if (scorer.stats) scorer.stats.refineAt += missing.length * n;
    }
    return keys.map(key => bank.get(key));
  }

  const f = Float64Array.from(g, key => meanFull(bank.get(key)));
  const priority = [];
  let theta, flag, totalStatus;
  let lastX = NaN, lastD = 0, lastRow0 = null, lastRow1 = null;

  async function wholeHigh() {
    const [topRow] = await ensureExactFull([top]);
    const fTop = meanFull(topRow);
    return {
      theta: top + Math.max(logloss(fTop), 0) / u0,
      flag: 'extrap_high',
      totalStatus: 'upper_common_slope',
    };
  }

  async function solveFullBaseline(loInit, hiInit, vloInit, vhiInit) {
    let lo = loInit, hi = hiInit;
    let flo = vloInit - target, fhi = vhiInit - target;
    let cur = lo;
    for (let j = 0; j < 8; j++) {
      const dx = Math.max(hi - lo, 1e-16), dy = Math.max(fhi - flo, 1e-16);
      cur = lo - flo * dx / dy;
      const rCur = round(cur);
      const [row] = await ensureExactFull([rCur]);
      const res = meanFull(row) - target;
      lastX = rCur; lastD = 0; lastRow0 = row; lastRow1 = null;
      if (Math.abs(res) <= 2e-6 * dy / dx) break;
      if (res >= 0) { hi = cur; fhi = res; } else { lo = cur; flo = res; }
    }
    return cur;
  }

  async function solveFullBracket(lo, hi, vlo, vhi) {
    let blo = lo, bhi = hi;
    let flo = vlo - target, fhi = vhi - target;
    const a = logloss(vlo), b = logloss(vhi);
    let x = clamp(lo + (hi - lo) * a / Math.max(a - b, 1e-12), lo, hi);
    let lastStep = Infinity, lastRes = Infinity;
    const fdStep = async (it) => {
      const prev = x;
      const d = x + 0.002 <= bhi ? 0.002 : (x - 0.002 >= blo ? -0.002 : (bhi - x >= x - blo ? 0.5 * (bhi - x) : -0.5 * (x - blo)));
      const rx = round(x), rx1 = round(x + d);
      const [r0, r1] = await ensureExactFull([rx, rx1]);
      const v0 = meanFull(r0), v1 = meanFull(r1);
      const res0 = v0 - target;
      lastRes = res0;
      if (res0 >= 0) { bhi = rx; fhi = res0; } else { blo = rx; flo = res0; }
      const fa = logloss(v0);
      const fb = logloss(v1);
      const stepD = rx1 - rx;
      const rawSlope = stepD !== 0 ? (fa - fb) / stepD : 0;
      let next;
      if (rawSlope > 0.005) {
        next = rx + fa / rawSlope;
        if (!(next >= blo && next <= bhi)) {
          const rf = blo - flo * (bhi - blo) / Math.max(fhi - flo, 1e-16);
          next = it >= 3 ? 0.5 * (blo + bhi) : clamp(rf, blo + 0.1 * (bhi - blo), bhi - 0.1 * (bhi - blo));
        }
      } else {
        const rf = blo - flo * (bhi - blo) / Math.max(fhi - flo, 1e-16);
        next = it >= 2 ? 0.5 * (blo + bhi) : clamp(rf, blo + 0.1 * (bhi - blo), bhi - 0.1 * (bhi - blo));
      }
      x = clamp(next, blo, bhi);
      lastStep = Math.abs(x - prev);
      lastX = rx; lastD = stepD; lastRow0 = r0; lastRow1 = r1;
      return rx;
    };
    // Mandatory 2-step finite-difference Newton for the whole-chart main root.
    const x0Key = await fdStep(0);
    priority.push(x0Key);
    await fdStep(1);
    for (let extra = 2; extra < 6 && (lastStep > 0.003 || Math.abs(lastRes) > 5e-5); extra++) {
      await fdStep(extra);
    }
    return x;
  }

  async function scanFullNodes(leftT, leftV, nodes) {
    let prevT = leftT, prevV = leftV;
    for (let i = 0; i < nodes.length; i++) {
      const t = nodes[i];
      const [row] = await ensureExactFull([t]);
      const v = meanFull(row);
      if (v >= target) {
        if (approxLevels.has(prevT)) {
          const [pRow] = await ensureExactFull([prevT]);
          prevV = meanFull(pRow);
        }
        return { hit: true, lo: prevT, hi: t, vlo: prevV, vhi: v };
      }
      prevT = t;
      prevV = v;
    }
    return { hit: false, prevT, prevV };
  }

  if (f[0] >= target - 1.5e-4 && approxLevels.has(g[0])) {
    const [row0] = await ensureExactFull([g[0]]);
    f[0] = meanFull(row0);
  }
  if (f[0] >= target) {
    const [row1] = await ensureExactFull([g[0] + 0.004]);
    const slope = Math.max((meanFull(row1) - f[0]) / 0.004, 0.01);
    theta = g[0] - (f[0] - target) / slope;
    flag = 'extrap_low';
    totalStatus = 'lower_tangent';
  } else {
    for (let j = 1; j < g.length; j++) {
      if (approxLevels.has(g[j]) && Math.abs(f[j] - target) < 1.5e-4) {
        const [rowJ] = await ensureExactFull([g[j]]);
        f[j] = meanFull(rowJ);
      }
    }
    let k = 1;
    while (k < g.length && f[k] < target) k++;

    let bracket = null;
    const goingHigh = k === g.length;
    const priorLimit = goingHigh ? g.length - 1 : k - 1;
    for (let j = 0; j < priorLimit; j++) {
      const loJ = g[j], hiJ = g[j + 1];
      const nodes = skippedRegularNodes(regular, loJ, hiJ);
      if (!nodes.length) continue;
      if (excludedFull(loJ, hiJ)) continue;
      const found = await scanFullNodes(loJ, f[j], nodes);
      if (found.hit) { bracket = found; break; }
    }

    if (!bracket && goingHigh) {
      ({ theta, flag, totalStatus } = await wholeHigh());
    } else {
      let cellLo, cellHi, vlo, vhi;
      let nonMonoAdj = false;
      if (bracket) {
        ({ lo: cellLo, hi: cellHi, vlo, vhi } = bracket);
        nonMonoAdj = true;
      } else {
        let lo = g[k - 1], hi = g[k];
        vlo = f[k - 1]; vhi = f[k];
        nonMonoAdj = (k >= 2 && f[k - 1] <= f[k - 2] && f[k - 2] > 1e-4) ||
          (k + 1 < g.length && f[k + 1] <= f[k] && f[k] < 0.999);
        const innerNodes = skippedRegularNodes(regular, lo, hi);
        if (innerNodes.length) {
          const inner = await scanFullNodes(lo, vlo, innerNodes);
          if (inner.hit) {
            cellLo = inner.lo; cellHi = inner.hi; vlo = inner.vlo; vhi = inner.vhi;
          } else {
            cellLo = inner.prevT; cellHi = hi; vlo = inner.prevV;
          }
        } else {
          cellLo = lo; cellHi = hi;
        }
      }
      if (cellLo >= top) {
        ({ theta, flag, totalStatus } = await wholeHigh());
      } else {
        const shallow = (vhi - vlo) < 0.006 || (vhi - target) < 5e-4 || (target - vlo) < 5e-4;
        if (shallow || nonMonoAdj) {
          if (approxLevels.has(cellLo)) vlo = meanFull((await ensureExactFull([cellLo]))[0]);
          if (approxLevels.has(cellHi)) vhi = meanFull((await ensureExactFull([cellHi]))[0]);
          theta = await solveFullBaseline(cellLo, cellHi, vlo, vhi);
        } else {
          theta = await solveFullBracket(cellLo, cellHi, vlo, vhi);
        }
        if (theta > top) {
          ({ theta, flag, totalStatus } = await wholeHigh());
        } else {
          flag = '';
          totalStatus = 'interior';
        }
      }
    }
  }

  let rootScores = null;
  let totalResidual = null;
  if (withItems || flag === '') {
    const rTheta = round(theta);
    if (flag === '' && lastRow0 && rTheta === lastX) {
      rootScores = lastRow0.slice();
      totalResidual = meanFull(lastRow0) - target;
      priority.unshift(lastX);
    } else if (flag === '' && lastRow0 && lastRow1 && lastD !== 0 && Math.abs(theta - lastX) <= Math.abs(lastD)) {
      const frac = (theta - lastX) / lastD;
      rootScores = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        rootScores[i] = clamp(lastRow0[i] + frac * (lastRow1[i] - lastRow0[i]), 0, 1);
      }
      priority.unshift(lastX);
    } else {
      const [rootRow] = await ensureExactFull([rTheta]);
      rootScores = rootRow.slice();
      totalResidual = flag === '' ? meanFull(rootRow) - target : null;
      if (flag === '') priority.unshift(rTheta);
    }
  }

  const exactCache = new Map();
  const refreshExactCache = () => {
    exactCache.clear();
    for (const [key, row] of bank) if (!approxLevels.has(key)) exactCache.set(key, row);
  };
  refreshExactCache();

  let gg = selectNodes(bank, lowKey, highRegKey, regKeysInBank, priority);
  let packed = packGrid(gg, bank, n);

  const buildQueries = (gridKeys, scoreMat, sumMat) => {
    const items = weights ? weights.map(w => makeWeightedQuery(gridKeys, scoreMat, scorer, exactCache, getBound, w, 1, 0, isCancelled)) : null;
    const axes = axisWeights ? Array.from({ length: 8 }, (_, k) => makeWeightedQuery(gridKeys, scoreMat, scorer, exactCache, getBound, axisWeights, 10, k, isCancelled)) : null;
    const ranges = windows.map(({ from, to }) => makeRangeQuery(gridKeys, sumMat, scorer, exactCache, getBound, from, to, isCancelled));
    return { items, axes, ranges };
  };

  let q = buildQueries(gg, packed.scores, packed.sums);

  // Vote on missing original regular grid nodes inside wide coarse crossing intervals
  // so shared rows immediately narrow hot intervals to adjacent 0.25-wide original cells.
  const origIdxAll = [];
  for (let j = 0; j < gg.length; j++) if (regSet.has(gg[j])) origIdxAll.push(j);
  const regVotes = new Map();
  for (const list of [q.items, q.axes, q.ranges]) {
    if (!list) continue;
    for (const dat of list) {
      if (!dat) continue;
      let r = 1;
      while (r < origIdxAll.length && dat.fixed[origIdxAll[r]] < target) r++;
      if (r > 0 && r < origIdxAll.length) {
        const oLo = gg[origIdxAll[r - 1]], oHi = gg[origIdxAll[r]];
        const skipped = skippedRegularNodes(regular, oLo, oHi);
        if (skipped.length) {
          const pick = skipped[Math.floor((skipped.length - 1) / 2)];
          regVotes.set(pick, (regVotes.get(pick) || 0) + dat.weight);
        }
      }
    }
  }
  let bestNode = null, bestVote = 0;
  for (const [node, v] of regVotes) {
    if (v > bestVote) { bestVote = v; bestNode = node; }
  }
  if (bestNode !== null) {
    await ensureExactFull([bestNode]);
    refreshExactCache();
    gg = selectNodes(bank, lowKey, highRegKey, regKeysInBank, priority);
    packed = packGrid(gg, bank, n);
    q = buildQueries(gg, packed.scores, packed.sums);
  }

  const wholeTopValue = async () => {
    const [topRow] = await ensureExactFull([top]);
    return meanFull(topRow);
  };
  const uniformWholeResult = async (u) => {
    if (flag === 'extrap_high') {
      const fTop = await wholeTopValue();
      return {
        theta: top + Math.max(logloss(fTop), 0) / u,
        flag: 'extrap_high', status: 'upper_common_slope', residual: null,
      };
    }
    return { theta, flag, status: totalStatus, residual: flag === '' ? totalResidual : null };
  };

  const itemRoots = q.items ? [] : null;
  if (q.items) {
    for (const dat of q.items) {
      if (dat?.isUniformAll) itemRoots.push((await uniformWholeResult(u1)).theta);
      else itemRoots.push((await solveAux(dat, gg, approxLevels, regular, regSet, top, u1, true)).theta);
    }
  }
  const axisResults = q.axes ? [] : null;
  if (q.axes) {
    for (const dat of q.axes) {
      if (dat?.isUniformAll) axisResults.push(await uniformWholeResult(u0));
      else axisResults.push(await solveAux(dat, gg, approxLevels, regular, regSet, top, u0, true));
    }
  }
  const windowRoots = [];
  for (const dat of q.ranges) {
    windowRoots.push((await solveAux(dat, gg, approxLevels, regular, regSet, top, u0, false)).theta);
  }

  return {
    theta, flag, totalStatus, totalResidual, rootScores, itemRoots, axisResults, windowRoots,
  };
}
