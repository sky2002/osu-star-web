import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from '../docs/vendor/fflate/fflate.mjs';
import { Pack } from '../docs/js/v5/pack-nav.js';
import { V5WorkerClient } from '../docs/js/v5/worker-client.js';
import { createWorkerHandler } from '../docs/js/v5/worker.js';
import { collectCharts } from '../docs/js/v5/worker-files.js';

function osu(version, title = 'Skyline', creator = 'Nova', keys = 4) {
  return new TextEncoder().encode([
    'osu file format v14', '[General]', 'Mode:3', '[Metadata]', 'Title:' + title, 'Artist:Sky',
    'Creator:' + creator, 'Version:' + version, '[Difficulty]', 'CircleSize:' + keys,
    '[TimingPoints]', '0,400,4,2,1,50,1,0', '[HitObjects]',
    '64,192,0,1,0,0:0:0:0:', '192,192,500,128,0,1000:0:0:0:0:',
  ].join('\r\n'));
}
const file = (name, bytes) => ({ name, bytes });
const indices = view => view.map(item => item.index);

async function unpack(files) {
  const { records } = await collectCharts(files, { check() {}, checkpoint() {}, progress() {} });
  return new Pack(Array.from(records.values(), record => record.chart));
}

test('multi-difficulty .osz filters 4K, keeps archive order and searches version, title and mapper', async () => {
  const pack = await unpack([file('Skyline.osz', zipSync({
    'z.osu': osu('Normal'), 'a.OSU': osu('Hard'), 'other.osu': osu('Insane', 'Skyline', 'Nova', 7),
    'guest.osu': osu('LN 1.2', 'Skyline', 'Luna'), 'same.osu': osu('Hard'), 'cover.jpg': new Uint8Array(10),
  }))]);
  assert.deepEqual(pack.items.map(item => item.chart.version), ['Normal', 'Hard', 'LN 1.2']);
  assert.equal(pack.groups.size, 1);
  assert.equal(pack.items[0].chart.bpm, 150);
  assert.equal(pack.items[0].chart.notes, 2);
  for (const [query, hits] of [
    ['[Hard]', [1]], ['  ln ', [2]], ['1.2', [2]], ['SkyLINE', [0, 1, 2]], ['lUna', [2]],
    ['skyline   ＬＮ Luna', [2]], ['7K', []],
  ]) assert.deepEqual(indices(pack.view({ query })), hits, query);
});

test('archives and nested folders stay distinct even with identical song names and leaf directories', async () => {
  const folder = (name, ...entries) => ({ kind: 'directory', name, async *values() { yield* entries; } });
  const pack = await unpack([
    file('A.osz', zipSync({ '1.osu': osu('Easy'), '2.osu': osu('Hard') })),
    file('B.osz', zipSync({ '1.osu': osu('Expert') })),
    { file: file('C.osz', zipSync({ 'Day/3.osu': osu('Master') })), directory: 'Songs/2026' },
    { ...file('4.osu', osu('LN 1')), webkitRelativePath: 'Songs/2025/Day/4.osu' },
    folder('Songs', folder('2024', folder('Day', {
      name: '5.osu', kind: 'file', getFile: () => file('5.osu', osu('LN 2')),
    }))),
  ]);
  assert.deepEqual(pack.items.map(item => item.chart.packPath),
    ['A.osz', 'A.osz', 'B.osz', 'Songs/2026/C.osz/Day', 'Songs/2025/Day', 'Songs/2024/Day']);
  assert.equal(pack.groups.size, 5);
  assert.deepEqual(indices(pack.view({ group: pack.items[0].group, query: 'hard' })), [1]);
  for (const item of pack.items.slice(2)) assert.deepEqual(pack.view({ group: item.group }), [item]);
});

test('loose files group by song, previous/next cycle only through matches and handle empty views', async () => {
  const pack = await unpack([file('1.osu', osu('LN')), file('2.osu', osu('Normal')),
    file('3.osu', osu('LN', 'めぐる')), file('4.osu', osu('LN', '青空'))]);
  const [first, hidden, middle, last] = pack.items;
  assert.equal(pack.groups.size, 3);
  assert.equal(first.group, hidden.group);
  const view = pack.view({ query: 'ln' });
  assert.equal(pack.step(first, 1, view), middle);
  assert.equal(pack.step(first, -1, view), last);
  assert.equal(pack.step(last, 1, view), first);
  assert.equal(pack.step(hidden, 1, view), first);
  assert.equal(pack.step(hidden, -1, view), last);
  assert.equal(pack.step(last, 1, pack.view({ query: '青空' })), last);
  assert.equal(pack.step(last, -1, pack.view({ query: 'none' })), undefined);
});

test('stable numeric star and ACC ordering keeps missing readings last and original order intact', async () => {
  const pack = await unpack(Array.from({ length: 6 }, (_, i) => file(i + '.osu', osu('Level ' + i))));
  for (const [i, star, acc] of [[0, 6, .91], [2, 10, .92], [3, 2, .97], [4, 6, .97]]) {
    Object.assign(pack.items[i], { star, acc });
  }
  assert.deepEqual(indices(pack.view({ sort: 'asc' })), [3, 0, 4, 2, 1, 5]);
  const desc = pack.view({ sort: 'desc' });
  assert.deepEqual(indices(desc), [2, 0, 4, 3, 1, 5]);
  assert.equal(pack.step(pack.items[0], -1, desc), pack.items[2]);
  assert.deepEqual(indices(pack.view({ sort: 'acc' })), [3, 4, 2, 0, 1, 5]);
  assert.deepEqual(indices(pack.view({ sort: 'original' })), [0, 1, 2, 3, 4, 5]);
});

// Real client, resident scheduler and helper pool. Hold the helper replies to
// test priority deterministically even on a fast machine with a warm cache.
function worker(t) {
  t.mock.getter(globalThis, 'navigator', () => ({ hardwareConcurrency: 8, deviceMemory: 8 }));
  const requests = [], held = [], started = Promise.withResolvers();
  let hold = true;
  const port = {
    postMessage(message) {
      requests.push(message);
      queueMicrotask(() => void handle(message));
    },
    terminate() {},
  };
  const handle = createWorkerHandler({
    postMessage: data => port.onmessage({ data: structuredClone(data) }),
    catalogFactory: () => ({ lookupMany: async () => [] }),
    runtimeFactory: () => ({ prepareChart: () => ({
      infer: (rate, { detail, dual }) => ({
        mode: dual ? 'dual' : 'single', star_pub: (dual ? 5 : 4) * rate,
        segments: detail ? [{ start_ms: 0, end_ms: 1000, star_pub: 6 }] : undefined,
      }),
    }) }),
    helperIdleMs: 5,
    helperFactory: () => ({
      postMessage() {
        const reply = this.onmessage;
        if (hold) {
          held.push(() => reply({ data: { rating: { star_pub: 99 } } }));
          started.resolve();
        } else queueMicrotask(() => reply({ data: { rating: { star_pub: 4 } } }));
      },
      terminate() {},
    }),
  });
  const client = new V5WorkerClient({ worker: port });
  t.after(() => client.close());
  return { client, requests, started: started.promise, resume() { hold = false; held.forEach(send => send()); } };
}

test('reimported bytes report current paths in deduplicated order even when the worker reuses IDs', async t => {
  const { client } = worker(t);
  const first = file('1.osu', osu('Hard')), second = file('2.osu', osu('LN'));
  const old = await client.importFiles([first, second]);
  let last;
  const fresh = await client.importFiles([
    { file: second, directory: 'Songs/B' }, { file: second, directory: 'Copy' },
    { file: first, directory: 'Songs/A' },
  ], { onProgress: value => { last = value; } });
  assert.deepEqual(fresh.charts.map(c => c.chartId), old.charts.map(c => c.chartId).reverse());
  assert.deepEqual(last.packPaths, ['Songs/B', 'Songs/A']);
});

test('30 charts: foreground bypasses held helpers, stop/resume skips hits and ignores late totals', async t => {
  const { client, requests, started, resume } = worker(t);
  const { charts } = await client.importFiles(Array.from({ length: 30 }, (_, i) => file(i + '.osu', osu('Map ' + i))));
  const pack = new Pack(charts, client);
  const last = pack.items.at(-1);
  const batch = pack.start();
  await started;
  assert.ok(pack.running);
  assert.equal(pack.count, 0);
  const result = await pack.read(last, 1);
  assert.equal(result.segments.length, 1);
  assert.equal(last.star, 4);
  assert.equal(pack.count, 1);
  assert.ok(pack.running);
  pack.stop();
  await batch;
  assert.equal(pack.running, false);
  const restarted = pack.start();
  resume();
  await restarted;
  const batches = requests.filter(m => m.op === 'batch');
  assert.equal(batches[0].chartIds.length, 30);
  assert.ok(batches[0].parallelism > 0);
  assert.deepEqual(batches[1].chartIds, charts.slice(0, -1).map(c => c.chartId));
  assert.ok(pack.items.every(item => item.star === 4));
  assert.equal(pack.count, 30);
  assert.equal(pack.running, false);
  assert.equal(pack.cached(last, 1), result);
});

test('batch retries only failed items and cannot overwrite a foreground result or double-count progress', async () => {
  const sets = [], detail = Promise.withResolvers(), batch = Promise.withResolvers();
  const pack = new Pack(['A', 'B', 'C'].map(chartId => ({ chartId })), {
    infer: () => detail.promise,
    async batch(ids, rate, { onPoint }) {
      sets.push(ids);
      assert.equal(rate, 1);
      await batch.promise;
      for (const chartId of ids) {
        if (chartId === 'B' && sets.length === 1) onPoint({ chartId, error: 'temporary failure' });
        else onPoint({ chartId, rating: { star_pub: 4 } });
      }
    },
  });
  const first = pack.read(pack.items[0], 1);
  const running = pack.start();
  detail.resolve({ star_pub: 5, segments: [{}] });
  await first;
  batch.resolve();
  await running;
  assert.equal(pack.count, 2);
  assert.equal(pack.items[1].error, 'temporary failure');
  await pack.start();
  await pack.start();
  assert.deepEqual(sets, [['B', 'C', 'A'], ['B']]);
  assert.deepEqual(pack.items.map(item => item.star), [5, 4, 4]);
  assert.equal(pack.count, 3);
  assert.ok(!pack.items[1].error);
});

test('returning to a chart keeps its speed, curve points, detail and dual results without more worker requests', async t => {
  const { client, requests } = worker(t);
  const { charts } = await client.importFiles([file('a.osu', osu('A')), file('b.osu', osu('B'))]);
  const pack = new Pack(charts, client);
  const [a, b] = pack.items;
  const nm = await pack.read(a, 1);
  a.rate = 1.25;
  a.dual = true;
  const single = await pack.read(a, a.rate);
  const dual = await pack.read(a, a.rate, true);
  a.points.set(.75, { rate: .75, star_pub: 3 });
  await pack.read(b, 1);
  const count = requests.length;
  const back = pack.step(b, -1, pack.view());
  assert.equal(back.rate, 1.25);
  assert.equal(back.dual, true);
  assert.equal(back.star, nm.star_pub);
  assert.equal(back.points.get(.75).star_pub, 3);
  assert.ok(!b.points.has(.75));
  assert.equal(pack.cached(back, back.rate), single);
  assert.equal(pack.cached(back, back.rate, back.dual), dual);
  assert.equal(await pack.read(back, back.rate), single);
  assert.equal(await pack.read(back, back.rate, back.dual), dual);
  assert.equal(single.segments[0].star_pub, 6);
  assert.notEqual(dual.star_pub, single.star_pub);
  assert.equal(requests.length, count);
});

test('120 charts: repeated filters, sorting and paging preserve all entries', async t => {
  const pack = await unpack(Array.from({ length: 120 }, (_, i) => file(i + '.osu', osu((i % 2 ? 'LN ' : 'Rice ') + i))));
  for (const item of pack.items) item.star = (item.index * 17 % 31) / 3;
  const start = performance.now();
  for (let i = 0; i < 500; i++) {
    const view = pack.view({ query: i % 2 ? 'ln' : 'rice', sort: i % 2 ? 'desc' : 'asc' });
    assert.equal(view.length, 60);
    assert.equal(view[0].star, i % 2 ? 10 : 0);
    assert.equal(pack.step(view[0], -1, view), view.at(-1));
  }
  const ms = performance.now() - start;
  t.diagnostic('500 filter/sort/page cycles in ' + ms.toFixed(1) + ' ms');
  assert.ok(ms < 3000, 'average cycle exceeds 6 ms');
  assert.equal(new Set(pack.view().map(item => item.chart.chartId)).size, 120);
});
