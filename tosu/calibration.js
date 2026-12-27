import { DEFAULT_PARAMS, predict, validateParams, validatePlayer } from './predictor.js';

const DAY = 86_400_000;
const LIMIT = 1.50; // All offsets and residuals below are in public stars.
const PRIOR = .30;
const HUBER = .18;

export function daysAway(lastPlayUtcMs, threshold = 14, now = Date.now()) {
  if (!Number.isFinite(lastPlayUtcMs) || lastPlayUtcMs <= 0 || !Number.isFinite(now)) return 0;
  if (!Number.isSafeInteger(threshold) || threshold < 1) threshold = 14;
  const days = Math.floor((now - lastPlayUtcMs) / DAY);
  return days >= threshold ? days : 0;
}

function baseline(player) {
  if (!player?.n) throw new Error('请先建立个人档案。');
  return validatePlayer(player);
}

const scale = p => p.star_field === 'star_pub' ? 1 : p.pub_scale_a;

export function offsetPlayer(player, deltaStars, params = DEFAULT_PARAMS) {
  if (!Number.isFinite(deltaStars) || Math.abs(deltaStars) > LIMIT) {
    throw new RangeError('手感偏移范围为 −1.50 至 +1.50★。');
  }
  const base = baseline(player);
  base.theta += deltaStars / scale(validateParams(params));
  return base;
}

// Find the zero of a nondecreasing function, clipping at the endpoints.
// Start at zero so a saturated prediction equal to the observation stays put.
function root(fn) {
  let lo = -LIMIT, hi = LIMIT;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const value = fn(mid);
    if (!Number.isFinite(value)) throw new Error('无法计算校准水平。');
    if (Math.abs(value) < 1e-14) return mid;
    if (value < 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// Always start from the historical fit. Invert the same P1 curve used on
// the card, including the chart's s, four axis contributions and exp(beta).
// Star-only manual entries use predictor.js's neutral v and unit s.
export function recalibrate(player, samples, params = DEFAULT_PARAMS) {
  if (!Array.isArray(samples) || samples.length < 1 || samples.length > 3) {
    throw new RangeError('校准需要 1–3 局成绩。');
  }
  const base = baseline(player);
  const p = validateParams(params);
  const a = scale(p);
  const shifts = Array.from(samples, sample => {
    const { acc, star_pub, star_hm, s, v } = sample ?? {};
    if (!Number.isFinite(acc) || acc < 0 || acc > 100) throw new RangeError('准度范围为 0–100%。');
    if (star_pub != null && (!Number.isFinite(star_pub) || star_pub < 0)) {
      throw new RangeError('请输入有效的 V5 公共星。');
    }
    const rating = { star_pub, star_hm, s, v };
    return root(d => predict(p, { ...base, theta: base.theta + d / a }, rating) - acc / 100);
  });

  // Derivative of Huber loss plus a quadratic prior at the historical level.
  // One bad run can move the result by at most HUBER / PRIOR = 0.60 stars.
  const delta = root(d => shifts.reduce((g, x) => g + Math.max(-HUBER, Math.min(HUBER, d - x)), PRIOR * d));
  return { ...base, theta: base.theta + delta / a };
}
