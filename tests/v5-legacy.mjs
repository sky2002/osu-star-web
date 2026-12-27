import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const bytes = new TextEncoder().encode(
  'osu file format v14\n[General]\nMode:3\n[Difficulty]\nCircleSize:4\nOverallDifficulty:8\n[HitObjects]\n' +
  Array.from({ length: 240 }, (_, i) =>
    [64 + 128 * (i % 4), 192, 1000 + i * 100, '1,0,0:0:0:0:'].join(',')).join('\n'));

test('legacy rejects unsupported settings and cancellation before requesting models', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'));
  const { inferLegacy } = await import('../docs/js/v5/legacy.js');
  for (const [rate, options] of [
    [0.25, {}], [4, { model: 'v3' }], [1, { od: -1 }], [1, { od: 10.1 }],
    [1.1, { model: 'cnn36' }], [1, { model: 'CNN36', od: 8 }], [1, { model: 'v5' }],
  ]) await assert.rejects(inferLegacy(bytes, rate, options), RangeError);
  await assert.rejects(inferLegacy(bytes, 1, { isCancelled: () => true }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('real v4, v3, P1h and CNN36 run only on demand and use the versioned asset cache', async t => {
  const requested = [], cache = new Map(), original = globalThis.caches;
  globalThis.caches = { open: async () => ({
    match: async key => cache.get(key)?.clone(),
    put: async (key, value) => cache.set(key, value),
  }) };
  t.after(() => {
    if (original === undefined) delete globalThis.caches;
    else globalThis.caches = original;
  });
  t.mock.method(globalThis, 'fetch', async url => {
    const file = new URL(url);
    assert.equal(file.protocol, 'file:');
    requested.push(file.pathname.split('/').pop());
    return new Response(await readFile(file));
  });
  const { inferLegacy } = await import('../docs/js/v5/legacy.js');
  const originalBytes = bytes.slice();
  const v4 = await inferLegacy(bytes, 1, { model: 'v4' });
  assert.ok(Math.abs(v4.star - 2.11248) < 0.001);
  assert.deepEqual(v4.items.map(i => i.id).sort(), ['chordstream', 'jack', 'ln', 'stamina', 'stream', 'tech']);
  assert.ok(v4.items.find(i => i.id === 'stream').star > 0);
  assert.equal(v4.items.find(i => i.id === 'ln').star, null);
  assert.ok(requested.includes('v4-stage-a.bin'));
  assert.ok(requested.every(path => path.includes('v4')));
  assert.ok([...cache.keys()].some(k => /v4-stage-a\.bin\?.*__v5_version=legacy-1&__v5_sha256=[a-f0-9]{64}$/.test(k)));
  requested.length = 0;
  const changed = await inferLegacy(bytes, 1, { model: 'v4', od: 6 });
  assert.equal(changed.od, 6);
  assert.ok(changed.star < v4.star);
  assert.equal(changed.items.length, 6);
  assert.ok(changed.warnings.some(s => s.includes('OD')));
  const fresh = await import('../docs/js/v5/legacy.js?new-worker');
  assert.equal((await fresh.inferLegacy(bytes, 1, { model: 'v4' })).star, v4.star);
  assert.equal(requested.length, 0);

  const v3 = await inferLegacy(bytes, 1, { model: 'v3', od: 7 });
  assert.ok(Math.abs(v3.star - 1.67787) < 0.001);
  assert.deepEqual(v3.items, []);
  assert.ok(requested.includes('v3a.onnx'));
  assert.ok(requested.some(path => path.includes('ort-wasm')));
  assert.ok(requested.every(path => /v3|ort-wasm/.test(path)));
  requested.length = 0;
  const p1h = await inferLegacy(bytes, 1, { model: 'p1h' });
  assert.ok(Math.abs(p1h.star - 2.42092) < 0.001);
  assert.ok(requested.includes('encoder.onnx'));
  assert.ok(!requested.some(path => /cnn36|ort-wasm/.test(path)));
  requested.length = 0;
  const cnn = await inferLegacy(bytes, 1, { model: 'CNN36' });
  assert.ok(Math.abs(cnn.star - 1.54209) < 0.001);
  assert.ok(requested.includes('cnn36.onnx'));
  assert.ok(requested.every(path => path.includes('cnn36')));
  assert.deepEqual(bytes, originalBytes);
});
