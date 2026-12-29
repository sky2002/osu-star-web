import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {gunzipSync} from 'node:zlib'
import * as site from '../docs/js/v5/personal-predictor.js'
import * as tosu from '../tosu/predictor.js'

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
const params = site.normalizeParams(json('../docs/js/v5/model/frozen_v5_plugin_params.json'))
const {target, cases} = json('./fixtures/reference-v5-l2.json')
const long = cases.find(c => c.n === 120).rows
const percent = rows => rows.map(r => ({...r, acc: r.acc * 100}))
const buckets = rows => new Set(rows.map(r => Math.floor(r.ts / 86400 / 90))).size

function assertSameFit(l2, l0) {
  assert.equal(l0.solverVersion, 'ou730-n30-13')
  assert.deepEqual(l2, {...l0, solverVersion: site.SOLVER_VERSION})
}

function checkPosterior({level, u, beta, cov6, history = []}) {
  assert.equal(u.length, 4)
  assert.equal(cov6.length, 36)
  assert.ok([level, ...u, beta, ...cov6, ...history.map(h => h.level)].every(Number.isFinite))
  // Independent Cholesky check on the returned covariance, including all off-diagonals.
  const L = new Float64Array(36)
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j <= i; j++) {
      let x = cov6[6*i+j]
      assert.ok(Math.abs(x - cov6[6*j+i]) < 1e-12)
      for (let k = 0; k < j; k++) x -= L[6*i+k] * L[6*j+k]
      if (i === j) assert.ok(x > 0 && Number.isFinite(x), 'Cholesky pivot ' + i)
      L[6*i+j] = i === j ? Math.sqrt(x) : x / L[6*j+j]
    }
  }
}

function snapshot(model, p, rows) {
  const profile = model.fitProfile(rows, p)
  assert.deepEqual(model.fitProfile(rows, p, {loss: 'L2'}), profile)
  checkPosterior(profile)
  const {level, u, beta, cov6, nodeCount} = profile
  const solved = model.createPlugin(p).solve(rows)
  assert.deepEqual(solved.state, {theta_last: level, u, beta, cov6, n_nodes: nodeCount})
  const {P1_prior: P1, P2_prior_gh: P2} = solved.predict(target, (rows.at(-1)?.ts ?? 0) + 1)
  if (rows.length) {
    assert.equal(model.predictAccuracy(profile, target, {params: p}).acc, P1)
    assert.equal(model.predictAccuracy(profile, target, {params: p, method: 'P2_prior_gh'}).acc, P2)
  }
  return {level, u, beta, cov6, P1, P2}
}

test('Python L2 reference — static and OU730 endpoint, all 36 covariances and both forecasts', t => {
  assert.deepEqual(cases.map(c => [c.n, c.buckets, c.downweighted]), [
    [0,0,0], [1,1,0], [2,1,0], [3,1,1], [20,1,2], [30,2,3], [120,12,11], [20,1,0], [30,2,0]
  ])
  const maxima = {static: 0, OU730: 0}
  for (const {name, rows, expected, n, buckets: m, downweighted} of cases) {
    assert.equal(rows.length, n)
    assert.equal(buckets(rows), m)
    for (const {out11} of rows) assert.equal(site.publicLevel(out11[1], params), out11[0])
    const web = snapshot(site, params, rows)
    const offline = snapshot(tosu, tosu.DEFAULT_PARAMS, rows)
    assert.deepEqual(web, offline)
    const path = m > 1 ? 'OU730' : 'static'
    for (const result of [web, offline]) {
      for (const key of ['level', 'u', 'beta', 'cov6', 'P1', 'P2']) {
        const actual = [result[key]].flat(), gold = [expected[key]].flat()
        assert.equal(actual.length, gold.length)
        actual.forEach((value, i) => {
          const error = Math.abs(value - gold[i])
          assert.ok(Number.isFinite(value) && error < 1e-12, `${name} ${key}[${i}] error ${error}`)
          maxima[path] = Math.max(maxima[path], error)
        })
      }
    }
    const profile = site.fitProfile(rows, params)
    const old = site.fitProfile(rows, params, {loss: 'L0'})
    if (downweighted) {
      assert.notEqual(profile.level, old.level)
      assert.notDeepEqual(profile.cov6, old.cov6)
      for (const model of [site, tosu]) {
        assert.deepEqual(model.createPlugin(params, {loss: 'L0'}).solve(rows).state, {
          theta_last: old.level, u: old.u, beta: old.beta, cov6: old.cov6, n_nodes: old.nodeCount
        })
      }
    } else assertSameFit(profile, old)
    const player = tosu.solvePlayer(tosu.DEFAULT_PARAMS, percent(rows))
    assert.deepEqual(player, site.exportAnonymousProfile(profile).player)
    assert.deepEqual(tosu.solvePlayer(tosu.DEFAULT_PARAMS, percent(rows), {loss: 'L0'}),
      site.exportAnonymousProfile(old).player)
    assert.equal(tosu.predict(tosu.DEFAULT_PARAMS, player, target, 'P1_prior'), web.P1)
    assert.equal(tosu.predict(tosu.DEFAULT_PARAMS, player, target, 'P2_prior_gh'), web.P2)
  }
  t.diagnostic(`Python max absolute error: static ${maxima.static}, OU730 ${maxima.OU730}`)
})

test('both solvers gate upgrades by profile isolation and reject unknown losses before solving', () => {
  for (const model of [site, tosu]) {
    assert.equal(model.SOLVER_VERSION, 'ou730-n30-13-l2')
    assert.equal(model.needsSolverUpgrade(null), false)
    assert.equal(model.needsSolverUpgrade(null, {isolated: true}), false)
    for (const count of [0, 1, 2, 3, 29, 30, 31]) {
      const rows = long.slice(0, count)
      assert.equal(model.fitProfile(rows, params, {loss: 'L0'}).solverVersion, 'ou730-n30-13')
      assert.equal(model.fitProfile(rows, params).solverVersion, model.SOLVER_VERSION)
      for (const [solverVersion, shared, isolated] of [
        [undefined, count >= 30, count >= 3],
        ['stale-plays', count >= 30, count >= 3],
        ['ou730-n30-13', false, count >= 3],
        [model.SOLVER_VERSION, false, false],
      ]) {
        const profile = {count, solverVersion}
        assert.equal(model.needsSolverUpgrade(profile), shared)
        assert.equal(model.needsSolverUpgrade(profile, {isolated: false}), shared)
        assert.equal(model.needsSolverUpgrade(profile, {isolated: true}), isolated)
      }
    }
    assert.throws(() => model.fitProfile([], params, {loss: 'L1'}), TypeError)
    assert.throws(() => model.createPlugin(params, {loss: 'L1'}), TypeError)
  }
  assert.throws(() => tosu.solvePlayer(tosu.DEFAULT_PARAMS, [], {loss: null}), TypeError)
})

// A tiny nonzero slope keeps mu exactly representable at the requested value
// throughout fitting while the score still moves theta by many ulps.
function gate({n = 3, star = 5.9999, acc = .9799, mu = .9901, field = 'star_hm'}, active) {
  const h = (star - params.pub_scale_b) / params.pub_scale_a
  const slope = 2 ** -26
  const p = site.normalizeParams({...params, star_field: field, d0: 20*n,
    prior_mean: field === 'star_pub' ? star : h,
    m1: {x: [-1, 1], y: [mu-slope, mu+slope], coef: [[0], [0], [slope], [mu-slope]], tail: [1, 1]}})
  assert.equal(site.publicLevel(p.prior_mean, p), star)
  const rows = Array.from({length: n}, (_, i) => ({
    ts: (89 + Math.floor(i / 15)) * 86400 + i, prior_cnt: 0, acc,
    out11: [star, h, 0, 0, 0, 0, 0, 0, 0, 1, 0]
  }))
  const l0 = site.fitProfile(rows, p, {loss: 'L0'})
  const l2 = site.fitProfile(rows, p)
  for (const profile of [l0, l2]) {
    assert.equal(site.predictAccuracy(profile, rows[0].out11, {params: p}).acc, mu)
  }
  if (active) assert.ok(l2.level > l0.level && l2.level < p.prior_mean)
  else assertSameFit(l2, l0)
  assert.deepEqual(tosu.fitProfile(rows, p), l2)
  for (const rating of [{star_hm: h}, {star_pub: star}]) {
    const manual = rows.map(({out11, ...row}) => ({...row, rating}))
    assert.deepEqual(site.fitProfile(manual, p), l2)
  }
}

test('strict L2 gates on total history, public level, float32 y and current mu', () => {
  gate({n: 2}, false)
  for (const n of [3, 30]) {
    for (const field of ['star_hm', 'star_pub']) {
      gate({n, field}, true)
      gate({n, field, star: 6}, false)
    }
    gate({n, acc: .98}, false)
    gate({n, acc: .979999999}, false) // rounds up to the same float32 as .98
    gate({n, mu: .99}, false)
    gate({n, mu: .9899}, false)
  }
})

test('the H-derived star gate agrees with slot 0 on every shipped s17 catalog reading', () => {
  const root = new URL('../docs/js/v5/model/catalog/', import.meta.url)
  const {files, count, config} = json(new URL('manifest.json', root))
  let checked = 0
  for (const file of Object.keys(files)) {
    const data = gunzipSync(readFileSync(new URL(file, root)))
    const light = file === 'lookup.bin.gz'
    assert.equal(data.toString('ascii', 0, 4), light ? 'V5L1' : 'V5D1')
    const n = data.readUInt32LE(4), grid = data.readUInt32LE(8)
    // 22 bytes of map metadata, then either one out11 and a compact
    // star curve or a full out11 per rate. The two slots round separately.
    const stride = 22 + (light ? 44 + 2*grid : 44*grid)
    const start = 44 + 8*grid
    assert.equal(start + n*stride, data.length)
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < (light ? 1 : grid); j++) {
        const offset = start + i*stride + 22 + 44*j
        const pub = data.readFloatLE(offset), h = data.readFloatLE(offset + 4)
        assert.equal(site.publicLevel(h, params) < 6, pub < 6, `${file} row ${i} rate index ${j}`)
        checked++
      }
    }
  }
  assert.equal(checked, count * (1 + config.grid.length))
})

test('all four scalar steps ignore otherwise eligible scores on both paths', () => {
  // These identical observations share one 14-day node. Each warm direction
  // clips to -2, so the fourth 0.70 step takes eta from 2.3 to 0.9.
  const p = site.normalizeParams({...params, prior_mean: 9.5})
  for (const eta of [6.5, 5.1, 3.7, 2.3]) assert.ok(site.evaluateM1(eta, p) > .99)
  assert.ok(site.evaluateM1(.9, p) < .99)
  for (const n of [3, 30]) {
    const rows = Array.from({length: n}, (_, i) => ({day: 89 + Math.floor(i/15), star_hm: 3, acc: .93}))
    const old = site.fitProfile(rows, p, {loss: 'L0'})
    assert.equal(old.nodeCount, 1)
    assertSameFit(site.fitProfile(rows, p), old)
    assertSameFit(tosu.fitProfile(rows, p), old)
  }
})

test('ordered W4, reverse chronology and manual H agree after truncation across the OU cutoff', () => {
  const full = site.fitProfile(long, params, {history: true})
  for (const n of [120, 60, 30, 29, 20, 3, 2, 1]) {
    const rows = long.slice(-n)
    const reverse = [...long].reverse().slice(0, n)
    const manual = reverse.map(({out11, ...r}) => ({
      ...r, star_hm: out11[1], v: out11.slice(5, 9), s: out11[9]
    }))
    // Even if another calibration populated the other slots, H alone
    // determines the star gate. Keep every slot finite for input validation.
    const altered = rows.map(({out11, ...r}) => ({
      ...r, out11: out11.map((x, i) => [0, 2, 3, 4, 10].includes(i) ? 42 : x)
    }))
    const expected = site.fitProfile(rows, params, {history: true})
    assert.equal(expected.count, n)
    checkPosterior(expected)
    for (const variant of [rows, reverse, manual, altered]) {
      assert.deepEqual(site.fitProfile(variant, params, {history: true}), expected)
      assert.deepEqual(tosu.fitProfile(variant, tosu.DEFAULT_PARAMS, {history: true}), expected)
    }
    assert.deepEqual(tosu.solvePlayer(tosu.DEFAULT_PARAMS, percent(manual), {loss: 'L2'}),
      site.exportAnonymousProfile(expected).player)
  }
  assert.deepEqual(site.fitProfile(long, params, {history: true}), full)
})

// 48 days of a high-level player with beta=.65 and nonzero style effects.
// Append a single session with 20 easy charts scored at 70–90%.
function streak(start) {
  return Array.from({length: 500}, (_, i) => {
    const bad = i >= 480
    const h = bad ? 2 + i%5/4 : 5.5 + i%21/8
    const v = [i%7-3, i*7%13-6, i*5%9-4, i*3%11-5].map(x => x/5)
    const s = bad ? .75 : 1 + i%5/10
    const eta = s * Math.exp(.65) * (7 - h + .1*v[0] - .15*v[1] + .2*v[2] - .08*v[3])
    const acc = bad ? (70 + 5 * (i%5)) / 100 : site.evaluateM1(eta, params)
    const ts = (start + Math.floor(Math.min(i, 479) / 10)) * 86400 + i*60
    return {ts, acc, prior_cnt: 0, out11: [site.publicLevel(h, params), h, 0, 0, 0, ...v, s, 0]}
  })
}

test('15–20 consecutive easy-chart outliers preserve the steep clean slope and SPD covariance', () => {
  for (const start of [18000, 18060]) {
    const all = streak(start)
    assert.equal(buckets(all), start === 18000 ? 1 : 2)
    const clean = site.fitProfile(all.slice(0, 480), params)
    assert.ok(clean.beta > .6)
    for (let count = 15; count <= 20; count++) {
      const rows = all.slice(0, 480 + count)
      const l0 = site.fitProfile(rows, params, {loss: 'L0'})
      const l2 = site.fitProfile(rows, params, {history: true})
      assert.deepEqual(l2, tosu.fitProfile(rows, tosu.DEFAULT_PARAMS, {history: true}))
      assert.ok(clean.beta - l0.beta > .5)
      assert.ok(Math.abs(clean.beta - l2.beta) < .001)
      assert.ok(Math.abs(clean.level - l2.level) < .001)
      checkPosterior(l2)
    }
    // A session isolated 90 days later can fit below the mu gate.
    const isolated = all.map((r, i) => i < 480 ? r : {...r, ts: r.ts + 90 * 86400})
    const profile = site.fitProfile(isolated, params)
    checkPosterior(profile)
    assertSameFit(profile, site.fitProfile(isolated, params, {loss: 'L0'}))
  }
})

test('OU730 CPU timing with active L2 observations', t => {
  for (const n of [200, 1000]) {
    const rows = Array.from({length: n}, (_, i) => ({
      ...long[i % long.length], ts: (18000+i)*86400, prior_cnt: Math.floor(i/11)
    }))
    const fit = loss => site.fitProfile(rows, params, {loss})
    assert.notEqual(fit('L0').beta, fit('L2').beta)
    // Alternate order, discard JIT warmup and time individual calls.
    // Do not fail the suite on scheduler noise from other test processes.
    const timings = {L0: [], L2: []}
    for (let i = -50; i < 101; i++) {
      for (const loss of i%2 ? ['L0', 'L2'] : ['L2', 'L0']) {
        const start = performance.now()
        const profile = fit(loss)
        const ms = performance.now() - start
        if (i >= 0) timings[loss].push(ms)
        assert.ok(Number.isFinite(profile.beta))
      }
    }
    const median = loss => timings[loss].sort((a, b) => a-b)[50].toFixed(4)
    t.diagnostic(`n=${n} M=${buckets(rows)} median L0=${median('L0')} ms L2=${median('L2')} ms`)
  }
})
