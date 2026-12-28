// future-plugin-r1 / v5. The solver and anonymous profile schema match
// docs/js/v5/personal-predictor.js. This offline copy loads parameters locally.
export const AXES = Object.freeze(['长条', '常规多押叠', '四连振指', '技巧'])
const GH_Z = [-2.8569700138728056, -1.355626179974266, 0, 1.355626179974266, 2.8569700138728056]
const GH_W = [0.011257411327720693, 0.2220759220056126, 0.5333333333333333, 0.2220759220056126, 0.011257411327720693]
const EPS = 1e-15
const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value))
const normalized = new WeakSet()
// W4 versions include a build path such as future-plugin-v5-r1/s17-120k-G1_4ax-fp32/1.
const validVersion = s => typeof s === 'string' && s.length <= 96 && /^[a-z0-9_-]+(?:[./][a-z0-9_-]+)*$/i.test(s)

function check(condition, key) {
  if (!condition) throw new TypeError(`个人预测数据无效（${key}）`)
}

function vector(value, length, key) {
  check((Array.isArray(value) || ArrayBuffer.isView(value)) && value.length === length, key)
  const copy = Array.from(value)
  check(copy.every(Number.isFinite), key)
  return copy
}

function unpack(value) {
  if (typeof value !== 'string') return value
  const bytes = Uint8Array.from(atob(value), ch => ch.charCodeAt(0))
  check(bytes.length % 8 === 0, 'M1_v5')
  const view = new DataView(bytes.buffer)
  return Array.from({length: bytes.length / 8}, (_, i) => view.getFloat64(8 * i, true))
}

// Accept original NPZ key names or W4's nested M1_v5 object (base64 f64le).
// The knots are already centered on M1(0) = 0.96. Do not subtract curve_root again.
export function normalizeParams(raw) {
  if (normalized.has(raw)) return raw
  check(raw && typeof raw === 'object', 'params')
  if (raw.axes != null) {
    check(Array.isArray(raw.axes) && raw.axes.length === AXES.length
      && AXES.every((label, i) => raw.axes[i] === label), 'axes')
  }
  const curve = raw.M1_v5 ?? raw.m1 ?? raw.curve ?? raw
  const xs = unpack(curve.x ?? curve.curve_x)
  check(xs?.length >= 2, 'curve_x')
  const x = vector(xs, xs.length, 'curve_x')
  const y = vector(unpack(curve.y ?? curve.curve_y), x.length, 'curve_y')
  let coefficients = unpack(curve.coef ?? curve.curve_coef)
  const m = x.length - 1
  if (coefficients?.length === 4 * m && typeof coefficients[0] === 'number') {
    coefficients = Array.from({length: 4}, (_, i) => coefficients.slice(i * m, (i + 1) * m))
  }
  check(coefficients?.length === 4, 'curve_coef')
  const coef = Array.from(coefficients, row => Object.freeze(vector(row, x.length - 1, 'curve_coef')))
  const tail = vector(curve.tail ?? curve.curve_tail, 2, 'curve_tail')
  check(x.every((v, i) => !i || v > x[i - 1]), 'curve_x')
  check(y.every((v, i) => v > 0 && v < 1 && (!i || v >= y[i - 1])), 'curve_y')
  check(tail.every(v => v >= 0), 'curve_tail')
  const params = {
    version: raw.version ?? 'future-plugin-v5',
    phi: raw.phi,
    lam: Object.freeze(vector(raw.lam_v5 ?? raw.lam ?? raw.lambda, 5, 'lam')),
    gh_z: Object.freeze(vector(raw.gh_z ?? GH_Z, 5, 'gh_z')),
    gh_w: Object.freeze(vector(raw.gh_w ?? GH_W, 5, 'gh_w')),
    gamma: raw.gamma ?? raw.gamma_prior,
    prior_mean: raw.prior_mean ?? raw.prior_mean_emp,
    d0: raw.d0 ?? raw.d0_prior ?? raw.d0_prior_emp,
    rw_scale: raw.rw_scale,
    p2_alpha_cov: raw.p2_alpha_cov ?? raw.alpha_cov,
    star_field: raw.star_field ?? 'star_hm',
    // V5 s17 release calibration, used for display and star-only manual input.
    pub_scale_a: raw.pub_scale_a ?? 1.539439,
    pub_scale_b: raw.pub_scale_b ?? -2.184606,
    m1: Object.freeze({
      x: Object.freeze(x), y: Object.freeze(y),
      coef: Object.freeze(coef), tail: Object.freeze(tail)
    })
  }
  check(['star_hm', 'star_pub'].includes(params.star_field), 'star_field')
  check(params.gh_w.every(w => w > 0) && Math.abs(params.gh_w.reduce((a, b) => a + b) - 1) < 1e-8, 'gh_w')
  check([params.phi, params.d0, params.rw_scale, params.pub_scale_a, ...params.lam]
    .every(v => Number.isFinite(v) && v > 0), 'prior precision')
  check([params.gamma, params.prior_mean, params.pub_scale_b, params.p2_alpha_cov].every(Number.isFinite)
    && params.p2_alpha_cov >= 0, 'calibration')
  check(validVersion(params.version), 'version')
  normalized.add(params)
  return Object.freeze(params)
}

// The runtime asset is the published future-plugin-v5-r1 calibration.
// The r1 reference in fixtures/ contains only the global curve and priors
// from plugin_static_model.npz and the frozen_stage1_config.json P2 multiplier.
// A missing or broken package must leave public stars and setup usable.
async function loadParams() {
  const url = new URL('./frozen_v5_plugin_params.json', import.meta.url)
  if (url.protocol === 'file:') {
    const {default: params} = await import(url, {with: {type: 'json'}})
    return normalizeParams(params)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const res = await fetch(url, {
      mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal
    })
    if (!res.ok) throw new Error('读取个人预测参数失败')
    return normalizeParams(await res.json())
  } finally {
    clearTimeout(timer)
  }
}

export const DEFAULT_PARAMS = await loadParams().catch(() => null)

export function publicLevel(level, params = DEFAULT_PARAMS) {
  const p = normalizeParams(params)
  return p.star_field === 'star_pub' ? level : Math.max(0, p.pub_scale_a * level + p.pub_scale_b)
}

// Only observed 14-day nodes count. A later calibration changes profile.level
// but never this series. Resolve ties in favour of the most recent node.
export function historicalPeak(history, params = DEFAULT_PARAMS) {
  let peakLevelPub = -Infinity, peakIndex = -1
  for (let i = 0; i < (history?.length ?? 0); i++) {
    const {level, day} = history[i] ?? {}
    if (!Number.isFinite(level) || !Number.isFinite(day) || Math.abs(day) > 1e8) continue
    const star = publicLevel(level, params)
    if (Number.isFinite(star) && star >= peakLevelPub) {
      peakLevelPub = star
      peakIndex = i
    }
  }
  if (peakIndex < 0) return null
  const peakDate = new Date(history[peakIndex].day * 86400000).toISOString().slice(0, 10)
  return {peakLevelPub, peakDate, peakIndex}
}

function chart(rating, p) {
  if (Array.isArray(rating) || ArrayBuffer.isView(rating)) {
    const out = vector(rating, 11, 'out11')
    rating = {star_pub: out[0], star_hm: out[1], s: out[9], v: out.slice(5, 9)}
  }
  const {star_pub, star_hm, s = 1, v = [0, 0, 0, 0]} = rating
  let h = rating.H ?? rating[p.star_field]
  if (h == null) {
    if (p.star_field === 'star_pub' && Number.isFinite(star_hm)) h = Math.max(0, star_hm * p.pub_scale_a + p.pub_scale_b)
    if (p.star_field === 'star_hm' && Number.isFinite(star_pub)) h = (star_pub - p.pub_scale_b) / p.pub_scale_a
  }
  check(Number.isFinite(h) && Number.isFinite(s) && s > 0, 'H, s')
  return {h, s, v: vector(v, 4, 'v')}
}

// Return probability and derivative. Both use the same cubic interval.
function link(z, {x, y, coef, tail}) {
  let lo = 0, hi = x.length - 1
  if (z < x[lo]) {
    const p = y[lo] * Math.exp(tail[0] * (z - x[lo]))
    return [p, p * tail[0]]
  }
  if (z > x[hi]) {
    const q = (1 - y[hi]) * Math.exp(tail[1] * (x[hi] - z))
    return [1 - q, q * tail[1]]
  }
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (x[mid] <= z) lo = mid
    else hi = mid
  }
  const t = z - x[lo], a = coef[0][lo], b = coef[1][lo], c = coef[2][lo]
  return [((a * t + b) * t + c) * t + coef[3][lo], (3 * a * t + 2 * b) * t + c]
}

export function evaluateM1(eta, params = DEFAULT_PARAMS) {
  const [p] = link(eta, normalizeParams(params).m1)
  return Math.min(1 - EPS, Math.max(EPS, p))
}

function history(plays, params) {
  const rows = plays.map(play => {
    const {acc, day, chartId, md5, rate = 1} = play
    const at = play.timestamp ?? play.at ?? (play.ts ?? 0) * 1000
    const time = day == null ? at / 86400000 : day
    check(Number.isFinite(acc) && acc >= 0 && acc <= 100 && Number.isFinite(time), 'acc, day')
    const key = md5 ?? chartId
    return {
      ...chart(play.rating ?? play.out11 ?? play, params),
      time, key: key == null ? null : `${key}@${rate}`,
      prior: play.prior_cnt, y: Math.fround(acc > 1 ? acc / 100 : acc)
    }
  }).sort((a, b) => a.time - b.time)
  const counts = new Map(), days = [], sizes = []
  let previousBin, familiarity = 0
  for (const row of rows) {
    const day = Math.floor(row.time), bin = Math.floor(day / 14)
    if (bin !== previousBin) {
      days.push(0)
      sizes.push(0)
      previousBin = bin
    }
    row.node = days.length - 1
    days[row.node] += day
    sizes[row.node]++
    const prior = row.prior ?? counts.get(row.key) ?? 0
    check(Number.isSafeInteger(prior) && prior >= 0, 'prior_cnt')
    if (row.key !== null) counts.set(row.key, prior + 1)
    row.fam = Math.log1p(prior)
    familiarity += row.fam
  }
  // The reference uses float32 only for y and centered log familiarity.
  for (const row of rows) row.fam = Math.fround(row.fam - familiarity / rows.length)
  return {rows, days: days.map((sum, j) => sum / sizes[j])}
}

// Factor the small symmetric positive definite Schur complement in place.
// Its lower triangle stores unit-lower L and diagonal D for L D L^T.
function factor(matrix) {
  const n = matrix.length
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      for (let k = 0; k < j; k++) matrix[i][j] -= matrix[i][k] * matrix[j][k] * matrix[k][k]
      if (j < i) matrix[i][j] /= matrix[j][j]
    }
    check(matrix[i][i] > 0 && Number.isFinite(matrix[i][i]), 'cov6')
  }
  return rhs => {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) rhs[i] -= matrix[i][j] * rhs[j]
    }
    for (let i = 0; i < n; i++) rhs[i] /= matrix[i][i]
    for (let i = n - 1; i >= 0; i--) {
      for (let j = i + 1; j < n; j++) rhs[i] -= matrix[j][i] * rhs[j]
    }
    return rhs
  }
}

const zeros = n => new Float64Array(n)
const matrix = (n, m) => Array.from({length: n}, () => zeros(m))

function iterate({rows, days}, p, theta, personal, k, step) {
  const n = days.length
  const d = zeros(n), b = zeros(n), edge = zeros(n), cross = matrix(n, k)
  const A = matrix(k + 1, k + 1), r = zeros(k + 1)
  d[0] = p.d0
  b[0] = p.d0 * (p.prior_mean - theta[0])
  for (let j = 1; j < n; j++) {
    const w = p.rw_scale / Math.max(1, days[j] - days[j - 1])
    edge[j - 1] = w
    d[j] += w
    d[j - 1] += w
    const drift = w * (theta[j] - theta[j - 1])
    b[j] -= drift
    b[j - 1] += drift
  }

  const eb = Math.exp(personal[4])
  for (const {node, h, s, v, y, fam} of rows) {
    let z = theta[node] - h
    for (let i = 0; i < 4; i++) z += personal[i] * v[i]
    const sc = s * eb
    const [mu, derivative] = link(sc * z + p.gamma * fam, p.m1)
    const ratio = derivative / Math.max(EPS, mu * (1 - mu))
    const gradient = sc * ((y - mu) * ratio)
    const weight = derivative * ratio * sc * sc
    d[node] += weight
    b[node] += gradient
    for (let i = 0; i < k; i++) {
      const x = i === 4 ? z : v[i]
      const wx = x * weight
      cross[node][i] += wx
      r[i + 1] += x * gradient
      for (let q = 0; q <= i; q++) A[i + 1][q + 1] += (q === 4 ? z : v[q]) * wx
    }
  }

  // Eliminate all but the latest time node. Cost is linear in history
  // length. The only dense unknowns left are (theta_last, u0..u3, beta).
  for (let j = 0; j < n - 1; j++) {
    const multiplier = edge[j] / d[j]
    d[j + 1] -= multiplier * edge[j]
    b[j + 1] += multiplier * b[j]
    for (let i = 0; i < k; i++) {
      cross[j + 1][i] += multiplier * cross[j][i]
      const f = cross[j][i] / d[j]
      r[i + 1] -= f * b[j]
      for (let q = 0; q <= i; q++) A[i + 1][q + 1] -= f * cross[j][q]
    }
  }
  A[0][0] = d[n - 1]
  r[0] = b[n - 1]
  for (let i = 0; i < k; i++) {
    A[i + 1][0] = cross[n - 1][i]
    A[i + 1][i + 1] += p.phi * p.lam[i]
    r[i + 1] -= p.phi * p.lam[i] * personal[i]
  }
  const solve = factor(A)
  if (step === 0) {
    const cov = []
    for (let i = 0; i < 6; i++) {
      const unit = zeros(6)
      unit[i] = p.phi
      cov.push(...solve(unit))
    }
    return cov
  }
  const delta = solve(r)
  b[n - 1] = delta[0]
  for (let j = n - 2; j >= 0; j--) {
    b[j] += edge[j] * b[j + 1]
    for (let i = 0; i < k; i++) b[j] -= cross[j][i] * delta[i + 1]
    b[j] /= d[j]
  }
  for (let j = 0; j < n; j++) theta[j] += step * clamp(b[j], 2)
  for (let i = 0; i < k; i++) personal[i] += step * clamp(delta[i + 1], i === 4 ? 0.3 : 0.4)
  personal[4] = clamp(personal[4], 1)
}

/** plays: {acc, day? (UTC days) or timestamp? (ms), chartId?, rate?,
 *          rating: {star_hm, s, v}}. Flat rows also accepted.
 * Acc is a fraction, or a percentage when > 1. cov6 is row-major.
 * {history:true} includes the fitted node levels for local trend plots only.
 */
export function fitProfile(plays, params = DEFAULT_PARAMS, {history: includeHistory = false} = {}) {
  const p = normalizeParams(params)
  const data = history(plays, p)
  const n = data.days.length
  const theta = zeros(n).fill(p.prior_mean), personal = [0, 0, 0, 0, 0]
  let cov6
  if (n) {
    for (let i = 0; i < 4; i++) iterate(data, p, theta, personal, 0, 0.70)
    // Round 14 evaluates the Hessian at the final point with a zero step.
    for (let i = 0; i < 14; i++) cov6 = iterate(data, p, theta, personal, 5, i === 13 ? 0 : 0.55)
  } else {
    cov6 = Array(36).fill(0)
    cov6[0] = p.phi / p.d0
    p.lam.forEach((lambda, i) => { cov6[7 * (i + 1)] = 1 / lambda })
  }
  const profile = {
    paramsVersion: p.version, count: plays.length, nodeCount: n,
    level: theta[n - 1] ?? p.prior_mean, u: personal.slice(0, 4), beta: personal[4], cov6
  }
  if (includeHistory) {
    profile.history = data.days.map((day, i) => ({day, level: theta[i]}))
    Object.assign(profile, historicalPeak(profile.history, p))
  }
  return profile
}

function posteriorSigma(eta, scale, v, cov, p) {
  const J = [scale, ...v.map(x => scale * x), eta]
  let variance = 0
  for (let i = 0; i < 6; i++) {
    let row = 0
    for (let j = 0; j < 6; j++) row += cov[i * 6 + j] * J[j]
    variance += J[i] * row
  }
  return Math.sqrt(Math.max(0, p.p2_alpha_cov * variance))
}

function integratedM1(eta, sigma, p) {
  if (sigma <= 1e-9) return evaluateM1(eta, p)
  return p.gh_w.reduce((sum, w, i) => sum + w * evaluateM1(eta + sigma * p.gh_z[i], p), 0)
}

function posteriorAcc(z, scale, v, cov, p, method) {
  const eta = scale * z
  if (method === 'P1_prior') return evaluateM1(eta, p)
  return integratedM1(eta, posteriorSigma(eta, scale, v, cov, p), p)
}

/** Low-level W4 causal replay contract. Like the Python reference, this
 * exposes the population prior on an empty history for numerical audits.
 * Use predictAccuracy for the user-facing no-history and confidence rules.
 */
export function createPlugin(params = DEFAULT_PARAMS) {
  const p = normalizeParams(params)
  return {
    m1: eta => evaluateM1(eta, p),
    solve(rows) {
      let lastTs = -1
      for (const {out11, ts, acc, prior_cnt} of rows) {
        if (!Number.isSafeInteger(ts) || ts < 0 || ts < lastTs) throw new RangeError('历史记录须按 UTC 秒排序')
        check(out11?.length === 11 && Number.isFinite(acc) && acc >= 0 && acc <= 1
          && Number.isSafeInteger(prior_cnt) && prior_cnt >= 0, 'out11, acc, prior_cnt')
        lastTs = ts
      }
      const {level, u, beta, cov6, nodeCount} = fitProfile(rows, p)
      return {
        state: {theta_last: level, u: [...u], beta, cov6: [...cov6], n_nodes: nodeCount},
        predict(out11, ts) {
          if (!Number.isSafeInteger(ts) || ts <= lastTs) throw new RangeError('预测目标必须晚于全部历史记录')
          check(out11?.length === 11, 'out11')
          const {h, s, v} = chart(out11, p)
          const scale = s * Math.exp(beta)
          const eta = scale * v.reduce((z, x, i) => z + x * u[i], level - h)
          const sigma_eta = posteriorSigma(eta, scale, v, cov6, p)
          return {eta, sigma_eta, P1_prior: evaluateM1(eta, p), P2_prior_gh: integratedM1(eta, sigma_eta, p)}
        }
      }
    }
  }
}

/** Compare each personal coefficient to zero with the rest held fixed.
 * Stars are public-scale differences. ACC deltas are fractions, not shares.
 * gapStars measures distance to the centered M1 point-prediction threshold.
 */
export function predictAccuracy(profile, rating, {params = DEFAULT_PARAMS, method = 'P1_prior'} = {}) {
  check(method === 'P1_prior' || method === 'P2_prior_gh', 'method')
  if (!profile?.count) return {
    acc: null, gap96: null, gapStars: null, impacts: [], confidence: 'none', selectionBias: false,
    warnings: ['还没有可用成绩。录入一局后即可查看个人预计准度。']
  }
  const p = normalizeParams(params)
  check(profile.paramsVersion === p.version, '预测参数版本不一致，请重新拟合')
  const {h, s, v} = chart(rating, p)
  const scale = s * Math.exp(profile.beta)
  const toStar = p.star_field === 'star_pub' ? 1 : p.pub_scale_a
  const shift = v.map((x, i) => x * profile.u[i])
  const z = shift.reduce((value, delta) => value + delta, profile.level - h)
  const estimate = delta => posteriorAcc(z - delta, scale, v, profile.cov6, p, method)
  const acc = estimate(0)
  check(Number.isFinite(acc), 'acc')
  const impacts = shift.map((delta, i) => ({
    label: AXES[i], stars: delta * toStar, acc: acc - estimate(delta)
  }))
  const confidence = profile.count < 3 ? 'low' : 'normal'
  const selectionBias = acc < 0.88
  const warnings = []
  if (confidence === 'low') warnings.push(`仅有 ${profile.count} 局成绩，预测置信度低。多录入几张不同类型的谱面会更稳。`)
  if (selectionBias) warnings.push('预计准度低于 88%，已保存成绩可能偏向完成度高的对局，存在选择偏差。')
  return {acc, gap96: acc - 0.96, gapStars: z * toStar, impacts, confidence, selectionBias, warnings}
}

// Explicit allowlist. Never spread an object from the account or play store.
function checkedPlayer({theta, u, beta, cov6, n, nodes} = {}) {
  check(Number.isSafeInteger(n) && n >= 0 && Number.isSafeInteger(nodes)
    && nodes >= 0 && nodes <= n && (!n || nodes > 0), 'count')
  check(Number.isFinite(theta) && Number.isFinite(beta) && Math.abs(beta) <= 1, 'player')
  const cov = vector(cov6, 36, 'cov6')
  check(cov.every((v, i) => Math.abs(v - cov[(i % 6) * 6 + Math.floor(i / 6)]) <= 1e-10), 'cov6')
  factor(Array.from({length: 6}, (_, i) => cov.slice(i * 6, i * 6 + 6)))
  return {theta, u: vector(u, 4, 'u'), beta, cov6: cov, n, nodes}
}

function checkPeak(star, month) {
  check(Number.isFinite(star) && star >= 0, 'peakStarPub')
  check(typeof month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(month), 'peakMonth')
}

export function exportAnonymousProfile(profile) {
  const {level, u, beta, cov6, count, nodeCount, paramsVersion} = profile
  check(validVersion(paramsVersion), 'paramsVersion')
  const player = checkedPlayer({theta: level, u, beta, cov6, n: count, nodes: nodeCount})
  const file = {schema: 'osu-star-v5-profile', version: 1, paramsVersion, player}
  // Local profiles saved before the peak summary already contain the nodes.
  const peak = profile.peakLevelPub === undefined ? historicalPeak(profile.history) : profile
  if (peak && nodeCount) {
    const month = peak.peakMonth ?? peak.peakDate?.slice(0, 7)
    checkPeak(peak.peakLevelPub, month)
    file.peakStarPub = peak.peakLevelPub
    file.peakMonth = month
  }
  return file
}

export function importAnonymousProfile(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json
  check(data?.schema === 'osu-star-v5-profile' && data.version === 1, 'profile.json')
  const {paramsVersion} = data
  check(validVersion(paramsVersion), 'paramsVersion')
  const {theta, u, beta, cov6, n, nodes} = checkedPlayer(data.player)
  const profile = {paramsVersion, count: n, nodeCount: nodes, level: theta, u, beta, cov6}
  if (Object.hasOwn(data, 'peakStarPub') || Object.hasOwn(data, 'peakMonth')) {
    checkPeak(data.peakStarPub, data.peakMonth)
    profile.peakLevelPub = data.peakStarPub
    profile.peakMonth = data.peakMonth
  }
  return profile
}

// tosu API. Store only anonymized parameter snapshots in profile.json.
// Local result rows keep ScoreV1 accuracy in percent, including 0–1%.
export {normalizeParams as validateParams, checkedPlayer as validatePlayer}

export function fromProfile(profile) {
  return exportAnonymousProfile(profile).player
}

export function toProfile(player, params = DEFAULT_PARAMS) {
  const {theta, u, beta, cov6, n, nodes} = checkedPlayer(player)
  return {paramsVersion: params.version, count: n, nodeCount: nodes, level: theta, u, beta, cov6}
}

export function solvePlayer(params, history) {
  const plays = history.map(row => {
    check(Number.isFinite(row.acc) && row.acc >= 0 && row.acc <= 100, 'acc')
    return {...row, acc: row.acc / 100}
  })
  return fromProfile(fitProfile(plays, params))
}

// Unlike the UI, the mathematical parity test includes the zero-play prior.
export function predict(params, player, rating, method = 'P1_prior') {
  check(method === 'P1_prior' || method === 'P2_prior_gh', 'method')
  const p = normalizeParams(params)
  const {h, s, v} = chart(rating, p)
  const z = v.reduce((value, x, i) => value + x * player.u[i], player.theta - h)
  return posteriorAcc(z, s * Math.exp(player.beta), v, player.cov6, p, method)
}

// Card values use percent for ACC and percentage points for both deltas.
export function explain(params, player, rating, method = 'P1_prior') {
  const profile = toProfile(player, normalizeParams(params))
  const {acc, gap96, impacts, confidence, selectionBias, warnings} = predictAccuracy(profile, rating, {params, method})
  if (acc == null) return {acc: null, gap: null, axis: null, delta: null, confidence, selectionBias, warnings}
  const axis = impacts.reduce((best, item, i) => Math.abs(item.acc) > Math.abs(impacts[best].acc) ? i : best, 0)
  return {acc: 100 * acc, gap: 100 * gap96, axis, delta: 100 * impacts[axis].acc, confidence, selectionBias, warnings}
}
