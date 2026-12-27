import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { zipSync } from '../docs/vendor/fflate/fflate.mjs';
import { md5Hex } from '../docs/js/md5.js';
import { V5WorkerClient } from '../docs/js/v5/worker-client.js';
import { createWorkerHandler } from '../docs/js/v5/worker.js';
import { createV5Runtime } from '../docs/js/v5/wasm-loader.js';

function osu(title = 'A', keys = 4) {
  return new TextEncoder().encode([
    'osu file format v14', '[General]', 'Mode:3', '[Metadata]', 'Title:' + title, 'Artist:Test',
    'Creator:Mapper', 'Version:Hard', '[Difficulty]', 'CircleSize:' + keys, 'OverallDifficulty:8',
    '[TimingPoints]', '0,500,4,2,1,50,1,0', '[HitObjects]', '64,192,0,1,0,0:0:0:0:',
    '192,192,500,128,0,1000:0:0:0:0:',
  ].join('\r\n'));
}

const manifest = { model_version: 'v5-test', maps: {} };
const aborted = { name: 'AbortError' };
const deferred = () => Promise.withResolvers();

function harness(t, options = {}) {
  const requests = [], calls = [], prepared = [], released = [];
  const port = {
    postMessage(message, transfer) {
      const copy = structuredClone(message, { transfer });
      requests.push(copy);
      queueMicrotask(() => void handle(copy));
    },
    terminate() { this.onmessage = null; },
  };
  const handle = createWorkerHandler({
    postMessage: data => port.onmessage?.({ data: structuredClone(data) }),
    runtimeFactory: () => createV5Runtime({ abi: {
      prepareChart(bytes) {
        const id = md5Hex(bytes);
        prepared.push(id);
        return {
          async infer(rate, { detail, model }) {
            calls.push({ id, rate, detail, model });
            await options.beforeInfer?.({ id, rate, model });
            return {
              star_pub: rate + (model === 's17' ? 3 : 5), star_hm: 4, star_nat: 3.9,
              z_dan: model === 's17' ? 61 : 71, z_dan_pub: 12, v: [1, 2, 3, 4], s: 1, g: 0,
              segments: detail ? [{ start_ms: 0, end_ms: 1000, star_pub: 4 }] : undefined,
            };
          },
          dispose: () => released.push(id),
        };
      },
    } }),
    ...options,
  });
  const client = new V5WorkerClient({ worker: port, catalogOptions: { manifest: options.manifest || manifest } });
  t.after(() => client.close());
  return { client, requests, calls, prepared, released };
}

test('register once, reuse prepared chart for all rates, cache details and keep dual isolated', async t => {
  const { client, requests, calls, prepared, released } = harness(t);
  const bytes = osu(), md5 = md5Hex(bytes);
  const chart = await client.registerChart('a', bytes);
  assert.equal(chart.md5, md5);
  assert.equal(chart.n_obj, 2);
  assert.equal(chart.n_ln, 1);
  assert.equal(chart.duration, 1);
  assert.equal(chart.bpm, 120);
  for (const rate of [0.25, 1.01, 4]) {
    const r = await client.infer('a', rate);
    assert.equal(r.star_pub, rate + 3);
  }
  for (const rate of [0.24, 4.01, 1.001, Infinity, NaN, '1']) {
    await assert.rejects(client.infer('a', rate), { name: 'RangeError' });
  }
  const detail = await client.infer('a', 1.01, { detail: true });
  assert.equal(detail.segments.length, 1);
  assert.deepEqual(await client.infer('a', 1.01, { detail: true }), detail);
  const dual = await client.infer('a', 1.01, { dual: true });
  assert.equal(dual.star_pub, 5.01);
  assert.equal(dual.z_dan, 61);
  assert.equal(dual.mode, 'dual');
  assert.equal((await client.infer('a', 1.01)).mode, 'single');
  assert.equal(calls.length, 6);
  assert.deepEqual(prepared, [md5]);
  assert.deepEqual(requests.filter(m => m.bytes).map(m => m.op), ['register']);
  await client.registerChart('a', bytes);
  await client.infer('a', 1.01);
  assert.equal(calls.length, 6);
  await client.registerChart('a', osu('B'));
  assert.deepEqual(released, [md5]);
  await client.infer('a', 1.01);
  assert.equal(calls.length, 7);
});

test('new generation aborts old inference, stale reply cannot overwrite it; priority interrupts a pack', async t => {
  const entered = deferred(), resume = deferred();
  const { client, calls } = harness(t, { beforeInfer: async ({ id }) => {
    if (id === md5Hex(osu())) { entered.resolve(); await resume.promise; }
  } });
  await Promise.all(['A', 'B', 'C'].map(id => client.registerChart(id, osu(id))));
  const points = [];
  const batch = client.batch(['A', 'B', 'C'], 1, { onPoint: item => points.push(item) });
  await entered.promise;
  const stale = client.infer('B', 2);
  const current = client.infer('C', 1, { detail: true });
  await assert.rejects(stale, aborted);
  resume.resolve();
  assert.equal((await current).segments.length, 1);
  assert.deepEqual(await batch, points);
  assert.deepEqual(points.map(p => p.chartId), ['A', 'B', 'C']);
  assert.deepEqual(calls.map(c => c.id), ['A', 'C', 'B'].map(id => md5Hex(osu(id))));
  assert.deepEqual(calls.map(c => c.detail), [false, true, false]);
  assert.ok(!points[2].rating.segments);
});

test('replace an active chart safely and abort an in-flight rate change without freeing live memory', async t => {
  const entered = deferred(), resume = deferred();
  const { client, released, calls } = harness(t, { beforeInfer: async ({ id }) => {
    if (id === md5Hex(osu())) { entered.resolve(); await resume.promise; }
  } });
  await client.registerChart('focus', osu());
  const late = client.infer('focus', 1);
  await entered.promise;
  await client.registerChart('focus', osu('Changed'));
  assert.deepEqual(released, []);
  resume.resolve();
  await assert.rejects(late, aborted);
  assert.deepEqual(released, [md5Hex(osu())]);
  await client.infer('focus', 1);
  assert.equal(calls.at(-1).id, md5Hex(osu('Changed')));
});

test('selecting an already-rated difficulty does not rerun a total-only backend', async t => {
  let passes = 0;
  const { client } = harness(t, { runtimeFactory: () => ({
    supportsDetail: false,
    prepareChart: () => ({ infer() { passes++; return { star_pub: 5 }; } }),
  }) });
  await client.registerChart('a', osu());
  await client.batch(['a'], 1);
  assert.equal((await client.infer('a', 1, { detail: true })).star_pub, 5);
  assert.equal(passes, 1);
});

test('prepared LRU keeps the focus warm and recovers evicted handles from registered bytes', async t => {
  const { client, prepared, released, requests, calls } = harness(t, { preparedBudgetBytes: 2048 });
  const ids = ['A', 'B', 'C', 'D'];
  const [a, b, c, d] = ids.map(id => md5Hex(osu(id)));
  await Promise.all(ids.map(id => client.registerChart(id, osu(id))));
  await client.batch(['A', 'B'], 1);
  assert.deepEqual(released, []);
  await client.infer('A', 1); // A cache hit still marks the selected difficulty.
  await client.batch(['C', 'D'], 1);
  assert.deepEqual(released, [b, c]);
  await client.curve('A', [1, 1.01, 1.02]);
  assert.deepEqual(prepared, [a, b, c, d]);
  const passes = calls.length;
  assert.equal((await client.infer('B', 1)).star_pub, 4);
  assert.equal(calls.length, passes);
  await client.infer('B', 1.5);
  assert.deepEqual(prepared, [a, b, c, d, b]);
  assert.deepEqual(released, [b, c, d]);
  assert.equal(requests.filter(m => m.bytes).length, 4);
});

test('oversized background handle is released only after inference, never during an active call', async t => {
  const entered = deferred(), resume = deferred();
  const { client, prepared, released } = harness(t, {
    preparedBudgetBytes: 1,
    async beforeInfer({ id }) {
      if (id === md5Hex(osu('B'))) { entered.resolve(); await resume.promise; }
    },
  });
  await client.registerChart('A', osu());
  await client.registerChart('B', osu('B'));
  await client.infer('A', 1);
  const batch = client.batch(['B'], 1);
  await entered.promise;
  const focused = client.infer('A', 2);
  assert.deepEqual(released, []);
  resume.resolve();
  await Promise.all([batch, focused]);
  assert.deepEqual(released, [md5Hex(osu('B'))]);
  assert.equal(prepared.length, 2);
});

test('over a thousand registered difficulties keep bounded native handles and all computed totals', async t => {
  let active = 0, peak = 0, passes = 0;
  const { client } = harness(t, {
    preparedBudgetBytes: 4096,
    runtimeFactory: () => ({
      prepareChart() {
        peak = Math.max(peak, ++active);
        return { infer() { passes++; return { star_pub: 4 }; }, dispose() { active--; } };
      },
    }),
  });
  const files = Array.from({ length: 1001 }, (_, i) => ({ name: i + '.osu', bytes: osu('song ' + i) }));
  const { charts } = await client.importFiles(files);
  const ids = charts.map(c => c.chartId);
  assert.equal((await client.batch(ids, 1)).length, 1001);
  assert.ok(peak > 1 && peak <= 4);
  assert.equal((await client.batch(ids, 1)).filter(row => row.rating.star_pub === 4).length, 1001);
  assert.equal(passes, 1001);
  await client.importFiles([{ name: 'new.osu', bytes: osu('new') }]);
  assert.equal(active, 0);
});

test('a running curve and pack both make progress before either completes', async t => {
  const entered = deferred(), resume = deferred();
  const { client, calls } = harness(t, { beforeInfer: async ({ rate }) => {
    if (rate === 0.25) { entered.resolve(); await resume.promise; }
    await new Promise(resolve => setTimeout(resolve, 2));
  } });
  const ids = ['A', 'B', 'C', 'D'];
  await Promise.all(ids.map(id => client.registerChart(id, osu(id))));
  const curve = client.curve('A', [0.25, 0.3, 0.4, 0.5, 0.6, 0.7]);
  await entered.promise;
  const batch = client.batch(ids, 1);
  await new Promise(resolve => setTimeout(resolve, 0));
  resume.resolve();
  await Promise.all([curve, batch]);
  const rates = calls.map(call => call.rate);
  assert.ok(rates.indexOf(1) < rates.indexOf(0.7));
  assert.ok(rates.indexOf(0.3) < rates.lastIndexOf(1));
});

test('cancel a streaming curve, reuse completed points and do not interrupt another scope', async t => {
  const { client, calls } = harness(t);
  await client.registerChart('a', osu());
  const seen = [];
  const curve = client.curve('a', [1, 1.1, 1.2], { onPoint(item) {
    seen.push(item.rate);
    client.cancel('curve');
  } });
  await assert.rejects(curve, aborted);
  assert.deepEqual(seen, [1]);
  const results = await client.curve('a', [1, 1.1, 1.2]);
  assert.deepEqual(results.map(row => row.rating.star_pub), [4, 4.1, 4.2]);
  assert.deepEqual(calls.map(call => call.rate), [1, 1.1, 1.2]);
  const history = client.infer('a', 1.5, { scope: 'history' });
  const focused = client.infer('a', 1.6);
  assert.equal((await focused).star_pub, 4.6);
  assert.equal((await history).star_pub, 4.5);
});

test('unzip/filter in worker, isolate history, replace atomically and search incrementally', async t => {
  const { client, prepared } = harness(t);
  const pack = zipSync({
    'nested/A.osu': osu(), 'B.OSU': osu('B'), 'bad.osu': osu('7K', 7), 'audio.ogg': new Uint8Array(600),
    '__MACOSX/ignored.osu': osu('ignored'),
  });
  const result = await client.importFiles([
    { file: { name: 'charts.OSZ', bytes: pack } }, { name: 'same.osu', bytes: osu() },
    { name: 'broken.osz', bytes: new Uint8Array(55) },
  ]);
  assert.equal(result.skipped, 3);
  assert.equal(result.charts.length, 2);
  assert.deepEqual(prepared, []);
  assert.deepEqual((await client.search('TeSt MaPper')).map(r => r.title), ['A', 'B']);
  assert.equal((await client.search('', { offset: 1, limit: 1 }))[0].title, 'B');
  await client.importFiles([{ name: 'C.osu', bytes: osu('C') }], { replace: false });
  const history = await client.importFiles([{ name: 'D.osu', bytes: osu('D') }], { replace: false, scope: 'history' });
  await client.importFiles([{ name: 'bad.osu', bytes: osu('5K', 5) }]);
  assert.equal((await client.search('')).length, 3);
  await client.importFiles([{ name: 'E.osu', bytes: osu('E') }]);
  assert.deepEqual((await client.search('')).map(c => c.title), ['E']);
  assert.equal((await client.infer(history.charts[0].chartId, 1, { scope: 'history' })).star_pub, 4);
});

test('directory handles traverse in the worker and cancellation preserves the previous set', async () => {
  const read = [], messages = [], entered = deferred(), resume = deferred();
  const handle = createWorkerHandler({ postMessage: m => messages.push(m) });
  function file(name) {
    return { kind: 'file', name, async getFile() {
      read.push(name);
      if (name === 'slow.osu') { entered.resolve(); await resume.promise; }
      return new File([osu(name)], name);
    } };
  }
  function directory(...entries) {
    return { kind: 'directory', name: 'Songs', async *values() { yield* entries; } };
  }
  const request = { op: 'import', scope: 'import', replace: true };
  await handle({ ...request, id: 1, files: [directory(file('song.mp3'), directory(file('first.osu')))] });
  assert.deepEqual(read, ['first.osu']);
  const work = handle({ ...request, id: 2, files: [directory(file('slow.osu'), file('second.osu'))] });
  await entered.promise;
  await handle({ op: 'cancel', scope: 'import' });
  resume.resolve();
  await work;
  assert.deepEqual(read, ['first.osu', 'slow.osu']);
  assert.equal(messages.at(-1).name, 'AbortError');
  await handle({ op: 'search', id: 3, scope: 'search', query: '' });
  assert.deepEqual(messages.at(-1).value.map(c => c.title), ['first.osu']);
});

test('catalog-only search, sparse rates, imports and mixed curves with no synthetic interpolation', async t => {
  const md5 = md5Hex(osu());
  const { client, calls } = harness(t, { manifest: { ...manifest, maps: {
    [md5]: { artist: 'M', title: 'Title', nm: { star_pub: 9 }, dt: { star_pub: 10 } },
  } } });
  const [row] = await client.search('title', { catalog: true, withCurve: true });
  assert.equal(row.chartId, md5);
  assert.deepEqual(row.curve, [{rate:1,star_pub:9},{rate:1.5,star_pub:10}]);
  assert.equal((await client.infer(row.chartId, 1, { detail: true })).star_pub, 9);
  await assert.rejects(client.infer(row.chartId, 1.1), /导入/);
  const points = await client.curve(md5, [1, 1.1, 1.5]);
  assert.deepEqual(points.map(p => p.rating.star_pub), [9, 10]);
  assert.deepEqual((await client.catalogCurve(md5)).map(p => p.rate), [1, 1.5]);
  const rows = await client.lookupMany([{ md5, rate: 1 }, { md5, rate: 2 }]);
  assert.equal(rows[0].source, 'catalog');
  assert.equal(rows[1], null);
  await client.importFiles([{ name: 'A.osu', bytes: osu() }]);
  assert.equal((await client.infer(md5, 1, { catalog:true })).star_pub, 9);
  assert.equal(calls.length, 0);
  assert.equal((await client.batch([md5], 1))[0].rating.star_pub, 9);
  const mixed = await client.curve(md5, [1, 1.1, 1.5]);
  assert.deepEqual(mixed.map(p => p.rating.star_pub), [9, 4.1, 10]);
  assert.deepEqual(calls.map(c => c.rate), [1.1]);
});

test('asset failure is shared by the whole pack and curve, legacy uses the original bytes on demand', async t => {
  let starts = 0;
  const { client } = harness(t, {
    runtimeFactory() { starts++; throw new Error('offline'); },
    legacy(bytes, rate, { model, od }) { return { md5: md5Hex(bytes), rate, model, od }; },
  });
  await client.registerChart('a', osu());
  await client.registerChart('b', osu('B'));
  const batch = await client.batch(['a', 'b'], 1);
  const curve = await client.curve('a', [0.25, 1, 4]);
  assert.equal(starts, 1);
  assert.ok([...batch, ...curve].every(r => r.error.includes('资源') && !r.rating));
  assert.deepEqual(await client.legacy('a', 1, { model: 'v4', od: 7 }), {
    md5: md5Hex(osu()), rate: 1, model: 'v4', od: 7,
  });
  client.close();
  await assert.rejects(client.search(''), /关闭/);
});

test('real worker thread transfers the source buffer once and retains bytes across messages', async t => {
  const module = new URL('../docs/js/v5/worker.js', import.meta.url);
  const code = `
    import { parentPort } from 'node:worker_threads';
    import { createWorkerHandler } from '${module}';
    const handle = createWorkerHandler({
      postMessage: m => parentPort.postMessage(m),
      runtimeFactory: () => ({ prepareChart: bytes => ({ infer: rate => ({ star_pub: bytes.length * rate }) }) }),
    });
    parentPort.on('message', handle);
  `;
  const thread = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)));
  const worker = { postMessage: (...args) => thread.postMessage(...args), terminate: () => thread.terminate() };
  thread.on('message', data => worker.onmessage({ data }));
  thread.on('error', error => worker.onerror(error));
  const client = new V5WorkerClient({ worker, catalogOptions: { manifest } });
  t.after(() => client.close());
  const bytes = osu(), length = bytes.length;
  const chart = await client.registerChart('a', bytes, { transfer: true });
  assert.equal(bytes.byteLength, 0);
  assert.equal(chart.chartId, 'a');
  const points = await client.curve('a', [0.25, 1, 4]);
  assert.deepEqual(points.map(p => p.rating.star_pub), [length / 4, length, length * 4]);
});
