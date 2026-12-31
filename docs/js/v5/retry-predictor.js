// Journal timestamps are milliseconds. The research lookup and its age cuts
// use whole Unix seconds, and the rate key is more precise than a Mod label.
export const retryKey = (md5, rate) => md5.toLowerCase() + '@' + Math.round(rate * 1e7);
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;

function isRetryPlay(p) {
  if (!p || p.incomplete || p.excluded || p.needsReplay ||
      p.source === 'manual' || p.sourceKind === 'manual') return false;
  // A pending journal import may have judgements but no verified finish yet.
  if ((p.total != null || p.verifiedTotal != null) &&
      (!Number.isSafeInteger(p.total) || p.total <= 0 || p.total !== p.verifiedTotal)) return false;
  return typeof p.md5 === 'string' && /^[a-f0-9]{32}$/i.test(p.md5) &&
    Number.isFinite(p.rate) && p.rate > 0 && Number.isFinite(p.at) && p.at > 0 &&
    Number.isFinite(p.acc) && p.acc >= 0 && p.acc <= 100;
}

function* finishes(plays) {
  for (const p of plays) {
    if (!isRetryPlay(p)) continue;
    const ts = Math.floor(p.at / 1000);
    if (!Number.isSafeInteger(ts) || ts <= 0) continue;
    // Verified journal rows use percent even below 1%. The worker receives
    // fractions without judgement counts, so it must not divide them again.
    const acc = p.verifiedTotal != null || p.acc > 1 ? p.acc / 100 : p.acc;
    yield {md5:p.md5.toLowerCase(), rate:p.rate, at:ts * 1000, acc};
  }
}

// Only pass the four lookup inputs to a worker, with sub-second detail removed.
export function cleanRetryPlays(plays) {
  return [...finishes(plays)];
}

export function buildRetryIndex(plays, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  const index = new Map();
  for (const {md5, rate, at, acc} of finishes(plays)) {
    const ts = at / 1000;
    if (!(ts < nowSec)) continue;
    const key = retryKey(md5, rate);
    let h = index.get(key);
    if (!h) {
      h = {n:0, lastTs:ts, sum:0, ties:0};
      index.set(key, h);
    }
    h.n++;
    if (ts > h.lastTs) {
      h.lastTs = ts;
      h.sum = h.ties = 0;
    }
    if (ts === h.lastTs) {
      h.sum += acc;
      h.ties++;
    }
  }
  for (const [key, h] of index) {
    index.set(key, {n:h.n, lastTs:h.lastTs, lastAcc:h.sum / h.ties});
  }
  return index;
}

function bucket(cuts, value) {
  let i = 0;
  while (i < cuts.length && cuts[i] <= value) i++;
  return i;
}

function shrink(cell, fallback, prior) {
  if (!cell || cell[0] === 0) return fallback;
  const w = cell[0] / (cell[0] + prior);
  return fallback.map((v, i) => w * cell[i + 1] + (1 - w) * v);
}

// PP applies its stale-score guard after S. The chart page uses the D lookup.
function lastScoreCell(model, mu, lastAcc) {
  const band = bucket(model.edges, mu) - 1;
  const B = model.B[[band, 1]];
  if (!B) return null;
  const s = bucket(model.scores, (lastAcc - mu) / (1 - mu + .005));
  return {band, s, S:shrink(model.S[[band, s]], B, model.prior)};
}

// Lookup errors are percentage points, input and output are fractional ScoreV1.
const corrected = (mu, error) => Math.max(0, Math.min(1, (mu * 100 + error) / 100));
export function predictFromLastAcc(model, mu, lastAcc) {
  if (!model || !fraction(mu) || !fraction(lastAcc)) return null;
  const cell = lastScoreCell(model, mu, lastAcc);
  return cell ? corrected(mu, cell.S[1]) : null;
}

// D with population quantiles (P = B).
export function predictRetry(model, {mu, history, nowSec}) {
  if (!model || !fraction(mu) || !history) return null;
  const {n, lastTs, lastAcc} = history;
  const ageSec = nowSec - lastTs;
  if (!Number.isSafeInteger(n) || n < 1 || !fraction(lastAcc) ||
      !Number.isSafeInteger(lastTs) || lastTs <= 0 || !Number.isFinite(ageSec) || ageSec <= 0) return null;
  const cell = lastScoreCell(model, mu, lastAcc);
  if (!cell) return null;
  const {band, s, S} = cell;
  const l = bucket(model.ages, ageSec);
  const D = shrink(model.D[[band, s, l]], S, model.prior);
  const [lo, acc, hi] = D.map(error => corrected(mu, error));
  return {acc, lo, hi, baseAcc:mu, delta:acc - mu, n, lastAcc, ageSec};
}

const loads = new WeakMap();
export function loadRetryModel({fetchImpl = globalThis.fetch} = {}) {
  if (typeof fetchImpl !== 'function') return Promise.resolve(null);
  if (!loads.has(fetchImpl)) loads.set(fetchImpl, fetchModel(fetchImpl));
  return loads.get(fetchImpl);
}

async function fetchModel(fetchImpl) {
  try {
    const response = await fetchImpl(new URL('./model/retry-familiarity.json', import.meta.url),
      {signal:AbortSignal.timeout(4000)});
    if (!response.ok) return null;
    const model = await response.json();
    if (model.version !== 'replay-familiarity-r1-d' || !Number.isFinite(model.prior) || model.prior <= 0) return null;
    for (const cuts of [model.edges, model.scores, model.ages]) {
      if (!Array.isArray(cuts) || !cuts.length || !cuts.every(Number.isFinite)) return null;
    }
    for (const [table, size] of [[model.B, 3], [model.S, 4], [model.D, 4]]) {
      if (!table || !Object.keys(table).length || !Object.values(table).every(row =>
        Array.isArray(row) && row.length === size && row.every(Number.isFinite))) return null;
    }
    return model;
  } catch {
    return null;
  }
}

export function formatRetryAge(ageSec) {
  if (!Number.isFinite(ageSec) || ageSec < 0) return '';
  if (ageSec < 60) return '刚刚';
  if (ageSec < 3600) return Math.floor(ageSec / 60) + ' 分钟前';
  if (ageSec < 86400) return Math.floor(ageSec / 3600) + ' 小时前';
  if (ageSec < 30 * 86400) return Math.floor(ageSec / 86400) + ' 天前';
  if (ageSec < 365 * 86400) return Math.floor(ageSec / (30 * 86400)) + ' 个月前';
  return Math.floor(ageSec / (365 * 86400)) + ' 年前';
}
