// future-plugin-r1 / v5. The solver and anonymous profile schema match
// docs/js/v5/personal-predictor.js. This offline copy loads parameters locally.
export const SOLVER_VERSION = 'ou730-n30-13-l2'
const L0_SOLVER_VERSION = 'ou730-n30-13'
const OU_MIN_PLAYS = 30
const L2_MIN_HISTORY = 3
const L2_MAX_STAR = 6
const L2_MAX_Y = 0.98
const L2_MIN_MU = 0.99
const L2_EPS = 0.005
// Cached callers share one profile key with older tabs. Accept both OU
// versions there so a save notification cannot start a refit loop.
export const needsSolverUpgrade = (profile, {isolated = false} = {}) => isolated
  ? profile?.count >= L2_MIN_HISTORY && profile.solverVersion !== SOLVER_VERSION
  : profile?.count >= OU_MIN_PLAYS && profile.solverVersion !== L0_SOLVER_VERSION && profile.solverVersion !== SOLVER_VERSION

export const AXES = Object.freeze(['长条', '常规多押叠', '四连振指', '技巧'])
export const JACK_DESCRIPTION = '四连振指：单轨连续 4 个以上的极速纵连（相邻间隔 ≤ 95 ms，约等于 158 BPM 以上的 1/4 纵连，即单指每秒 ≥ 10.5 下；常见于高速四连锚和振指段）。'

// The sign of the product alone cannot tell a strength from an avoided weakness.
function impactKind(u, v) {
  if (u > 0 && v > 0) return 'strength_hit'
  if (u < 0 && v < 0) return 'weakness_avoid'
  if (u > 0 && v < 0) return 'strength_absent'
  if (u < 0 && v > 0) return 'weakness_hit'
  return 'neutral'
}

const reasons = {strength_hit:'强项', weakness_avoid:'避短板', strength_absent:'没吃到强项', weakness_hit:'踩短板'}
export const impactReason = kind => reasons[kind] ?? ''
export function impactLabel({label, kind}) {
  const reason = impactReason(kind)
  if (!reason) return label
  const prefix = kind === 'weakness_avoid' || kind === 'strength_absent' ? '少' : ''
  return prefix + label + '（' + reason + '）'
}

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

// This view is for inference only. Identity signals that the peak option is
// unavailable, including when a calibration already puts us above the peak.
export function profileAtPeak(profile, params = DEFAULT_PARAMS) {
  if (!profile?.count) return profile
  const p = normalizeParams(params)
  const index = profile.peakIndex ?? historicalPeak(profile.history, p)?.peakIndex
  const observed = profile.history?.[index]?.level
  const peak = Number.isFinite(observed) ? publicLevel(observed, p) : profile.peakLevelPub
  if (!Number.isFinite(peak) || peak < publicLevel(profile.level, p) + 0.005) return profile
  const level = Number.isFinite(observed) ? observed
    : p.star_field === 'star_pub' ? peak : (peak - p.pub_scale_b) / p.pub_scale_a
  return {...profile, level}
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
  const rows = new Array(plays.length)
  let ordered = true
  for (let i = 0; i < plays.length; i++) {
    const play = plays[i]
    const {acc, day, chartId, md5, rate = 1} = play
    const at = play.timestamp ?? play.at ?? (play.ts ?? 0) * 1000
    const time = day == null ? at / 86400000 : day
    check(Number.isFinite(acc) && acc >= 0 && acc <= 100 && Number.isFinite(time), 'acc, day')
    const key = md5 ?? chartId
    const rating = play.rating ?? play.out11 ?? play
    let h,s,v
    if (Array.isArray(rating) || ArrayBuffer.isView(rating)) {
      check(rating.length === 11, 'out11')
      for (let j = 0; j < 11; j++) check(Number.isFinite(rating[j]), 'out11')
      h = rating[params.star_field === 'star_pub' ? 0 : 1]
      s = rating[9]
      check(s > 0, 's')
      v = [rating[5],rating[6],rating[7],rating[8]]
    } else {
      const parsed = chart(rating,params)
      h = parsed.h
      s = parsed.s
      v = parsed.v
    }
    if (i && time < rows[i - 1].time) ordered = false
    rows[i] = {
      h,s,v,node:0,fam:0,
      time, key: key == null ? null : `${key}@${rate}`,
      prior: play.prior_cnt, y: Math.fround(acc > 1 ? acc / 100 : acc)
    }
  }
  if (!ordered) rows.sort((a, b) => a.time - b.time)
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

// L2-OneSidedQBin uses the same positive multiplier for the score and
// Fisher information, including the covariance pass at the fitted point.
function l2Weight(h, y, mu, p) {
  if (mu <= L2_MIN_MU || y >= L2_MAX_Y || publicLevel(h, p) >= L2_MAX_STAR) return 1
  const ce = -y * Math.log(Math.max(EPS, mu)) - (1 - y) * Math.log(Math.max(EPS, 1 - mu))
  const base = -y * Math.log(L2_MIN_MU) - (1 - y) * Math.log(1 - L2_MIN_MU)
  const t = (ce - base) / L2_EPS
  return 1 / (1 + t * t)
}

function iterate({rows, days}, p, theta, personal, k, step, useL2) {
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
    const l2w = useL2 && k > 0 ? l2Weight(h, y, mu, p) : 1
    const gradient = sc * ((y - mu) * ratio * l2w)
    const weight = derivative * ratio * l2w * sc * sc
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

// OU730_n30_13. The static path above is also used for all histories below
// 30 scores and all histories in a single calendar bin. Neither the profile
// schema nor the link function changes. Only occupied bins carry a state.
function packOU(rows, days, p) {
  const n = days.length, packed = zeros(rows.length * 10)
  const lo = new Int32Array(n).fill(0x7fffffff), hi = new Int32Array(n)
  const sums = [], counts = []
  let prev, a = -4
  for (let r = 0; r < rows.length; r++) {
    const {node, time, h, s, y, fam, v} = rows[r]
    const day = Math.floor(time), bin = Math.floor(day / 90)
    if (bin !== prev) {
      a += 4
      sums.push(0)
      counts.push(0)
      prev = bin
    }
    sums[sums.length - 1] += day
    counts[counts.length - 1]++
    const pos = 10 * r
    packed[pos] = node
    packed[pos + 1] = a
    packed[pos + 2] = h
    packed[pos + 3] = s
    packed[pos + 4] = y
    packed[pos + 5] = fam
    for (let i = 0; i < 4; i++) packed[pos + 6 + i] = v[i]
    // A 14-day node may touch more than one 90-day bucket.
    lo[node] = Math.min(lo[node], a)
    hi[node] = Math.max(hi[node], a + 4)
  }
  return allocateOU(packed,days,lo,hi,sums,counts,p)
}

// Chronological W4 profiles already include their familiarity counts.
// Validate and pack them in one traversal. Other inputs use history().
function orderedProfile(plays, p) {
  if (plays.length < OU_MIN_PLAYS) return null
  const packed = zeros(plays.length*10)
  const days = [], sizes = [], sums = [], counts = [], lo = [], hi = []
  let previous = -Infinity, fine, coarse, fam = 0
  const h = p.star_field === 'star_pub' ? 0 : 1
  for (let i = 0; i < plays.length; i++) {
    const play = plays[i], v = play.out11, ts = play.ts, prior = play.prior_cnt
    if (play.rating != null || play.day != null || play.at != null || play.timestamp != null ||
        !Array.isArray(v) || !Number.isSafeInteger(ts) || ts < previous || prior == null) return null
    previous = ts
    check(v.length === 11 && v[9] > 0, 'out11')
    for (let j = 0; j < 11; j++) check(Number.isFinite(v[j]), 'out11')
    check(Number.isSafeInteger(prior) && prior >= 0,'prior_cnt')
    const y = play.acc, day = Math.floor(ts/86400)
    check(Number.isFinite(y) && y >= 0 && y <= 100, 'acc')
    if (Math.floor(day/90) !== coarse) {
      coarse = Math.floor(day/90)
      sums.push(0)
      counts.push(0)
    }
    const m = sums.length-1, a = m*4
    if (Math.floor(day/14) !== fine) {
      fine = Math.floor(day/14)
      days.push(0)
      sizes.push(0)
      lo.push(a)
      hi.push(a+4)
    }
    const j = days.length-1
    days[j] += day
    sizes[j]++
    sums[m] += day
    counts[m]++
    hi[j] = a+4
    const pos = i*10
    packed[pos] = j
    packed[pos+1] = a
    packed[pos+2] = v[h]
    packed[pos+3] = v[9]
    packed[pos+4] = Math.fround(y > 1 ? y/100 : y)
    packed[pos+5] = Math.log1p(prior)
    fam += packed[pos+5]
    for (let u = 0; u < 4; u++) packed[pos+6+u] = v[5+u]
  }
  if (sums.length < 2) return null
  fam /= plays.length
  for (let i = 5; i < packed.length; i += 10) packed[i] = Math.fround(packed[i]-fam)
  for (let j = 0; j < days.length; j++) days[j] /= sizes[j]
  return {days, work:allocateOU(packed,days,new Int32Array(lo),new Int32Array(hi),sums,counts,p)}
}

function allocateOU(packed,days,lo,hi,sums,counts,p) {
  const n = days.length, edge = zeros(n)
  const rho = zeros(sums.length)
  for (let m = 1; m < sums.length; m++) {
    const gap = sums[m] / counts[m] - sums[m - 1] / counts[m - 1]
    rho[m] = 2 ** (-Math.max(1, gap) / 730)
  }
  for (let j = 1; j < n; j++) edge[j - 1] = p.rw_scale / Math.max(1, days[j] - days[j - 1])
  const k = 4 * sums.length + 1
  // Typed scratch buffers are local to a fit, reused on every Fisher step.
  return {
    packed, lo, hi, rho, edge, k, d: zeros(n), g: zeros(n), t: zeros(n * k), scratch: zeros(packed.length),
    raw: zeros(n * k), B: zeros(k * k), b: zeros(k), row: zeros(k)
  }
}

// In-place elimination on a symmetric lower triangle. The trailing matrix
// is the exact Schur complement of the first 'count' unknowns.
function condense(A, size, count, rhs) {
  for (let i = 0; i < size; i++) {
    const off = i * size
    for (let j = 0; j < Math.min(i, count); j++) {
      const w = A[off + j] / A[j * size + j]
      if (rhs) rhs[i] -= w * rhs[j]
      for (let q = j + 1; q <= i; q++) A[off + q] -= w * A[q * size + j]
    }
    check(A[off + i] > 0 && Number.isFinite(A[off + i]), 'OU precision')
  }
}

// The latest theta was kept during the tridiagonal sweep. Insert it just
// before the last u and beta. Eliminate every earlier u before inversion.
function lastCovariance({k, d, t, B}, phi) {
  const old = k - 5, size = k + 1, A = zeros(size * size)
  A[old * size + old] = d[d.length - 1]
  for (let i = 0; i < k; i++) {
    const r = i < old ? i : i + 1
    for (let q = 0; q <= i; q++) A[r * size + (q < old ? q : q + 1)] = B[i * k + q]
    A[Math.max(old, r) * size + Math.min(old, r)] = t[t.length - k + i]
  }
  condense(A, size, old, null)
  const last = matrix(6, 6)
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j <= i; j++) last[i][j] = A[(old + i) * size + old + j]
  }
  const solve = factor(last), cov = Array(36)
  for (let i = 0; i < 6; i++) {
    const unit = zeros(6)
    unit[i] = phi
    const col = solve(unit)
    for (let j = i; j < 6; j++) cov[i * 6 + j] = cov[j * 6 + i] = col[j]
  }
  return cov
}

// A uniform lookup only seeds an interval index. Always correct it to the
// actual knots before evaluating the original cubic and its derivative.
function prepareCurve(m) {
  const x = new Float64Array(m.x), end = x.length-1
  const bins = new Int32Array(1025), scale = 1024 / (x[end]-x[0])
  for (let i=0,j=0; i<bins.length; i++) {
    const z = x[0]+i/scale
    while (j<end-1 && x[j+1]<=z) j++
    bins[i] = j
  }
  const coef = zeros(4*end)
  for (let i=0; i<end; i++) {
    for (let k=0; k<4; k++) coef[4*i+k] = m.coef[k][i]
  }
  return {x,end,bins,scale,coef,y0:m.y[0],y1:m.y[end],left:m.tail[0],right:m.tail[1]}
}

// Keep the observation pass independent of the state-space factorization.
// There are four style coordinates and one beta at any given observation.
function accumulate(work, theta, u, p, curve, joint, useL2) {
  const {packed, k, d, g, scratch} = work
  const {gamma} = p
  const {x,end,bins,scale,coef,y0,y1,left,right} = curve
  const beta = k - 1, eb = Math.exp(u[beta])
  for (let pos = 0; pos < packed.length; pos += 10) {
    const j = packed[pos] | 0, a = packed[pos+1] | 0
    const v0 = packed[pos+6], v1 = packed[pos+7], v2 = packed[pos+8], v3 = packed[pos+9]
    const z = theta[j]-packed[pos+2]+v0*u[a]+v1*u[a+1]+v2*u[a+2]+v3*u[a+3]
    const sc = packed[pos+3]*eb
    const eta = sc*z+gamma*packed[pos+5]
    let mu, deriv
    if (eta < x[0]) {
      mu = y0*Math.exp(left*(eta-x[0]))
      deriv = left*mu
    } else if (eta > x[end]) {
      const q = (1-y1)*Math.exp(right*(x[end]-eta))
      mu = 1-q
      deriv = right*q
    } else {
      let seg = bins[((eta-x[0])*scale)|0]
      while (seg && eta<x[seg]) seg--
      while (seg<end-1 && eta>=x[seg+1]) seg++
      const t = eta-x[seg], i = seg*4
      const a0 = coef[i], a1 = coef[i+1], a2 = coef[i+2]
      mu = ((a0*t+a1)*t+a2)*t+coef[i+3]
      deriv = (3*a0*t+2*a1)*t+a2
    }
    const h = deriv / Math.max(EPS, mu * (1 - mu))
    const y = packed[pos+4]
    const l2w = useL2 && joint ? l2Weight(packed[pos+2], y, mu, p) : 1
    const grad = sc * ((y - mu) * h * l2w), w = deriv * h * l2w * sc * sc
    d[j] += w
    g[j] += grad
    scratch[pos] = z
    scratch[pos+1] = grad
    scratch[pos+2] = w
  }
  if (joint) addJoint(work)
}

function addJoint({packed, k, scratch, b, t, B}) {
  const beta = k-1, bottom = beta*k
  for (let pos = 0; pos < packed.length; pos += 10) {
    const j = packed[pos] | 0, a = packed[pos+1] | 0
    const v0 = packed[pos+6], v1 = packed[pos+7], v2 = packed[pos+8], v3 = packed[pos+9]
    const z = scratch[pos], grad = scratch[pos+1], w = scratch[pos+2]
    const w0 = v0*w, w1 = v1*w, w2 = v2*w, w3 = v3*w, wz = z*w
    const off = j*k+a
    b[a] += v0*grad
    b[a+1] += v1*grad
    b[a+2] += v2*grad
    b[a+3] += v3*grad
    b[beta] += z*grad
    t[off] += w0
    t[off+1] += w1
    t[off+2] += w2
    t[off+3] += w3
    t[j*k+beta] += wz
    let r = a*k+a
    B[r] += v0*w0
    r += k
    B[r] += v0*w1
    B[r+1] += v1*w1
    r += k
    B[r] += v0*w2
    B[r+1] += v1*w2
    B[r+2] += v2*w2
    r += k
    B[r] += v0*w3
    B[r+1] += v1*w3
    B[r+2] += v2*w3
    B[r+3] += v3*w3
    B[bottom+a] += v0*wz
    B[bottom+a+1] += v1*wz
    B[bottom+a+2] += v2*wz
    B[bottom+a+3] += v3*wz
    B[bottom+beta] += z*wz
  }
}

function removeTheta({k, d, t, raw, row, edge, lo, hi, B},end) {
  const beta = k-1
  // C^T A^-1 C. Each original cross-block row has only one or two
  // adjacent groups of four loadings, plus the common slope.
  row.fill(0)
  for (let j = end - 1; j >= 0; j--) {
    const inv = 1 / d[j], off = j * k
    for (let q = 0; q < k; q++) row[q] = (t[off + q] + edge[j] * row[q]) * inv
    for (let i = lo[j]; i < hi[j]; i++) {
      const w = raw[off + i]
      for (let q = 0; q <= i; q++) B[i * k + q] -= w * row[q]
    }
    for (let q = 0; q < k; q++) B[beta * k + q] -= raw[off + beta] * row[q]
  }
}

function forward({k,d,g,edge,t,b},end,joint) {
  const n = d.length
  for (let j = 0; j < end; j++) {
    check(d[j] > 0 && Number.isFinite(d[j]), 'OU theta')
    const inv = 1 / d[j], off = j * k
    if (j + 1 < n) {
      const w = edge[j] * inv
      d[j + 1] -= w * edge[j]
      g[j + 1] += w * g[j]
      if (joint) for (let i = 0; i < k; i++) t[off + k + i] += w * t[off + i]
    }
    if (joint) for (let i = 0; i < k; i++) b[i] -= t[off + i] * inv * g[j]
  }
}

function backward({k,d,g,edge,t,b},theta,joint) {
  const n = d.length
  for (let j = n - 1; j >= 0; j--) {
    if (j + 1 < n) g[j] += edge[j] * g[j + 1]
    if (joint) for (let i = 0; i < k; i++) g[j] -= t[j * k + i] * b[i]
    g[j] /= d[j]
    theta[j] += (joint ? 0.55 : 0.70) * clamp(g[j], 2)
  }
}

function fitOU(data, p, theta, personal, useL2) {
  const work = data.work ?? packOU(data.rows, data.days, p)
  const {rho, edge, k, d, g, t, raw, B, b} = work
  const n = theta.length, beta = k - 1, u = zeros(k)
  const curve = prepareCurve(p.m1)
  // Four level-only steps, thirteen joint updates, then covariance at the fitted point.
  for (let it = -4; it <= 13; it++) {
    const joint = it >= 0, final = it === 13
    d.fill(0)
    g.fill(0)
    d[0] = p.d0
    g[0] = -p.d0 * (theta[0] - p.prior_mean)
    for (let j = 1; j < n; j++) {
      const w = edge[j - 1], drift = w * (theta[j] - theta[j - 1])
      d[j] += w
      d[j - 1] += w
      g[j] -= drift
      g[j - 1] += drift
    }
    if (joint) {
      t.fill(0)
      B.fill(0)
      b.fill(0)
    }
    accumulate(work,theta,u,p,curve,joint,useL2)
    if (joint) raw.set(t)
    const end = final ? n - 1 : n
    forward(work,end,joint)
    if (joint) {
      removeTheta(work,end)
      for (let m = 0; m < 5; m++) {
        const i = m < 4 ? m : beta, w = p.phi * p.lam[m]
        B[i * k + i] += w
        b[i] -= w * u[i]
      }
      for (let m = 1; m < rho.length; m++) {
        const a = rho[m]
        for (let l = 0; l < 4; l++) {
          const i = m * 4 + l, w = p.phi * p.lam[l] / (1 - a * a)
          B[i * k + i] += w
          B[i * k + i - 4] -= w * a
          B[(i - 4) * k + i - 4] += w * a * a
          const grad = w * (u[i] - a * u[i - 4])
          b[i] -= grad
          b[i - 4] += a * grad
        }
      }
      if (final) {
        for (let i = 0; i < 5; i++) personal[i] = u[k - 5 + i]
        return lastCovariance(work, p.phi)
      }
      condense(B, k, k, b)
      for (let i = beta; i >= 0; i--) {
        for (let j = i + 1; j < k; j++) b[i] -= B[j * k + i] * b[j]
        b[i] /= B[i * k + i]
      }
    }
    backward(work,theta,joint)
    if (joint) {
      for (let i = 0; i < beta; i++) u[i] += 0.55 * clamp(b[i], 0.4)
      u[beta] = clamp(u[beta] + 0.55 * clamp(b[beta], 0.3), 1)
    }
  }
}

/** plays: {acc, day? (UTC days) or timestamp? (ms), chartId?, rate?,
 *          rating: {star_hm, s, v}}. Flat rows also accepted.
 * Acc is a fraction, or a percentage when > 1. cov6 is row-major.
 * {history:true} includes the fitted node levels for local trend plots only.
 */
export function fitProfile(plays, params = DEFAULT_PARAMS, {history: includeHistory = false, loss = 'L2'} = {}) {
  check(loss === 'L0' || loss === 'L2', 'loss')
  const useL2 = loss === 'L2' && plays.length >= L2_MIN_HISTORY
  const p = normalizeParams(params)
  const data = orderedProfile(plays, p) ?? history(plays, p)
  const n = data.days.length
  const theta = zeros(n).fill(p.prior_mean), personal = [0, 0, 0, 0, 0]
  let cov6
  const bucket = row => Math.floor(Math.floor(row.time) / 90)
  if (data.work || (data.rows.length >= OU_MIN_PLAYS && bucket(data.rows[0]) !== bucket(data.rows[data.rows.length - 1]))) {
    cov6 = fitOU(data, p, theta, personal, useL2)
  } else if (n) {
    for (let i = 0; i < 4; i++) iterate(data, p, theta, personal, 0, 0.70, useL2)
    // Round 14 evaluates the Hessian at the final point with a zero step.
    for (let i = 0; i < 14; i++) cov6 = iterate(data, p, theta, personal, 5, i === 13 ? 0 : 0.55, useL2)
  } else {
    cov6 = Array(36).fill(0)
    cov6[0] = p.phi / p.d0
    p.lam.forEach((lambda, i) => { cov6[7 * (i + 1)] = 1 / lambda })
  }
  const profile = {
    solverVersion: loss === 'L0' ? L0_SOLVER_VERSION : SOLVER_VERSION,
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

// P1_prior for a batch of already validated, complete catalog readings.
// Skip the four leave-one-axis-out explanations until a row is on screen.
export function createPriorScorer(profile, params = DEFAULT_PARAMS) {
  const p = normalizeParams(params)
  const {level, beta, paramsVersion} = profile
  check(paramsVersion === p.version && Number.isFinite(level) &&
    Number.isFinite(beta) && Math.abs(beta) <= 1, 'player')
  const u = vector(profile.u, 4, 'u'), slope = Math.exp(beta)
  const pub = p.star_field === 'star_pub'
  return (rating, neutral = false) => {
    let z = level - (pub ? rating.star_pub : rating.star_hm)
    if (!neutral) for (let i = 0; i < 4; i++) z += rating.v[i] * u[i]
    return evaluateM1(rating.s * slope * z, p)
  }
}

/** Low-level W4 causal replay contract. Like the Python reference, this
 * exposes the population prior on an empty history for numerical audits.
 * Use predictAccuracy for the user-facing no-history and confidence rules.
 */
export function createPlugin(params = DEFAULT_PARAMS, {loss = 'L2'} = {}) {
  check(loss === 'L0' || loss === 'L2', 'loss')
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
      const {level, u, beta, cov6, nodeCount} = fitProfile(rows, p, {loss})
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
    acc: null, gap96: null, gapStars: null, impacts: [], netImpact: null, confidence: 'none', selectionBias: false,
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
    label: AXES[i], stars: delta * toStar, acc: acc - estimate(delta),
    u: profile.u[i], v: v[i], kind: impactKind(profile.u[i], v[i])
  }))
  const totalShift = shift.reduce((sum, delta) => sum + delta, 0)
  const netImpact = {stars: totalShift * toStar, acc: acc - estimate(totalShift)}
  const confidence = profile.count < 3 ? 'low' : 'normal'
  const selectionBias = acc < 0.88
  const warnings = []
  if (confidence === 'low') warnings.push(`目前只有 ${profile.count} 局成绩，估得还不稳，多录几张不同键型的谱会准很多。`)
  if (selectionBias) warnings.push('预计低于 88% 时参考性会变差（实际可能掉得更狠）。')
  return {acc, gap96: acc - 0.96, gapStars: z * toStar, impacts, netImpact, confidence, selectionBias, warnings}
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

export function solvePlayer(params, history, {loss = 'L2'} = {}) {
  const plays = history.map(row => {
    check(Number.isFinite(row.acc) && row.acc >= 0 && row.acc <= 100, 'acc')
    return {...row, acc: row.acc / 100}
  })
  return fromProfile(fitProfile(plays, params, {loss}))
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
  if (acc == null) return {acc: null, gap: null, axis: null, delta: null, kind: 'neutral', confidence, selectionBias, warnings}
  const axis = impacts.reduce((best, item, i) => Math.abs(item.acc) > Math.abs(impacts[best].acc) ? i : best, 0)
  return {acc: 100 * acc, gap: 100 * gap96, axis, delta: 100 * impacts[axis].acc,
    kind: impacts[axis].kind, confidence, selectionBias, warnings}
}
