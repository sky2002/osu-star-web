import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createV5Runtime, DEFAULT_WASM_BASE_URL } from '../docs/js/v5/wasm-loader.js';

const directory = process.env.V5_ENGINE_DIR
  ? pathToFileURL(resolve(process.env.V5_ENGINE_DIR) + '/') : DEFAULT_WASM_BASE_URL;
const research = process.env.V5_REFERENCE_ROOT;
const fileFetch = async url => new Response(await readFile(new URL(url)));
const vector = r => [r.star_pub, r.star_hm, r.star_nat, r.z_dan, r.z_dan_pub, ...r.v, r.s, r.g];

async function load(variant, base = directory) {
  const { default: factory } = await import(new URL('ssm_v5_fp32_' + variant + '.mjs', base));
  const abi = await factory();
  return { abi, runtime: await createV5Runtime({ abi, fetch: fileFetch }) };
}

const header = 'osu file format v14\n[General]\nMode: 3\n[Difficulty]\nCircleSize: 4\nOverallDifficulty: 8\n[HitObjects]\n';
const notes = Array.from({ length: 96 }, (_, i) => {
  const time = 1000.25 + i * 183.5;
  const type = i % 4 ? '1,0' : '128,0,' + (time + 320.625) + (i % 8 ? ':0:0:0:0:' : '');
  return [64 + i % 4 * 128, 192, time, type].join(',') + '\n';
});
const text = header + notes.join('');
const badCharts = [
  text.replace('v14', 'vbad'), text.replace('Mode: 3', 'Mode: 0'), text.replace('Size: 4', 'Size: 7'),
  text.replace('OverallDifficulty: 8', ''), text.replace('Difficulty: 8', 'Difficulty: 11'),
  text.replace('1320.875', '10'), text + notes[0], text + '256,192,1400,1\n', header + notes[0], header,
];

for (const variant of ['simd', 'scalar']) {
  test(variant + ' enforces W3 admission on every ABI and reuses parsed notes after input release', async () => {
    const { abi: m, runtime } = await load(variant);
    const original = research && await load(variant, pathToFileURL(resolve(research, 'data/v5-wasm-build-r1/dist') + '/'));
    const weights = await readFile(new URL('weights_s17_g1_4ax_pub_fp32.bin', DEFAULT_WASM_BASE_URL));
    const wp = m._malloc(weights.length);
    m.HEAPU8.set(weights, wp);
    const h = m._ssm_create(wp, weights.length);
    m._free(wp);
    assert.ok(h > 0);
    const ptr = m._malloc(text.length * 2), out = m._malloc(96), buf = m._malloc(64 * 6 * 8);
    const count = out + 88, best = count + 4;
    const error = () => m.UTF8ToString(m._ssm_last_error());
    const total = () => Array.from(new Float64Array(m.HEAPU8.buffer, out, 11));
    const data = Buffer.from(text);
    let id;
    try {
      for (const invalid of badCharts) {
        m.HEAPU8.set(Buffer.from(invalid), ptr);
        assert.equal(m._ssm_infer(h, ptr, invalid.length, 1, out), -1);
        assert.ok(error());
        assert.equal(m._ssm_infer_detail(h, ptr, invalid.length, 1, out, buf, 64, count, best), -1);
        assert.ok(error());
        assert.ok(m._ssm_prepare_chart(ptr, invalid.length) <= 0);
        assert.ok(error());
      }
      m.HEAPU8.set(data, ptr);
      const expected = new Map();
      for (const rate of [0.25, 0.37, 0.75, 1, 1.5, 2.31, 4]) {
        assert.equal(m._ssm_infer(h, ptr, data.length, rate, out), 0, error());
        const v = total();
        if (original) assert.deepEqual(v, vector(await original.runtime.infer(data, rate)));
        assert.equal(m._ssm_infer_detail(h, ptr, data.length, rate, out, buf, 64, count, best), 0);
        assert.deepEqual(total(), v);
        const n = m.HEAP32[count / 4];
        assert.ok(n > 0 && n <= 64);
        const detail = Array.from(new Float64Array(m.HEAPU8.buffer, buf, n * 6));
        expected.set(rate, { v, n, detail });
      }
      id = m._ssm_prepare_chart(ptr, data.length);
      assert.ok(id > 0, error());
      // The prepared handle must be wholly independent of the original text.
      m.HEAPU8.fill(0, ptr, ptr + data.length);
      for (const badRate of [0.24, NaN, 4.01]) {
        assert.equal(m._ssm_infer_prepared(h, id, badRate, out), -1);
        assert.ok(error());
      }
      for (const [rate, { v, n, detail }] of expected) {
        assert.equal(m._ssm_infer_prepared(h, id, rate, out), 0);
        assert.equal(error(), '');
        assert.deepEqual(total(), v);
        assert.equal(m._ssm_infer_prepared_detail(h, id, rate, 0, 0, 0, count, best), 1);
        assert.equal(m.HEAP32[count / 4], n);
        assert.equal(m.HEAP32[best / 4], -1);
        assert.equal(m._ssm_infer_prepared_detail(h, id, rate, out, buf, n, count, best), 0);
        assert.deepEqual(total(), v);
        assert.deepEqual(Array.from(new Float64Array(m.HEAPU8.buffer, buf, n * 6)), detail);
        m._ssm_shrink(h);
      }
      m._ssm_destroy_chart(id);
      assert.equal(m._ssm_infer_prepared(h, id, 1, out), -1);
      assert.ok(error());
      assert.equal(runtime.supportsDetail, true);
      const sparse = Buffer.from(header + '64,192,1000,128,0,36000:0:0:0:0:\n192,192,2000,1,0\n');
      const result = await runtime.infer(sparse, 1, { detail: true });
      assert.ok(result.segments[0].sparse && result.segments[0].hardest);
      assert.equal(result.segments.at(-1).star_pub, null);
    } finally {
      if (id) m._ssm_destroy_chart(id);
      m._ssm_destroy(h);
      for (const p of [ptr, out, buf]) m._free(p);
      original?.runtime.dispose();
      runtime.dispose();
    }
  });
}

if (research) {
  // The release manifest publishes six summary fields. Check all eleven
  // outputs against W3/W7 and require exact agreement with the matching
  // text-only implementation (W11 SIMD128, unchanged W7 scalar).
  const data = async path => readFile(resolve(research, 'data', path));
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  const w7 = 'v5-wasm-detail-build-r1/dist/';
  const w11 = 'v5-wasm-speed-r1/dist/';
  const speedManifest = await data(w11 + 'build_manifest.json');
  assert.equal(sha256(speedManifest), '73323dc70b7c7867ab5989ca423066bcbd1a4214e0eb25afaafd0cc4f742b26d');
  const speed = JSON.parse(speedManifest);
  const w7Manifest = await data(w7 + 'build_manifest.json');
  assert.equal(sha256(w7Manifest), speed.input_sha256['data/' + w7 + 'build_manifest.json']);
  const build = JSON.parse(w7Manifest);
  const release = await data('v5-release-r1/manifest.json');
  assert.equal(sha256(release), build.input_sha256['data/v5-release-r1/manifest.json']);
  const manifest = JSON.parse(release);
  for (const model of Object.values(manifest.models)) {
    assert.equal(model.sha256, build.weights[model.file]);
    assert.equal(sha256(await readFile(new URL(model.file, DEFAULT_WASM_BASE_URL))), model.sha256);
  }
  const refs = manifest.golden20_references;
  const baseline = JSON.parse(await data('v5-wasm-build-r1/eval/node.json'));
  const measured = JSON.parse(await data('v5-wasm-detail-build-r1/eval/measurements.json'));
  assert.ok(measured.ok && measured.cross_check.ok && !measured.smoke);
  const windows = (await data('v5-local-diff-r1/windows.csv')).toString().split(/\r?\n/)
    .filter(line => /^G\d+,10,/.test(line)).map(line => line.split(','));
  const native = await data('v5-local-diff-r1/abi.csv');
  assert.equal(sha256(native), speed.input_sha256['data/v5-local-diff-r1/abi.csv']);
  const nativeWindows = native.toString().split(/\r?\n/).filter(line => /^(G\d+|M),/.test(line))
    .map(line => line.split(','));
  function windowError(id, result) {
    const rows = nativeWindows.filter(row => row[0] === id);
    assert.equal(result.segments.length, rows.length);
    let max = 0;
    for (const [i, seg] of result.segments.entries()) {
      const [, index, start, end, pub, hm, heads, sparse, hardest, total] = rows[i];
      assert.equal(i, +index);
      assert.equal(seg.start_ms, +start);
      assert.equal(seg.end_ms, +end);
      assert.equal(seg.nObj, +heads);
      assert.equal(seg.sparse, !!+sparse);
      assert.equal(seg.hardest, i === +hardest);
      assert.ok(Math.abs(result.star_pub - +total) < 1e-5);
      if (seg.nObj) max = Math.max(max, Math.abs(seg.star_pub - +pub), Math.abs(seg.star_hm - +hm));
      else assert.deepEqual([seg.star_pub, seg.star_hm, pub, hm], [null, null, 'nan', 'nan']);
    }
    return max;
  }
  const asS29 = abi => createV5Runtime({
    abi, fetch: fileFetch, manifest: { models: { s17: manifest.models.s29_g1_4ax } },
  });
  for (const variant of ['simd', 'scalar']) {
    const simd = variant === 'simd';
    const textDist = simd ? w11 : w7;
    test(variant + ' Golden20: prepared matches text out11 and all 10 s windows for both seeds', async t => {
      assert.equal(refs.length, 20);
      assert.equal(new Set(refs.map(ref => ref.file)).size, 20);
      assert.equal(windows.length, 978);
      assert.equal(nativeWindows.length, 1847);
      assert.ok(baseline.ok);
      for (const extension of ['mjs', 'wasm']) {
        const file = 'ssm_v5_fp32_' + variant + '.' + extension;
        assert.equal(sha256(await data(textDist + file)), (simd ? speed : build).files[file].sha256);
      }
      const reference = await load(variant, pathToFileURL(resolve(research, 'data', textDist) + '/'));
      assert.equal(typeof reference.abi._ssm_infer_detail, 'function');
      assert.equal(reference.abi._ssm_prepare_chart, undefined);
      const referenceS29 = await asS29(reference.abi);
      const { abi, runtime } = await load(variant);
      assert.equal(typeof abi._ssm_infer_prepared_detail, 'function');
      const s29 = await asS29(abi);
      let maxRelease = 0, maxDual = 0, maxWindow = 0, maxOutput = 0, windowCount = 0;
      try {
        for (const [index, ref] of refs.entries()) {
          const bytes = await data('cache/ssm-cpu-simd-r1/golden20/' + ref.file);
          const original = baseline[variant].golden.find(row => row.file === ref.file);
          const archived = measured.node[variant].golden.find(row => row.file === ref.file);
          assert.equal(sha256(bytes), original.sha256);
          const chart = await runtime.prepareChart(bytes);
          const single = await chart.infer(1, { detail: true });
          const dual = await chart.infer(1, { dual: true });
          chart.dispose();
          const second = await s29.infer(bytes, 1, { detail: true });
          for (const [model, actual, engine] of [['s17', single, reference.runtime], ['s29', second, referenceS29]]) {
            const expected = await engine.infer(bytes, 1, { detail: true });
            const label = ref.file + ' ' + model;
            assert.deepEqual(vector(actual), vector(expected), label + ' text out11');
            assert.equal(actual.segments.length, single.segments.length);
            assert.deepEqual(actual.segments, expected.segments, label + ' text windows');
            assert.equal(actual.segments.filter(s => s.hardest).length, 1);
            assert.equal(actual.segments.findIndex(s => s.hardest), archived.windows['hardest' + model.slice(1)]);
            assert.deepEqual(original[model], archived[model], label + ' W3/W7 out11');
            maxRelease = Math.max(maxRelease, Math.abs(actual.star_pub - ref[model + '_star_pub']),
              Math.abs(actual.star_hm - ref[model + '_star_hm']));
          }
          maxRelease = Math.max(maxRelease, Math.abs(single.z_dan_pub - ref.s17_z_dan_pub));
          maxDual = Math.max(maxDual, Math.abs(dual.star_pub - ref.dual_star_pub));
          assert.equal(dual.star_pub, (single.star_pub + second.star_pub) / 2);
          assert.deepEqual(vector(dual).slice(1), vector(single).slice(1));
          assert.equal(original.s17.length, 11);
          assert.equal(original.s29.length, 11);
          original.s17.forEach((x, i) => {
            maxOutput = Math.max(maxOutput, Math.abs(vector(single)[i] - x),
              Math.abs(vector(second)[i] - original.s29[i]));
          });
          maxOutput = Math.max(maxOutput, Math.abs(dual.star_pub - (original.s17[0] + original.s29[0]) / 2));
          const id = 'G' + String(index).padStart(2, '0');
          maxWindow = Math.max(maxWindow, windowError(id, single));
          const expected = windows.filter(row => row[0] === id);
          assert.ok(expected.length);
          assert.equal(single.segments.length, expected.length);
          for (const [i, seg] of single.segments.entries()) {
            const row = expected[i];
            assert.equal(seg.start_ms, +row[3]);
            assert.equal(seg.end_ms, +row[4]);
            assert.equal(seg.nObj, +row[5]);
            assert.equal(seg.sparse, seg.nObj < 8);
            if (seg.nObj) maxWindow = Math.max(maxWindow, Math.abs(seg.star_pub - +row[12]));
            else assert.equal(seg.star_pub, null);
            windowCount++;
          }
          const dense = single.segments.filter(s => !s.sparse);
          const pool = dense.length ? dense : single.segments.filter(s => s.nObj);
          assert.equal(single.segments.filter(s => s.hardest).length, 1);
          assert.ok(pool.reduce((a, b) => a.star_pub >= b.star_pub ? a : b).hardest);
        }
      } finally {
        runtime.dispose();
        s29.dispose();
        reference.runtime.dispose();
        referenceS29.dispose();
      }
      t.diagnostic(JSON.stringify({ textDist, textValues: 2 * refs.length * 11, textWindows: 2 * windowCount,
        maxRelease, maxDual, maxWindow, maxOutput }));
      assert.equal(windowCount, windows.length);
      assert.ok(maxRelease < 1e-5 && maxDual < 1e-5 && maxWindow < 1e-5);
      if (simd) assert.ok(maxOutput < 1e-5);
      else assert.equal(maxOutput, 0);
    });
  }

  test('SIMD prepared detail matches both W1 star columns on the marathon chart', async t => {
    const bytes = await data('crowd-chart-model-20261009/osu/1443309.osu');
    assert.equal(sha256(bytes), '1022f1e408fcae61c784a7b0a390cd4b1f25a2720eaf86540207970c8c03b0ad');
    const { runtime } = await load('simd');
    try {
      const result = await runtime.infer(bytes, 1, { detail: true });
      const maxWindow = windowError('M', result);
      assert.equal(result.segments.length, 869);
      t.diagnostic(JSON.stringify({ marathonWindows: result.segments.length, maxWindow }));
      assert.ok(maxWindow < 1e-5);
    } finally { runtime.dispose(); }
  });
}
