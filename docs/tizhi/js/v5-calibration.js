import {DEFAULT_PARAMS, exportAnonymousProfile, normalizeParams, predictAccuracy} from '../../js/v5/personal-predictor.js';

const DAY = 86_400_000;
// Same units and robust prior as tosu/calibration.js. Only the final
// displacement is converted from public stars to the model's theta scale.
const LIMIT = 1.50, PRIOR = .30, HUBER = .18;
const scale = p => p.star_field === 'star_pub' ? 1 : p.pub_scale_a;

export function daysAway(plays, now = Date.now(), calibratedAt = 0) {
  if (!Number.isFinite(now)) return 0;
  let latest = 0;
  function consider(at) {
    if (Number.isFinite(at) && at > latest && at <= now) latest = at;
  }
  consider(calibratedAt);
  for (const play of plays) if (play && !play.incomplete && !play.excluded) consider(play.at);
  return latest && now - latest > 14 * DAY ? Math.floor((now - latest) / DAY) : 0;
}

// Leave the fitted trend, u, beta and covariance untouched. The shared
// predictor and the anonymous export both consume level as theta_now.
export function restoreProfile(profile) {
  if (!profile?.count) throw Error('请先建立个人档案。');
  const {calibration, ...base} = profile;
  if (calibration) base.level = calibration.baseLevel;
  return base;
}

function baseline(profile, p) {
  const base = restoreProfile(profile);
  if (base.paramsVersion !== p.version) throw Error('预测参数版本不一致，请重新拟合。');
  exportAnonymousProfile(base); // Validate the same player fields the plugin consumes.
  return base;
}

function shifted(base, delta, p) {
  return {...base, level: base.level + delta / scale(p), calibration: {baseLevel: base.level, delta}};
}

export function offsetProfile(profile, delta, params = DEFAULT_PARAMS) {
  if (!Number.isFinite(delta) || Math.abs(delta) > LIMIT) {
    throw RangeError('手感偏移范围为 −1.50 至 +1.50★。');
  }
  const p = normalizeParams(params);
  return shifted(baseline(profile, p), delta, p);
}

// Start at zero so an observation equal to a saturated prediction stays put.
function root(fn) {
  let lo = -LIMIT, hi = LIMIT;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const value = fn(mid);
    if (!Number.isFinite(value)) throw Error('无法计算校准水平。');
    if (Math.abs(value) < 1e-14) return mid;
    if (value < 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function recalibrate(profile, samples, params = DEFAULT_PARAMS) {
  if (!Array.isArray(samples) || samples.length < 1 || samples.length > 3) {
    throw RangeError('校准需要 1–3 局成绩。');
  }
  const p = normalizeParams(params), base = baseline(profile, p);
  const shifts = Array.from(samples, sample => {
    const {acc, star_pub, star_hm, s, v} = sample ?? {};
    if (!Number.isFinite(acc) || acc < 0 || acc > 100) throw RangeError('准度范围为 0–100%。');
    if (star_pub == null ? !Number.isFinite(star_hm) : !Number.isFinite(star_pub) || star_pub < 0) {
      throw RangeError('请输入有效的 V5 谱面星。');
    }
    const rating = {star_pub, star_hm, s, v};
    return root(d => {
      const player = {...base, level: base.level + d / scale(p)};
      return predictAccuracy(player, rating, {params:p}).acc - acc / 100;
    });
  });
  // Huber loss with a quadratic prior at the historical level. A single
  // outlier can move the estimate by at most HUBER / PRIOR = 0.60 stars.
  const delta = root(d => shifts.reduce((g, x) => g + Math.max(-HUBER, Math.min(HUBER, d - x)), PRIOR * d));
  return shifted(base, delta, p);
}

export async function saveCalibration({store, profile, params}, input) {
  const {withProfileLock} = await import('./v5-import.js?v=20270101b');
  return withProfileLock(store, async () => {
    // A dialog can outlive a clear, another calibration or a full refit.
    const saved = await store.getProfile();
    if (!saved || JSON.stringify(saved) !== JSON.stringify(profile)) {
      throw Error('本机档案已更新，请基于最新档案重新校准。');
    }
    const next = input === null ? restoreProfile(saved) : Array.isArray(input)
      ? recalibrate(saved, input, params) : offsetProfile(saved, input, params);
    if (next.calibration) next.calibration.calibratedAt = Date.now();
    await store.saveProfile(next, {expected:saved});
    return next;
  });
}
