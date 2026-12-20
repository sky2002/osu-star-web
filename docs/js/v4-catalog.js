// Static MD5-sharded v4 catalog lookup with strict validation and silent local fallback.
import { Inflate } from '../vendor/fflate/fflate.mjs';
import { md5Hex } from './md5.js';
import { AXES } from './md-display.mjs';
import { prepareFeatureNotes } from './features.js';
import { ChartError, decodeOsu, loadChart, metadata, parseOsuFeat, primaryBpm, sbLines, svFrac } from './osu.js';
import { tokensFromNotes } from './tokens.js';
import { chartWindows, sortItems } from './v4-items.js';
import { needsV4 } from './v4-star.js';
import { decodeAccCurve, validateAccCurveGrid } from './acc-curve.js';

export const CATALOG_TIMEOUT_MS = 1500;
const SV_LIMIT = 0.10;
export const ALLOWED_MODEL_VERSIONS = new Set(['v4-2026-11-23']);
export const RATE_STAR_ANCHORS = Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
const CATALOG_RATES = new Set([0.75, 1, 1.5]);
const SAFE_CATALOG_REL_RE = /^[a-z0-9._-]+\.json(?:\.gz)?$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const RATE_STAR_MAX_CENTI = 100000;
const SEG_MAX_CENTI = 100000;
const DIM_IDS = ['jack', 'stream', 'chordstream', 'tech', 'ln', 'stamina'];
const SUPPORT = {
  nm: { starMax: 8.635111934080124, thMin: -1.038256169075212, thMax: 2.5563537885862537, scope: '排名谱读数' },
  dt: { starMax: 10.960401028704643, thMin: -1.0994715250959535, thMax: 3.8483422860775134, scope: '排名谱的 DT 读数' },
};
const REJECT_MSG = {
  not_mania: '不是 osu!mania 谱面，无法计算。',
  not_4k: '不是 4K 谱面，无法计算（只支持 4 键）。',
  too_few_notes: '物件少于 20 个，无法计算。',
};
const DIM_STAR_MIN = -1.0;
const AXIS_STAR_MIN = -0.25;
const MD5_RE = /^[0-9a-f]{32}$/;

const hasOwn = (obj, key) => Object.hasOwn(obj, key);
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const isInt = x => typeof x === 'number' && Number.isInteger(x);
const isBool = x => typeof x === 'boolean';
const isPlainObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);

let manifestPromise = null;
const shardCache = new Map();
let fineLoader = null;

export function resetCatalogCache() {
  manifestPromise = null;
  shardCache.clear();
  fineLoader = null;
}

export function rateBlockKey(rate) {
  if (rate === 0.75) return 'ht';
  if (rate === 1) return 'nm';
  if (rate === 1.5) return 'dt';
  return null;
}

export function isCatalogEligible({ mode, rate = 1, hit = '', odOverride = null, experimental = false }) {
  if (!needsV4(mode)) return false;
  if (!CATALOG_RATES.has(rate)) return false;
  if (hit !== '') return false;
  if (odOverride !== null && odOverride !== undefined) return false;
  if (experimental) return false;
  return true;
}

const ALLOWED_SHARD_EXTS = new Set(['.json', '.json.gz']);

export function shardExt(manifest, kind) {
  const ext = manifest?.shards?.[kind]?.ext;
  return typeof ext === 'string' && ALLOWED_SHARD_EXTS.has(ext) ? ext : '.json';
}

let crc32Table = null;

function ieeeCrc32(bytes) {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = crc32Table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function gunzipFallbackVerified(buf) {
  if (buf.length < 18) throw new Error('gzip data too short');
  if (buf[0] !== 0x1f || buf[1] !== 0x8b || buf[2] !== 8) {
    throw new Error('invalid gzip header');
  }
  const flg = buf[3];
  if (flg & 0xe0) throw new Error('invalid gzip header flags');
  const trailerStart = buf.length - 8;
  let off = 10;
  if (flg & 0x04) {
    if (off + 2 > trailerStart) throw new Error('truncated gzip extra field');
    const xlen = buf[off] | (buf[off + 1] << 8);
    off += 2 + xlen;
    if (off > trailerStart) throw new Error('truncated gzip extra payload');
  }
  if (flg & 0x08) {
    while (off < trailerStart && buf[off] !== 0) off++;
    if (off >= trailerStart) throw new Error('unterminated gzip filename');
    off++;
  }
  if (flg & 0x10) {
    while (off < trailerStart && buf[off] !== 0) off++;
    if (off >= trailerStart) throw new Error('unterminated gzip comment');
    off++;
  }
  if (flg & 0x02) {
    if (off + 2 > trailerStart) throw new Error('truncated gzip header crc');
    const expectedHcrc = buf[off] | (buf[off + 1] << 8);
    const actualHcrc = ieeeCrc32(buf.subarray(0, off)) & 0xffff;
    if (actualHcrc !== expectedHcrc) throw new Error('gzip header CRC16 mismatch');
    off += 2;
  }
  if (off >= trailerStart) throw new Error('empty gzip deflate payload');

  const chunks = [];
  let total = 0;
  const inf = new Inflate((chunk) => {
    chunks.push(chunk);
    total += chunk.byteLength;
  });
  inf.push(buf.subarray(off, trailerStart), true);
  const expectedRemBytes = inf.s.p > 0 ? 1 : 0;
  if (!inf.s.f || inf.s.l || inf.p.length !== expectedRemBytes) {
    throw new Error('invalid or trailing gzip deflate stream');
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }

  const trailer = new DataView(buf.buffer, buf.byteOffset + trailerStart, 8);
  const expectedCrc = trailer.getUint32(0, true);
  const expectedSize = trailer.getUint32(4, true);
  if ((out.length >>> 0) !== expectedSize) {
    throw new Error('gzip ISIZE mismatch');
  }
  if (ieeeCrc32(out) !== expectedCrc) {
    throw new Error('gzip CRC32 mismatch');
  }
  return out;
}

async function gunzipNativeStream(ds, buf, timeoutMs) {
  const reader = ds.readable.getReader();
  const writer = ds.writable.getWriter();
  let timer;
  let timedOut = false;

  const readAll = (async () => {
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  })();

  const writeAll = (async () => {
    await writer.write(buf);
    await writer.close();
  })();

  writeAll.catch(() => {});
  readAll.catch(() => {});
  const work = Promise.all([writeAll, readAll]).then(([, out]) => out);
  work.catch(() => {});

  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reader.cancel().catch(() => {});
      writer.abort().catch(() => {});
      const err = new Error('gzip decompression timeout');
      err.name = 'AbortError';
      reject(err);
    }, Math.max(1, timeoutMs));
  });

  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    if (!timedOut) {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
}

export async function decompressGzipBytes(bytes, { timeoutMs = CATALOG_TIMEOUT_MS, forceFallback = false } = {}) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length < 18) throw new Error('gzip data too short');
  if (!forceFallback && typeof DecompressionStream === 'function') {
    let ds = null;
    try {
      ds = new DecompressionStream('gzip');
    } catch {
      ds = null;
    }
    if (ds) {
      // Once native gzip stream is supported, NEVER fall back on CRC/data/truncation/timeout failures!
      return await gunzipNativeStream(ds, buf, timeoutMs);
    }
  }
  return gunzipFallbackVerified(buf);
}

export async function parseJsonBytes(bytes, { timeoutMs = CATALOG_TIMEOUT_MS, forceFallback = false } = {}) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length === 0) return null;
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const plain = isGzip ? await decompressGzipBytes(buf, { timeoutMs, forceFallback }) : buf;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
  return JSON.parse(text);
}

let sha256Const = null;

function getSha256Const() {
  if (sha256Const) return sha256Const;
  const k = new Uint32Array(64);
  const init = new Uint32Array(8);
  let found = 0;
  for (let cand = 2; found < 64; cand++) {
    let prime = true;
    for (let d = 2; d * d <= cand; d++) {
      if (cand % d === 0) { prime = false; break; }
    }
    if (!prime) continue;
    if (found < 8) {
      const sq = Math.sqrt(cand);
      init[found] = Math.floor((sq - Math.floor(sq)) * 4294967296) >>> 0;
    }
    const cb = Math.cbrt(cand);
    k[found] = Math.floor((cb - Math.floor(cb)) * 4294967296) >>> 0;
    found++;
  }
  sha256Const = { k, init };
  return sha256Const;
}

function sha256HexSync(bytes) {
  const { k: roundK, init } = getSha256Const();
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const bitLenHi = Math.floor(src.length / 0x20000000);
  const bitLenLo = (src.length << 3) >>> 0;
  const paddedLen = (((src.length + 9 + 63) >> 6) << 6);
  const buf = new Uint8Array(paddedLen);
  buf.set(src, 0);
  buf[src.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi >>> 0, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = init[0], h1 = init[1], h2 = init[2], h3 = init[3];
  let h4 = init[4], h5 = init[5], h6 = init[6], h7 = init[7];
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + roundK[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(bytes, { forceSync = false } = {}) {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!forceSync && globalThis.crypto?.subtle?.digest) {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', src);
      const arr = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
      return hex;
    } catch { /* fall back to pure JS SHA-256 */ }
  }
  return sha256HexSync(src);
}

export async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs, { expectedSha256 = null } = {}) {
  if (!(timeoutMs > 0)) return null;
  const wantSha = typeof expectedSha256 === 'string' && SHA256_RE.test(expectedSha256)
    ? expectedSha256.toLowerCase()
    : null;
  if (expectedSha256 !== null && expectedSha256 !== undefined && !wantSha) return null;
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res || !res.ok) return null;
    if (typeof res.arrayBuffer === 'function') {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (wantSha) {
        const actualSha = await sha256Hex(buf);
        if (actualSha !== wantSha) return null;
      }
      const rem = deadline - performance.now();
      if (!(rem > 0)) return null;
      return await parseJsonBytes(buf, { timeoutMs: rem });
    }
    if (wantSha) return null;
    if (typeof res.json === 'function') {
      return await res.json();
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function validManifest(data) {
  if (!isPlainObj(data)) return null;
  if (data.schema_version !== 1) return null;
  if (typeof data.model_version !== 'string' || !ALLOWED_MODEL_VERSIONS.has(data.model_version)) return null;

  let enabled;
  if (data.enabled !== undefined) {
    if (!isBool(data.enabled)) return null;
    enabled = data.enabled;
  } else {
    if (!isInt(data.count) || data.count < 0) return null;
    enabled = data.count > 0;
  }

  let rev = null;
  if (data.rev !== undefined) {
    if (typeof data.rev !== 'string' || !data.rev.trim()) return null;
    rev = data.rev.trim();
  } else if (isPlainObj(data.all_jsonl_gz) && typeof data.all_jsonl_gz.sha256 === 'string' && /^[0-9a-f]{12,}$/i.test(data.all_jsonl_gz.sha256)) {
    rev = data.all_jsonl_gz.sha256.slice(0, 12).toLowerCase();
  } else if (typeof data.source_cutoff === 'string' && data.source_cutoff.trim()) {
    rev = data.source_cutoff.trim();
  }
  if (!rev) return null;

  if (data.acc_curve_dtheta !== undefined && data.acc_curve_dtheta !== null) {
    if (!validateAccCurveGrid(data.acc_curve_dtheta)) return null;
  }

  if (data.pp_index !== undefined && data.pp_index !== null) {
    const pi = data.pp_index;
    if (!isPlainObj(pi)) return null;
    if (typeof pi.path !== 'string' || !SAFE_CATALOG_REL_RE.test(pi.path)) return null;
    if (pi.encoding !== undefined && pi.encoding !== 'gzip' && pi.encoding !== 'plain') return null;
    if (pi.count !== undefined && (!isInt(pi.count) || pi.count < 0)) return null;
    if (pi.size_bytes !== undefined && (!isInt(pi.size_bytes) || pi.size_bytes < 0)) return null;
    if (pi.sha256 !== undefined && (typeof pi.sha256 !== 'string' || !SHA256_RE.test(pi.sha256))) return null;
  }

  return { ...data, enabled, rev };
}

export function catalogBase(baseUrl) {
  return baseUrl ? new URL(baseUrl) : new URL('../catalog/v4/', import.meta.url);
}

export function getCatalogManifest({ fetchImpl = globalThis.fetch, baseUrl = null, timeoutMs = CATALOG_TIMEOUT_MS, useCache = true } = {}) {
  if (typeof fetchImpl !== 'function') return Promise.resolve(null);
  if (useCache && !baseUrl && manifestPromise) return manifestPromise;
  const url = new URL('manifest.json', catalogBase(baseUrl));
  const promise = fetchJsonWithTimeout(url, fetchImpl, timeoutMs)
    .then(validManifest, () => null)
    .then(val => {
      if (!val && useCache && !baseUrl && manifestPromise === promise) manifestPromise = null;
      return val;
    });
  if (useCache && !baseUrl) manifestPromise = promise;
  return promise;
}

function parseShardPayload(data, manifest, expectedPrefix = null) {
  if (!isPlainObj(data)) return null;
  let maps;
  // Wrapped format: { schema_version, model_version, maps: { <md5>: record } }
  if (hasOwn(data, 'maps') || hasOwn(data, 'schema_version') || hasOwn(data, 'model_version')) {
    if (data.schema_version !== 1) return null;
    if (data.model_version !== manifest.model_version) return null;
    if (!isPlainObj(data.maps)) return null;
    maps = data.maps;
  } else {
    // Flat production format: { "<32-hex-md5>": record, ... }
    maps = data;
  }
  const keys = Object.keys(maps);
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!MD5_RE.test(key)) return null;
    if (expectedPrefix && key.slice(0, 2) !== expectedPrefix) return null;
  }
  return maps;
}

export async function loadCatalogShard(prefix, manifest, { fetchImpl = globalThis.fetch, baseUrl = null, timeoutMs = CATALOG_TIMEOUT_MS, useCache = true } = {}) {
  const cacheKey = `${manifest.rev}:${prefix}`;
  if (useCache && !baseUrl && shardCache.has(cacheKey)) return shardCache.get(cacheKey);
  const ext = shardExt(manifest, 'md5');
  const url = new URL(`md5/${prefix}${ext}?r=${encodeURIComponent(manifest.rev)}`, catalogBase(baseUrl));
  const promise = fetchJsonWithTimeout(url, fetchImpl, timeoutMs)
    .then(data => parseShardPayload(data, manifest, prefix), () => null)
    .then(val => {
      if (!val && useCache && !baseUrl && shardCache.get(cacheKey) === promise) shardCache.delete(cacheKey);
      return val;
    });
  if (useCache && !baseUrl) shardCache.set(cacheKey, promise);
  return promise;
}

export function evictCatalogShard(prefix, manifest) {
  if (manifest?.rev) shardCache.delete(`${manifest.rev}:${prefix}`);
}

function loadFineProfile() {
  if (!fineLoader) {
    const p = Promise.all([import('./md-fine.mjs'), import('./md-fine-model.js')]).then(
      ([fine, model]) => ({ analyze: fine.analyze, model: model.default }),
      () => {
        if (fineLoader === p) fineLoader = null;
        return null;
      }
    );
    fineLoader = p;
  }
  return fineLoader;
}

async function loadFineProfileWithTimeout(timeoutMs, loader = loadFineProfile) {
  if (!(timeoutMs > 0)) return null;
  let timer;
  let timedOut = false;
  const loadPromise = Promise.resolve().then(() => loader()).catch(() => null);
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, timeoutMs);
  });
  try {
    const out = await Promise.race([loadPromise, timeout]);
    if (timedOut && loader === loadFineProfile) fineLoader = null;
    return out;
  } finally {
    clearTimeout(timer);
  }
}

function normalizePeak(peak) {
  if (peak === null || peak === undefined) return { kind: 'none', value: null };
  if (isNum(peak)) {
    return peak >= 0 ? { kind: 'number', value: peak } : { kind: 'invalid', value: null };
  }
  if (Array.isArray(peak)) {
    if (peak.length >= 3 && isNum(peak[0]) && isNum(peak[1]) && isNum(peak[2]) &&
        peak[0] >= 0 && peak[1] > peak[0] && peak[2] >= 0) {
      return { kind: 'window', value: { startS: peak[0], endS: peak[1], star: peak[2] } };
    }
    return { kind: 'invalid', value: null };
  }
  if (isPlainObj(peak)) {
    const startS = hasOwn(peak, 'startS') ? peak.startS : peak.start_s;
    const endS = hasOwn(peak, 'endS') ? peak.endS : peak.end_s;
    const star = peak.star;
    if (isNum(startS) && isNum(endS) && isNum(star) && startS >= 0 && endS > startS && star >= 0) {
      return { kind: 'window', value: { startS, endS, star } };
    }
    return { kind: 'invalid', value: null };
  }
  return { kind: 'invalid', value: null };
}

function matchPeakWindow(segments, explicitPeak) {
  let best = null, bestDist = Infinity;
  for (const s of segments) {
    if (!isNum(s.star)) continue;
    const ds = Math.abs(s.startS - explicitPeak.startS);
    const de = Math.abs(s.endS - explicitPeak.endS);
    if (ds < 0.05 && de < 0.05) {
      const dist = ds + de;
      if (dist < bestDist) {
        bestDist = dist;
        best = s;
      }
    }
  }
  return best ? { startS: best.startS, endS: best.endS, star: explicitPeak.star } : explicitPeak;
}

export function encodeSeg10sDiff(codes) {
  if (!Array.isArray(codes) || codes.length === 0) return null;
  const d = [];
  const e = [];
  const sp = [];
  let prev = 0;
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (!isInt(code)) return null;
    if (code === 0) {
      e.push(i);
      continue;
    }
    const mag = Math.abs(code);
    if (mag < 1 || mag > SEG_MAX_CENTI) return null;
    if (code < 0) sp.push(i);
    d.push(d.length === 0 ? mag : mag - prev);
    prev = mag;
  }
  const out = { d };
  if (e.length) out.e = e;
  if (sp.length) out.sp = sp;
  return out;
}

function expandDiffSeg10s(obj) {
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (k !== 'd' && k !== 'e' && k !== 'sp') return null;
  }
  if (!Array.isArray(obj.d)) return null;
  const eArr = obj.e === undefined ? [] : obj.e;
  const spArr = obj.sp === undefined ? [] : obj.sp;
  if (!Array.isArray(eArr) || !Array.isArray(spArr)) return null;

  const totalLen = obj.d.length + eArr.length;
  if (totalLen === 0) return null;

  const emptySet = new Set();
  for (let i = 0; i < eArr.length; i++) {
    const idx = eArr[i];
    if (!isInt(idx) || idx < 0 || idx >= totalLen) return null;
    if (i > 0 && !(idx > eArr[i - 1])) return null;
    emptySet.add(idx);
  }

  const sparseSet = new Set();
  for (let i = 0; i < spArr.length; i++) {
    const idx = spArr[i];
    if (!isInt(idx) || idx < 0 || idx >= totalLen) return null;
    if (i > 0 && !(idx > spArr[i - 1])) return null;
    if (emptySet.has(idx)) return null;
    sparseSet.add(idx);
  }

  const mags = new Array(obj.d.length);
  let cur = 0;
  for (let i = 0; i < obj.d.length; i++) {
    const delta = obj.d[i];
    if (!isInt(delta)) return null;
    cur = i === 0 ? delta : cur + delta;
    if (!isInt(cur) || cur < 1 || cur > SEG_MAX_CENTI) return null;
    mags[i] = cur;
  }

  const codes = new Array(totalLen);
  let ptr = 0;
  for (let i = 0; i < totalLen; i++) {
    if (emptySet.has(i)) {
      codes[i] = 0;
    } else {
      const mag = mags[ptr++];
      codes[i] = sparseSet.has(i) ? -mag : mag;
    }
  }
  if (ptr !== mags.length) return null;
  return codes;
}

export function decodeRateStars(rs, record = null) {
  if (rs === null || rs === undefined) return null;
  if (!Array.isArray(rs) || rs.length !== RATE_STAR_ANCHORS.length) return false;
  const values = new Array(RATE_STAR_ANCHORS.length);
  for (let i = 0; i < RATE_STAR_ANCHORS.length; i++) {
    const v = rs[i];
    if (v === null) {
      values[i] = null;
      continue;
    }
    if (!isInt(v) || v < 0 || v > RATE_STAR_MAX_CENTI) return false;
    values[i] = v / 100;
  }
  if (isPlainObj(record)) {
    const pairs = [['ht', 1], ['nm', 2], ['dt', 4]];
    for (const [key, idx] of pairs) {
      const blk = record[key];
      if (values[idx] !== null && isPlainObj(blk) && isNum(blk.total)) {
        if (Math.abs(values[idx] - blk.total) > 0.006) return false;
        values[idx] = blk.total;
      }
    }
  }
  const points = [];
  for (let i = 0; i < RATE_STAR_ANCHORS.length; i++) {
    if (values[i] !== null) points.push({ rate: RATE_STAR_ANCHORS[i], star: values[i] });
  }
  return { values, points };
}

function decodeBlockAccCurve(block, manifest) {
  if (!isPlainObj(block) || block.ac === undefined || block.ac === null) return null;
  if (!manifest?.acc_curve_dtheta) return false;
  const curve = decodeAccCurve(manifest.acc_curve_dtheta, block.ac);
  return curve || false;
}

export function decodeSeg10s(seg10s, durationS, peak10s = null, localWindows = null, { allowSyntheticWindows = false } = {}) {
  const peakInfo = normalizePeak(peak10s);
  if (peakInfo.kind === 'invalid') return null;

  if (seg10s === null || seg10s === undefined) {
    if (peakInfo.kind === 'number') {
      return { segments: [], hardest: { startS: null, endS: null, star: peakInfo.value } };
    }
    return { segments: [], hardest: peakInfo.value };
  }

  let flatCodes = null;
  if (Array.isArray(seg10s)) {
    flatCodes = seg10s;
  } else if (isPlainObj(seg10s) && hasOwn(seg10s, 'd')) {
    flatCodes = expandDiffSeg10s(seg10s);
    if (!flatCodes) return null;
  }

  // Flat production format (or expanded lossless diff format) aligned 1:1 with chartWindows or synthetic 5s/10s windows
  if (flatCodes !== null) {
    const segments = [];
    let dense = null, sparseBest = null;
    if (Array.isArray(localWindows)) {
      if (flatCodes.length !== localWindows.length) return null;
      for (let i = 0; i < flatCodes.length; i++) {
        const code = flatCodes[i];
        if (!isInt(code)) return null;
        const win = localWindows[i];
        const nObj = win.to - win.from;
        if (nObj === 0) {
          if (code !== 0) return null;
        } else {
          if (code === 0) return null;
          if ((code < 0) !== Boolean(win.sparse)) return null;
        }
        const startS = win.startMs / 1000;
        const endS = win.endMs / 1000;
        const sparse = nObj < 8;
        const star = code === 0 ? null : Math.abs(code) / 100;
        segments.push({ startS, endS, star, nObj, sparse });
        if (star !== null) {
          if (!sparse && (!dense || star > dense.star)) dense = { startS, endS, star };
          if (sparse && (!sparseBest || star > sparseBest.star)) sparseBest = { startS, endS, star };
        }
      }
    } else if (allowSyntheticWindows) {
      const n = flatCodes.length;
      if (n === 0 || !isNum(durationS) || durationS < 0) return null;
      if (n === 1) {
        if (durationS > 10.01) return null;
      } else {
        if (!(5 * (n - 2) < durationS - 10 + 0.01 && durationS - 10 - 0.01 <= 5 * (n - 1))) return null;
      }
      for (let i = 0; i < n; i++) {
        const code = flatCodes[i];
        if (!isInt(code)) return null;
        let startS, endS;
        if (n === 1) {
          startS = 0;
          endS = durationS > 0 ? Math.round(durationS * 100) / 100 : 10;
        } else if (i < n - 1) {
          startS = i * 5;
          endS = startS + 10;
        } else {
          endS = Math.round(Math.max(durationS, (n - 2) * 5 + 10) * 100) / 100;
          startS = Math.round(Math.max(0, endS - 10) * 100) / 100;
        }
        const empty = code === 0;
        const sparse = code <= 0;
        const star = empty ? null : Math.abs(code) / 100;
        const nObj = empty ? 0 : sparse ? 1 : 8;
        segments.push({ startS, endS, star, nObj, sparse });
        if (star !== null) {
          if (!sparse && (!dense || star > dense.star)) dense = { startS, endS, star };
          if (sparse && (!sparseBest || star > sparseBest.star)) sparseBest = { startS, endS, star };
        }
      }
    } else {
      return null;
    }
    let hardest = dense ?? sparseBest;
    if (peakInfo.kind === 'number') {
      if (!hardest) return null;
      const diff = Math.abs(peakInfo.value - hardest.star);
      if (diff <= 0.015) {
        hardest = { startS: hardest.startS, endS: hardest.endS, star: peakInfo.value };
      } else if (diff > 0.05 && !(peakInfo.value < 0.015 && hardest.star === 0.01)) {
        return null;
      }
    } else if (peakInfo.kind === 'window') {
      hardest = matchPeakWindow(segments, peakInfo.value);
    }
    return { segments, hardest };
  }

  // Compact object format: { t0_s, step_s, c: int[] }
  if (!isPlainObj(seg10s) || !isNum(seg10s.t0_s) || seg10s.t0_s < 0 || !isNum(seg10s.step_s) ||
      !(seg10s.step_s > 0) || !Array.isArray(seg10s.c)) {
    return null;
  }
  const { t0_s: t0, step_s: step, c } = seg10s;
  const segments = [];
  let dense = null, sparseBest = null;
  const dur = isNum(durationS) ? durationS : null;
  for (let i = 0; i < c.length; i++) {
    const code = c[i];
    if (!isInt(code)) return null;
    let startS, endS;
    if (c.length === 1) {
      startS = t0;
      endS = dur !== null && dur > t0 ? dur : t0 + 10;
    } else if (i === c.length - 1 && dur !== null && dur > 10 &&
        t0 + (i - 1) * step < dur - 10 && dur - 10 <= t0 + i * step + 1e-4) {
      startS = Math.round((dur - 10) * 1e6) / 1e6;
      endS = Math.round(dur * 1e6) / 1e6;
    } else {
      startS = t0 + i * step;
      endS = startS + 10;
    }
    const empty = code === 0;
    const sparse = code <= 0;
    const star = empty ? null : Math.abs(code) / 100;
    const nObj = empty ? 0 : sparse ? 1 : 8;
    segments.push({ startS, endS, star, nObj, sparse });
    if (star !== null) {
      if (!sparse && (!dense || star > dense.star)) dense = { startS, endS, star };
      if (sparse && (!sparseBest || star > sparseBest.star)) sparseBest = { startS, endS, star };
    }
  }
  let hardest = dense ?? sparseBest;
  if (peakInfo.kind === 'window') {
    hardest = segments.length ? matchPeakWindow(segments, peakInfo.value) : peakInfo.value;
  } else if (peakInfo.kind === 'number') {
    if (hardest) {
      const diff = Math.abs(peakInfo.value - hardest.star);
      if (diff <= 0.015) hardest = { startS: hardest.startS, endS: hardest.endS, star: peakInfo.value };
      else if (diff > 0.05 && !(peakInfo.value < 0.015 && hardest.star === 0.01)) return null;
    } else if (!segments.length) {
      hardest = { startS: null, endS: null, star: peakInfo.value };
    } else {
      return null;
    }
  }
  return { segments, hardest };
}

function parseStrictNullableNum(val) {
  if (val === null || val === undefined) return { ok: true, value: null };
  if (isNum(val)) return { ok: true, value: val };
  return { ok: false, value: null };
}

function parseDimEntry(id, raw) {
  if (!raw) return null;
  let star = null, share = NaN, display = false;
  if (Array.isArray(raw)) {
    if (raw.length < 2) return null;
    const sParsed = parseStrictNullableNum(raw[0]);
    if (!sParsed.ok || !isNum(raw[1])) return null;
    star = sParsed.value;
    share = raw[1];
    if (raw.length >= 3) {
      if (!isBool(raw[2])) return null;
      display = raw[2];
    } else {
      display = star !== null;
    }
  } else if (isPlainObj(raw)) {
    const sVal = hasOwn(raw, 'star') ? raw.star : raw.s;
    const shVal = hasOwn(raw, 'share') ? raw.share : raw.sh;
    const sParsed = parseStrictNullableNum(sVal);
    if (!sParsed.ok || !isNum(shVal)) return null;
    star = sParsed.value;
    share = shVal;
    if (hasOwn(raw, 'display')) {
      if (!isBool(raw.display)) return null;
      display = raw.display;
    } else if (hasOwn(raw, 'd')) {
      if (!isBool(raw.d)) return null;
      display = raw.d;
    } else {
      display = star !== null;
    }
  } else {
    return null;
  }
  if (share < 0 || share > 1) return null;
  if (star !== null && star < DIM_STAR_MIN) return null;
  return { id, star: display ? star : null, share, display: display && star !== null };
}

export function decodeDims(dims, isSv = false) {
  if (isSv) return { items: null, stamina: null };
  if (dims === null || dims === undefined) return { items: null, stamina: null };
  let byId;
  if (Array.isArray(dims)) {
    byId = new Map();
    for (const row of dims) if (isPlainObj(row) && typeof row.id === 'string') byId.set(row.id, row);
  } else if (isPlainObj(dims)) {
    byId = new Map(Object.entries(dims));
  } else {
    return null;
  }
  const parsed = [];
  for (const id of DIM_IDS) {
    const entry = parseDimEntry(id, byId.get(id));
    if (!entry) return null;
    parsed.push(entry);
  }
  const stamina = parsed.pop();
  return { items: sortItems(parsed), stamina };
}

function validAxisNums(s, sh) {
  if (!s.ok || !sh.ok) return false;
  if (s.value !== null && s.value < AXIS_STAR_MIN) return false;
  if (sh.value !== null && (sh.value < 0 || sh.value > 1)) return false;
  return true;
}

export function decodeAxes8(axes8, isSv = false) {
  if (isSv) return null;
  if (axes8 === null || axes8 === undefined) return null;
  const out = [];
  if (Array.isArray(axes8)) {
    if (axes8.length !== 8) return false;
    for (let i = 0; i < 8; i++) {
      const entry = axes8[i];
      if (Array.isArray(entry)) {
        const s = parseStrictNullableNum(entry[0]);
        const sh = parseStrictNullableNum(entry[1]);
        if (!validAxisNums(s, sh)) return false;
        out.push({ axis: AXES[i], star: s.value, loss_share: sh.value });
      } else if (isPlainObj(entry)) {
        const axis = entry.axis || AXES[i];
        if (axis !== AXES[i]) return false;
        const sVal = hasOwn(entry, 'star') ? entry.star : entry.s;
        const shVal = hasOwn(entry, 'loss_share') ? entry.loss_share : entry.share;
        const s = parseStrictNullableNum(sVal);
        const sh = parseStrictNullableNum(shVal);
        if (!validAxisNums(s, sh)) return false;
        out.push({ axis, star: s.value, loss_share: sh.value });
      } else {
        return false;
      }
    }
    return out;
  }
  if (isPlainObj(axes8)) {
    if (Array.isArray(axes8.star)) {
      if (axes8.star.length !== 8) return false;
      const shares = axes8.loss_share ?? axes8.share ?? null;
      if (shares !== null && (!Array.isArray(shares) || shares.length !== 8)) return false;
      for (let i = 0; i < 8; i++) {
        const s = parseStrictNullableNum(axes8.star[i]);
        const sh = parseStrictNullableNum(shares ? shares[i] : null);
        if (!validAxisNums(s, sh)) return false;
        out.push({ axis: AXES[i], star: s.value, loss_share: sh.value });
      }
      return out;
    }
    for (let i = 0; i < 8; i++) {
      const key = AXES[i];
      if (!hasOwn(axes8, key)) return false;
      const entry = axes8[key];
      if (entry === null) {
        out.push({ axis: key, star: null, loss_share: null });
      } else if (Array.isArray(entry)) {
        const s = parseStrictNullableNum(entry[0]);
        const sh = parseStrictNullableNum(entry[1]);
        if (!validAxisNums(s, sh)) return false;
        out.push({ axis: key, star: s.value, loss_share: sh.value });
      } else if (isPlainObj(entry)) {
        const sVal = hasOwn(entry, 'star') ? entry.star : entry.s;
        const shVal = hasOwn(entry, 'loss_share') ? entry.loss_share : entry.share;
        const s = parseStrictNullableNum(sVal);
        const sh = parseStrictNullableNum(shVal);
        if (!validAxisNums(s, sh)) return false;
        out.push({ axis: key, star: s.value, loss_share: sh.value });
      } else {
        return false;
      }
    }
    return out;
  }
  return false;
}

function parseV2Field(rawV2) {
  if (rawV2 === null || rawV2 === undefined) return { ok: true, value: null };
  if (isNum(rawV2)) return rawV2 >= 0 ? { ok: true, value: { star: rawV2, flag: '' } } : { ok: false, value: null };
  if (isPlainObj(rawV2)) {
    if (rawV2.star === null) return { ok: true, value: null };
    if (!isNum(rawV2.star) || rawV2.star < 0) return { ok: false, value: null };
    if (rawV2.flag !== undefined && typeof rawV2.flag !== 'string') return { ok: false, value: null };
    return { ok: true, value: { star: rawV2.star, flag: rawV2.flag || '' } };
  }
  return { ok: false, value: null };
}

function oorReasons(star, theta, oorFlag, warnOor, rate) {
  const spec = rate > 1.25 ? SUPPORT.dt : SUPPORT.nm;
  const reasons = [];
  if (star > spec.starMax) reasons.push(`星数高于${spec.scope}的最高值（${spec.starMax.toFixed(2)}）`);
  if (theta < spec.thMin || theta > spec.thMax) reasons.push(`难度超出${spec.scope}的范围`);
  if (Array.isArray(oorFlag)) {
    for (const s of oorFlag) {
      if (typeof s === 'string' && s && !reasons.includes(s)) reasons.push(s);
    }
  }
  if ((oorFlag === true || warnOor) && !reasons.length) {
    reasons.push(`难度超出${spec.scope}的范围`);
  }
  return reasons;
}

function svFracSafe(text) {
  try { return svFrac(text); } catch { return null; }
}

export async function lookupV4Catalog({
  bytes, oszHasOsb = false, rate = 1, hit = '', odOverride = null, experimental = false, mode = 'v4',
  fetchImpl = globalThis.fetch, baseUrl = null, timeoutMs = CATALOG_TIMEOUT_MS, useCache = true,
  fineProfileLoader = loadFineProfile,
} = {}) {
  const t0 = performance.now();
  const deadline = t0 + timeoutMs;
  const remainingMs = () => deadline - performance.now();
  if (!bytes || !isCatalogEligible({ mode, rate, hit, odOverride, experimental })) return null;

  const manifestBudget = remainingMs();
  if (!(manifestBudget > 0)) return null;
  const manifest = await getCatalogManifest({ fetchImpl, baseUrl, timeoutMs: manifestBudget, useCache });
  if (!manifest || !manifest.enabled) return null;

  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const md5 = md5Hex(u8);
  const prefix = md5.slice(0, 2);
  const shardCacheKey = `${manifest.rev}:${prefix}`;
  const rejectShard = () => {
    if (useCache && !baseUrl) shardCache.delete(shardCacheKey);
    return null;
  };
  const shardBudget = remainingMs();
  if (!(shardBudget > 0)) return null;
  const maps = await loadCatalogShard(prefix, manifest, { fetchImpl, baseUrl, timeoutMs: shardBudget, useCache });
  if (!maps || !hasOwn(maps, md5)) return null;
  const record = maps[md5];
  if (!isPlainObj(record)) return rejectShard();
  if (record.md5 !== undefined && (typeof record.md5 !== 'string' || record.md5.toLowerCase() !== md5)) return rejectShard();

  const text = decodeOsu(u8);
  const meta = metadata(text);
  const base = {
    title: meta.title, artist: meta.artist, version: meta.version, creator: meta.creator,
    beatmapId: (isInt(record.beatmap_id) && record.beatmap_id > 0 ? String(record.beatmap_id) : null) || meta.beatmapId,
    beatmapSetId: (isInt(record.beatmapset_id) && record.beatmapset_id > 0 ? String(record.beatmapset_id) : null) || meta.beatmapSetId,
    md5, mode: meta.mode, keys: meta.keys,
  };

  let chart, parsed;
  try {
    parsed = parseOsuFeat(text);
    prepareFeatureNotes(parsed);
    chart = loadChart(text);
  } catch (e) {
    if (e instanceof ChartError && REJECT_MSG[e.reason]) {
      return {
        ok: false, model: 'v4', reason: e.reason, message: REJECT_MSG[e.reason], detail: e.message,
        rate, ...base, catalogHit: true,
      };
    }
    return null;
  }

  if (record.status !== 'ok' && record.status !== 'unreliable') return rejectShard();
  if (!isNum(record.od) || Math.abs(chart.od - record.od) > 0.0055) return rejectShard();

  if (record.warnings !== undefined) {
    if (!Array.isArray(record.warnings) || record.warnings.some(w => typeof w !== 'string')) return rejectShard();
  }
  if (record.set_sb !== undefined && record.set_sb !== 0 && record.set_sb !== 1 && !isBool(record.set_sb)) {
    return rejectShard();
  }

  const blockKey = rateBlockKey(rate);
  if (!blockKey) return null;
  if (blockKey === 'ht' && !hasOwn(record, 'ht')) return null;
  const block = record[blockKey];
  if (!isPlainObj(block)) return rejectShard();
  if (!isNum(block.total) || block.total < 0 || !isNum(block.theta)) return rejectShard();
  if (block.oor !== undefined && !isBool(block.oor) &&
      !(Array.isArray(block.oor) && block.oor.every(s => typeof s === 'string'))) {
    return rejectShard();
  }

  const rateStarsDecoded = decodeRateStars(record.rs, record);
  if (rateStarsDecoded === false) return rejectShard();
  const accCurveDecoded = decodeBlockAccCurve(block, manifest);
  if (accCurveDecoded === false) return rejectShard();

  const tk = tokensFromNotes(chart.notes, rate);
  const nNotes = tk.nNotes;
  const nLongNotes = tk.lnH.length;
  const nActions = tk.nActions;
  let tmax = 0;
  for (const note of chart.notes) {
    if (note[1] > tmax) tmax = note[1];
    if (note[0] > tmax) tmax = note[0];
  }
  const durNm = tmax / 1000;
  const durationS = durNm / rate;

  if (record.n_obj !== undefined && (!isInt(record.n_obj) || record.n_obj !== nNotes)) return rejectShard();
  if (record.n_notes !== undefined && (!isInt(record.n_notes) || record.n_notes !== nNotes)) return rejectShard();
  if (record.n_ln !== undefined && (!isInt(record.n_ln) || record.n_ln !== nLongNotes)) return rejectShard();
  if (record.dur_s !== undefined && (!isNum(record.dur_s) || Math.abs(durNm - record.dur_s) > 0.05)) return rejectShard();

  const warnSet = new Set((record.warnings || []).map(s => s.toLowerCase()));
  const localSv = svFracSafe(text);
  const sv = warnSet.has('has_sv') || warnSet.has('sv') || (localSv !== null && localSv > SV_LIMIT);
  const localSb = sbLines(text);
  const storyboard = warnSet.has('has_sb') || warnSet.has('sb') || warnSet.has('storyboard') ||
    warnSet.has('has_osb') || warnSet.has('osb') || record.set_sb === 1 || record.set_sb === true ||
    localSb >= 1 || !!oszHasOsb;
  const flags = {
    sv, svFrac: localSv ?? (isNum(record.sv_frac) ? record.sv_frac : 0),
    storyboard, sbLines: localSb, oszHasOsb: !!oszHasOsb,
    jackHeavy: false, jackShare: 0,
  };

  const warnOor = warnSet.has('oor') || (
    rate === 0.75
      ? (warnSet.has('oor_ht') || warnSet.has('out_of_range_ht'))
      : rate === 1
        ? (warnSet.has('oor_nm') || warnSet.has('out_of_range_nm'))
        : (warnSet.has('oor_dt') || warnSet.has('out_of_range_dt'))
  );
  const outOfRangeReasons = oorReasons(block.total, block.theta, block.oor, warnOor, rate);
  const outOfRange = outOfRangeReasons.length > 0;

  let localWindows = null;
  const segNeedsLocal = Array.isArray(block.seg_10s) || (isPlainObj(block.seg_10s) && hasOwn(block.seg_10s, 'd'));
  if (segNeedsLocal) {
    const start = new Float64Array(nNotes);
    let p = 0;
    for (let i = 0; i < nActions; i++) if (!tk.comp[i]) start[p++] = tk.times[i];
    localWindows = chartWindows(start, tk.times[0], tk.times[nActions - 1]);
  }
  const segDecoded = decodeSeg10s(block.seg_10s, durationS, block.peak_10s, localWindows);
  if (segDecoded === null) return rejectShard();

  const dimsDecoded = decodeDims(block.dims, flags.sv);
  if (dimsDecoded === null) return rejectShard();

  const axesDecoded = decodeAxes8(block.axes8, flags.sv);
  if (axesDecoded === false) return rejectShard();
  let multidim = null;
  if (axesDecoded) {
    try {
      const fine = await loadFineProfileWithTimeout(remainingMs(), fineProfileLoader);
      if (!fine) return null;
      const { analyze, model } = fine;
      const events = chart.notes.map(([s, e, c]) => [s, c, e]);
      const profile = analyze(events, rate, model);
      multidim = { axes: axesDecoded, profile, lossSource: 'static_catalog' };
    } catch {
      return null;
    }
  }

  const v2Parsed = parseV2Field(block.v2);
  if (!v2Parsed.ok) return rejectShard();
  const v2 = v2Parsed.value;

  const elapsedMs = performance.now() - t0;
  const odGt10 = warnSet.has('od_gt_10') || chart.od > 10;
  const rateUntested = rate !== 1 && rate !== 1.5;
  const reliable = !(flags.sv || flags.storyboard || outOfRange);
  const blockFlag = typeof block.flag === 'string' ? block.flag : '';
  const v4 = {
    ok: true,
    star: block.total,
    theta: block.theta,
    flag: blockFlag,
    thetaFlag: blockFlag,
    untested: rateUntested || odGt10,
    itemsUntested: rate !== 1 || odGt10,
    items: dimsDecoded.items,
    stamina: dimsDecoded.stamina,
    segments: segDecoded.segments,
    hardest: segDecoded.hardest,
    multidim,
    v2,
    rateStars: rateStarsDecoded,
    accCurve: accCurveDecoded,
    outOfRange,
    outOfRangeReasons,
    reliable,
    backend: 'catalog',
    catalogModel: manifest.model_version,
    catalogRev: manifest.rev,
    ms: elapsedMs,
  };

  return {
    ok: true,
    ...base,
    rate,
    hit: '',
    odOverride: null,
    od: chart.od,
    nNotes,
    nActions,
    nLongNotes,
    lnFrac: nNotes ? nLongNotes / nNotes : 0,
    durationS,
    repairs: [...new Set([...chart.repairs, ...parsed.repairs])],
    bpm: primaryBpm(text),
    flags,
    v4,
    v4Computed: true,
    legacyPending: !v2,
    seconds: elapsedMs / 1000,
  };
}

export function buildCatalogOnlyResult({ record, manifest, meta = null, rate = 1, elapsedMs = 0 } = {}) {
  if (!isPlainObj(record) || !isPlainObj(manifest)) return null;
  const blockKey = rateBlockKey(rate);
  if (!blockKey) return null;
  const md5 = typeof record.md5 === 'string' && MD5_RE.test(record.md5.toLowerCase()) ? record.md5.toLowerCase() : null;
  if (!md5) return null;

  const bidNum = isInt(record.beatmap_id) && record.beatmap_id > 0 ? record.beatmap_id : null;
  const bsidNum = isInt(record.beatmapset_id) && record.beatmapset_id > 0 ? record.beatmapset_id : null;
  const approved = isInt(record.approved) ? record.approved : (isInt(meta?.approved) ? meta.approved : null);
  const title = meta?.displayTitle || meta?.titleUnicode || meta?.title || '';
  const artist = meta?.displayArtist || meta?.artistUnicode || meta?.artist || '';
  const base = {
    title,
    artist,
    version: meta?.version || '',
    creator: meta?.creator || '',
    beatmapId: bidNum ? String(bidNum) : (meta?.beatmapId ? String(meta.beatmapId) : null),
    beatmapSetId: bsidNum ? String(bsidNum) : (meta?.beatmapSetId ? String(meta.beatmapSetId) : null),
    approved,
    md5,
    mode: '3',
    keys: '4',
  };

  if (record.status === 'excluded') {
    const reason = typeof record.excluded_reason === 'string' && REJECT_MSG[record.excluded_reason]
      ? record.excluded_reason
      : 'too_few_notes';
    return {
      ok: false,
      model: 'v4',
      reason,
      message: REJECT_MSG[reason],
      detail: typeof record.excluded_reason === 'string' ? record.excluded_reason : reason,
      rate,
      ...base,
      catalogHit: true,
      fromCatalog: true,
    };
  }
  if (record.status !== 'ok' && record.status !== 'unreliable') return null;
  if (!isNum(record.od)) return null;
  if (record.warnings !== undefined) {
    if (!Array.isArray(record.warnings) || record.warnings.some(w => typeof w !== 'string')) return null;
  }
  if (record.set_sb !== undefined && record.set_sb !== 0 && record.set_sb !== 1 && !isBool(record.set_sb)) return null;

  const block = record[blockKey];
  if (!isPlainObj(block)) return null;
  if (!isNum(block.total) || block.total < 0 || !isNum(block.theta)) return null;
  if (block.oor !== undefined && !isBool(block.oor) &&
      !(Array.isArray(block.oor) && block.oor.every(s => typeof s === 'string'))) {
    return null;
  }

  const rateStarsDecoded = decodeRateStars(record.rs, record);
  if (rateStarsDecoded === false) return null;
  const accCurveDecoded = decodeBlockAccCurve(block, manifest);
  if (accCurveDecoded === false) return null;

  const nNotes = record.n_obj !== undefined ? record.n_obj : record.n_notes;
  const nLongNotes = record.n_ln;
  const durNm = record.dur_s;
  if (!isInt(nNotes) || nNotes < 0) return null;
  if (!isInt(nLongNotes) || nLongNotes < 0 || nLongNotes > nNotes) return null;
  if (!isNum(durNm) || durNm < 0) return null;
  const durationS = durNm / rate;
  const nActions = nNotes + nLongNotes;

  const warnSet = new Set((record.warnings || []).map(s => s.toLowerCase()));
  const sv = warnSet.has('has_sv') || warnSet.has('sv') || (isNum(record.sv_frac) && record.sv_frac > SV_LIMIT);
  const hasOsb = warnSet.has('has_osb') || warnSet.has('osb') || record.set_sb === 1 || record.set_sb === true;
  const sbCount = isInt(record.sb_lines) ? record.sb_lines : 0;
  const storyboard = warnSet.has('has_sb') || warnSet.has('sb') || warnSet.has('storyboard') || hasOsb || sbCount >= 1;
  const flags = {
    sv,
    svFrac: isNum(record.sv_frac) ? record.sv_frac : 0,
    storyboard,
    sbLines: sbCount,
    oszHasOsb: hasOsb,
    jackHeavy: false,
    jackShare: 0,
  };

  const warnOor = warnSet.has('oor') || (
    rate === 0.75
      ? (warnSet.has('oor_ht') || warnSet.has('out_of_range_ht'))
      : rate === 1
        ? (warnSet.has('oor_nm') || warnSet.has('out_of_range_nm'))
        : (warnSet.has('oor_dt') || warnSet.has('out_of_range_dt'))
  );
  const outOfRangeReasons = oorReasons(block.total, block.theta, block.oor, warnOor, rate);
  const outOfRange = outOfRangeReasons.length > 0;

  const segDecoded = decodeSeg10s(block.seg_10s, durationS, block.peak_10s, null, { allowSyntheticWindows: true });
  if (segDecoded === null) return null;

  const dimsDecoded = decodeDims(block.dims, flags.sv);
  if (dimsDecoded === null) return null;

  const axesDecoded = decodeAxes8(block.axes8, flags.sv);
  if (axesDecoded === false) return null;
  const multidim = axesDecoded ? { axes: axesDecoded, profile: null, lossSource: 'static_catalog' } : null;

  const v2Parsed = parseV2Field(block.v2);
  if (!v2Parsed.ok) return null;
  const v2 = v2Parsed.value;

  const odGt10 = warnSet.has('od_gt_10') || record.od > 10;
  const rateUntested = rate !== 1 && rate !== 1.5;
  const reliable = !(flags.sv || flags.storyboard || outOfRange);
  const blockFlag = typeof block.flag === 'string' ? block.flag : '';
  const v4 = {
    ok: true,
    star: block.total,
    theta: block.theta,
    flag: blockFlag,
    thetaFlag: blockFlag,
    untested: rateUntested || odGt10,
    itemsUntested: rate !== 1 || odGt10,
    items: dimsDecoded.items,
    stamina: dimsDecoded.stamina,
    segments: segDecoded.segments,
    hardest: segDecoded.hardest,
    multidim,
    v2,
    rateStars: rateStarsDecoded,
    accCurve: accCurveDecoded,
    outOfRange,
    outOfRangeReasons,
    reliable,
    backend: 'catalog',
    catalogModel: manifest.model_version,
    catalogRev: manifest.rev,
    ms: elapsedMs,
  };

  return {
    ok: true,
    ...base,
    rate,
    hit: '',
    odOverride: null,
    od: record.od,
    nNotes,
    nActions,
    nLongNotes,
    lnFrac: nNotes ? nLongNotes / nNotes : 0,
    durationS,
    repairs: [],
    bpm: null,
    flags,
    v4,
    v4Computed: true,
    legacyPending: false,
    fromCatalog: true,
    seconds: elapsedMs / 1000,
  };
}
