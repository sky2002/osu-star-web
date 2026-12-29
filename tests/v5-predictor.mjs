import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AXES, DEFAULT_PARAMS, normalizeParams, fitProfile, predictAccuracy, evaluateM1, createPlugin,
  publicLevel, exportAnonymousProfile, importAnonymousProfile
} from '../docs/js/v5/personal-predictor.js'

// Only public H, s and V from rows 0..4 of future-plugin-r1/plugin_static_model.npz.
// Expected values come from solver_nb.py solve_single_player_nb(...,14,.55),
// predict_eta_and_var(alpha_cov=.16), eval_m1_gh5, with synthetic ScoreV1 plays.
const charts = [
  [4.4253564656710624, 1.4204501510799032, [2.0647229894401056, -0.7857778477583999, -0.008870474576504755, -0.9719232398599622]],
  [5.163927456013486, 1.0228062944256986, [2.1162282571771835, -0.7816012938232105, -0.40170284381933735, -1.8401024621948685]],
  [3.7739915455090998, 1.3040535456100837, [-1.888451341000466, 0.17068035242824045, 0.209650466140745, 1.6069123284306603]],
  [5.176180733927339, 1.0231428383040684, [-2.132210525087004, -0.3588085831084843, -0.41374959165565733, 1.2138390483851358]],
  [2.3963260211062427, 1.2592874123598896, [0.4493608744167983, -0.49227774869723634, -0.24806608783122405, -0.61423432577759]]
].map(([star_hm, s, v]) => ({star_hm, s, v}))

const play = (id, acc, day = 0) => ({chartId: String(id), rating: charts[id], acc, day})
const sample = [play(0, .93), play(1, .90, 13), play(0, .975, 14), play(2, .95, 15), play(4, .989, 42), play(0, .96, 56)]
const gh = {method: 'P2_prior_gh'}
function anonymousFields({solverVersion, ...rest}) {
  assert.equal(solverVersion, 'ou730-n30-13-l2')
  return rest
}

function near(value, expected) {
  assert.ok(Math.abs(value - expected) < 1e-12, `${value} vs ${expected}`)
}

test('future-plugin-r1 one play gold, including original pre-rounding ACC', () => {
  const p = fitProfile([play(0, .96)])
  near(p.level, 4.4129615786920775)
  near(p.beta, -1.548817503561214e-5)
  near(p.cov6[0], 0.6114695542530738)
  near(p.cov6[1], -0.011440754153869826)
  const point = predictAccuracy(p, charts[1])
  const marginal = predictAccuracy(p, charts[1], gh)
  near(point.acc, 0.9138731172188095)
  near(marginal.acc, 0.9114681323372286)
  assert.equal((point.acc * 100).toFixed(8), '91.38731172')
  assert.equal((marginal.acc * 100).toFixed(8), '91.14681323')
  assert.deepEqual(p, fitProfile([play(0, 96)]))
})

test('UTC 14-day nodes, centered repeat counts, joint posterior and covariance match Python', () => {
  const p = fitProfile([...sample].reverse())
  assert.equal(p.nodeCount, 4)
  assert.equal(p.count, 6)
  near(p.level, 4.163259228658779)
  near(p.beta, -0.051218654298408973)
  const u = [0.014696268165402353, -0.000739411783182925, -0.0020066725106764405, -0.0017039550203992203]
  p.u.forEach((x, i) => near(x, u[i]))
  near(p.cov6[0], 0.23482792662254953)
  near(p.cov6[5], 0.011297790602612547)
  near(p.cov6[28], 0.0009821731702940998)
  near(p.cov6[35], 0.05866185126436184)
  p.cov6.forEach((v, i) => near(v, p.cov6[(i % 6) * 6 + Math.floor(i / 6)]))
  near(predictAccuracy(p, charts[3]).acc, 0.8922001061143571)
  near(predictAccuracy(p, charts[3], gh).acc, 0.8911158913000029)
  assert.deepEqual(p, fitProfile(sample.map(({day, ...row}) => ({...row, timestamp: day * 86400000}))))
})

test('optional local trend uses the fitted time nodes and stays out of profile.json', () => {
  const p = fitProfile(sample, DEFAULT_PARAMS, {history: true})
  assert.deepEqual(p.history.map(row => row.day), [6.5, 14.5, 42, 56])
  const levels = [4.1488048084066245, 4.1559560732028125, 4.153429509959419, 4.163259228658779]
  p.history.forEach((row, i) => near(row.level, levels[i]))
  assert.equal(p.history.at(-1).level, p.level)
  const file = exportAnonymousProfile(p)
  const json = JSON.stringify(file)
  assert.doesNotMatch(json, /"history"|"day"|peakIndex|peakDate|\d{4}-\d{2}-\d{2}/)
  const peakLevelPub = publicLevel(p.level)
  assert.equal(p.peakDate, '1970-02-26')
  assert.equal(p.peakIndex, 3)
  const restored = importAnonymousProfile(json)
  assert.deepEqual(restored, {...anonymousFields(fitProfile(sample)), peakLevelPub, peakMonth:'1970-02'})
  assert.deepEqual(exportAnonymousProfile(restored), file)
  assert.deepEqual(exportAnonymousProfile({...fitProfile(sample), history:p.history}), file)
  for (const patch of [{peakStarPub:null}, {peakStarPub:-1}, {peakMonth:'2026-13'}, {peakMonth:'2026-03-13'}]) {
    assert.throws(() => importAnonymousProfile({...file, ...patch}), /peak/)
  }
})

test('P1 gap to 96%, zero plays, low confidence at 1–2, selection bias only below 88%', () => {
  for (const p of [null, fitProfile([])]) {
    const result = predictAccuracy(p, charts[0])
    assert.equal(result.acc, null)
    assert.equal(result.gap96, null)
    assert.equal(result.confidence, 'none')
    assert.ok(result.warnings.length)
    assert.deepEqual(result.impacts, [])
  }
  for (const count of [1, 2, 3]) {
    const p = fitProfile(sample.slice(0, count))
    const result = predictAccuracy(p, {star_hm: p.level})
    assert.equal(result.confidence, count <= 2 ? 'low' : 'normal')
    near(result.acc, .96)
    near(result.gap96, 0)
    near(result.gapStars, 0)
    assert.equal(result.selectionBias, false)
    const hard = predictAccuracy(p, {star_hm: p.level + 3})
    assert.equal(hard.selectionBias, true)
    assert.ok(hard.warnings.some(s => s.includes('88%') && s.includes('参考性')))
    assert.ok(hard.gap96 < 0 && hard.gapStars < 0)
  }
})

test('W4 base64 M1_v5, lam_v5, Unix seconds, prior_cnt and out11 consume only slots 1,5..9', () => {
  const {m1, lam, d0, gamma, rw_scale, prior_mean, gh_z, gh_w, p2_alpha_cov, phi} = DEFAULT_PARAMS
  const encode = values => {
    const bytes = Buffer.alloc(8 * values.length)
    values.forEach((x, i) => bytes.writeDoubleLE(x, i * 8))
    return bytes.toString('base64')
  }
  const params = normalizeParams({
    version: 'future-plugin-v5-r1/s17-120k-G1_4ax-fp32/1', axes: AXES, phi, gamma_prior: gamma,
    rw_scale, prior_mean, gh_z, gh_w, p2_alpha_cov, lam_v5: lam, d0_prior: d0,
    M1_v5: {x: encode(m1.x), y: encode(m1.y), coef: encode(m1.coef.flat()), tail: m1.tail}
  })
  const pack = ({star_hm, v, s}) => Float64Array.of(1, star_hm, 9, -7, 12, ...v, s, .125)
  const rows = sample.map(({rating, day, acc}, i) => ({
    ts: day * 86400, out11: pack(rating), acc, prior_cnt: [0, 0, 1, 0, 0, 2][i]
  }))
  const p = fitProfile(rows, params)
  assert.deepEqual(p, {...fitProfile(sample), paramsVersion: params.version})
  assert.deepEqual(importAnonymousProfile(exportAnonymousProfile(p)), anonymousFields(p))
  const out = pack(charts[1])
  const expected = predictAccuracy(p, charts[1], {...gh, params})
  for (const i of [0, 2, 3, 4, 10]) out[i] += 200
  assert.deepEqual(predictAccuracy(p, out, {...gh, params}), expected)
})

test('causal W4 replay rejects same-second scores and returns the Python Jacobian uncertainty', () => {
  const model = createPlugin()
  const pack = ({star_hm, v, s}) => [9, star_hm, -2, 1, 6, ...v, s, .125]
  const first = {ts: 15000, acc: .96, prior_cnt: 0, out11: pack(charts[0])}
  const target = pack(charts[1])
  const solved = model.solve([first])
  near(solved.state.theta_last, 4.4129615786920775)
  const actual = solved.predict(target, 15001)
  near(actual.eta, -0.7675307855802326)
  near(actual.sigma_eta, 0.323440923199217)
  near(actual.P1_prior, 0.9138731172188095)
  near(actual.P2_prior_gh, 0.9114681323372286)
  assert.throws(() => solved.predict(target, first.ts), RangeError)
  assert.throws(() => model.solve([first, {...first, ts: first.ts - 1}]), RangeError)
  assert.throws(() => model.solve([{...first, acc: 96}]))
})

test('selection warning is strict at the 88% boundary and original flat r1 keys load', () => {
  const p = normalizeParams({
    version: 'unit', phi: .02, gamma_prior: .1, rw_scale: 9.6, p2_alpha_cov: .15,
    lam: [10, 20, 30, 40, 50], prior_mean_emp: 3, d0_prior_emp: .04,
    curve_x: [-1, 0, 1], curve_y: [.88, .96, .99],
    curve_coef: [[0, 0], [0, 0], [.08, .03], [.88, .96]], curve_tail: [.10, 3]
  })
  const profile = {...fitProfile([play(0, .96)], p), level: 4, u: [0, 0, 0, 0], beta: 0}
  const result = star_hm => predictAccuracy(profile, {star_hm}, {params: p})
  assert.equal(result(5).acc, .88)
  assert.equal(result(5).selectionBias, false)
  assert.equal(result(5.0001).selectionBias, true)
})

test('cubic knots and both exponential tails, shifted star-only manual input', () => {
  const {x, y, tail} = DEFAULT_PARAMS.m1
  for (const i of [0, 1, 216, x.length - 1]) near(evaluateM1(x[i]), y[i])
  near(evaluateM1(x[0] - 5), y[0] * Math.exp(-5 * tail[0]))
  near(evaluateM1(x.at(-1) + 2), 1 - (1 - y.at(-1)) * Math.exp(-2 * tail[1]))
  const p = fitProfile([{star_pub: 4.7, acc: .959}])
  near(predictAccuracy(p, {star_pub: publicLevel(p.level)}).acc, .96)
  assert.deepEqual(p.u, [0, 0, 0, 0])
})

test('axis effects hold the other three coefficients fixed, including P2', () => {
  const p = fitProfile(sample)
  const chart = charts[3]
  assert.deepEqual(AXES, ['长条', '常规多押叠', '四连振指', '技巧'])
  for (const options of [{}, gh]) {
    const full = predictAccuracy(p, chart, options)
    assert.deepEqual(full.impacts.map(i => i.label), AXES)
    full.impacts.forEach(({stars, acc}, i) => {
      const u = [...p.u]
      u[i] = 0
      const without = predictAccuracy({...p, u}, chart, options)
      near(stars, p.u[i] * chart.v[i] * DEFAULT_PARAMS.pub_scale_a)
      near(acc, full.acc - without.acc)
      assert.equal(Math.sign(stars), Math.sign(acc))
    })
  }
})

test('anonymous profile JSON has no score, map or account data and validates the posterior', () => {
  const p = fitProfile(sample)
  const file = exportAnonymousProfile({...p, player: 'secret-user', history: sample, chartId: 'secret-chart'})
  const text = JSON.stringify(file)
  assert.doesNotMatch(text, /secret-|history|day|chartId|rating|"acc"|solverVersion/)
  assert.deepEqual(importAnonymousProfile(text), anonymousFields(p))
  assert.deepEqual(importAnonymousProfile(file), anonymousFields(p))
  assert.throws(() => importAnonymousProfile({...file, version: 100}))
  file.player.cov6[0] = -1
  assert.throws(() => importAnonymousProfile(file), /cov6/)
  assert.ok(p.cov6[0] > 0)
})

test('invalid inputs and incompatible parameter versions fail explicitly', () => {
  for (const loss of ['L1', 'l2', '', null, 0, false]) {
    assert.throws(() => fitProfile([], DEFAULT_PARAMS, {loss}), TypeError)
    assert.throws(() => createPlugin(DEFAULT_PARAMS, {loss}), TypeError)
  }
  assert.throws(() => fitProfile([play(0, NaN)]))
  assert.throws(() => fitProfile([{star_hm: 4, s: 0, acc: .91}]))
  assert.throws(() => fitProfile([{star_hm: 4, v: [1, 2], acc: .91}]))
  assert.throws(() => fitProfile([{z_dan_pub: 4.5, acc: .95}]))
  assert.throws(() => normalizeParams({...DEFAULT_PARAMS, d0: 0}))
  assert.throws(() => normalizeParams({...DEFAULT_PARAMS, axes: [...AXES].reverse()}))
  assert.throws(() => normalizeParams({...DEFAULT_PARAMS, m1: {}}))
  const alt = {...DEFAULT_PARAMS, version: 'future-plugin-v5'}
  const p = fitProfile(sample, alt)
  assert.throws(() => predictAccuracy(p, charts[0]), /版本/)
  assert.ok(predictAccuracy(p, charts[0], {params: alt}).acc > 0)
})
