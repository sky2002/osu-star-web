import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
  AXES, createPlugin, normalizeParams, fitProfile, predictAccuracy,
  exportAnonymousProfile, importAnonymousProfile
} from '../docs/js/v5/personal-predictor.js'

// W4 generated js_golden_vectors.json with golden.py and the Python reference
// solver. These synthetic inputs and expected binary64 outputs are preserved
// byte-for-byte (gzip -9 + base64). No external workspace or Python required.
const vectors = gunzipSync(Buffer.from(`
H4sIAAAAAAACCu1d224cR5J9368Y9HOrEfeLXvcH9mH3yRAEiqJtztiSQVFzwUD/vjhZRbK7q5qmZySysSsBatNUdWVGZmRmxImIk//c/PXq
5tP1xw+b15sfP99+vrl69dsvn3+6/vDqr/7qhl/9+dMr3mw3v13cXPz66e2P179cvf3084V4bF5vriquskgu38fFO/6xLt75ZV9IXpRRyOXl
u/f27vJCrywvui7ev2+pH4suL724i36UzXbz6R8fbn++ur2+3Ly+vfl8td3cfvzl6ubiw+XV24t3nzav+eoVy3bz+cP17afN639u8Ln5nw/X
f//Tp6vLjx/ef/rT//z3f262m4vLSwhwc3F5C1m2m//it7/dXH+8OfqtTL99+9PPh/9w+fGvkOjm499e/Xrx5483f/oB3bp4+8vFp9vtZ9p+
5u1n2X7W7bur24s3my/bza+8ef3DPzdXtxeb16901ybM7JpG0lXbzW83H99dvLv+5fr2H5vXtMtQ6qB24spm/7K9+678/neTitXZpbpN4v67
tIuQLGeyiuTu5Xc7u7hIpaOJe++rtHz24c21UyItSSrCD7F8uLuLRYVSM+3hzf20r7q3sHeKxpc3283lxaerT2NEr99vXm/+Qpvt5i+b17Td
/Hz96fbjzT82r394s93cXtz8dHX7FmrASZHmrrXdfLq9uL0a+nE/a5vXupPUanNyNmrW7ebz5vUPkHzv75vt5t3DiEx68APTjjjCmro4Rdi2
R1/b/2tcYkzqSa5F+dizwc3p6U3eSZ2PvVhUoiglKTmMTR55lr2Y0zgsmky6HnuWtbjFhILFk/XNdvPh7YeP7zED9OVulKfp+HDx69Xm9ebX
679fvd9sNx8/3zI033fiYv3wx7e2S3xEbW1XtfWdycETW9pVbF9Bn7e8I8eP5lveMQTjfrPdXP39t6vL26v3mMppdfAuXEWL3cSEM3O7+XT9
068Xb+dJcw5uNWsXy7L9lU+7kkgtxgCSJtfRDkC7Um5KDEYJWeUXqPEs8s/XP/389pePf3t7cXn5+ebi8h974teuwra5o8IHb3MnvO0dqY25
2NIuecs7g4xi+AkyiqzK6Dsji+giie4mPRIxidSLXNKojftQxnRuSJ5cadULEfHvES4k5q1i+yJeXXzal4p25eT08Ee3vGsIUtoHf7ayI4hF
cvC8QF5njAF+IsVPteXdmGFek553oRGpRsHR1O7HE2zKHeRCqhZ6JH23UgabSSgGcSF+NycJZbdntvG++B9/vb59+1f6t9WavoFWuxlzR2dH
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
jwAA
`, 'base64'))
const gold = JSON.parse(vectors)
const modelDir = new URL('../docs/js/v5/model/', import.meta.url)
const payload = readFileSync(new URL('frozen_v5_plugin_params.json', modelDir), 'utf8')
const frozen = JSON.parse(payload)
const params = normalizeParams(frozen)
const solvers = [{loss: 'L0'}, {}].map(options => ({options, plugin: createPlugin(frozen, options)}))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

test('W4 frozen parameters, s17 weights and synthetic vectors match the sealed release', () => {
  assert.equal(sha256(vectors), 'a7bb682315c9326918b9c0d6543dd153d0faf160cb8cf140bac55b5bd2d499e9')
  assert.equal(gold.version, 'future-plugin-v5-r1-js-1')
  assert.equal(gold.synthetic, true)
  assert.equal(gold.tolerance_abs, 1e-12)
  assert.equal(sha256(payload), gold.params_file_sha256)
  // The inner checksum covers the original UTF-8 serialization before the
  // final sha256 member. Re-serializing JS numbers can change decimal spelling.
  const end = payload.lastIndexOf(',"sha256":')
  assert.ok(end > 0)
  assert.equal(sha256(payload.slice(0, end) + '}'), frozen.sha256)
  const weights = readFileSync(new URL('weights_s17_g1_4ax_pub_fp32.bin', modelDir))
  assert.equal(sha256(weights), frozen.weights_sha256)
  assert.deepEqual(frozen.axes, AXES)
  assert.equal(params.version, 'future-plugin-v5-r1/s17-120k-G1_4ax-fp32/1')
  assert.deepEqual(gold.cases.map(c => c.id), [
    'k0', 'k1', 'k2', 'k5', 'k20', 'k20_no_familiarity',
    ...AXES.map((_, axis) => 'k20_refit_without_v' + axis)
  ])
  assert.equal(gold.cases.reduce((n, c) => n + c.targets.length, 0), 40)
})

function compare(actual, expected, field) {
  if (typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual), Object.keys(expected), field)
    for (const key of Object.keys(expected)) compare(actual[key], expected[key], field + '.' + key)
    return
  }
  const error = Math.abs(actual - expected)
  assert.ok(Number.isFinite(actual) && error < 1e-12, field + ' absolute error ' + error)
}

test('W4 frozen M1 endpoints, internal knots, 96% center and both exponential tails', () => {
  assert.equal(gold.m1.length, 6)
  for (const {plugin} of solvers) {
    for (const {eta, probability} of gold.m1) compare(plugin.m1(eta), probability, 'M1(' + eta + ')')
  }
})

function web([star_pub, star_hm, star_nat, z_dan, z_dan_pub, ...tail]) {
  return {star_pub, star_hm, star_nat, z_dan, z_dan_pub, v: tail.slice(0, 4), s: tail[4], g: tail[5]}
}

for (const c of gold.cases) for (const {options, plugin} of solvers) {
  test(`W4 ${options.loss ?? 'default L2'} ${c.id} — state, covariance, η, ση, P1, P2 and anonymous web round trip`, () => {
    assert.equal(c.history.length, c.k)
    const player = plugin.solve(c.history)
    compare(player.state, c.state, c.id)
    if (c.k) assert.throws(() => player.predict(c.targets[0].out11, c.history.at(-1).ts), RangeError)
    if (c.k > 1) assert.throws(() => plugin.solve([...c.history].reverse()), RangeError)

    const rows = c.history.map(({ts, acc, prior_cnt, out11}) => ({
      timestamp: ts * 1000, acc, prior_cnt, rating: web(out11)
    }))
    const local = fitProfile(rows, params, {history: true, ...options})
    const profile = importAnonymousProfile(JSON.stringify(exportAnonymousProfile(local)))
    assert.equal(profile.paramsVersion, frozen.version)
    assert.equal(profile.count, c.k)
    assert.equal(profile.history, undefined)
    const {level, u, beta, cov6, nodeCount} = profile
    assert.deepEqual(player.state, {theta_last: level, u, beta, cov6, n_nodes: nodeCount})

    for (const {name, out11, expected} of c.targets) {
      const result = player.predict(Float64Array.from(out11), c.target_ts)
      compare(result, expected, c.id + '.' + name)
      // Public and dan fields, the alternate star and chart-specific g are
      // deliberately changed. Only internal H, V and s enter this fit.
      const chart = {...web(out11), star_pub: 42, star_nat: 7, z_dan: 0, z_dan_pub: 8, g: 0}
      for (const method of ['P1_prior', 'P2_prior_gh']) {
        const prediction = predictAccuracy(profile, chart, {params, method})
        if (c.k === 0) {
          assert.equal(prediction.acc, null)
          assert.equal(prediction.confidence, 'none')
        } else {
          compare(prediction.acc, expected[method], [c.id, name, method, 'web'].join('.'))
          assert.equal(prediction.confidence, c.k <= 2 ? 'low' : 'normal')
          assert.equal(prediction.selectionBias, expected[method] < .88)
        }
      }
    }
  })
}
