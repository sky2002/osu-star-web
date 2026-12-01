// Typical level from finished results. See tests/tosu-player.mjs and tests/tosu-cold-parity.py.

import { ladderStar, logSlope, yOf } from './js/acc-ladder.js';

export const TOO_HARD = 1;

/** stable ScoreV1 accuracy (%) from tosu hit counts (geki = MAX, katu = 200); null without objects. */
export function scoreV1Acc(h) {
  if (!h) return null;
  const n = k => (Number.isFinite(h[k]) ? h[k] : 0);
  const max = n('geki'), g300 = n('300'), g200 = n('katu'), g100 = n('100'), g50 = n('50'), miss = n('0');
  const total = max + g300 + g200 + g100 + g50 + miss;
  if (!total) return null;
  return (300 * (max + g300) + 200 * g200 + 100 * g100 + 50 * g50) / (3 * total);
}

/** Level (same scale as the total star) at which a player reaches acc t on a chart read as star96 at this rate. */
export function playLevel(P, star96, t, rate = 1) {
  return ladderStar(P, star96, t, rate);
}

/** The ladder read forwards: expected ScoreV1 acc (%) on a chart for a player at `level`; may exceed 100 (clamped later). */
export function expectedAcc(P, level, star96, rate = 1) {
  const s = Math.exp(logSlope(P, star96, rate));
  const y = yOf(P, 96) - (level - star96) * s / P.star_b;
  return 100 * (1 + P.eps - Math.exp(y));
}

// Every valid ScoreV1 result contributes, including poor runs and near-perfect runs.
export const CENSOR_AT = 99.8;
const RECENT_MS = 60 * 86400000;
const TARGET_PLAYS = 20;

export function usableAcc(P, acc) {
  return Number.isFinite(acc) && acc >= 0 && acc <= 100;
}

function readable(p) {
  return p && Number.isFinite(p.at) && Number.isFinite(p.star) && p.reliable !== false
    && usableAcc(null, p.acc);
}

/** Keep all 60 days at the last readable result, extending back through the 20th result if needed.
 * Equal timestamps at the extension boundary stay together. Undated v1 history cannot establish recency. */
export function historyCutoff(plays) {
  const times = plays.filter(readable).map(p => p.at).sort((a, b) => b - a);
  if (times.length < TARGET_PLAYS) return -Infinity;
  return Math.min(times[0] - RECENT_MS, times[TARGET_PLAYS - 1]);
}

/** Product-limit quantiles. At ties all observed events leave the risk set before censorings. */
export function kmReadings(observations) {
  const rows = [...observations].sort((a, b) => a.level - b.level || Number(a.censored) - Number(b.censored));
  const qs = [0.1, 0.5, 0.9], result = [];
  let survival = 1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].censored) continue;
    survival *= 1 - 1 / (rows.length - i);
    while (result.length < qs.length && survival <= 1 - qs[result.length] + 1e-12) {
      result.push({ value: rows[i].level, bound: false });
    }
  }
  while (result.length < qs.length) result.push({ value: rows.at(-1)?.level ?? null, bound: true });
  return result;
}

function student90(df) {
  const t = [0,3.0776835372,1.8856180832,1.6377443537,1.5332062741,1.4758840489,
    1.4397557473,1.4149239276,1.3968153097,1.3830287384,1.3721836411];
  if (df < t.length) return t[df];
  const z = 1.2815515655446004;
  return z + (z**3+z)/(4*df) + (5*z**5+16*z**3+3*z)/(96*df**2)
    + (3*z**7+19*z**5+17*z**3-15*z)/(384*df**3)
    + (79*z**9+776*z**7+1482*z**5-1920*z**3-945*z)/(92160*df**4);
}

export function estimateLevel(P, plays, before = Infinity, method = 'calibrated') {
  if (!['calibrated','C1','C2','C3'].includes(method)) throw Error('Unknown cold-start method');
  const second = Math.floor(before/1000)*1000;
  const eligible = plays.filter(p => readable(p) && p.at < second);
  const cutoff = historyCutoff(eligible);
  const used = eligible.filter(p => p.at >= cutoff).sort((a,b) => b.at-a.at).map(p => ({
    ...p, level: playLevel(P,p.star,p.acc,p.rate || 1), censored: p.acc >= CENSOR_AT,
  }));
  const n = used.length, needed = method === 'C1' ? 4 : 3;
  if (n < needed) return {used,needed,level:null};
  const [lower,median,upper] = kmReadings(used);
  const mid = median.value;
  if (method === 'C1') {
    const w = n/(n+4);
    return {used,needed,level:mid,lowerBound:median.bound,lo:mid-(w*(mid-lower.value)+(1-w)*.62),
      hi:upper.bound ? null : mid+w*(upper.value-mid)+(1-w)*.64};
  }
  const frac99 = used.filter(p => p.acc >= 99).length/n;
  let center = mid;
  const frequentHigh = n >= 10 && frac99 >= .5;
  if (!frequentHigh && !median.bound) {
    const sample = [];
    for (const r of used) {
      const acc = Math.round(r.acc*100)/100;
      if (acc >= P.reverse.unreliable_below && acc < P.reverse.unreliable_at_or_above)
        sample.push(playLevel(P,r.star,acc,r.rate || 1));
      if (sample.length === 5) break;
    }
    if (sample.length) center = frac99*mid + (1-frac99)*sample.reduce((v,x) => v+x,0)/sample.length;
  }
  const effective = used.filter(p => !p.censored).length;
  if (method === 'calibrated') {
    const left = Math.max(.62, center - lower.value);
    const right = Math.max(.64, upper.value - center);
    const wider = upper.bound ? left : Math.max(left, right);
    const weight = effective / (effective + 4);
    const scale = (frequentHigh ? 0.818881095012091 : 0.9503836804621866) * Math.sqrt(1 + 2 / (effective + 1));
    const radius = side => scale * (weight * side + (1 - weight) * wider);
    return {used, needed, level: center, lowerBound: median.bound,
      lo: center - radius(left), hi: upper.bound ? null : center + radius(right)};
  }
  const df = Math.max(1,effective-1);
  let radius = Math.max(.64,Math.abs(center-lower.value),upper.bound ? 0 : Math.abs(upper.value-center));
  radius *= Math.sqrt((Math.max(2,effective)+1)/df);
  if (method === 'C3') radius *= student90(df)/1.2815515655446004;
  return {used,needed,level:center,lowerBound:median.bound,lo:center-radius,hi:upper.bound ? null : center+radius};
}


/** Expected acc as display text: inside the ladder's input range a number, outside it a bound. */
export function fmtExpectedAcc(P, t) {
  const [lo, hi] = P.input_range;
  if (!Number.isFinite(t)) return '—';
  if (t < lo) return `低于 ${lo}%`;
  if (t > hi) return `高于 ${hi}%`;
  return `${t.toFixed(1)}%`;
}

export function predictView(P, est, star96, rate = 1) {
  const gap = star96 - est.level;
  if (gap >= TOO_HARD) return { tooHard: true, gap };
  const at = level => Math.min(100, Math.max(0, expectedAcc(P, level, star96, rate)));
  return { tooHard: false, gap, acc: at(est.level), lo: at(est.lo), hi: est.hi === null ? 100 : at(est.hi) };
}
