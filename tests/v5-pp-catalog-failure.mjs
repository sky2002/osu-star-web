import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {getLoadedPpIndex, loadPpIndex, resetPpIndexCache} from '../docs/js/pp-math.js?v=20261231j';
import {withCatalogRetry} from '../docs/js/v5/catalog-retry.js?v=20261231j';
import {loadRatioS1} from '../docs/pp/ratio.js?v=20261231j';
import {createPpLibrary} from '../docs/pp/recommend.js';

test('PP shares retries across callers, times out a stalled body and refreshes a stale manifest', async t => {
  t.after(resetPpIndexCache);
  const version = {schema_version:1, model_version:'v4-2026-11-23', rev:'test'};
  let manifests = 0, indexes = 0, stalled;
  const options = {
    timeoutMs:100,
    retry:(load, settings) => withCatalogRetry(load, {...settings, retryDelayMs:0}),
    fetchImpl:async (url, {signal}) => {
      if (url.pathname.endsWith('manifest.json')) {
        manifests++;
        return Response.json({...version, enabled:true,
          pp_index:{path:'pp-index.json.gz', count:manifests === 2 ? 2 : 1}});
      }
      if (++indexes === 1) {
        stalled = signal;
        return {ok:true, arrayBuffer:() => new Promise(() => {})};
      }
      return Response.json({...version, scale:100000,
        rows:[[193127,152000,215000,312000,134000,193119,310551,412,18,70,94,1]]});
    },
  };
  const [first, second] = await Promise.all([loadPpIndex(options), loadPpIndex(options)]);
  assert.equal(first.status, 'ok');
  assert.equal(second.index, first.index);
  assert.equal(getLoadedPpIndex(), first.index);
  assert.equal(stalled.aborted, true);
  assert.deepEqual([manifests, indexes], [3, 3]);
});

test('PP reports a failed download, clears the failed request and reuses validated V5 files', async t => {
  t.after(resetPpIndexCache);
  let indexes = 0, lookups = 0, ratios = 0;
  const library = createPpLibrary({fetchImpl:async url => {
    const file = new URL(url);
    if (file.pathname.endsWith('pp-index.json.gz') && ++indexes <= 3) return new Response(null, {status:503});
    if (file.pathname.endsWith('lookup.bin.gz')) lookups++;
    if (file.pathname.endsWith('ratio-s1-int16.bin.gz')) ratios++;
    return new Response(await readFile(file));
  }});
  await assert.rejects(library('nm'), {code:'V5_CATALOG', message:/谱面目录没下载成功/});
  assert.equal(indexes, 3);
  assert.equal(getLoadedPpIndex(), null);
  const maps = await library('nm');
  assert.equal(maps.length, 18660);
  assert.ok(maps.every(map => map.ratioS1?.length === 6));
  assert.deepEqual([indexes, lookups, ratios], [4, 1, 1]);
});

test('PP rejects a same-size bad SHA-256 without caching it, then reloads a clean index', async t => {
  t.after(resetPpIndexCache);
  let indexes = 0, manifests = 0;
  const library = createPpLibrary({fetchImpl:async url => {
    const file = new URL(url);
    const bytes = await readFile(file);
    if (file.pathname.endsWith('/v4/manifest.json')) manifests++;
    if (file.pathname.endsWith('pp-index.json.gz') && ++indexes <= 3) bytes[bytes.length - 1] ^= 1;
    return new Response(bytes);
  }});
  await assert.rejects(library('nm'), {code:'V5_CATALOG', message:/pp-index\.json\.gz.*SHA-256/});
  assert.equal(getLoadedPpIndex(), null);
  assert.deepEqual([indexes, manifests], [3, 3]);
  assert.equal((await library('nm')).length, 18660);
  assert.deepEqual([indexes, manifests], [4, 4]);
});

test('S1 retries a dropped manifest, a stalled body and a bad digest independently', async () => {
  let manifests = 0, packed = 0, stalled;
  const table = await loadRatioS1({
    timeoutMs:250, retryDelayMs:0,
    fetchImpl:async (href, {signal}) => {
      const url = new URL(href);
      if (url.pathname.endsWith('.json')) {
        if (++manifests === 1) throw new TypeError('connection reset');
        return new Response(await readFile(url));
      }
      if (++packed === 1) {
        stalled = signal;
        return {ok:true, arrayBuffer:() => new Promise(() => {})};
      }
      const bytes = await readFile(url);
      if (packed === 2) bytes[bytes.length - 1] ^= 1;
      return new Response(bytes);
    },
  });
  assert.equal(stalled.aborted, true);
  assert.deepEqual([manifests, packed], [2, 3]);
  assert.equal(table.count, 22668);
  assert.equal(table.get(193127, 'nm').length, 6);
});

test('a failed S1 download blocks recommendations until a verified table is available', async t => {
  t.after(resetPpIndexCache);
  let indexes = 0, packed = 0;
  const library = createPpLibrary({fetchImpl:async url => {
    const file = new URL(url);
    const bytes = await readFile(file);
    if (file.pathname.endsWith('pp-index.json.gz')) indexes++;
    if (file.pathname.endsWith('ratio-s1-int16.bin.gz') && ++packed <= 3) bytes[0] ^= 1;
    return new Response(bytes);
  }});
  await assert.rejects(library('nm'), {code:'V5_CATALOG', message:/ratio-s1-int16\.bin\.gz.*SHA-256/});
  assert.equal(packed, 3);
  const maps = await library('nm');
  assert.equal(maps.length, 18660);
  assert.ok(maps.every(map => map.ratioS1?.length === 6));
  assert.deepEqual([indexes, packed], [1, 4]);
});
