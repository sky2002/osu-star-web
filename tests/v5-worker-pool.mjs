import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { md5Hex } from '../docs/js/md5.js';
import { V5WorkerClient } from '../docs/js/v5/worker-client.js';
import { createWorkerHandler } from '../docs/js/v5/worker.js';

const chart = name => new TextEncoder().encode([
  'osu file format v14', '[General]', 'Mode:3', '[Metadata]', 'Title:' + name,
  '[Difficulty]', 'CircleSize:4', 'OverallDifficulty:8', '[HitObjects]',
  '64,192,1000,1,0,0:0:0:0:', '192,192,1500,1,0,0:0:0:0:',
].join('\r\n'));
const rates = [1, .75, 1.25, .5, 1.5, 1.75, 2, 2.25, 2.5];
const rating = (md5, rate) => ({ md5, star_pub: rate + 4, mode: 'single' });

async function until(condition) {
  const end = performance.now() + 2500;
  while (!condition()) {
    assert.ok(performance.now() < end, 'Timed out waiting for ' + condition);
    await delay(2);
  }
}

// Exercise both ends of the real protocol. Only the private WASM calls are
// simulated. A held helper can finish out of order, even after termination.
function harness(t, { cores = 16, memory, idle = 150, hold = false, fail = false,
  catalog = {}, ready } = {}) {
  t.mock.getter(globalThis, 'navigator', () => ({ hardwareConcurrency: cores, deviceMemory: memory }));
  const workers = [], jobs = [], resident = [], starts = [];
  const port = {
    postMessage(message, transfer) {
      const request = structuredClone(message, { transfer });
      queueMicrotask(() => void handle(request));
    },
    terminate() { this.onmessage = null; },
  };
  const handle = createWorkerHandler({
    postMessage: data => port.onmessage?.({ data: structuredClone(data) }),
    catalogFactory: () => ({ curve: async () => [], lookupMany: async () => [], ...catalog }),
    async runtimeFactory(options) {
      starts.push(options);
      await ready;
      return {
        supportsDetail: true,
        prepareChart(bytes) {
          const md5 = md5Hex(bytes);
          return { infer(rate, { detail, dual }) {
            resident.push({ md5, rate, detail, dual });
            return { ...rating(md5, rate), mode: dual ? 'dual' : 'single', segments: detail ? [{}] : undefined };
          } };
        },
      };
    },
    helperIdleMs: idle,
    helperFactory() {
      const worker = {
        postMessage(message, transfer) {
          const data = structuredClone(message, { transfer });
          const receive = this.onmessage;
          const finish = (result = { rating: rating(data.md5, data.rate) }) => receive({ data: result });
          jobs.push({ worker, ...data, finish });
          if (fail) queueMicrotask(() => finish({ error: 'cache unavailable', code: 'V5_ASSET' }));
          else if (!hold) queueMicrotask(() => finish());
        },
        terminate() { this.stopped = true; },
      };
      workers.push(worker);
      return worker;
    },
  });
  const client = new V5WorkerClient({ worker: port, runtimeOptions: { simd: true } });
  t.after(() => client.close());
  return { client, workers, jobs, resident, starts };
}

test('catalog hits, single speeds and packs with only one real miss never create helpers', async t => {
  const { client, workers, starts, resident } = harness(t, { catalog: {
    curve: async () => rates.map(rate => ({ rate, star_pub: 6 })),
    lookupMany: async rows => rows.map(({rate}) => rate === 1 ? { star_pub: 7 } : null),
  } });
  const ids = ['A', 'B', 'C', 'D'];
  await Promise.all(ids.map(id => client.registerChart(id, chart(id))));
  assert.ok((await client.curve('A', rates)).every(p => p.rating.source === 'catalog'));
  assert.ok((await client.batch(ids)).every(p => p.rating.star_pub === 7));
  assert.equal(starts.length, 0);
  await client.curve('A', [1.02]);
  await client.batch([ids[0]], 1.03);
  await client.batch([ids[0], ids[1], ids[1]], 1.03);
  assert.equal(resident.length, 3);
  assert.equal(workers.length, 0);
});

for (const [cores, memory] of [[16, 2], [2, 8], [1, 4], [0, undefined]]) {
  test(`use only the resident on constrained devices (${cores} cores, ${memory} GiB)`, async t => {
    const { client, workers, resident } = harness(t, { cores, memory });
    const ids = ['A', 'B', 'C'];
    await Promise.all(ids.map(id => client.registerChart(id, chart(id))));
    assert.deepEqual((await client.curve('A', rates)).map(p => p.rate), rates);
    assert.deepEqual((await client.batch(ids)).map(p => p.chartId), ids);
    assert.equal(workers.length, 0);
    assert.equal(resident.length, rates.length + 2);
  });
}

test('two misses start two helpers, then larger packs grow the same pool up to eight', async t => {
  const { client, workers, jobs, resident } = harness(t, { memory: 8, hold: true });
  const ids = Array.from({ length: 13 }, (_, i) => String(i));
  await Promise.all(ids.map(id => client.registerChart(id, chart(id))));
  for (const [start, count] of [[0, 2], [2, 3], [5, 8]]) {
    const slice = ids.slice(start, start + count);
    const sent = [];
    const result = client.batch(slice, 1, { onPoint: p => sent.push(p.chartId) });
    await until(() => jobs.length >= start + count);
    assert.equal(workers.length, count);
    for (const job of jobs.slice(start).reverse()) job.finish();
    assert.deepEqual((await result).map(p => p.rating.md5), slice.map(id => md5Hex(chart(id))));
    assert.deepEqual(sent, slice);
  }
  assert.equal(resident.length, 0);
});

for (const [cores, memory, expected] of [[16, 8, 8], [8, 8, 7], [16, 4, 2], [4, undefined, 3], [16, undefined, 4]]) {
  test(`curve respects CPU and memory limits (${cores} cores, ${memory} GiB)`, async t => {
    const { client, workers, jobs, resident } = harness(t, { cores, memory, hold: true });
    const bytes = chart('A');
    const { md5 } = await client.registerChart('A', bytes, { transfer: true });
    assert.equal(bytes.byteLength, 0);
    const seen = [];
    const result = client.curve('A', rates, { onPoint: p => seen.push(p) });
    await until(() => jobs.length >= expected);
    assert.equal(workers.length, expected);
    assert.equal(new Set(jobs.map(j => j.worker)).size, expected);
    // Hold the first response while other lanes drain their queues.
    for (let i = expected > 1 ? 1 : 0; i < rates.length; i++) {
      await until(() => jobs.length > i);
      jobs[i].finish();
    }
    if (expected > 1) jobs[0].finish();
    const points = await result;
    assert.deepEqual(points, seen);
    assert.deepEqual(points.map(p => p.rate), rates);
    assert.deepEqual(points.map(p => p.rating.star_pub), rates.map(r => 4 + r));
    assert.equal(jobs.length, rates.length);
    assert.equal(workers.length, expected);
    for (const worker of workers) {
      const sent = jobs.filter(j => j.worker === worker);
      assert.equal(sent[0].runtimeOptions.cacheOnly, true);
      assert.equal(sent[0].runtimeOptions.simd, true);
      assert.equal(md5Hex(sent[0].bytes), md5);
      assert.ok(sent.slice(1).every(j => !j.bytes && !j.runtimeOptions));
    }
    assert.deepEqual(await client.curve('A', rates), points);
    assert.equal((await client.infer('A', 1)).star_pub, 5);
    assert.equal(resident.length, 0);
    assert.equal((await client.infer('A', 1, { detail: true })).segments.length, 1);
    assert.equal((await client.infer('A', 1, { dual: true })).mode, 'dual');
    assert.equal(resident.length, 2);
    assert.equal(jobs.length, rates.length);
  });
}

test('batch waits for one cold asset load, maps mixed results in order and retires idle workers', async t => {
  const ready = Promise.withResolvers();
  const { client, workers, jobs, starts } = harness(t, { idle: 30, ready: ready.promise,
    catalog: { lookupMany: async () => [null, { star_pub: 8 }, null, null] } });
  const files = ['A', 'B', 'C', 'D'].map(id => ({ name: id + '.osu', bytes: chart(id) }));
  const { charts } = await client.importFiles(files);
  const ids = charts.map(c => c.chartId);
  const batch = client.batch(ids);
  await until(() => starts.length > 0);
  assert.equal(jobs.length, 0);
  const foreground = client.infer(ids[1], 1.1, { detail: true });
  ready.resolve();
  const [points] = await Promise.all([batch, foreground]);
  assert.equal(starts.length, 1);
  assert.equal(jobs.length, 3);
  assert.deepEqual(points.map(p => p.chartId), ids);
  assert.deepEqual(points.map(p => p.rating.md5), [ids[0], undefined, ids[2], ids[3]]);
  assert.equal(points[1].rating.source, 'catalog');
  assert.ok(jobs.every(j => j.md5 === md5Hex(j.bytes)));
  await until(() => workers.every(w => w.stopped));
  assert.deepEqual(await client.batch(ids), points);
  assert.equal(jobs.length, 3);
  await client.batch(ids, 1.25);
  assert.equal(jobs.length, 6);
  assert.equal(starts.length, 1);
});

test('replacement and explicit cancellation preempt running helpers and discard late replies', async t => {
  const { client, jobs, workers } = harness(t, { hold: true, memory: 4 });
  await client.registerChart('A', chart('A'));
  await client.registerChart('B', chart('B'));
  const stale = [];
  const first = client.curve('A', rates, { onPoint: point => stale.push(point) });
  await until(() => jobs.length === 2);
  const second = client.curve('B', [1, 2]);
  await assert.rejects(first, { name: 'AbortError' });
  await until(() => jobs.length === 4);
  assert.ok(jobs.slice(0, 2).every(j => j.worker.stopped));
  for (const job of jobs) job.finish();
  assert.ok((await second).every(p => p.rating.md5 === md5Hex(chart('B'))));
  assert.deepEqual(stale, []);
  const next = client.curve('A', rates);
  await until(() => jobs.length === 6);
  client.cancel('curve');
  await assert.rejects(next, { name: 'AbortError' });
  await until(() => workers.every(w => w.stopped));
  assert.deepEqual(jobs.slice(-2).map(j => j.rate).sort(), rates.slice(0, 2).sort());
});

test('a curve and a pack share one cap and cancelling either leaves the other scope alive', async t => {
  const { client, jobs, workers } = harness(t, { hold: true });
  const ids = ['B', 'C', 'D', 'E'];
  await Promise.all(['A', ...ids].map(id => client.registerChart(id, chart(id))));
  const curve = client.curve('A', [1, 2]);
  await until(() => jobs.length === 2);
  const pack = client.batch(ids);
  await until(() => jobs.length >= 4);
  assert.equal(workers.length, 4);
  client.cancel('curve');
  await assert.rejects(curve, { name: 'AbortError' });
  await until(() => jobs.length === 6);
  assert.equal(workers.filter(w => !w.stopped).length, 4);
  for (const job of jobs.slice(2).reverse()) {
    assert.ok(!job.worker.stopped);
    job.finish();
  }
  const results = await pack;
  assert.deepEqual(results.map(p => p.rating.md5), ids.map(id => md5Hex(chart(id))));
});

test('a batch and curve share the same original-speed calculation across cancellation', async t => {
  const { client, jobs, workers } = harness(t, { memory: 8, hold: true });
  const ids = ['A', 'B', 'C'];
  await Promise.all(ids.map(id => client.registerChart(id, chart(id))));
  const curve = client.curve('A', [1, 1.5]);
  await until(() => jobs.length === 2);
  const batch = client.batch(ids);
  await until(() => jobs.some(j => j.md5 === md5Hex(chart('C'))));
  assert.equal(jobs.length, 4);
  client.cancel('curve');
  await assert.rejects(curve, { name: 'AbortError' });
  await until(() => workers.some(w => w.stopped));
  const live = jobs.filter(j => !j.worker.stopped);
  assert.deepEqual(live.map(j => j.rate), [1, 1, 1]);
  for (const j of live) j.finish();
  assert.deepEqual((await batch).map(p => p.rating.md5), ids.map(id => md5Hex(chart(id))));
});

test('duplicate points share a pass, late totals preserve foreground details and replacing bytes aborts work', async t => {
  const { client, jobs, resident } = harness(t, { hold: true });
  await client.registerChart('A', chart('original'));
  const curve = client.curve('A', [1, 1, 2, 3]);
  await until(() => jobs.length >= 2);
  const detail = await client.infer('A', 1, { detail: true });
  for (let i = 0; i < 3; i++) {
    await until(() => jobs.length > i);
    jobs[i].finish();
  }
  const points = await curve;
  assert.deepEqual(points.map(p => p.rating.star_pub), [5, 5, 6, 7]);
  assert.ok(points.every(p => !p.rating.segments));
  assert.equal(jobs.length, 3);
  assert.deepEqual(await client.infer('A', 1, { detail: true }), detail);
  assert.equal(resident.length, 1);

  const pending = assert.rejects(client.curve('A', [.5, .75]), { name: 'AbortError' });
  await until(() => jobs.length === 5);
  const { md5 } = await client.registerChart('A', chart('replacement'));
  await pending;
  for (const job of jobs.slice(-2)) {
    assert.ok(job.worker.stopped);
    job.finish();
  }
  assert.equal((await client.infer('A', .5)).md5, md5);
});

test('cache-only helper failure falls back to the resident engine without another asset load', async t => {
  const { client, workers, resident, starts } = harness(t, { fail: true });
  await client.registerChart('A', chart('A'));
  const points = await client.curve('A', rates);
  assert.deepEqual(points.map(p => p.rating.star_pub), rates.map(r => r + 4));
  assert.ok(workers.length > 0 && workers.every(w => w.stopped));
  assert.equal(starts.length, 1);
  assert.equal(resident.length, rates.length);
});

test('a replacement during catalog lookup aborts the whole snapshot before any helpers start', async t => {
  const lookup = Promise.withResolvers(), entered = Promise.withResolvers();
  const { client, workers, resident } = harness(t, { catalog: {
    lookupMany() { entered.resolve(); return lookup.promise; },
  } });
  const ids = ['A', 'B', 'C', 'D'], progress = [];
  await Promise.all(ids.map(id => client.registerChart(id, chart(id))));
  const pack = assert.rejects(client.batch(ids, 1, { onPoint: p => progress.push(p) }), { name: 'AbortError' });
  await entered.promise;
  await client.registerChart('C', chart('other'));
  lookup.resolve([]);
  await pack;
  assert.deepEqual([progress, workers, resident], [[], [], []]);
});

test('a W3 rejection stays local to its difficulty and leaves the pool usable', async t => {
  const { client, jobs, resident } = harness(t, { hold: true, memory: 4 });
  const ids = ['A', 'B', 'C', 'D'];
  await Promise.all(ids.map(id => client.registerChart(id, chart(id))));
  const batch = client.batch(ids);
  await until(() => jobs.length === 2);
  jobs[0].finish({ error: 'invalid OD' });
  for (let i = 1; i < 4; i++) {
    await until(() => jobs.length > i);
    jobs[i].finish();
  }
  const points = await batch;
  assert.deepEqual(points[0], { chartId: 'A', rate: 1, error: 'invalid OD' });
  assert.ok(points.slice(1).every(p => p.rating.star_pub === 5));
  assert.equal(resident.length, 0);
});
