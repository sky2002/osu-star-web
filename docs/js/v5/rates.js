// Curve anchors can include eighths (e.g. 0.625). The native UI uses hundredths.
// Never round a catalog entry onto a speed where the model wasn't evaluated.
const ticks = Array.from({length:376}, (_,i) => i+25);
const anchors = ticks.filter(t => t%25 === 0);
const medium = ticks.filter(t => t%5 === 0 && t%25 !== 0);
const fine = ticks.filter(t => t%5 !== 0);
export function missingRates(points) {
  const missing = t => !points.has(t/100);
  const broad = [...anchors,...medium].filter(missing);
  return { fine: !broad.length, rates: (broad.length ? broad : fine.filter(missing)).map(t=>t/100) };
}

export function selectableRates(rows) {
  return rows.map(x=>x.rate).filter(r=>Math.abs(r*100-Math.round(r*100))<1e-8).sort((a,b)=>a-b);
}

export function rateBounds(grid) {
  if (!grid || grid.length < 2) return {min:.25, max:4, step:.01};
  const step = grid[1] - grid[0];
  const uniform = grid.every((r,i) => Math.abs(r-grid[0]-i*step) < 1e-8);
  return {min:grid[0], max:grid.at(-1), step:uniform ? Number(step.toFixed(2)) : .01};
}

export function selectRate(input, supported, direction = 0) {
  const speed = Math.min(4, Math.max(.25, Math.round(input*100)/100));
  if (!supported?.length) return speed;
  if (direction > 0) return supported.find(r=>r >= speed) ?? supported.at(-1);
  if (direction < 0) return [...supported].reverse().find(r=>r <= speed) ?? supported[0];
  return supported.reduce((a,b)=> Math.abs(speed-a)<=Math.abs(speed-b) ? a : b);
}

// Rate-dependent ACC conversions. Keep this module free of UI, catalog and
// index dependencies so the chart page can switch even after going offline.
export const GAP_SQRT_COEFFS = Object.freeze({
  stableNm: Object.freeze([0.006233, 0.136526, -0.175263]),
  stableDt: Object.freeze([0.007534, 0.110501, -0.136718]),
  lazerV1: Object.freeze([0.007025, 0.121700, -0.146835]),
  lazer305: Object.freeze([0.001677, 0.109118, -0.136002]),
});

export function gapCoeffsFor({ client = 'stable', rate = 1, mod = null } = {}) {
  if (client === 'lazer') return GAP_SQRT_COEFFS.lazerV1;
  const isDt = mod === 'dt' || (Number.isFinite(rate) && rate > 1.25);
  return isDt ? GAP_SQRT_COEFFS.stableDt : GAP_SQRT_COEFFS.stableNm;
}

const CAP = .012, ROOT = Math.sqrt(.2);
const clip = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
const clipDelta = delta => clip(delta, -CAP, CAP);

export function gapSqrtRaw(acc, coeffs) {
  const loss = 1 - clip(Number.isFinite(acc) ? acc : 0, 0, 1);
  return coeffs[0] + coeffs[1] * Math.sqrt(loss) + coeffs[2] * loss;
}

// Frozen pp-ratio-pb-r1 G2c coefficients, in order: OD, v0, v1, v2, v3.
export const G2C_COEFFS = Object.freeze({
  stable: Object.freeze([-0.0020459518367284208, 0.001948864667056756, -0.0017754804352563625,
    0.0010427373987662125, -0.000040367475672736336]),
  lazer: Object.freeze([-0.0005952550083745559, -0.00010281069489916626, -0.0012868372316646862,
    0.0006832474503822148, -0.00023428473967375204]),
});
const neutralAxes = [0, 0, 0, 0];

export function chartGapCorrection(map, client) {
  const c = G2C_COEFFS[client], v = map.rating?.v ?? neutralAxes;
  let correction = (clip(map.od ?? 8, 0, 12) - 8) * c[0];
  for (let j = 0; j < 4; j++) correction += clip(v[j], -3, 3) * c[j + 1];
  return correction;
}

export function expectedGapG2c(v1, map, client) {
  return gapSqrtRaw(v1, gapCoeffsFor({client, rate:map.rate})) + chartGapCorrection(map, client);
}

const bound = (base, drop) => drop >= base ? (1 - 1e-6) * base / drop : 1;

// Guard the decoded S1 residual again after int16 rounding. Keep the square-root
// coefficient positive, the slope at .8 positive and A320 above zero at +CAP.
export function expectedGap(v1, map, client) {
  const {rate, ratioS1:h} = map;
  if (h?.length !== 6 || (rate !== .75 && rate !== 1 && rate !== 1.5)) return expectedGapG2c(v1, map, client);
  for (let j = 0; j < 6; j++) if (!Number.isFinite(h[j])) return expectedGapG2c(v1, map, client);
  const i = client === 'lazer' ? 3 : 0, h0 = h[i], h1 = h[i + 1], h2 = h[i + 2];
  const q = gapCoeffsFor({client, rate}), correction = chartGapCorrection(map, client);
  const scale = Math.min(1, bound(q[1], -h1),
    bound(1 + q[2] + q[1] / (2 * ROOT), -h2 - h1 / (2 * ROOT)),
    bound(.8 - CAP - (gapSqrtRaw(.8, q) + correction), h0 + ROOT * h1 + .2 * h2));
  const loss = 1 - clip(v1, 0, 1);
  return gapSqrtRaw(v1, q) + correction + scale * h0 + scale * h1 * Math.sqrt(loss) + scale * h2 * loss;
}

function convertGap(v1, gap, client, deltaU) {
  const app = Math.max(0, v1 - Math.max(0, gap + clipDelta(deltaU)));
  const display = client === 'lazer' ? v1 - (v1 - app) * 16 / 61 : v1;
  return {app, display};
}

export function convertV1G2c(v1, map, client, deltaU = 0) {
  return convertGap(v1, expectedGapG2c(v1, map, client), client, deltaU);
}

export function convertV1(v1, map, client, deltaU = 0) {
  return convertGap(v1, expectedGap(v1, map, client), client, deltaU);
}

// A negative gap residual means more MAXs and a higher 320 ACC.
export function estimateGapOffset(plays, client, mapForPlay) {
  const residuals = [];
  for (const play of plays) {
    const {ratioClient, ratioV1:v1, ratioApp:app} = play;
    if (ratioClient !== client || !Number.isFinite(v1) || !Number.isFinite(app) ||
        v1 < .8 || v1 > 1 || app < 0 || app > v1) continue;
    const map = mapForPlay(play);
    if (map) residuals.push(v1 - app - expectedGap(v1, map, client));
  }
  const count = residuals.length;
  if (!count) return {deltaU:0, count};
  residuals.sort((a, b) => a - b);
  const median = (residuals[(count - 1) >> 1] + residuals[count >> 1]) / 2;
  return {deltaU:clipDelta(median * count / (count + 10)), count};
}

export function localLazerDeltaU(plays) {
  return estimateGapOffset(plays, 'lazer', ({rating, od, rate}) => {
    const v = rating?.v;
    if (v?.length !== 4 || !Array.from(v).every(Number.isFinite)) return;
    // The score only records a DA override. Local chart OD lives with its geometry.
    return {rating, od:od ?? rating.dan5?.od ?? 8, rate:rate ?? 1};
  }).deltaU;
}

// Each effect compares two predictions on the same chart. The conversion
// is nonlinear, so converting a percentage-point difference alone is invalid.
export function lazerAccuracy(v1, map, deltaU = 0) {
  const display = value => convertV1(value, map, 'lazer', deltaU).display;
  const acc = display(v1);
  return {acc, difference:effect => acc - display(v1 - effect)};
}
