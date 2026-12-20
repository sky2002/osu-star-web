import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from '../docs/vendor/fflate/fflate.mjs';
import { md5Hex } from '../docs/js/md5.js';
import {
  buildCatalogOnlyResult,
  decodeSeg10s,
  decompressGzipBytes,
  lookupV4Catalog,
  parseJsonBytes,
  resetCatalogCache,
} from '../docs/js/v4-catalog.js';
import {
  CATALOG_LOCAL_ONLY_NOTE,
  MAX_SEARCH_QUERY_LEN,
  MAX_SEARCH_TOKENS,
  buildSearchIndex,
  catalogIdentityMatchesRecord,
  catalogNotFoundMessage,
  catalogRecordMatchesQuery,
  createCatalogSelectGuard,
  evictSearchIndex,
  getLoadedSearchIndex,
  loadSearchIndex,
  lookupCatalogBeatmap,
  metaFromIndexEntry,
  parseSearchQuery,
  parseUrlBeatmapParam,
  rebuildCatalogResultForRate,
  resetSearchCache,
  resolveMd5ByBeatmapId,
  searchCatalogIndex,
} from '../docs/js/v4-search.js';
import { multidimPanel } from '../docs/js/md-panel.js';
import { cardCopyText, cardView, V4_FROZEN, V4_VERSION } from '../docs/js/v4-star.js';
import { displayName, parseOsuHeader, unreliableReasons } from '../docs/js/ui-lib.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_DIR = path.join(ROOT, 'docs/catalog/v4');

function makeLocalCatalogFetch(rootDir = CATALOG_DIR) {
  const calls = [];
  const fn = async (url) => {
    const href = String(url);
    calls.push(href);
    const cleaned = href.split('?')[0];
    const rel = cleaned.replace(/^http:\/\/local\/catalog\/v4\//, '');
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return { ok: false, status: 404 };
    }
    const raw = fs.readFileSync(full);
    return {
      ok: true,
      arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    };
  };
  return { fn, calls };
}

function makeBytesResponse(obj, { compress = false } = {}) {
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const raw = compress ? gzipSync(new Uint8Array(plain)) : new Uint8Array(plain);
  return {
    ok: true,
    arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
  };
}

function makeStoredGzip(plainBytes) {
  const src = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
  assert.ok(src.length <= 0xffff, 'single stored block helper expects <= 65535 bytes');
  const refGz = gzipSync(src);
  const out = new Uint8Array(10 + 1 + 4 + src.length + 8);
  out.set([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0xff], 0);
  out[10] = 0x01; // BFINAL=1, BTYPE=00 (stored)
  const len = src.length;
  const nlen = len ^ 0xffff;
  out[11] = len & 0xff;
  out[12] = (len >> 8) & 0xff;
  out[13] = nlen & 0xff;
  out[14] = (nlen >> 8) & 0xff;
  out.set(src, 15);
  out.set(refGz.subarray(refGz.length - 8), 15 + src.length);
  return out;
}

test('gzip client decompression works via native DecompressionStream, fflate fallback, plain JSON auto-detect, and rejects corrupt bytes', async () => {
  const sample = { ok: true, title: '刺玫瑰 - 舞·絢爛', stars: [1.93, 3.11] };
  const plainBytes = new Uint8Array(Buffer.from(JSON.stringify(sample), 'utf8'));
  const gzBytes = gzipSync(plainBytes);
  assert.equal(gzBytes[0], 0x1f);
  assert.equal(gzBytes[1], 0x8b);

  // Native DecompressionStream path
  const nativeOut = await decompressGzipBytes(gzBytes, { timeoutMs: 2000, forceFallback: false });
  assert.deepEqual(Array.from(nativeOut), Array.from(plainBytes));
  assert.deepEqual(await parseJsonBytes(gzBytes, { timeoutMs: 2000, forceFallback: false }), sample);

  // fflate gunzipSync fallback path
  const fallbackOut = await decompressGzipBytes(gzBytes, { timeoutMs: 2000, forceFallback: true });
  assert.deepEqual(Array.from(fallbackOut), Array.from(plainBytes));
  assert.deepEqual(await parseJsonBytes(gzBytes, { timeoutMs: 2000, forceFallback: true }), sample);

  // Plain non-gzip JSON auto-detection (e.g. proxy-decompressed response)
  assert.deepEqual(await parseJsonBytes(plainBytes, { timeoutMs: 2000 }), sample);

  // Corrupt gzip bytes throw cleanly instead of hanging or leaking rejections
  const badGz = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xde, 0xad]);
  await assert.rejects(() => parseJsonBytes(badGz, { timeoutMs: 1000 }));
  await assert.rejects(() => parseJsonBytes(badGz, { timeoutMs: 1000, forceFallback: true }));

  // P1: Single-bit payload forgery (valid JSON with different value, original CRC32+ISIZE trailer preserved)
  const cleanJson = JSON.stringify({ star: 1.93119 });
  const tamperedJson = JSON.stringify({ star: 3.93119 });
  assert.equal(cleanJson.length, tamperedJson.length);
  const cleanGz = gzipSync(new Uint8Array(Buffer.from(cleanJson, 'utf8')));
  const tamperedGz = gzipSync(new Uint8Array(Buffer.from(tamperedJson, 'utf8')));
  const forgedWithOldTrailer = new Uint8Array(tamperedGz);
  forgedWithOldTrailer.set(cleanGz.subarray(cleanGz.length - 8), forgedWithOldTrailer.length - 8);

  // Native path MUST reject CRC32 mismatch and MUST NOT fall back to fflate
  await assert.rejects(() => parseJsonBytes(forgedWithOldTrailer, { timeoutMs: 2000, forceFallback: false }));
  // Verified fflate fallback path MUST ALSO reject CRC32 mismatch
  await assert.rejects(() => parseJsonBytes(forgedWithOldTrailer, { timeoutMs: 2000, forceFallback: true }), /CRC32/);

  // Fallback path: flipped CRC32 trailer bit, flipped ISIZE trailer bit, truncated (<18B), and trailing garbage
  const badCrc = new Uint8Array(cleanGz);
  badCrc[badCrc.length - 8] ^= 0x01;
  await assert.rejects(() => parseJsonBytes(badCrc, { timeoutMs: 2000, forceFallback: true }), /CRC32/);

  const badIsize = new Uint8Array(cleanGz);
  badIsize[badIsize.length - 4] ^= 0x01;
  await assert.rejects(() => parseJsonBytes(badIsize, { timeoutMs: 2000, forceFallback: true }), /ISIZE/);

  const truncatedShort = cleanGz.subarray(0, 17);
  await assert.rejects(() => parseJsonBytes(truncatedShort, { timeoutMs: 2000, forceFallback: false }));
  await assert.rejects(() => parseJsonBytes(truncatedShort, { timeoutMs: 2000, forceFallback: true }));

  // Appended garbage byte before trailer (or concatenated second member) must be rejected by single-member fallback
  const trailingGarbage = new Uint8Array(cleanGz.length + 1);
  trailingGarbage.set(cleanGz.subarray(0, cleanGz.length - 8), 0);
  trailingGarbage[cleanGz.length - 8] = 0x00;
  trailingGarbage.set(cleanGz.subarray(cleanGz.length - 8), cleanGz.length - 7);
  await assert.rejects(() => parseJsonBytes(trailingGarbage, { timeoutMs: 2000, forceFallback: true }));
});

test('parseSearchQuery and parseUrlBeatmapParam parse full URLs, all five leading-slash paths, share links, pure IDs, and cap long queries', () => {
  assert.deepEqual(
    parseSearchQuery('https://osu.ppy.sh/beatmapsets/66768#mania/193127'),
    { kind: 'beatmap', beatmapId: 193127, beatmapSetId: 66768, raw: 'https://osu.ppy.sh/beatmapsets/66768#mania/193127' }
  );
  assert.deepEqual(
    parseSearchQuery('osu.ppy.sh/b/193127?m=3'),
    { kind: 'beatmap', beatmapId: 193127, beatmapSetId: null, raw: 'osu.ppy.sh/b/193127?m=3' }
  );
  assert.deepEqual(
    parseSearchQuery('https://osu.ppy.sh/beatmaps/373650'),
    { kind: 'beatmap', beatmapId: 373650, beatmapSetId: null, raw: 'https://osu.ppy.sh/beatmaps/373650' }
  );
  assert.deepEqual(
    parseSearchQuery('https://osu.ppy.sh/beatmapsets/63089'),
    { kind: 'beatmapset', beatmapSetId: 63089, raw: 'https://osu.ppy.sh/beatmapsets/63089' }
  );
  assert.deepEqual(
    parseSearchQuery('https://osu.ppy.sh/s/63089'),
    { kind: 'beatmapset', beatmapSetId: 63089, raw: 'https://osu.ppy.sh/s/63089' }
  );
  // P2-4: all five leading-slash relative paths
  assert.deepEqual(
    parseSearchQuery('/b/193127'),
    { kind: 'beatmap', beatmapId: 193127, beatmapSetId: null, raw: '/b/193127' }
  );
  assert.deepEqual(
    parseSearchQuery('/beatmaps/193127?m=3'),
    { kind: 'beatmap', beatmapId: 193127, beatmapSetId: null, raw: '/beatmaps/193127?m=3' }
  );
  assert.deepEqual(
    parseSearchQuery('/beatmapsets/66768#mania/193127'),
    { kind: 'beatmap', beatmapId: 193127, beatmapSetId: 66768, raw: '/beatmapsets/66768#mania/193127' }
  );
  assert.deepEqual(
    parseSearchQuery('/beatmapsets/63089'),
    { kind: 'beatmapset', beatmapSetId: 63089, raw: '/beatmapsets/63089' }
  );
  assert.deepEqual(
    parseSearchQuery('/s/63089'),
    { kind: 'beatmapset', beatmapSetId: 63089, raw: '/s/63089' }
  );

  assert.deepEqual(
    parseSearchQuery('https://sky2002.github.io/osu-star-web/?b=193127'),
    { kind: 'beatmap', beatmapId: 193127, beatmapSetId: null, raw: 'https://sky2002.github.io/osu-star-web/?b=193127' }
  );
  assert.deepEqual(
    parseSearchQuery('  193127  '),
    { kind: 'id', id: 193127, raw: '193127' }
  );
  assert.deepEqual(
    parseSearchQuery('fripSide  railgun  DJPop  railgun'),
    { kind: 'text', raw: 'fripSide  railgun  DJPop  railgun', tokens: ['fripside', 'railgun', 'djpop'], truncated: false }
  );
  assert.equal(parseSearchQuery('   ').kind, 'empty');
  assert.equal(parseSearchQuery('99999999999999999999').kind, 'text');

  // P2-5: Long repeated-word & many-token queries deduplicate and cap safely
  const repeated2k = 'railgun '.repeat(260);
  const parsedLong = parseSearchQuery(repeated2k);
  assert.equal(parsedLong.kind, 'text');
  assert.equal(parsedLong.truncated, true);
  assert.ok(parsedLong.raw.length <= MAX_SEARCH_QUERY_LEN);
  assert.deepEqual(parsedLong.tokens, ['railgun']);

  const manyDistinct = Array.from({ length: 40 }, (_, i) => `k${i}`).join(' ');
  const parsedMany = parseSearchQuery(manyDistinct);
  assert.equal(parsedMany.truncated, true);
  assert.equal(parsedMany.tokens.length, MAX_SEARCH_TOKENS);

  assert.equal(parseUrlBeatmapParam('?b=193127'), 193127);
  assert.equal(parseUrlBeatmapParam('?foo=1&b=383040'), 383040);
  assert.equal(parseUrlBeatmapParam('?b=0'), null);
  assert.equal(parseUrlBeatmapParam('?b=-12'), null);
  assert.equal(parseUrlBeatmapParam('?b=193127abc'), null);
  assert.equal(parseUrlBeatmapParam('?b=999999999999999999999'), null);
  assert.equal(parseUrlBeatmapParam(''), null);
});

test('searchCatalogIndex ranks exact IDs, beatmapset diffs, multi-word AND queries, and CJK Unicode titles', () => {
  const doc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    cols: ['bid', 'bsid', 'md5', 'artist', 'title', 'version', 'creator', 'approved', 'nm_star', 'dt_star', 'status_code', 'artist_u', 'title_u'],
    rows: [
      [193127, 63089, '2af9474cdc00229d9cbc30b7a5d9dd57', 'fripSide', 'only my railgun (TV Size)', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
      [193128, 63089, '383029a705f65cfca86b7e3cb9df2e51', 'fripSide', 'only my railgun (TV Size)', '4K MX', 'DJPop', 1, 3.15, 5.18, 0],
      [193129, 63089, 'a45882807f672dc1e51f05019de626ca', 'fripSide', 'only my railgun (TV Size)', '4K NM', 'DJPop', 1, 0.49, 0.81, 0],
      [222950, 80018, '6997cffd63b394f4fda360c011a74e81', 'Ci Mei Gui', 'Wu Xuan Lan', '4K Hard', 'luyuja', 1, 2.34, 3.98, 0, '刺玫瑰', '舞·絢爛'],
      [500001, 90001, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'T-Pazolite', '1925 Remix', '4K Insane', 'MapperA', 1, 4.10, 6.20, 0],
      [1925, 90002, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'ArtistX', 'Numeric Exact ID Map', '4K Normal', 'MapperB', 1, 2.00, 3.00, 0],
      [500002, 1925, 'cccccccccccccccccccccccccccccccc', 'ArtistY', 'Set Match Map', '4K Hard', 'MapperC', 4, 3.50, 5.00, 0],
    ],
  };
  const index = buildSearchIndex(doc);
  assert.ok(index);
  assert.equal(index.count, 7);

  const setRes = searchCatalogIndex(index, 'https://osu.ppy.sh/beatmapsets/63089');
  assert.equal(setRes.exactSet, true);
  assert.equal(setRes.exactSetCount, 3);
  assert.deepEqual(setRes.items.map(x => x.bid), [193129, 193127, 193128]);

  const idRes = searchCatalogIndex(index, '1925');
  assert.equal(idRes.exactBid.bid, 1925);
  assert.deepEqual(idRes.items.map(x => x.bid), [1925, 500002, 500001]);

  const andRes = searchCatalogIndex(index, 'FRIPSIDE railgun mx');
  assert.deepEqual(andRes.items.map(x => x.bid), [193128]);

  const cnTitle = searchCatalogIndex(index, '舞·絢爛');
  assert.deepEqual(cnTitle.items.map(x => x.bid), [222950]);
  const cnArtist = searchCatalogIndex(index, '刺玫瑰 hard');
  assert.deepEqual(cnArtist.items.map(x => x.bid), [222950]);

  const miss = searchCatalogIndex(index, '999999999');
  assert.equal(miss.items.length, 0);
  assert.ok(catalogNotFoundMessage(index.sourceCutoff).includes('2026-12-01'));
});

test('decodeSeg10s synthetic window reconstruction matches standard, short, and rounded-boundary charts', () => {
  assert.equal(decodeSeg10s([200, 210, 220], 20, 2.2, null), null);

  const seg18 = [190, 205, 186, 179, 184, 161, 164, 167, 167, 173, 210, 221, 215, 214, 209, 188, 188, 187];
  const dec18 = decodeSeg10s(seg18, 93.99, 2.21156, null, { allowSyntheticWindows: true });
  assert.ok(dec18);
  assert.equal(dec18.segments.length, 18);
  assert.equal(dec18.segments[0].startS, 0);
  assert.equal(dec18.segments[0].endS, 10);
  assert.equal(dec18.segments[11].startS, 55);
  assert.equal(dec18.segments[11].endS, 65);
  assert.equal(dec18.segments[17].startS, 83.99);
  assert.equal(dec18.segments[17].endS, 93.99);
  assert.deepEqual(dec18.hardest, { startS: 55, endS: 65, star: 2.21156 });

  const decShort = decodeSeg10s([312], 7.45, 3.124, null, { allowSyntheticWindows: true });
  assert.equal(decShort.segments.length, 1);
  assert.equal(decShort.segments[0].startS, 0);
  assert.equal(decShort.segments[0].endS, 7.45);
  assert.equal(decShort.hardest.star, 3.124);

  const seg27 = Array.from({ length: 27 }, (_, i) => (i === 10 ? 450 : 300));
  const dec27 = decodeSeg10s(seg27, 135.0, 4.5, null, { allowSyntheticWindows: true });
  assert.ok(dec27);
  assert.equal(dec27.segments.length, 27);
  assert.equal(dec27.segments[25].startS, 125);
  assert.equal(dec27.segments[26].endS, 135);

  assert.equal(decodeSeg10s([200, 210, 220, 230, 240, 250], 15, 2.5, null, { allowSyntheticWindows: true }), null);
});

test('real built .json.gz catalog: bid pointers, full beatmapset 724338 (35 diffs), special maps, v4 copy on excluded 1044345, and 2k-char query speed', async () => {
  resetCatalogCache();
  resetSearchCache();
  const { fn, calls } = makeLocalCatalogFetch();
  const baseUrl = 'http://local/catalog/v4/';

  // 1. Pure bid pointer lookup for 193127 via .json.gz (NO search-index fetched!)
  const hit193 = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: fn, baseUrl, useCache: false });
  assert.equal(hit193.status, 'ok');
  assert.equal(hit193.result.ok, true);
  assert.equal(hit193.result.fromCatalog, true);
  assert.equal(hit193.result.legacyPending, false);
  assert.equal(hit193.result.v4.star.toFixed(2), '1.93');
  assert.equal(hit193.result.v4.segments.length, 18);
  assert.equal(hit193.result.v4.hardest.startS, 55);
  assert.equal(hit193.result.v4.hardest.endS, 65);
  assert.equal(hit193.result.v4.multidim.axes.length, 8);
  assert.equal(hit193.result.v4.multidim.profile, null);
  assert.equal(hit193.result.v4.v2.star > 0, true);
  assert.equal(calls.some(u => u.includes('search-index')), false, 'Pure bid lookup must not fetch search-index');
  assert.equal(calls.some(u => u.includes('/bid/27.json.gz')), true);
  assert.equal(calls.some(u => u.includes('/md5/2a.json.gz')), true);

  // Instant 0-network DT & HT switches from cached record (upgraded 20261220b includes full HT/NM/DT seg_10s, 7-anchor rs, and 6-pt ac)
  const beforeDtCalls = calls.length;
  const dt193 = rebuildCatalogResultForRate(hit193.record, hit193.manifest, hit193.meta, 1.5);
  assert.equal(calls.length, beforeDtCalls);
  assert.equal(dt193.ok, true);
  assert.equal(dt193.v4.star.toFixed(2), '3.11');
  assert.equal(dt193.v4.segments.length, 12);
  assert.equal(dt193.v4.hardest.star.toFixed(2), '3.52');
  assert.equal(dt193.v4.rateStars?.points?.length, 7);
  assert.ok(dt193.v4.accCurve && dt193.v4.accCurve.evalAcc(0) === 0.96);

  const ht193 = rebuildCatalogResultForRate(hit193.record, hit193.manifest, hit193.meta, 0.75);
  assert.equal(calls.length, beforeDtCalls);
  assert.equal(ht193.ok, true);
  assert.equal(ht193.rate, 0.75);
  assert.ok(ht193.v4.star > 0 && ht193.v4.segments.length > 0);
  assert.ok(ht193.v4.hardest?.star > 0);
  assert.equal(ht193.v4.rateStars?.points?.length, 7);
  assert.ok(ht193.v4.accCurve && ht193.v4.accCurve.evalAcc(0) === 0.96);

  // Unsupported rates & legacy records lacking ht remain cleanly rejected
  assert.equal(rebuildCatalogResultForRate(hit193.record, hit193.manifest, hit193.meta, 0.5), null);
  assert.equal(rebuildCatalogResultForRate(hit193.record, hit193.manifest, hit193.meta, 1.25), null);
  const legacyNoHt = { ...hit193.record };
  delete legacyNoHt.ht;
  assert.equal(rebuildCatalogResultForRate(legacyNoHt, hit193.manifest, hit193.meta, 0.75), null);
  assert.ok(CATALOG_LOCAL_ONLY_NOTE.includes('HT') && CATALOG_LOCAL_ONLY_NOTE.includes('NoMod 与 DT'));

  // 2. SV 373650, OSB 383040, OOR 350277
  const hitSv = await lookupCatalogBeatmap({ beatmapId: 373650, fetchImpl: fn, baseUrl, useCache: false });
  assert.equal(hitSv.result.flags.sv, true);
  assert.equal(hitSv.result.v4.reliable, false);
  assert.equal(hitSv.result.v4.items, null);
  assert.equal(hitSv.result.v4.multidim, null);
  assert.equal(hitSv.result.v4.segments.length, 24);
  assert.ok(unreliableReasons(cardView(hitSv.result, 'v4').r).some(s => s.includes('变速（SV）')));

  const hitOsb = await lookupCatalogBeatmap({ beatmapId: 383040, fetchImpl: fn, baseUrl, useCache: false });
  assert.equal(hitOsb.result.flags.storyboard, true);
  assert.equal(hitOsb.result.flags.oszHasOsb, true);
  assert.equal(hitOsb.result.v4.reliable, false);

  const hitOor = await lookupCatalogBeatmap({ beatmapId: 350277, fetchImpl: fn, baseUrl, useCache: false });
  assert.equal(hitOor.result.v4.outOfRange, true);
  assert.equal(hitOor.result.v4.reliable, false);

  // 3. Excluded 1044345 & P2-3 copy text uses v4 version (never P1h!)
  const hitRej = await lookupCatalogBeatmap({ beatmapId: 1044345, fetchImpl: fn, baseUrl, useCache: false });
  assert.equal(hitRej.status, 'rejected');
  assert.equal(hitRej.result.ok, false);
  assert.equal(hitRej.result.model, 'v4');
  assert.equal(hitRej.result.reason, 'too_few_notes');
  const rejCopy = cardCopyText(cardView(hitRej.result, 'v4'), null, null, {
    header: { title: 'A Journey through 4K', artist: 'Various Artists', version: 'Delete Upon Download', creator: 'Cadmium-113', beatmapId: '1044345' },
    name: '谱面 #1044345',
    p1hVer: { version: '树星数 v1 (P1h)', frozen: '2026-10-14' },
    mode: 'v4',
  });
  assert.ok(rejCopy.includes(`版本：${V4_VERSION}（冻结日期 ${V4_FROZEN}）`), 'Excluded copy must use v4 version: ' + rejCopy);
  assert.equal(rejCopy.includes('P1h'), false, 'Excluded copy must never leak P1h version');

  // 4. Easy charts with negative affine/nonlinear sub-item stars
  for (const easyBid of [5363857, 239327, 1476794]) {
    const easyHit = await lookupCatalogBeatmap({ beatmapId: easyBid, fetchImpl: fn, baseUrl, useCache: false });
    assert.equal(easyHit.status, 'ok', 'Easy chart should decode cleanly: ' + easyBid);
  }

  // 5. Non-existent ID
  const miss = await lookupCatalogBeatmap({ beatmapId: 999999999, fetchImpl: fn, baseUrl, useCache: false });
  assert.equal(miss.status, 'not_found');

  // 6. Real search-index.json.gz loads all 22,668 rows, P2-1 beatmapset 724338 returns ALL 35 diffs, and P2-5 2k-char query stays fast
  const idx = await loadSearchIndex({ fetchImpl: fn, baseUrl, useCache: false });
  assert.ok(idx);
  assert.equal(idx.count, 22668);
  assert.equal(idx.byBid.get(193127).title, 'only my railgun (TV Size)');

  // P2-1: Pure numeric beatmapset 724338 has 35 4K diffs -> must return ALL 35 (not truncated to 25!)
  const set724 = searchCatalogIndex(idx, '724338', { limit: 25 });
  assert.equal(set724.exactSet, true);
  assert.equal(set724.exactSetCount, 35);
  assert.equal(set724.items.length, 35);

  // P2-5: 2,000-char repeated-word query completes in milliseconds
  const tLong0 = performance.now();
  const longRes = searchCatalogIndex(idx, 'railgun '.repeat(260), { limit: 25 });
  const longMs = performance.now() - tLong0;
  assert.equal(longRes.truncated, true);
  assert.ok(longRes.items.some(x => x.bid === 193127));
  assert.ok(longMs < 150, `Long repeated query too slow: ${longMs.toFixed(1)}ms`);
});

test('P2-2: empty/corrupt search-index, empty/wrong-bucket bid shards, and mismatched md5 records evict cache and recover on retry', async () => {
  resetCatalogCache();
  resetSearchCache();
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57';
  const realManifest = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'));
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-p22',
    source_cutoff: '2026-12-01',
    count: 1,
    acc_curve_dtheta: realManifest.acc_curve_dtheta,
    search_index: { path: 'search-index.json.gz', encoding: 'gzip' },
    shards: {
      md5: { count: 256, dir: 'md5', ext: '.json.gz', encoding: 'gzip' },
      bid: { count: 100, dir: 'bid', mode: 'md5_pointer', ext: '.json.gz', encoding: 'gzip' },
    },
  };
  const validIndexDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [[193127, 63089, md5A, 'fripSide', 'only my railgun', '4K HD', 'DJPop', 1, 1.93, 3.11, 0]],
  };
  const real193 = JSON.parse(
    new TextDecoder().decode(await decompressGzipBytes(fs.readFileSync(path.join(CATALOG_DIR, 'md5/2a.json.gz'))))
  )[md5A];
  const mismatched193 = { ...real193, beatmap_id: 193128 };

  let mode = 'empty_index';
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
    if (href.includes('search-index.json.gz')) {
      if (mode === 'empty_index') return makeBytesResponse({ ...validIndexDoc, rows: [] }, { compress: true });
      if (mode === 'wrong_count_index') return makeBytesResponse({ ...validIndexDoc, rows: [validIndexDoc.rows[0], [193128, 63089, '383029a705f65cfca86b7e3cb9df2e51', 'fripSide', 'only my railgun', '4K MX', 'DJPop', 1, 3.15, 5.18, 0]] }, { compress: true });
      return makeBytesResponse(validIndexDoc, { compress: true });
    }
    if (href.includes('/bid/27.json.gz')) {
      if (mode === 'empty_bid') return makeBytesResponse({}, { compress: true });
      if (mode === 'wrong_bucket_bid') return makeBytesResponse({ '193128': md5A }, { compress: true });
      return makeBytesResponse({ '193127': md5A }, { compress: true });
    }
    if (href.includes('/md5/2a.json.gz')) {
      if (mode === 'empty_md5') return makeBytesResponse({}, { compress: true });
      if (mode === 'wrong_prefix_md5') return makeBytesResponse({ 'ff000000000000000000000000000000': real193 }, { compress: true });
      if (mode === 'mismatch_bid') return makeBytesResponse({ [md5A]: mismatched193 }, { compress: true });
      return makeBytesResponse({ [md5A]: real193 }, { compress: true });
    }
    return { ok: false, status: 404 };
  };

  // Empty & count-mismatched search index must fail and evict cache -> later retry succeeds without manual reset!
  mode = 'empty_index';
  assert.equal(await loadSearchIndex({ fetchImpl: mockFetch, useCache: true }), null);
  mode = 'wrong_count_index';
  assert.equal(await loadSearchIndex({ fetchImpl: mockFetch, useCache: true }), null);
  mode = 'ok';
  const goodIdx = await loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  assert.equal(goodIdx?.count, 1);

  // Empty & wrong-bucket bid shard must fail and evict cache -> later retry succeeds!
  resetSearchCache();
  mode = 'empty_bid';
  assert.equal((await resolveMd5ByBeatmapId(193127, manifest, { fetchImpl: mockFetch, useCache: true })).ok, false);
  mode = 'wrong_bucket_bid';
  assert.equal((await resolveMd5ByBeatmapId(193127, manifest, { fetchImpl: mockFetch, useCache: true })).ok, false);

  // Empty md5 shard, wrong-prefix md5 shard, and beatmap_id mismatch (193127 -> 193128) must fail, evict cache, and recover!
  mode = 'empty_md5';
  assert.equal((await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true })).status, 'error');
  mode = 'wrong_prefix_md5';
  assert.equal((await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true })).status, 'error');
  mode = 'mismatch_bid';
  const badId = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true });
  assert.equal(badId.status, 'error');
  assert.ok(badId.message.includes('身份不匹配'));

  // Now serve valid shard WITHOUT calling resetCatalogCache/resetSearchCache -> immediate recovery!
  mode = 'ok';
  const recovered = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true });
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.result.v4.star.toFixed(2), '1.93');

  resetCatalogCache();
  resetSearchCache();
});

test('P1 cache recovery: forged CRC32 gzip shard is rejected without caching and recovers 1.93 on both native and fallback paths', async () => {
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57';
  const realManifest = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'));
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-p1-crc',
    source_cutoff: '2026-12-01',
    count: 1,
    acc_curve_dtheta: realManifest.acc_curve_dtheta,
    shards: {
      md5: { count: 256, dir: 'md5', ext: '.json.gz', encoding: 'gzip' },
      bid: { count: 100, dir: 'bid', mode: 'md5_pointer', ext: '.json.gz', encoding: 'gzip' },
    },
  };
  const realShardBytes = fs.readFileSync(path.join(CATALOG_DIR, 'md5/2a.json.gz'));
  const realShardJson = new TextDecoder().decode(await decompressGzipBytes(realShardBytes));
  assert.ok(realShardJson.includes('"total":1.93119'));
  const tamperedShardJson = realShardJson.replace('"total":1.93119', '"total":3.93119');
  assert.equal(tamperedShardJson.length, realShardJson.length);
  const tamperedGz = gzipSync(new Uint8Array(Buffer.from(tamperedShardJson, 'utf8')));
  const forgedShard = new Uint8Array(tamperedGz);
  forgedShard.set(realShardBytes.subarray(realShardBytes.length - 8), forgedShard.length - 8);

  const origDS = globalThis.DecompressionStream;
  for (const disableNative of [false, true]) {
    resetCatalogCache();
    resetSearchCache();
    if (disableNative) globalThis.DecompressionStream = undefined;
    try {
      let serveForged = true;
      let md5Fetches = 0;
      const mockFetch = async (url) => {
        const href = String(url);
        if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
        if (href.includes('/bid/27.json.gz')) return makeBytesResponse({ '193127': md5A }, { compress: true });
        if (href.includes('/md5/2a.json.gz')) {
          md5Fetches++;
          const buf = serveForged ? forgedShard : new Uint8Array(realShardBytes);
          return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
        }
        return { ok: false, status: 404 };
      };

      const bad = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true });
      assert.equal(bad.status, 'error', `Forged gzip must be rejected (disableNative=${disableNative})`);
      assert.equal(md5Fetches, 1);

      serveForged = false;
      const good = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true });
      assert.equal(good.status, 'ok', `Recovery after clean shard must succeed (disableNative=${disableNative})`);
      assert.equal(good.result.v4.star.toFixed(2), '1.93');
      assert.equal(md5Fetches, 2, 'Forged shard must not poison shardCache');
    } finally {
      globalThis.DecompressionStream = origDS;
    }
  }
  resetCatalogCache();
  resetSearchCache();
});

test('P2-2 real search entry: swapped search-index MD5s evict searchIndex on mismatch and recover on re-search', async () => {
  resetCatalogCache();
  resetSearchCache();
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57'; // 193127
  const md5B = '383029a705f65cfca86b7e3cb9df2e51'; // 193128
  const realManifest = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'));
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-p22-search',
    source_cutoff: '2026-12-01',
    count: 2,
    acc_curve_dtheta: realManifest.acc_curve_dtheta,
    search_index: { path: 'search-index.json.gz', encoding: 'gzip' },
    shards: {
      md5: { count: 256, dir: 'md5', ext: '.json.gz', encoding: 'gzip' },
      bid: { count: 100, dir: 'bid', mode: 'md5_pointer', ext: '.json.gz', encoding: 'gzip' },
    },
  };
  const swappedIndex = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      [193127, 63089, md5B, 'fripSide', 'only my railgun (TV Size)', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
      [193128, 63089, md5A, 'fripSide', 'only my railgun (TV Size)', '4K MX', 'DJPop', 1, 3.15, 5.18, 0],
    ],
  };
  const validIndex = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      [193127, 63089, md5A, 'fripSide', 'only my railgun (TV Size)', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
      [193128, 63089, md5B, 'fripSide', 'only my railgun (TV Size)', '4K MX', 'DJPop', 1, 3.15, 5.18, 0],
    ],
  };
  const raw2a = fs.readFileSync(path.join(CATALOG_DIR, 'md5/2a.json.gz'));
  const raw38 = fs.readFileSync(path.join(CATALOG_DIR, 'md5/38.json.gz'));

  let serveSwapped = true;
  let indexFetches = 0;
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
    if (href.includes('search-index.json.gz')) {
      indexFetches++;
      return makeBytesResponse(serveSwapped ? swappedIndex : validIndex, { compress: true });
    }
    if (href.includes('/md5/2a.json.gz')) return { ok: true, arrayBuffer: async () => raw2a.buffer.slice(raw2a.byteOffset, raw2a.byteOffset + raw2a.byteLength) };
    if (href.includes('/md5/38.json.gz')) return { ok: true, arrayBuffer: async () => raw38.buffer.slice(raw38.byteOffset, raw38.byteOffset + raw38.byteLength) };
    return { ok: false, status: 404 };
  };

  // 1. Load swapped search index & simulate selecting 193127 from search dropdown (explicit md5 + fromSearchIndex: true)
  const idxBad = await loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  assert.equal(indexFetches, 1);
  const pickedBad = searchCatalogIndex(idxBad, 'fripSide railgun hd').items[0];
  assert.equal(pickedBad.bid, 193127);
  assert.equal(pickedBad.md5, md5B);

  const firstTry = await lookupCatalogBeatmap({
    beatmapId: pickedBad.bid,
    md5: pickedBad.md5,
    meta: metaFromIndexEntry(pickedBad),
    fromSearchIndex: true,
    fetchImpl: mockFetch,
    useCache: true,
  });
  assert.equal(firstTry.status, 'error');
  assert.ok(firstTry.message.includes('身份不匹配'));
  assert.equal(getLoadedSearchIndex(), null, 'Swapped search index must be evicted after explicit-md5 mismatch');

  // 2. Restore server to valid index and retry via search entry (NO manual reset!)
  serveSwapped = false;
  const idxGood = await loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  assert.equal(indexFetches, 2, 'Evicted search index must be re-fetched on retry');
  const pickedGood = searchCatalogIndex(idxGood, 'fripSide railgun hd').items[0];
  assert.equal(pickedGood.md5, md5A);

  const secondTry = await lookupCatalogBeatmap({
    beatmapId: pickedGood.bid,
    md5: pickedGood.md5,
    meta: metaFromIndexEntry(pickedGood),
    fromSearchIndex: true,
    fetchImpl: mockFetch,
    useCache: true,
  });
  assert.equal(secondTry.status, 'ok');
  assert.equal(secondTry.result.v4.star.toFixed(2), '1.93');

  resetCatalogCache();
  resetSearchCache();
});

test('P1 dedupe & hydration identity: authoritative catalogRecord match blocks swapped-index reuse & protects existing card', async () => {
  resetCatalogCache();
  resetSearchCache();
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57'; // 193127
  const md5B = '383029a705f65cfca86b7e3cb9df2e51'; // 193128
  const raw2a = fs.readFileSync(path.join(CATALOG_DIR, 'md5/2a.json.gz'));
  const raw38 = fs.readFileSync(path.join(CATALOG_DIR, 'md5/38.json.gz'));
  const rec193127 = JSON.parse(new TextDecoder().decode(await decompressGzipBytes(raw2a)))[md5A];
  const rec193128 = JSON.parse(new TextDecoder().decode(await decompressGzipBytes(raw38)))[md5B];

  // 1. Direct identity matcher invariants (authoritative catalogRecord only)
  assert.equal(catalogRecordMatchesQuery(rec193128, { beatmapId: 193128, md5: md5B }), true);
  assert.equal(catalogRecordMatchesQuery(rec193128, { beatmapId: 193127, md5: md5B }), false, 'Same MD5 with different bid must NOT match existing card');
  assert.equal(catalogRecordMatchesQuery(rec193128, { beatmapId: 193128, md5: md5A }), false, 'Same bid with different MD5 must NOT match existing card');
  assert.equal(catalogRecordMatchesQuery(rec193128, { beatmapId: 193128 }), true);
  assert.equal(catalogRecordMatchesQuery(rec193128, { beatmapId: 193127 }), false);
  assert.equal(catalogRecordMatchesQuery(rec193128, { beatmapId: 193128, md5: 'not-an-md5' }), false);

  assert.equal(catalogIdentityMatchesRecord(rec193128, { bid: 193128, md5: md5B }), true);
  assert.equal(catalogIdentityMatchesRecord(rec193128, { bid: 193128, md5: md5A }), false);
  assert.equal(catalogIdentityMatchesRecord(rec193128, { bid: 193127, md5: md5B }), false);
  assert.equal(catalogIdentityMatchesRecord(rec193127, { beatmapId: '193127', md5: md5A }), true);

  // 2. End-to-end simulation of ?b=193128 open + swapped index hydration/dropdown/ID/URL attacks + clean recovery
  const realManifest = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'));
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-p1-dedupe',
    source_cutoff: '2026-12-01',
    count: 2,
    acc_curve_dtheta: realManifest.acc_curve_dtheta,
    search_index: { path: 'search-index.json.gz', encoding: 'gzip' },
    shards: {
      md5: { count: 256, dir: 'md5', ext: '.json.gz', encoding: 'gzip' },
      bid: { count: 100, dir: 'bid', mode: 'md5_pointer', ext: '.json.gz', encoding: 'gzip' },
    },
  };
  const swappedIndex = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      [193127, 63089, md5B, 'fripSide', 'only my railgun (TV Size)', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
      [193128, 63089, md5A, 'fripSide', 'only my railgun (TV Size)', '4K MX', 'DJPop', 1, 3.15, 5.18, 0],
    ],
  };
  const cleanIndex = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      [193127, 63089, md5A, 'fripSide', 'only my railgun (TV Size)', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
      [193128, 63089, md5B, 'fripSide', 'only my railgun (TV Size)', '4K MX', 'DJPop', 1, 3.15, 5.18, 0],
    ],
  };

  let serveSwapped = true;
  let indexFetches = 0;
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
    if (href.includes('search-index.json.gz')) {
      indexFetches++;
      return makeBytesResponse(serveSwapped ? swappedIndex : cleanIndex, { compress: true });
    }
    if (href.includes('/bid/28.json.gz')) return makeBytesResponse({ '193128': md5B }, { compress: true });
    if (href.includes('/bid/27.json.gz')) return makeBytesResponse({ '193127': md5A }, { compress: true });
    if (href.includes('/md5/2a.json.gz')) return { ok: true, arrayBuffer: async () => raw2a.buffer.slice(raw2a.byteOffset, raw2a.byteOffset + raw2a.byteLength) };
    if (href.includes('/md5/38.json.gz')) return { ok: true, arrayBuffer: async () => raw38.buffer.slice(raw38.byteOffset, raw38.byteOffset + raw38.byteLength) };
    return { ok: false, status: 404 };
  };

  // Open existing card 193128 via ?b=193128
  const open128 = await lookupCatalogBeatmap({ beatmapId: 193128, fetchImpl: mockFetch, useCache: true });
  assert.equal(open128.status, 'ok');
  const existingCards = [{ catalogRecord: open128.record, catalogMeta: null, star: open128.result.v4.star.toFixed(2) }];

  // Async hydration with swapped index MUST reject & evict without modifying card 193128
  const badIdx1 = await loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  const badHydrateEntry = badIdx1.byBid.get(193128);
  assert.equal(catalogIdentityMatchesRecord(existingCards[0].catalogRecord, badHydrateEntry), false);
  evictSearchIndex(badIdx1);
  assert.equal(getLoadedSearchIndex(), null);
  assert.equal(existingCards[0].catalogMeta, null);

  // User searches & selects 193127 while swapped index is served -> MUST NOT dedupe onto 193128; MUST fail & evict
  const badIdx2 = await loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  const swapped127 = badIdx2.byBid.get(193127);
  const swappedMeta127 = metaFromIndexEntry(swapped127);
  const existingHit = existingCards.find(c =>
    catalogRecordMatchesQuery(c.catalogRecord, { beatmapId: swapped127.bid, md5: swapped127.md5 }) &&
    catalogIdentityMatchesRecord(c.catalogRecord, swappedMeta127)
  );
  assert.equal(existingHit, undefined, 'Swapped 193127 (md5B) must NEVER reuse existing 193128 card');
  const reject127 = await lookupCatalogBeatmap({
    beatmapId: swapped127.bid,
    md5: swapped127.md5,
    meta: swappedMeta127,
    fromSearchIndex: true,
    fetchImpl: mockFetch,
    useCache: true,
  });
  assert.equal(reject127.status, 'error');
  assert.equal(getLoadedSearchIndex(), null);

  // Server restores clean index -> re-search fetches fresh index & opens genuine 193127 (1.93★)
  serveSwapped = false;
  const goodIdx = await loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  assert.equal(indexFetches, 3);
  const clean127 = goodIdx.byBid.get(193127);
  const open127 = await lookupCatalogBeatmap({
    beatmapId: clean127.bid,
    md5: clean127.md5,
    meta: metaFromIndexEntry(clean127),
    fromSearchIndex: true,
    fetchImpl: mockFetch,
    useCache: true,
  });
  assert.equal(open127.status, 'ok');
  assert.equal(open127.result.v4.star.toFixed(2), '1.93');
  assert.equal(existingCards[0].star, '3.15');

  resetCatalogCache();
  resetSearchCache();
});

test('P2 stored DEFLATE block NLEN one-complement check rejects tampered NLEN on both native and fflate paths and recovers', async () => {
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57';
  const raw2a = fs.readFileSync(path.join(CATALOG_DIR, 'md5/2a.json.gz'));
  const real193 = JSON.parse(new TextDecoder().decode(await decompressGzipBytes(raw2a)))[md5A];
  const singleShardBytes = Buffer.from(JSON.stringify({ [md5A]: real193 }), 'utf8');
  const cleanStoredGz = makeStoredGzip(singleShardBytes);

  // Clean stored-block gzip passes BOTH native and forced fflate fallback
  const parsedNative = await parseJsonBytes(cleanStoredGz, { timeoutMs: 2000, forceFallback: false });
  assert.equal(parsedNative[md5A].beatmap_id, 193127);
  const parsedFallback = await parseJsonBytes(cleanStoredGz, { timeoutMs: 2000, forceFallback: true });
  assert.equal(parsedFallback[md5A].beatmap_id, 193127);

  // Single-bit flip in NLEN (byte 13) while keeping LEN, payload, CRC32 & ISIZE intact
  const badNlenGz = new Uint8Array(cleanStoredGz);
  badNlenGz[13] ^= 0x01;
  await assert.rejects(() => parseJsonBytes(badNlenGz, { timeoutMs: 2000, forceFallback: false }));
  await assert.rejects(() => parseJsonBytes(badNlenGz, { timeoutMs: 2000, forceFallback: true }), /invalid stored block length/);

  // Cache-recovery verification across BOTH native and disabled-native fallback paths
  const realManifest = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'));
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-p2-nlen',
    source_cutoff: '2026-12-01',
    count: 1,
    acc_curve_dtheta: realManifest.acc_curve_dtheta,
    shards: {
      md5: { count: 256, dir: 'md5', ext: '.json.gz', encoding: 'gzip' },
      bid: { count: 100, dir: 'bid', mode: 'md5_pointer', ext: '.json.gz', encoding: 'gzip' },
    },
  };
  const origDS = globalThis.DecompressionStream;
  for (const disableNative of [false, true]) {
    resetCatalogCache();
    resetSearchCache();
    if (disableNative) globalThis.DecompressionStream = undefined;
    try {
      let serveBad = true;
      let fetches = 0;
      const mockFetch = async (url) => {
        const href = String(url);
        if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
        if (href.includes('/bid/27.json.gz')) return makeBytesResponse({ '193127': md5A }, { compress: true });
        if (href.includes('/md5/2a.json.gz')) {
          fetches++;
          const buf = serveBad ? badNlenGz : cleanStoredGz;
          return { ok: true, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
        }
        return { ok: false, status: 404 };
      };
      const badRes = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true });
      assert.equal(badRes.status, 'error', `Bad NLEN must be rejected (disableNative=${disableNative})`);
      assert.equal(fetches, 1);

      serveBad = false;
      const goodRes = await lookupCatalogBeatmap({ beatmapId: 193127, fetchImpl: mockFetch, useCache: true });
      assert.equal(goodRes.status, 'ok', `Clean stored block must recover (disableNative=${disableNative})`);
      assert.equal(goodRes.result.v4.star.toFixed(2), '1.93');
      assert.equal(fetches, 2);
    } finally {
      globalThis.DecompressionStream = origDS;
    }
  }
  resetCatalogCache();
  resetSearchCache();
});

test('P1-1 & P1-2: select guard drops slow out-of-order shards and stale failures; active global mod governs displayed rate', async () => {
  const { fn } = makeLocalCatalogFetch();
  const baseUrl = 'http://local/catalog/v4/';
  const guard = createCatalogSelectGuard();
  const cards = [];
  let statusText = '';
  let failSlow = false;
  let releaseSlow;
  let slowGate = new Promise(resolve => { releaseSlow = resolve; });

  const controlledFetch = async (url, opts) => {
    const href = String(url);
    if (href.includes('/md5/2a.json.gz')) {
      await slowGate;
      if (failSlow) return { ok: false, status: 503 };
    }
    return fn(url, opts);
  };

  let activeMod = 1;
  async function selectBeatmap(bid) {
    const token = guard.next();
    statusText = `loading #${bid}`;
    const fetchRate = activeMod === 1.5 ? 1.5 : 1;
    const out = await lookupCatalogBeatmap({ beatmapId: bid, rate: fetchRate, fetchImpl: controlledFetch, baseUrl, useCache: false });
    if (!guard.isCurrent(token)) return 'dropped';
    if (out.status !== 'ok') {
      statusText = out.message;
      return 'error';
    }
    const cardRate = activeMod;
    const shown = (cardRate === 1 || cardRate === 1.5)
      ? (out.result.rate === cardRate ? out.result : rebuildCatalogResultForRate(out.record, out.manifest, out.meta, cardRate))
      : null;
    cards.unshift({ bid, rate: cardRate, star: shown ? shown.v4.star.toFixed(2) : null, limited: !shown });
    statusText = '';
    return 'opened';
  }

  // Case 1: Delayed 193127 followed by fast 193128 -> 193128 opens #1, delayed 193127 is dropped!
  const pSlow = selectBeatmap(193127);
  const pFast = selectBeatmap(193128);
  assert.equal(await pFast, 'opened');
  assert.equal(cards[0].bid, 193128);
  assert.equal(cards[0].star, '3.15');
  releaseSlow();
  assert.equal(await pSlow, 'dropped');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].bid, 193128);
  assert.equal(statusText, '');

  // Case 2: Delayed failing 193127 followed by succeeding 193128 -> stale error must NOT overwrite clean status!
  failSlow = true;
  slowGate = new Promise(resolve => { releaseSlow = resolve; });
  const pFailSlow = selectBeatmap(193127);
  const pOkFast = selectBeatmap(193128);
  assert.equal(await pOkFast, 'opened');
  assert.equal(statusText, '');
  releaseSlow();
  assert.equal(await pFailSlow, 'dropped');
  assert.equal(statusText, '');
  failSlow = false;

  // Case 3 (P1-2a): Pre-selected HT (0.75) shows 0.75x limited notice, NOT silent 1.00x star
  activeMod = 0.75;
  slowGate = Promise.resolve();
  assert.equal(await selectBeatmap(193127), 'opened');
  assert.equal(cards[0].rate, 0.75);
  assert.equal(cards[0].limited, true);
  assert.equal(cards[0].star, null);

  // Case 4 (P1-2b): Mid-load switch from NoMod -> DT displays 1.50x DT star (5.18 for 193128)
  activeMod = 1;
  let releaseMid;
  const midFetch = async (url, opts) => {
    if (String(url).includes('/md5/38.json.gz')) await new Promise(r => { releaseMid = r; });
    return fn(url, opts);
  };
  const midToken = guard.next();
  const midPromise = lookupCatalogBeatmap({ beatmapId: 193128, rate: 1, fetchImpl: midFetch, baseUrl, useCache: false });
  while (!releaseMid) await new Promise(r => setTimeout(r, 5));
  activeMod = 1.5;
  releaseMid();
  const midOut = await midPromise;
  assert.equal(guard.isCurrent(midToken), true);
  const dtShown = rebuildCatalogResultForRate(midOut.record, midOut.manifest, midOut.meta, activeMod);
  assert.equal(dtShown.rate, 1.5);
  assert.equal(dtShown.v4.star.toFixed(2), '5.18');
});

test('XSS payload strings stay literal text and multidimPanel handles profile === null cleanly', () => {
  const xssTitle = '<img src=x onerror=alert(1)>';
  const xssArtist = '"><script>alert(2)</script>';
  const xssVersion = '<svg onload=alert(3)>';
  const xssCreator = '<b>evil</b>';

  const doc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [[777001, 77700, '0123456789abcdef0123456789abcdef', xssArtist, xssTitle, xssVersion, xssCreator, 1, 4.20, 6.10, 0]],
  };
  const idx = buildSearchIndex(doc);
  const found = searchCatalogIndex(idx, 'onerror=alert');
  assert.equal(found.items.length, 1);
  const meta = metaFromIndexEntry(found.items[0]);
  assert.equal(displayName(meta, 'fallback'), `${xssArtist} - ${xssTitle} [${xssVersion}]`);

  const prevDoc = globalThis.document;
  function makeNode(tag) {
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      open: false,
      children: [],
      get childElementCount() { return this.children.length; },
      append(...kids) { this.children.push(...kids); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatchToggle() { this.open = true; listeners.get('toggle')?.(); },
    };
    return el;
  }
  globalThis.document = { createElement: makeNode };
  try {
    const panel = multidimPanel({
      axes: [
        { axis: 'jack_chord_mid', star: 4.12, loss_share: 0.25 },
        { axis: 'jack_vibro_110', star: null, loss_share: 0 },
        { axis: 'jack_anchor_long', star: null, loss_share: 0 },
        { axis: 'stream_total', star: 4.88, loss_share: 0.42 },
        { axis: 'chordstream_all', star: null, loss_share: 0 },
        { axis: 'ln_inverse_or_hold', star: null, loss_share: 0 },
        { axis: 'ln_release_open', star: null, loss_share: 0 },
        { axis: 'ln_lock_shield', star: null, loss_share: 0 },
      ],
      profile: null,
    });
    panel.dispatchToggle();
    assert.equal(panel.children.length, 2);
    const body = panel.children[1];
    const axisList = body.children.find(c => c.className === 'md-axes');
    assert.equal(axisList.children.length, 2);
    assert.equal(axisList.children[0].children[0].textContent, '常规多押叠');
    assert.equal(axisList.children[1].children[1].textContent, '4.88 ★');
    assert.ok(body.children.some(c => c.className === 'md-help' && c.textContent.includes('.osu')));
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Bug A: lookupV4Catalog prefers canonical MD5-matched record.beatmap_id/beatmapset_id over stale .osu headers and copies canonical ID', async () => {
  resetCatalogCache();
  const lines = [
    'osu file format v14',
    '[General]',
    'Mode: 3',
    '[Metadata]',
    'Title:Barbie Girl',
    'Artist:Aqua',
    'Creator:Mapper',
    'Version:x1.3',
    'BeatmapID:4035657',
    'BeatmapSetID:999999',
    '[Difficulty]',
    'CircleSize:4',
    'OverallDifficulty:8',
    '[TimingPoints]',
    '0,500,4,1,0,100,1,0',
    '[HitObjects]',
  ];
  for (let i = 0; i < 40; i++) {
    const colX = [64, 192, 320, 448][i % 4];
    const t = Math.round((i / 39) * 20000);
    lines.push(`${colX},192,${t},1,0,0:0:0:0:`);
  }
  const text = lines.join('\r\n') + '\r\n';
  const bytes = new Uint8Array(Buffer.from(text, 'utf8'));
  const md5 = md5Hex(bytes);
  const prefix = md5.slice(0, 2);
  const header = parseOsuHeader(text);
  assert.equal(header.beatmapId, 4035657, 'Stale file header has wrong BeatmapID');

  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-bug-a',
    source_cutoff: '2026-12-01',
    count: 1,
    shards: { md5: { count: 256, dir: 'md5', ext: '.json.gz', encoding: 'gzip' } },
  };
  const makeRec = (overrides = {}) => ({
    md5,
    beatmap_id: 4033635,
    beatmapset_id: 1948169,
    approved: 1,
    status: 'ok',
    od: 8,
    n_obj: 40,
    n_ln: 0,
    dur_s: 20,
    sv_frac: 0,
    sb_lines: 0,
    set_sb: 0,
    warnings: [],
    nm: {
      total: 7.68,
      theta: 1.5,
      peak_10s: 7.68,
      seg_10s: [750, 768, 760],
      v2: 7.4,
      dims: {
        jack: { star: 6.1, share: 0.2, display: true },
        stream: { star: 7.2, share: 0.3, display: true },
        chordstream: { star: 7.5, share: 0.25, display: true },
        tech: { star: 5.5, share: 0.15, display: true },
        ln: { star: 3.0, share: 0.05, display: true },
        stamina: { star: 6.8, share: 0.05, display: true },
      },
      axes8: null,
    },
    dt: { total: 10.1, theta: 2.3, peak_10s: 10.2 },
    ...overrides,
  });

  const makeMock = (rec) => async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
    if (href.includes(`/md5/${prefix}.json.gz`)) return makeBytesResponse({ [md5]: rec }, { compress: true });
    return { ok: false, status: 404 };
  };

  const hit = await lookupV4Catalog({
    bytes, rate: 1, mode: 'v4',
    fetchImpl: makeMock(makeRec()),
    baseUrl: 'http://local/catalog/v4/',
    useCache: false,
    fineLoader: async () => null,
  });
  assert.equal(hit.ok, true);
  assert.equal(hit.beatmapId, '4033635', 'Canonical catalog beatmap_id must win over stale file header');
  assert.equal(hit.beatmapSetId, '1948169', 'Canonical catalog beatmapset_id must win over stale file header');
  const copied = cardCopyText(cardView(hit, 'v4'), null, null, { header, name: '4033635.osu', mode: 'v4' });
  assert.ok(copied.includes('beatmap id：4033635'), copied);
  assert.equal(copied.includes('4035657'), false, 'Stale file BeatmapID must not leak into copied text');

  // Fallback to file header when record omits beatmap_id/beatmapset_id
  const hitNoId = await lookupV4Catalog({
    bytes, rate: 1, mode: 'v4',
    fetchImpl: makeMock(makeRec({ beatmap_id: null, beatmapset_id: null })),
    baseUrl: 'http://local/catalog/v4/',
    useCache: false,
    fineLoader: async () => null,
  });
  assert.equal(hitNoId.ok, true);
  assert.equal(hitNoId.beatmapId, '4035657');
  assert.equal(hitNoId.beatmapSetId, '999999');
  resetCatalogCache();
});

test('Bug B: shared in-flight search-index evicted by concurrent hydration fails live-index identity check', async () => {
  resetCatalogCache();
  resetSearchCache();
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57';
  const md5B = '383029a705f65cfca86b7e3cb9df2e51';
  const manifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    enabled: true,
    rev: 'test-bug-b',
    source_cutoff: '2026-12-01',
    count: 2,
    search_index: { path: 'search-index.json.gz', encoding: 'gzip' },
  };
  const swappedDoc = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    rows: [
      [193127, 63089, md5B, 'fripSide', 'only my railgun', '4K HD', 'DJPop', 1, 1.93, 3.11, 0],
      [193128, 63089, md5A, 'fripSide', 'only my railgun', '4K MX', 'DJPop', 1, 3.15, 5.18, 0],
    ],
  };
  let releaseIndex;
  let indexFetches = 0;
  const gate = new Promise(r => { releaseIndex = r; });
  const mockFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return makeBytesResponse(manifest);
    if (href.includes('search-index.json.gz')) {
      indexFetches++;
      await gate;
      return makeBytesResponse(swappedDoc, { compress: true });
    }
    return { ok: false, status: 404 };
  };

  // Both background hydration and live search share ONE in-flight searchIndexPromise (single fetch)
  const pHydrate = loadSearchIndex({ fetchImpl: mockFetch, useCache: true });
  const pSearch = loadSearchIndex({ fetchImpl: mockFetch, useCache: true });

  let renderedFromEvicted = false;
  let idxHydrate = null;
  let idxSearch = null;
  const rec128 = { beatmap_id: 193128, md5: md5B };
  const hDone = pHydrate.then(idx => {
    idxHydrate = idx;
    const entry = idx.byBid.get(193128);
    if (!catalogIdentityMatchesRecord(rec128, entry)) evictSearchIndex(idx);
  });
  const sDone = pSearch.then(loaded => {
    idxSearch = loaded;
    if (loaded && loaded === getLoadedSearchIndex()) renderedFromEvicted = true;
  });

  releaseIndex();
  await Promise.all([hDone, sDone]);
  assert.equal(indexFetches, 1, 'Concurrent callers must share one in-flight search-index fetch');
  assert.equal(idxHydrate, idxSearch, 'Both callers receive the exact same resolved index object');
  assert.equal(getLoadedSearchIndex(), null);
  assert.equal(renderedFromEvicted, false, 'Shared in-flight search listener must NOT render evicted index');

  resetCatalogCache();
  resetSearchCache();
});

test('Curve C contract: rejects records with ac when manifest lacks acc_curve_dtheta or when ac is corrupted, while allowing ac=null', async () => {
  const md5A = '2af9474cdc00229d9cbc30b7a5d9dd57';
  const realManifest = JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'manifest.json'), 'utf8'));
  const raw2a = fs.readFileSync(path.join(CATALOG_DIR, 'md5/2a.json.gz'));
  const real193 = JSON.parse(new TextDecoder().decode(await decompressGzipBytes(raw2a)))[md5A];
  assert.ok(Array.isArray(real193.nm.ac) && real193.nm.ac.length === realManifest.acc_curve_dtheta.length);

  // 1. Missing manifest.acc_curve_dtheta with non-null record block.ac -> strictly rejected
  const noGridManifest = { ...realManifest };
  delete noGridManifest.acc_curve_dtheta;
  assert.equal(rebuildCatalogResultForRate(real193, noGridManifest, null, 1), null, 'record with ac must fail without acc_curve_dtheta');

  // 2. Corrupted ac arrays (non-monotone, wrong length, out of bounds) -> strictly rejected
  const badLenRec = { ...real193, nm: { ...real193.nm, ac: real193.nm.ac.slice(0, 3) } };
  assert.equal(rebuildCatalogResultForRate(badLenRec, realManifest, null, 1), null, 'wrong-length ac must be rejected');

  const nonMonoAc = [...real193.nm.ac];
  nonMonoAc[0] = nonMonoAc[1] + 50;
  const badMonoRec = { ...real193, nm: { ...real193.nm, ac: nonMonoAc } };
  assert.equal(rebuildCatalogResultForRate(badMonoRec, realManifest, null, 1), null, 'non-monotone ac must be rejected');

  const oobAc = [...real193.nm.ac];
  oobAc[oobAc.length - 1] = 10050;
  const badOobRec = { ...real193, nm: { ...real193.nm, ac: oobAc } };
  assert.equal(rebuildCatalogResultForRate(badOobRec, realManifest, null, 1), null, 'out-of-range ac must be rejected');

  // 3. Legitimate ac: null succeeds cleanly with accCurve === null
  const nullAcRec = { ...real193, nm: { ...real193.nm, ac: null } };
  const okNull = rebuildCatalogResultForRate(nullAcRec, realManifest, null, 1);
  assert.ok(okNull && okNull.ok === true);
  assert.equal(okNull.v4.accCurve, null);
});
