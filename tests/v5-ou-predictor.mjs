import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as site from '../docs/js/v5/personal-predictor.js'
import * as tosu from '../tosu/predictor.js'
import { parseProfile } from '../tosu/profiles.js'

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
const params = site.normalizeParams(json('../docs/js/v5/model/frozen_v5_plugin_params.json'))

// Snapshot outputs with the published V5 calibration on Node 24. Short and
// single were captured from the pre-OU site and matched the prototype exactly.
// Threshold and long come directly from the Stage C ou_predictor_proto.mjs.
const reference = json('./fixtures/reference-v5-ou.json')
const cases = [
  {name: 'short', n: 29, buckets: 2, day: i => 89 + Math.floor(i / 15)},
  {name: 'single', n: 40, buckets: 1, day: i => 2 * i},
  {name: 'threshold', n: 30, buckets: 2, day: i => 89 + Math.floor(i / 15)},
  {name: 'long', n: 120, buckets: 12, day: i => 90 * (Math.floor(i / 10) + (i < 60 ? 0 : 8)) + i % 10}
]

// Synthetic W4 records. Days 18089 and 18090 straddle a 90-day boundary
// inside one 14-day node. The long case includes eight unobserved buckets.
function history({n, day}) {
  return Array.from({length: n}, (_, i) => {
    const id = i % 11
    const v = [id - 5, id * 7 % 13 - 6, id * 5 % 9 - 4, id * 3 % 7 - 3].map(x => x / 5)
    return {
      ts: (18000 + day(i)) * 86400 + i, acc: (8800 + i * 139 % 1180) / 10000,
      prior_cnt: Math.floor(i / 11),
      out11: [3 + id / 3, 3.5 + id / 6, 0, 0, 0, ...v, .9 + id / 20, 0]
    }
  })
}

const target = [4.7, 4.45, 0, 0, 0, .32, -.27, .8, -.5, 1.17, 0]
const methods = ['P1_prior', 'P2_prior_gh']

function snapshot(model, rows, params, options) {
  const profile = model.fitProfile(rows, params, {history: true, ...options})
  const [P1_prior, P2_prior_gh] = methods.map(method =>
    model.predictAccuracy(profile, target, {params, method}).acc)
  return {profile, P1_prior, P2_prior_gh}
}

function compare(actual, expected, field) {
  if (typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), field)
    for (const key of Object.keys(expected)) compare(actual[key], expected[key], field + '.' + key)
  } else if (typeof expected === 'number') {
    const error = Math.abs(actual - expected)
    assert.ok(Number.isFinite(actual) && error < 1e-12, field + ' absolute error ' + error)
  } else assert.equal(actual, expected, field)
}

for (const c of cases) for (const options of [{loss: 'L0'}, {}]) {
  test(`OU730_n30_13 ${options.loss ?? 'default L2'} ${c.name} (n=${c.n}, M=${c.buckets}) — fit, cov6, P1, P2 and profile v1`, () => {
    const rows = history(c)
    assert.equal(new Set(rows.map(r => Math.floor(r.ts / 86400 / 90))).size, c.buckets)
    const result = snapshot(site, rows, params, options)
    assert.deepEqual(snapshot(tosu, rows, tosu.DEFAULT_PARAMS, options), result)
    const {solverVersion, ...profile} = result.profile
    assert.equal(solverVersion, options.loss === 'L0' ? 'ou730-n30-13' : 'ou730-n30-13-l2')
    assert.equal(profile.cov6.length, 36)
    const actual = {...result, profile}
    if (c.n < 30 || c.buckets === 1) assert.deepEqual(actual, reference[c.name])
    else compare(actual, reference[c.name], c.name)
    // None of these four original histories crosses the L2 gate.
    if (!options.loss) {
      assert.deepEqual(result, snapshot(site, rows, params, {loss: 'L2'}))
      assert.deepEqual(snapshot(site, rows, params, {loss: 'L0'}), {
        ...result, profile: {...profile, solverVersion: 'ou730-n30-13'}
      })
    }

    // Exercise the general input path with unsorted dates and implicit
    // familiarity counts as well as the ordered W4 path above.
    const local = rows.map(({ts, out11, acc}, i) => ({
      timestamp: ts * 1000, acc, chartId: i % 11,
      rating: {star_pub: out11[0], star_hm: out11[1], s: out11[9], v: out11.slice(5, 9)}
    })).reverse()
    assert.deepEqual(snapshot(site, local, params, options), result)
    assert.deepEqual(snapshot(tosu, local, tosu.DEFAULT_PARAMS, options), result)

    const file = site.exportAnonymousProfile(result.profile)
    const {paramsVersion, level, u, beta, cov6, count, nodeCount, peakLevelPub, peakDate} = profile
    assert.deepEqual(file, {
      schema: 'osu-star-v5-profile', version: 1, paramsVersion,
      player: {theta: level, u, beta, cov6, n: count, nodes: nodeCount},
      peakStarPub: peakLevelPub, peakMonth: peakDate.slice(0, 7)
    })
    assert.deepEqual(tosu.exportAnonymousProfile(result.profile), file)
    const text = JSON.stringify(file)
    assert.doesNotMatch(text, /solverVersion|ou730-n30-13/)
    assert.deepEqual(parseProfile(text), file)
    assert.deepEqual(site.importAnonymousProfile(text), tosu.importAnonymousProfile(text))
    const player = tosu.solvePlayer(tosu.DEFAULT_PARAMS, local.map(r => ({...r, acc: r.acc * 100})), options)
    assert.deepEqual(player, file.player)
    for (const method of methods) {
      assert.equal(tosu.predict(tosu.DEFAULT_PARAMS, player, target, method), result[method])
    }
  })
}
