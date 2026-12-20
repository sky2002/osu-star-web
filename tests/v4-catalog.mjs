import assert from 'node:assert/strict';
import test from 'node:test';
import { md5Hex } from '../docs/js/md5.js';
import {
  isCatalogEligible, validManifest, decodeSeg10s, decodeDims, decodeAxes8, lookupV4Catalog, resetCatalogCache,
} from '../docs/js/v4-catalog.js';
import { cardView, scoreRequest, mergeCatalogFlags } from '../docs/js/v4-star.js';
import { unreliableReasons } from '../docs/js/ui-lib.js';

function makeChart({ od = 8, n = 40, mode = 3, cs = 4, sb = false, sv = false } = {}) {
  const lines = [
    'osu file format v14',
    '[General]', `Mode:${mode}`,
    '[Metadata]', 'Title:Catalog Test', 'Artist:Tester', 'Creator:Mapper', 'Version:4K Normal', 'BeatmapID:999001',
    '[Difficulty]', `CircleSize:${cs}`, `OverallDifficulty:${od}`,
    '[Events]',
    ...(sb ? ['Sprite,Background,Centre,"bg.png",0,0'] : []),
    '[TimingPoints]', '0,500,4,2,1,50,1,0',
    ...(sv ? ['2000,-50,4,2,1,50,0,0'] : []),
    '[HitObjects]',
  ];
  for (let i = 0; i < n; i++) {
    const t = i * 500, x = 64 + (i % 4) * 128;
    lines.push(i % 4 === 0 ? `${x},192,${t},128,0,${t + 200}:0:0:0:0:` : `${x},192,${t},1,0,0:0:0:0:`);
  }
  return new Uint8Array(Buffer.from(lines.join('\n'), 'utf8'));
}

function makeRecord(md5, overrides = {}) {
  return {
    beatmap_id: 999001,
    md5,
    od: 8,
    n_notes: 40,
    n_ln: 10,
    dur_s: 19.5,
    status: 'ok',
    warnings: [],
    excluded_reason: null,
    nm: {
      total: 4.56,
      theta: -0.21,
      v2: 4.82,
      oor: false,
      peak_10s: { start_s: 5, end_s: 15, star: 4.91 },
      dims: {
        jack: { star: 4.10, share: 0.25, display: true },
        stream: { star: 4.40, share: 0.35, display: true },
        chordstream: { star: null, share: 0.05, display: false },
        tech: { star: 4.20, share: 0.15, display: true },
        ln: { star: 4.70, share: 0.20, display: true },
        stamina: { star: 4.50, share: 0.55, display: true },
      },
      axes8: {
        jack_chord_mid: { star: 4.12, share: 0.22 },
        jack_vibro_110: { star: null, share: 0.0 },
        jack_anchor_long: { star: null, share: 0.0 },
        stream_total: { star: 4.45, share: 0.34 },
        chordstream_all: { star: null, share: 0.04 },
        ln_inverse_or_hold: { star: 4.71, share: 0.19 },
        ln_release_open: { star: null, share: 0.03 },
        ln_lock_shield: { star: null, share: 0.01 },
      },
      seg_10s: { t0_s: 0, step_s: 5, c: [412, 491, -355, 0] },
    },
    dt: {
      total: 6.18,
      theta: 0.42,
      oor: false,
      peak_10s: { start_s: 3.3, end_s: 13.3, star: 6.55 },
    },
    ...overrides,
  };
}

function makeProdRecord(md5, overrides = {}) {
  return {
    beatmap_id: 999001,
    beatmapset_id: 12345,
    md5,
    approved: 1,
    set_sb: 0,
    status: 'ok',
    warnings: [],
    excluded_reason: null,
    sv_frac: 0.0,
    sb_lines: 0,
    n_obj: 40,
    n_ln: 10,
    od: 8.0,
    dur_s: 19.5,
    nm: {
      total: 4.56123,
      theta: -0.21045,
      oor: false,
      peak_10s: 4.9142,
      // makeChart(n=40) has press times 0..19500ms => 3 windows: [0,10000) 20 notes, [5000,15000) 20 notes, [9500,19500] 21 notes
      seg_10s: [412, 491, 440],
      dims: {
        jack: { star: 4.10, theta: -0.3, eff_n: 100, frac: 0.25, share: 0.25, display: true },
        stream: { star: 4.40, theta: -0.25, eff_n: 120, frac: 0.35, share: 0.35, display: true },
        chordstream: { star: null, theta: null, eff_n: 2, frac: 0.01, share: 0.05, display: false },
        tech: { star: 4.20, theta: -0.28, eff_n: 80, frac: 0.15, share: 0.15, display: true },
        ln: { star: 4.70, theta: -0.18, eff_n: 60, frac: 0.20, share: 0.20, display: true },
        stamina: { star: 4.50, theta: -0.20, eff_n: 90, frac: 0.55, share: 0.55, display: true },
      },
      axes8: {
        jack_chord_mid: { star: 4.12, theta: -0.3, n: 80, loss_share: 0.22 },
        jack_vibro_110: { star: null, theta: null, n: 0, loss_share: 0.0 },
        jack_anchor_long: { star: null, theta: null, n: 0, loss_share: 0.0 },
        stream_total: { star: 4.45, theta: -0.24, n: 120, loss_share: 0.34 },
        chordstream_all: { star: null, theta: null, n: 2, loss_share: 0.04 },
        ln_inverse_or_hold: { star: 4.71, theta: -0.18, n: 50, loss_share: 0.19 },
        ln_release_open: { star: null, theta: null, n: 4, loss_share: 0.03 },
        ln_lock_shield: { star: null, theta: null, n: 1, loss_share: 0.01 },
      },
      v2: { star: 4.8205, theta_v1: -0.5, theta_v2: -0.2, flag: '' },
    },
    dt: {
      total: 6.18234,
      theta: 0.42111,
      oor: false,
      peak_10s: 6.5512,
    },
    ...overrides,
  };
}

function mockFetch(manifest, shards, { delayMs = 0, manifestDelayMs = null, shardDelayMs = null } = {}) {
  const calls = [];
  const fn = async (url, { signal } = {}) => {
    const href = String(url);
    calls.push(href);
    const isManifest = href.endsWith('/manifest.json');
    const wait = isManifest ? (manifestDelayMs ?? delayMs) : (shardDelayMs ?? delayMs);
    if (wait > 0) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, wait);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
      });
    }
    if (isManifest) {
      return manifest ? { ok: true, json: async () => manifest } : { ok: false, status: 404 };
    }
    const m = href.match(/\/md5\/([0-9a-f]{2})\.json\?r=([^&]+)/);
    if (m && shards[m[1]]) return { ok: true, json: async () => shards[m[1]] };
    return { ok: false, status: 404 };
  };
  return { fn, calls };
}

test('catalog eligibility enforces mode, rate, hit, custom OD, and experimental switches', () => {
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1, hit: '', odOverride: null, experimental: false }), true);
  assert.equal(isCatalogEligible({ mode: 'both', rate: 1.5, hit: '', odOverride: null, experimental: false }), true);
  assert.equal(isCatalogEligible({ mode: 'v3', rate: 1 }), false);
  assert.equal(isCatalogEligible({ mode: 'p1h', rate: 1 }), false);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 0.75 }), true);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 0.5 }), false);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1.25 }), false);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1, hit: 'hr' }), false);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1, hit: 'ez' }), false);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1, odOverride: 8 }), false);
  assert.equal(isCatalogEligible({ mode: 'v4', rate: 1, experimental: true }), false);
});

test('validManifest enforces model_version whitelist and auto-enables production schema without enabled/rev', () => {
  // Placeholder disabled manifest
  const off = validManifest({ schema_version: 1, model_version: 'v4-2026-11-23', enabled: false, count: 0, rev: 'pending' });
  assert.equal(off.enabled, false);
  assert.equal(off.rev, 'pending');

  // Production manifest: no enabled, no rev, count > 0, sha256 present
  const prod = validManifest({
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    count: 3,
    all_jsonl_gz: { path: 'all.jsonl.gz', size_bytes: 1021, sha256: '25038e9ddac7ed89f0328a73093ae9a1cd2734a36aaa799011de088129632bd8' },
  });
  assert.equal(prod.enabled, true);
  assert.equal(prod.rev, '25038e9ddac7');

  // Production manifest with count === 0 is disabled
  const emptyProd = validManifest({
    schema_version: 1, model_version: 'v4-2026-11-23', source_cutoff: '2026-12-01', count: 0,
  });
  assert.equal(emptyProd.enabled, false);
  assert.equal(emptyProd.rev, '2026-12-01');

  // Reject unknown model version or non-boolean enabled
  assert.equal(validManifest({ schema_version: 1, model_version: 'v4-2025-01-01', enabled: true, rev: 'r1' }), null);
  assert.equal(validManifest({ schema_version: 1, model_version: 'v4-2026-11-23', enabled: 'true', rev: 'r1' }), null);
  assert.equal(validManifest({ schema_version: 2, model_version: 'v4-2026-11-23', enabled: true, rev: 'r1' }), null);
});

test('decodeSeg10s decodes compact object, flat production arrays, numeric peaks, and nearest-neighbor tail windows', () => {
  const out = decodeSeg10s({ t0_s: 0, step_s: 5, c: [412, 491, -355, 0] }, 23.4);
  assert.equal(out.segments.length, 4);
  assert.deepEqual(out.segments[0], { startS: 0, endS: 10, star: 4.12, nObj: 8, sparse: false });
  assert.deepEqual(out.segments[1], { startS: 5, endS: 15, star: 4.91, nObj: 8, sparse: false });
  assert.deepEqual(out.segments[2], { startS: 10, endS: 20, star: 3.55, nObj: 1, sparse: true });
  assert.deepEqual(out.segments[3], { startS: 13.4, endS: 23.4, star: null, nObj: 0, sparse: true });
  assert.deepEqual(out.hardest, { startS: 5, endS: 15, star: 4.91 });
  assert.equal(decodeSeg10s({ t0_s: 0, step_s: 5, c: [1.5] }, 20), null);

  // P2-2: Two adjacent tail windows differing by 20 ms must match nearest (startS, endS)
  const nearOut = decodeSeg10s(
    { t0_s: 0, step_s: 5, c: [300, 512, 512] },
    15.02,
    { start_s: 5.02, end_s: 15.02, star: 5.124 }
  );
  assert.equal(nearOut.segments[1].startS, 5);
  assert.equal(nearOut.segments[2].startS, 5.02);
  assert.equal(nearOut.hardest.startS, 5.02);
  assert.equal(nearOut.hardest.endS, 15.02);
  assert.equal(nearOut.hardest.star, 5.124);

  // P0-3: Flat production int[] aligned to localWindows + numeric peak_10s
  const wins = [
    { startMs: 0, endMs: 10000, from: 0, to: 12, sparse: false },
    { startMs: 5000, endMs: 15000, from: 6, to: 18, sparse: false },
    { startMs: 10000, endMs: 20000, from: 15, to: 19, sparse: true },
    { startMs: 15000, endMs: 25000, from: 19, to: 19, sparse: true },
  ];
  const flat = decodeSeg10s([320, 488, -510, 0], 25, 4.8832, wins);
  assert.equal(flat.segments.length, 4);
  assert.equal(flat.segments[2].sparse, true);
  assert.equal(flat.segments[2].star, 5.10);
  assert.equal(flat.segments[3].star, null);
  assert.deepEqual(flat.hardest, { startS: 5, endS: 15, star: 4.8832 });
  // Mismatched length or sign rejects cleanly
  assert.equal(decodeSeg10s([320, 488], 25, 4.88, wins), null);
  assert.equal(decodeSeg10s([320, 488, 510, 0], 25, 4.88, wins), null);
  assert.equal(decodeSeg10s([320, 488, -510, 1], 25, 4.88, wins), null);
  // Wildly contradictory peak rejects cleanly
  assert.equal(decodeSeg10s([320, 488, -510, 0], 25, 9.99, wins), null);

  // DT numeric peak_10s without seg_10s
  const dtPeak = decodeSeg10s(undefined, 15, 3.52486);
  assert.deepEqual(dtPeak, { segments: [], hardest: { startS: null, endS: null, star: 3.52486 } });
  assert.equal(decodeSeg10s(undefined, 15, true), null);
});

test('decodeDims and decodeAxes8 enforce strict types and SV clearing', () => {
  const rec = makeRecord('0'.repeat(32));
  const dims = decodeDims(rec.nm.dims, false);
  assert.equal(dims.items.length, 5);
  assert.equal(dims.stamina.id, 'stamina');
  assert.deepEqual(decodeDims(rec.nm.dims, true), { items: null, stamina: null });
  assert.equal(decodeDims({ jack: { star: 1, share: 0.1 } }, false), null);
  // Strict type rejection (P1-2): no Boolean("false") or Number(true)
  const badBoolDim = structuredClone(rec.nm.dims);
  badBoolDim.jack.display = 'false';
  assert.equal(decodeDims(badBoolDim, false), null);
  const badNumDim = structuredClone(rec.nm.dims);
  badNumDim.jack.star = true;
  assert.equal(decodeDims(badNumDim, false), null);

  const axes = decodeAxes8(rec.nm.axes8, false);
  assert.equal(axes.length, 8);
  assert.equal(axes[0].axis, 'jack_chord_mid');
  assert.equal(axes[0].star, 4.12);
  assert.equal(axes[0].loss_share, 0.22);
  assert.equal(decodeAxes8(rec.nm.axes8, true), null);
  assert.equal(decodeAxes8([1, 2, 3]), false);
  const badAxes = structuredClone(rec.nm.axes8);
  badAxes.jack_chord_mid.star = true;
  assert.equal(decodeAxes8(badAxes, false), false);
});

test('lookupV4Catalog natively handles production flat shards, unreliable/SV warnings, strict validation, and DT numeric peak', async () => {
  resetCatalogCache();
  const bytes = makeChart({ od: 8 });
  const md5 = md5Hex(bytes);
  const prefix = md5.slice(0, 2);

  const prodManifest = {
    schema_version: 1,
    model_version: 'v4-2026-11-23',
    source_cutoff: '2026-12-01',
    count: 1,
    all_jsonl_gz: { path: 'all.jsonl.gz', size_bytes: 512, sha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
  };
  const flatShard = { [md5]: makeProdRecord(md5) };
  const mProd = mockFetch(prodManifest, { [prefix]: flatShard });

  const hitNm = await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: mProd.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(hitNm.ok, true);
  assert.equal(hitNm.v4.backend, 'catalog');
  assert.equal(hitNm.v4.catalogRev, 'abcdef012345');
  assert.equal(hitNm.v4.star, 4.56123);
  assert.equal(hitNm.v4.segments.length, 3);
  assert.equal(hitNm.v4.hardest.startS, 5);
  assert.equal(hitNm.v4.hardest.endS, 15);
  assert.equal(hitNm.v4.hardest.star, 4.9142);
  assert.equal(hitNm.v4.v2.star, 4.8205);

  const hitDt = await lookupV4Catalog({ bytes, rate: 1.5, mode: 'v4', fetchImpl: mProd.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(hitDt.ok, true);
  assert.equal(hitDt.v4.star, 6.18234);
  assert.deepEqual(hitDt.v4.hardest, { startS: null, endS: null, star: 6.5512 });

  // P1-1: status="unreliable" + warnings=["has_sv"] + dims/axes8 cleared even if supplied
  const svRec = makeProdRecord(md5, {
    status: 'unreliable',
    warnings: ['has_sv', 'has_osb', 'oor_dt'],
    set_sb: 1,
  });
  const mSv = mockFetch(prodManifest, { [prefix]: { [md5]: svRec } });
  const hitSvNm = await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: mSv.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(hitSvNm.ok, true);
  assert.equal(hitSvNm.flags.sv, true);
  assert.equal(hitSvNm.flags.storyboard, true);
  assert.equal(hitSvNm.v4.outOfRange, false, 'oor_dt warning must not leak into NM');
  assert.equal(hitSvNm.v4.reliable, false);
  assert.equal(hitSvNm.v4.items, null);
  assert.equal(hitSvNm.v4.stamina, null);
  assert.equal(hitSvNm.v4.multidim, null);

  const hitSvDt = await lookupV4Catalog({ bytes, rate: 1.5, mode: 'v4', fetchImpl: mSv.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(hitSvDt.v4.outOfRange, true, 'oor_dt warning must flag DT OOR');

  // P1-2: oor: [] must NOT bypass numeric OOR check when total > starMax
  const badOorRec = makeProdRecord(md5, {
    nm: { ...makeProdRecord(md5).nm, total: 87.0, oor: [] },
  });
  const mBadOor = mockFetch(prodManifest, { [prefix]: { [md5]: badOorRec } });
  const hitBadOor = await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: mBadOor.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(hitBadOor.v4.outOfRange, true);
  assert.equal(hitBadOor.v4.reliable, false);
  assert.ok(hitBadOor.v4.outOfRangeReasons.some(s => s.includes('最高值')));

  // P1-2: file consistency mismatches (n_obj, n_ln, dur_s) must fallback (null)
  for (const patch of [{ n_obj: 999 }, { n_ln: 99 }, { dur_s: 99.0 }]) {
    const mBad = mockFetch(prodManifest, { [prefix]: { [md5]: makeProdRecord(md5, patch) } });
    assert.equal(await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: mBad.fn, baseUrl: 'http://local/catalog/v4/', useCache: false }), null);
  }

  // Bug 4: numeric bounds validation (reversed peak window, out-of-range share/loss_share, negative stars)
  assert.equal(decodeSeg10s(undefined, 20, { start_s: 42, end_s: 2, star: 5.0 }), null);
  assert.equal(decodeSeg10s(undefined, 20, { start_s: -1, end_s: 9, star: 5.0 }), null);
  assert.equal(decodeSeg10s(undefined, 20, -0.5), null);
  assert.equal(decodeSeg10s({ t0_s: -5, step_s: 5, c: [300] }, 20), null);

  const badDimsHighShare = structuredClone(makeProdRecord(md5).nm.dims);
  badDimsHighShare.jack.share = 7.5;
  assert.equal(decodeDims(badDimsHighShare, false), null);
  const badDimsEdgeShare = structuredClone(makeProdRecord(md5).nm.dims);
  badDimsEdgeShare.jack.share = 1.0001;
  assert.equal(decodeDims(badDimsEdgeShare, false), null, 'P2-1: share > 1 must be strictly rejected');
  const okDimsEdgeShare = structuredClone(makeProdRecord(md5).nm.dims);
  okDimsEdgeShare.jack.share = 1.0;
  assert.ok(decodeDims(okDimsEdgeShare, false), 'share === 1.0 must be accepted');
  const badDimsNegStar = structuredClone(makeProdRecord(md5).nm.dims);
  badDimsNegStar.jack.star = -1.2;
  assert.equal(decodeDims(badDimsNegStar, false), null);

  const badAxesNegShare = structuredClone(makeProdRecord(md5).nm.axes8);
  badAxesNegShare.jack_chord_mid.loss_share = -2.0;
  assert.equal(decodeAxes8(badAxesNegShare, false), false);
  const badAxesHighShare = structuredClone(makeProdRecord(md5).nm.axes8);
  badAxesHighShare.jack_chord_mid.loss_share = 1.0001;
  assert.equal(decodeAxes8(badAxesHighShare, false), false, 'P2-1: loss_share > 1 must be strictly rejected');
  const okAxesEdgeShare = structuredClone(makeProdRecord(md5).nm.axes8);
  okAxesEdgeShare.jack_chord_mid.loss_share = 1.0;
  assert.ok(decodeAxes8(okAxesEdgeShare, false), 'loss_share === 1.0 must be accepted');
  const badAxesNegStar = structuredClone(makeProdRecord(md5).nm.axes8);
  badAxesNegStar.jack_chord_mid.star = -0.3;
  assert.equal(decodeAxes8(badAxesNegStar, false), false);

  const negTotalRec = makeProdRecord(md5, { nm: { ...makeProdRecord(md5).nm, total: -1.0 } });
  const mNegTotal = mockFetch(prodManifest, { [prefix]: { [md5]: negTotalRec } });
  assert.equal(await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: mNegTotal.fn, baseUrl: 'http://local/catalog/v4/', useCache: false }), null);

  // P2-2: Validating a cached shard whose record fails (total = -1) must evict shardCache so recovery hits without reset!
  resetCatalogCache();
  let badRecordPhase = true;
  const recoveringShardFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) return { ok: true, json: async () => prodManifest };
    return { ok: true, json: async () => ({ [md5]: badRecordPhase ? negTotalRec : makeProdRecord(md5) }) };
  };
  assert.equal(await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: recoveringShardFetch, useCache: true }), null);
  badRecordPhase = false;
  const afterFixHit = await lookupV4Catalog({ bytes, rate: 1, mode: 'v4', fetchImpl: recoveringShardFetch, useCache: true });
  assert.equal(afterFixHit?.ok, true, 'P2-2: repaired shard must hit after invalid-record cache eviction');
  assert.equal(afterFixHit?.v4?.backend, 'catalog');
  resetCatalogCache();

  // Bug 4: loadFineProfile() must share the 1,500 ms deadline budget and never hang or leak rejections
  const slowFine = () => new Promise(resolve => setTimeout(() => resolve({ analyze: () => ({}), model: {} }), 250));
  const tFine0 = performance.now();
  const fineTimedOut = await lookupV4Catalog({
    bytes, rate: 1, mode: 'v4', fetchImpl: mProd.fn, baseUrl: 'http://local/catalog/v4/',
    timeoutMs: 60, useCache: false, fineProfileLoader: slowFine,
  });
  const fineElapsed = performance.now() - tFine0;
  assert.equal(fineTimedOut, null);
  assert.ok(fineElapsed < 160, `fineProfile timeout exceeded shared deadline: ${fineElapsed.toFixed(1)}ms`);

  // Bug 2: DT catalog hit with catalog-only has_osb merged with local legacy backfill preserves storyboard warning
  const dtOsbRec = makeProdRecord(md5, { status: 'unreliable', warnings: ['has_osb'], set_sb: 1 });
  const mDtOsb = mockFetch(prodManifest, { [prefix]: { [md5]: dtOsbRec } });
  const prevDt = await lookupV4Catalog({ bytes, rate: 1.5, mode: 'v4', fetchImpl: mDtOsb.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(prevDt.flags.storyboard, true);
  assert.equal(prevDt.v4.reliable, false);
  const localBackfill = {
    ok: true, rate: 1.5, od: 8, star: 5.5, reliable: true,
    flags: { sv: false, svFrac: 0, storyboard: false, sbLines: 0, oszHasOsb: false },
    v2: { star: 6.4, flag: '' },
    v4: prevDt.v4, v4Computed: true,
  };
  mergeCatalogFlags(localBackfill, prevDt);
  assert.equal(localBackfill.flags.storyboard, true);
  assert.equal(localBackfill.reliable, false);
  const mergedView = cardView(localBackfill, 'v4').r;
  assert.equal(mergedView.reliable, false);
  assert.ok(unreliableReasons(mergedView).some(s => s.includes('storyboard')));

  // P1-3: Fresh local recalc (withV4: true, v4.reliable = true) must ALSO inherit persistent catalog has_osb flags
  const freshLocalRecalc = {
    ok: true, rate: 1.5, od: 8, star: 6.18, reliable: true,
    flags: { sv: false, svFrac: 0, storyboard: false, sbLines: 0, oszHasOsb: false },
    v4: { ok: true, star: 6.18, theta: 0.42, reliable: true, outOfRange: false, outOfRangeReasons: [], backend: 'wasm' },
    v4Computed: true,
  };
  mergeCatalogFlags(freshLocalRecalc, { flags: prevDt.flags });
  assert.equal(freshLocalRecalc.flags.storyboard, true);
  assert.equal(freshLocalRecalc.reliable, false);
  assert.equal(freshLocalRecalc.v4.reliable, false);
  const recalcView = cardView(freshLocalRecalc, 'v4').r;
  assert.equal(recalcView.reliable, false);
  assert.ok(unreliableReasons(recalcView).some(s => s.includes('storyboard')));
});

test('lookupV4Catalog recovers cache after transient failures and enforces shared timeout budget', async () => {
  resetCatalogCache();
  const bytes = makeChart({ od: 8 });
  const md5 = md5Hex(bytes);
  const prefix = md5.slice(0, 2);
  const manifestOn = { schema_version: 1, model_version: 'v4-2026-11-23', enabled: true, count: 1, rev: 'r-rec' };
  const shard = { [md5]: makeProdRecord(md5) };

  // Phase 1: manifest fails (offline) -> returns null, must NOT poison cache
  let phase = 'fail_manifest';
  const flakyFetch = async (url) => {
    const href = String(url);
    if (href.endsWith('/manifest.json')) {
      if (phase === 'fail_manifest') throw new Error('offline');
      return { ok: true, json: async () => manifestOn };
    }
    if (phase === 'fail_shard') return { ok: false, status: 503 };
    return { ok: true, json: async () => shard };
  };

  assert.equal(await lookupV4Catalog({ bytes, fetchImpl: flakyFetch, useCache: true }), null);

  // Phase 2: manifest recovers, shard returns 503 -> returns null, must NOT poison shard cache
  phase = 'fail_shard';
  assert.equal(await lookupV4Catalog({ bytes, fetchImpl: flakyFetch, useCache: true }), null);

  // Phase 3: shard recovers -> succeeds immediately!
  phase = 'ok';
  const recovered = await lookupV4Catalog({ bytes, fetchImpl: flakyFetch, useCache: true });
  assert.equal(recovered?.ok, true);
  assert.equal(recovered?.v4?.backend, 'catalog');

  // Shared deadline: manifest 60ms + shard 60ms with total timeout 90ms must abort instead of taking 120ms+
  const mSplit = mockFetch(manifestOn, { [prefix]: shard }, { manifestDelayMs: 60, shardDelayMs: 60 });
  const t0 = performance.now();
  const timedOut = await lookupV4Catalog({ bytes, fetchImpl: mSplit.fn, baseUrl: 'http://local/catalog/v4/', timeoutMs: 90, useCache: false });
  const elapsed = performance.now() - t0;
  assert.equal(timedOut, null);
  assert.ok(elapsed < 160, `Shared timeout budget exceeded: ${elapsed.toFixed(1)}ms`);
  resetCatalogCache();
});

test('scoreRequest invalidates static catalog v4 when experimental sub-readouts are enabled (P1-4)', async () => {
  const bytes = makeChart({ od: 8 });
  const md5 = md5Hex(bytes);
  const prefix = md5.slice(0, 2);
  const manifestOn = { schema_version: 1, model_version: 'v4-2026-11-23', enabled: true, count: 1, rev: 'r1' };
  const mOn = mockFetch(manifestOn, { [prefix]: { [md5]: makeProdRecord(md5) } });
  const hit = await lookupV4Catalog({ bytes, fetchImpl: mOn.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });

  // Without experimental: static catalog v4 satisfies v4 mode with no worker request
  assert.equal(scoreRequest(hit, 'v4', false), null);
  // With experimental (withSub=true): MUST force local v4 recalculation!
  const reqV4 = scoreRequest(hit, 'v4', true);
  assert.equal(reqV4.type, 'score');
  assert.equal(reqV4.withSub, true);
  assert.equal(reqV4.withV4, true);

  // In both mode with v3 already present, enabling experimental must recompute v4 + sub while reusing v3
  const withV3 = { ...hit, v3Computed: true, v3: { ok: true, star: 4.5 } };
  const reqBoth = scoreRequest(withV3, 'both', true);
  assert.equal(reqBoth.type, 'score');
  assert.equal(reqBoth.withV4, true);
  assert.equal(reqBoth.withV3, false);
});

test('lookupV4Catalog handles disabled placeholder, wrapped shards, osb union, OD mismatch, and too_few_notes', async () => {
  resetCatalogCache();
  const bytes = makeChart({ od: 8 });
  const md5 = md5Hex(bytes);
  const prefix = md5.slice(0, 2);
  const manifestOff = { schema_version: 1, model_version: 'v4-2026-11-23', enabled: false, count: 0, rev: 'pending' };
  const mOff = mockFetch(manifestOff, {});
  const offHit = await lookupV4Catalog({ bytes, fetchImpl: mOff.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(offHit, null);
  assert.equal(mOff.calls.length, 1);

  const manifestOn = { schema_version: 1, model_version: 'v4-2026-11-23', enabled: true, count: 1, rev: 'r1' };
  const shard = { schema_version: 1, model_version: 'v4-2026-11-23', generated_at: '2026-12-20T00:00:00Z', maps: { [md5]: makeRecord(md5) } };
  const mOn = mockFetch(manifestOn, { [prefix]: shard });

  const hitOsb = await lookupV4Catalog({
    bytes, oszHasOsb: true, rate: 1, mode: 'v4',
    fetchImpl: mOn.fn, baseUrl: 'http://local/catalog/v4/', useCache: false,
  });
  assert.equal(hitOsb.ok, true);
  assert.equal(hitOsb.v4.backend, 'catalog');
  assert.equal(hitOsb.v4.star, 4.56);
  assert.equal(hitOsb.v4.v2.star, 4.82);
  assert.equal(hitOsb.flags.storyboard, true);
  assert.equal(hitOsb.flags.oszHasOsb, true);
  assert.equal(hitOsb.v4.reliable, false);
  assert.equal(hitOsb.v4.multidim.axes.length, 8);
  assert.ok(hitOsb.v4.multidim.profile.timeline.length > 0);
  const view = cardView(hitOsb, 'v4').r;
  assert.equal(view.star, 4.56);
  assert.equal(view.v2.star, 4.82);
  assert.equal(view.reliable, false);

  const hitDt = await lookupV4Catalog({
    bytes, rate: 1.5, mode: 'both',
    fetchImpl: mOn.fn, baseUrl: 'http://local/catalog/v4/', useCache: false,
  });
  assert.equal(hitDt.ok, true);
  assert.equal(hitDt.v4.star, 6.18);
  assert.equal(hitDt.v4.hardest.star, 6.55);

  const badOdShard = { ...shard, maps: { [md5]: makeRecord(md5, { od: 9.0 }) } };
  const mBadOd = mockFetch(manifestOn, { [prefix]: badOdShard });
  assert.equal(await lookupV4Catalog({ bytes, fetchImpl: mBadOd.fn, baseUrl: 'http://local/catalog/v4/', useCache: false }), null);

  const tiny = makeChart({ n: 5 });
  const tinyMd5 = md5Hex(tiny);
  const tinyShard = { ...shard, maps: { [tinyMd5]: makeRecord(tinyMd5, { status: 'excluded', excluded_reason: 'too_few_notes' }) } };
  const mTiny = mockFetch(manifestOn, { [tinyMd5.slice(0, 2)]: tinyShard });
  const tinyRes = await lookupV4Catalog({ bytes: tiny, fetchImpl: mTiny.fn, baseUrl: 'http://local/catalog/v4/', useCache: false });
  assert.equal(tinyRes.ok, false);
  assert.equal(tinyRes.reason, 'too_few_notes');
});
