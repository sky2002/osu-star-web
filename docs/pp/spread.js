import {invertM1} from '../tizhi/js/v5-dan5-engine.js';

// pp-spread-r1. Equal weight for replay and public-score cohorts. These are
// the 5th, 50th and 95th percentiles of players' spreads, in public stars.
const LOW = .38321029, PRIOR = .61563647, HIGH = 1.18359553;
const BIN_MS = 14 * 86400000;

function quantile(sorted, q) {
  const t = (sorted.length - 1) * q, i = Math.floor(t);
  return sorted[i] + (t - i) * (sorted[Math.ceil(t)] - sorted[i]);
}

// Fit location and scale together so systematic bias isn't counted as noise.
// Student t(6) downweights extreme misses. A perfect score is right-censored:
// we only know the performance cleared the last half-judgement threshold.
function studentSigma(values, perfect) {
  const ordered = values.slice().sort((a,b) => a-b);
  let center = quantile(ordered, .5);
  let scale = Math.max(.001, (quantile(ordered, .75) - quantile(ordered, .25)) / 1.3489795003921634);
  for (let step = 0; step < 16; step++) {
    let weight = 0, first = 0, second = 0;
    for (let i = 0; i < values.length; i++) {
      const z = (values[i] - center) / scale;
      if (perfect[i]) {
        // Conditional weighted moments for t(6) above z. Use the factored
        // survival function to avoid subtracting two near-equal probabilities.
        const r = Math.sqrt(6 + z*z), u = z/r;
        const d = z > 0 ? 6/(r*(r+z)) : 1-u;
        const hazard = 15/Math.sqrt(6) * (6/(r*r))**3.5 / (d**3 * (8 + 9*u + 3*u*u));
        weight += 1 - z*hazard/6;
        first += hazard;
        second += 1 + z*hazard;
      } else {
        const w = 7/(6 + z*z);
        weight += w;
        first += w*z;
        second += w*z*z;
      }
    }
    if (!(weight > 0)) return PRIOR;
    center += scale * first / weight;
    scale = Math.max(.0001, scale * Math.sqrt(Math.max(0, second - first*first/weight) / values.length));
  }
  return scale * Math.sqrt(6/4); // t scale -> standard deviation
}

// Run once per local journal snapshot, before any client, Mod or search
// filters. Each verified finish counts, including first plays and retries.
// Use the historical 14-day node so a long-term improvement or a temporary
// manual calibration doesn't look like a noisier player.
export function performanceSigma(plays, profile, params) {
  if (!profile?.count || !profile.history?.length) return PRIOR;
  const nodes = new Map(profile.history.map(h => [Math.floor(h.day/14), h.level]));
  const toStars = params.star_field === 'star_pub' ? 1 : params.pub_scale_a;
  const slope = Math.exp(profile.beta);
  const values = [], perfect = [], charts = new Set();
  let uncensored = 0;
  for (const play of plays) {
    const {rating, acc, at, rate, md5, total, source} = play;
    if ((source !== 'stable' && source !== 'lazer') || play.incomplete || play.excluded || play.needsReplay ||
        !Number.isSafeInteger(total) || total <= 0 || play.verifiedTotal !== total ||
        !Number.isFinite(acc) || acc < 0 || acc > 100 || !Number.isFinite(at) || at <= 0 ||
        !Number.isFinite(rate) || rate <= 0 || !/^[a-f0-9]{32}$/i.test(md5) ||
        !Number.isFinite(rating?.s) || rating.s <= 0 || rating.v?.length !== 4) continue;
    const level = nodes.get(Math.floor(at / BIN_MS));
    let margin = level - rating[params.star_field];
    for (let j = 0; j < 4; j++) margin += rating.v[j] * profile.u[j];
    // Journal V1 is in percent. One 200 in place of a 300 costs 1/(3N).
    const v1 = Math.max(.00001, Math.min(1 - 1/(6*total), acc/100));
    const delta = (invertM1(v1, params) / (rating.s * slope) - margin) * toStars;
    if (!Number.isFinite(delta)) continue;
    values.push(delta);
    perfect.push(acc === 100);
    if (acc < 100) uncensored++;
    charts.add(md5.toLowerCase() + '@' + rate);
  }
  if (uncensored < 2) return PRIOR;
  const sigma = studentSigma(values, perfect);
  if (!Number.isFinite(sigma)) return PRIOR;
  // Retries inform dispersion but do not give a single chart unlimited weight
  // against the population prior.
  const n = charts.size;
  return (n * Math.min(HIGH, Math.max(LOW, sigma)) + 50 * PRIOR) / (n + 50);
}
