import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { supportsSIMD, createV5Runtime, fetchCachedBytes } from '../docs/js/v5/wasm-loader.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const base = 'https://local.invalid/v5/';
const chartBytes = Uint8Array.of(7, 8, 9);
const models = {
  s17: [6.125, 4, 5, 93, 99, -1, 2, 3, 4, 1, 0.75],
  s29: [6.375, 10, 11, 995, 965, 4, 3, 2, 1, 1.5, 0.5],
};

test('SIMD probe has a valid 10-byte SIMD code section and a scalar fallback', () => {
  assert.equal(supportsSIMD(), true);
  let probe;
  assert.equal(supportsSIMD({ validate(bytes) { probe = bytes; return false; } }), false);
  assert.deepEqual([...probe.slice(-10)], [10, 8, 1, 6, 0, 65, 0, 253, 15, 11]);
  assert.equal(supportsSIMD({ validate() { throw new Error('not implemented'); } }), false);
  assert.equal(supportsSIMD(null), false);
});

test('Cache API: version and SHA-256 isolate each asset, corrupted hits are refetched and verified', async () => {
  const map = new Map(), url = base + 'asset.bin';
  let data = Uint8Array.of(1, 2, 3), requests = 0;
  const options = {
    version: 'r1', sha256: hash(data),
    fetch: async request => { requests++; assert.equal(request, url); return new Response(data); },
    cacheStorage: { open: async () => ({
      match: async key => map.get(key)?.clone(),
      put: async (key, response) => { map.set(key, response.clone()); },
    }) },
  };
  const load = extra => fetchCachedBytes(url, { ...options, ...extra });
  assert.deepEqual(await load(), data);
  assert.deepEqual(await load(), data);
  assert.equal(requests, 1);
  const [key] = map.keys();
  assert.equal(new URL(key).searchParams.get('__v5_version'), 'r1');
  assert.equal(new URL(key).searchParams.get('__v5_sha256'), options.sha256);
  map.set(key, new Response('corrupt'));
  assert.deepEqual(await load(), data);
  assert.equal(requests, 2);
  assert.deepEqual(await load({ version: 'r2' }), data);
  assert.equal(requests, 3);
  data = Uint8Array.of(4, 5, 6);
  assert.deepEqual(await load({ sha256: hash(data) }), data);
  assert.equal(requests, 4);
  await assert.rejects(load({ version: 'r3' }), /SHA-256/);
  assert.equal(map.size, 3);
  assert.deepEqual(await load({ version: 'r4', sha256: undefined }), data);
  assert.deepEqual(await load({ version: 'r4', sha256: undefined }), data);
  assert.equal(requests, 6);
  const blocked = { open() { throw new Error('private browsing'); } };
  assert.deepEqual(await load({ cacheStorage: blocked, sha256: hash(data) }), data);
  await assert.rejects(load({ cacheStorage: blocked }), /SHA-256/);
});

test('injected ABI keeps the s17 companion separate and averages only public stars', async () => {
  const calls = [];
  const runtime = await createV5Runtime({
    abi: { infer(bytes, rate, { model, detail }) {
      assert.deepEqual(bytes, chartBytes);
      calls.push({ rate, model, detail });
      return models[model];
    } },
    fetch() { assert.fail('mock must not download a model'); },
  });
  const result = await runtime.infer(chartBytes, 0.25, { detail: true, dual: true });
  assert.equal(result.mode, 'dual');
  assert.equal(result.star_pub, 6.25);
  assert.equal(result.star_hm, 4);
  assert.equal(result.star_nat, 5);
  assert.equal(result.z_dan, 93);
  assert.equal(result.z_dan_pub, 99);
  assert.deepEqual(result.v, [-1, 2, 3, 4]);
  assert.equal(result.s, 1);
  assert.equal(result.g, 0.75);
  assert.ok(result.elapsed_ms >= 0);
  assert.deepEqual(calls, [
    { rate: 0.25, model: 's17', detail: true }, { rate: 0.25, model: 's29', detail: false },
  ]);
  assert.equal((await runtime.infer(chartBytes.buffer, 4)).star_pub, 6.125);
  assert.equal(calls.length, 3);
  for (const rate of [0.24, 4.01, Infinity, NaN, '1.0']) {
    await assert.rejects(runtime.infer(chartBytes, rate), RangeError);
  }
  await assert.rejects(runtime.infer(new Uint8Array()), TypeError);
  runtime.dispose();
  await assert.rejects(runtime.infer(chartBytes), /释放/);
});

// Simulate a growing Emscripten memory with the exact v5-release-r1 out11.
function nativeFixture() {
  const live = new Set(), destroyed = [], inputs = [], urls = [];
  let next = 8, heap = new Uint8Array(8192);
  const module = {
    get HEAPU8() { return heap; },
    _malloc(size) {
      const ptr = next;
      next += Math.ceil(size / 8) * 8;
      if (next > heap.length) {
        const old = heap;
        heap = new Uint8Array(next * 2);
        heap.set(old);
      }
      live.add(ptr);
      return ptr;
    },
    _free(ptr) { assert.ok(live.delete(ptr), 'unknown or double free'); },
    _ssm_create(ptr, len) {
      assert.equal(len, 1);
      return heap[ptr];
    },
    _ssm_destroy(handle) { destroyed.push(handle); },
    _ssm_infer(handle, ptr, len, rate, out) {
      assert.deepEqual(heap.slice(ptr, ptr + len), chartBytes);
      inputs.push(ptr);
      if (rate === 2) return -1;
      heap = heap.slice(); // invalidate any cached HEAP view
      new Float64Array(heap.buffer, out, 11).set(models['s' + handle]);
      return 0;
    },
    _ssm_last_error() { return 1; },
    UTF8ToString() { return 'invalid chart'; },
  };
  const entry = seed => ({
    file: 'model-' + seed + '.bin', sha256: hash(Uint8Array.of(seed)), bytes: 1,
  });
  const options = {
    wasmBaseUrl: base.slice(0, -1),
    moduleFactory: async ({ wasmBinary }) => {
      assert.deepEqual(wasmBinary, Uint8Array.of(0));
      return module;
    },
    manifest: { version: 1, models: { s17_g1_4ax: entry(17), s29_g1_4ax: entry(29) } },
    async fetch(url) {
      urls.push(url);
      return new Response(Uint8Array.of(url.endsWith('.wasm') ? 0 : url.endsWith('17.bin') ? 17 : 29));
    },
  };
  return { options, module, live, destroyed, inputs, urls };
}

test('release ABI retains one input, recovers after a bad chart and lazily shares s29', async () => {
  const { options, live, inputs, urls, destroyed } = nativeFixture();
  const runtime = await createV5Runtime(options);
  assert.equal(runtime.supportsDetail, false);
  assert.deepEqual(urls, [base + 'ssm_v5_fp32_simd.wasm', base + 'model-17.bin']);
  assert.equal(live.size, 0);
  const chart = await runtime.prepareChart(chartBytes);
  assert.equal(live.size, 1);
  const single = await chart.infer(0.75, { detail: true });
  assert.equal(single.mode, 'single');
  assert.equal(single.segments, undefined);
  await assert.rejects(chart.infer(2), /invalid chart/);
  assert.equal(urls.length, 2);
  const dual = await Promise.all([1, 1.5].map(rate => chart.infer(rate, { dual: true })));
  assert.deepEqual(dual.map(x => x.star_pub), [6.25, 6.25]);
  assert.equal(urls.length, 3);
  assert.equal(urls.at(-1), base + 'model-29.bin');
  assert.equal(new Set(inputs).size, 1);
  assert.equal(live.size, 1);
  runtime.dispose();
  chart.dispose();
  runtime.dispose();
  assert.deepEqual(destroyed, [17, 29]);
  assert.equal(live.size, 0);
  await assert.rejects(chart.infer(1), /释放/);
});

test('cache-only workers verify warm assets and never download on misses or corruption', async () => {
  const { options, urls } = nativeFixture();
  const map = new Map();
  options.cacheStorage = { open: async () => ({
    match: async key => map.get(key)?.clone(),
    put: async (key, response) => map.set(key, response.clone()),
  }) };
  const helper = () => createV5Runtime({ ...options, cacheOnly: true });
  const miss = { code: 'V5_ASSET', message: /缓存不可用/ };
  await assert.rejects(helper(), miss);
  assert.equal(urls.length, 0);
  const resident = await createV5Runtime(options);
  const worker = await helper();
  try {
    const single = await worker.infer(chartBytes);
    assert.equal(single.star_pub, models.s17[0]);
    await assert.rejects(worker.infer(chartBytes, 1, { dual: true }), miss);
    const weightKey = [...map.keys()].find(key => key.includes('model-17.bin'));
    assert.ok(weightKey);
    map.set(weightKey, new Response(Uint8Array.of(18)));
    await assert.rejects(helper(), miss);
    await assert.rejects(createV5Runtime({ ...options, cacheOnly: true, cacheStorage: null }), miss);
    assert.deepEqual(urls, [base + 'ssm_v5_fp32_simd.wasm', base + 'model-17.bin']);
  } finally {
    resident.dispose();
    worker.dispose();
  }
});

test('uncacheable assets bootstrap independent helpers without redownloading or sharing s29', async () => {
  const { options, urls } = nativeFixture();
  const assets = new Map();
  const resident = await createV5Runtime({
    ...options, onUncached: (url, bytes) => assets.set(url, bytes),
    cacheStorage: { open: async () => ({ match() {}, put() { throw Error('quota'); } }) },
  });
  try {
    await resident.infer(chartBytes, 1, { dual: true });
    assert.deepEqual([...assets.keys()], [base + 'ssm_v5_fp32_simd.wasm', base + 'model-17.bin']);
    for (let i = 0; i < 2; i++) {
      const helperAssets = structuredClone(assets);
      const worker = await createV5Runtime({ ...options, cacheOnly: true, cacheStorage: null, helperAssets });
      try {
        assert.equal(helperAssets.size, 0);
        assert.equal((await worker.infer(chartBytes)).star_pub, models.s17[0]);
      } finally { worker.dispose(); }
    }
    assets.get(base + 'model-17.bin')[0]++;
    await assert.rejects(createV5Runtime({ ...options, cacheOnly: true, helperAssets: assets }),
      { code: 'V5_ASSET', message: /SHA-256/ });
    assert.equal(urls.length, 3);
  } finally { resident.dispose(); }
});

test('scalar ABI parses once and exposes optional detail without leaking buffers', async () => {
  const { options, module, live, urls } = nativeFixture();
  let preparations = 0, releases = 0;
  module._ssm_prepare_chart = (ptr, len) => {
    assert.deepEqual(module.HEAPU8.slice(ptr, ptr + len), chartBytes);
    preparations++;
    return 55;
  };
  module._ssm_destroy_chart = id => { assert.equal(id, 55); releases++; };
  module._ssm_infer_prepared = (handle, id, rate, out) => {
    assert.equal(id, 55);
    new Float64Array(module.HEAPU8.buffer, out, 11).set(models['s' + handle]);
    return 0;
  };
  module._ssm_infer_prepared_detail = (handle, id, rate, out, buf, capacity, count, best) => {
    assert.ok(capacity >= 3);
    module._ssm_infer_prepared(handle, id, rate, out);
    new Float64Array(module.HEAPU8.buffer, buf, 18).set([
      0, 10000, 6, 5, 17, 0, 5000, 15000, 8, 6, 3, 1, 10000, 20000, NaN, NaN, 0, 1,
    ]);
    new Int32Array(module.HEAPU8.buffer, count, 1)[0] = 3;
    new Int32Array(module.HEAPU8.buffer, best, 1)[0] = 0;
    return 0;
  };
  const runtime = await createV5Runtime({ ...options, simd: false });
  assert.equal(runtime.supportsDetail, true);
  assert.equal(urls[0], base + 'ssm_v5_fp32_scalar.wasm');
  const chart = await runtime.prepareChart(chartBytes);
  await chart.infer(1.5);
  const detail = await chart.infer(1, { detail: true, dual: true });
  assert.equal(detail.star_pub, 6.25);
  assert.deepEqual(detail.segments, [
    { start_ms: 0, end_ms: 10000, star_pub: 6, star_hm: 5, nObj: 17, sparse: false, hardest: true },
    { start_ms: 5000, end_ms: 15000, star_pub: 8, star_hm: 6, nObj: 3, sparse: true, hardest: false },
    { start_ms: 10000, end_ms: 20000, star_pub: null, star_hm: null, nObj: 0, sparse: true, hardest: false },
  ]);
  assert.equal(preparations, 1);
  chart.dispose();
  runtime.dispose();
  assert.equal(releases, 1);
  assert.equal(live.size, 0);
});

test('W1 ssm_infer_detail uses its nine-argument ABI and retries a short buffer', async () => {
  const { options, module, live } = nativeFixture();
  let calls = 0;
  module._ssm_infer_detail = (handle, ptr, len, rate, out, buf, capacity, count, best) => {
    calls++;
    const n = 1100;
    new Int32Array(module.HEAPU8.buffer, count, 1)[0] = n;
    new Int32Array(module.HEAPU8.buffer, best, 1)[0] = capacity < n ? -1 : n - 1;
    if (capacity < n) return 1;
    const rows = new Float64Array(module.HEAPU8.buffer, buf, n * 6);
    for (let i = 0; i < n; i++) rows.set([i * 5000, i * 5000 + 10000, i / 100, i / 110, 8, 0], 6 * i);
    return module._ssm_infer(handle, ptr, len, rate, out);
  };
  const runtime = await createV5Runtime(options);
  const result = await runtime.infer(chartBytes, 1, { detail: true });
  assert.equal(result.segments.length, 1100);
  assert.equal(result.segments.at(-1).hardest, true);
  assert.equal(result.segments.at(-1).star_pub, 10.99);
  assert.equal(calls, 2);
  assert.equal(live.size, 0);
  runtime.dispose();
});

test('network and verification failures reject with V5_ASSET and a failed s29 load can retry', async () => {
  const { options, live } = nativeFixture();
  await assert.rejects(createV5Runtime({ ...options, fetch: async () => new Response(null, { status: 404 }) }),
    { code: 'V5_ASSET', message: /404/ });
  let bad = true;
  const runtime = await createV5Runtime({ ...options, fetch: url => {
    if (bad && url.endsWith('29.bin')) return new Response(Uint8Array.of(0));
    return options.fetch(url);
  } });
  await assert.rejects(runtime.infer(chartBytes, 1, { dual: true }), { code: 'V5_ASSET', message: /SHA-256/ });
  assert.equal(live.size, 0);
  bad = false;
  assert.equal((await runtime.infer(chartBytes, 1, { dual: true })).star_pub, 6.25);
  runtime.dispose();
  assert.equal(live.size, 0);
});

test('bundled W3 SIMD and scalar assets pass the release two-note check and recover after invalid input', async () => {
  const bytes = Buffer.from([
    'osu file format v14', '[General]', 'Mode: 3', '[Difficulty]', 'CircleSize: 4', 'OverallDifficulty: 8',
    '[HitObjects]', '64,192,1000,1,0,0:0:0:0:', '192,192,1200,1,0,0:0:0:0:', '',
  ].join('\n'));
  const duals = [];
  for (const simd of [true, false]) {
    const downloads = [];
    const runtime = await createV5Runtime({ simd, fetch: async url => {
      downloads.push(url.split('/').at(-1));
      return new Response(await readFile(new URL(url)));
    } });
    try {
      await assert.rejects(runtime.infer(Buffer.from('bad')), /header/);
      const single = await runtime.infer(bytes);
      assert.ok(Math.abs(single.star_pub - 1.100645) < 1e-6);
      assert.deepEqual(downloads, [
        'ssm_v5_fp32_' + (simd ? 'simd' : 'scalar') + '.wasm', 'weights_s17_g1_4ax_pub_fp32.bin',
      ]);
      const dual = await runtime.infer(bytes, 1, { dual: true });
      assert.equal(dual.z_dan_pub, single.z_dan_pub);
      assert.equal(downloads.at(-1), 'weights_s29_g1_4ax_pub_fp32.bin');
      duals.push(dual.star_pub);
    } finally { runtime.dispose(); }
  }
  assert.ok(Math.abs(duals[0] - duals[1]) < 1e-5);
});
