// Static MD5-sharded v4 catalog lookup with strict validation and silent local fallback.
import { md5Hex } from './md5.js';
import { AXES } from './md-display.mjs';
import { prepareFeatureNotes } from './features.js';
import { ChartError, decodeOsu, loadChart, metadata, parseOsuFeat, primaryBpm, sbLines, svFrac } from './osu.js';
import { tokensFromNotes } from './tokens.js';
import { chartWindows, sortItems } from './v4-items.js';
import { needsV4 } from './v4-star.js';

export const CATALOG_TIMEOUT_MS = 1500;
const SV_LIMIT = 0.10;
const ALLOWED_MODEL_VERSIONS = new Set(['v4-2026-11-23']);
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

export function isCatalogEligible({ mode, rate = 1, hit = '', odOverride = null, experimental = false }) {
  if (!needsV4(mode)) return false;
  if (rate !== 1 && rate !== 1.5) return false;
  if (hit !== '') return false;
  if (odOverride !== null && odOverride !== undefined) return false;
  if (experimental) return false;
  return true;
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs) {
  if (!(timeoutMs > 0)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res || !res.ok) return null;
    return await res.json();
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

  return { ...data, enabled, rev };
}

function catalogBase(baseUrl) {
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

function parseShardPayload(data, manifest) {
  if (!isPlainObj(data)) return null;
  // Wrapped format: { schema_version, model_version, maps: { <md5>: record } }
  if (hasOwn(data, 'maps') || hasOwn(data, 'schema_version') || hasOwn(data, 'model_version')) {
    if (data.schema_version !== 1) return null;
    if (data.model_version !== manifest.model_version) return null;
    if (!isPlainObj(data.maps)) return null;
    return data.maps;
  }
  // Flat production format: { "<32-hex-md5>": record, ... }
  for (const key of Object.keys(data)) {
    if (!MD5_RE.test(key)) return null;
  }
  return data;
}

async function loadShard(prefix, manifest, { fetchImpl, baseUrl, timeoutMs, useCache }) {
  const cacheKey = `${manifest.rev}:${prefix}`;
  if (useCache && !baseUrl && shardCache.has(cacheKey)) return shardCache.get(cacheKey);
  const url = new URL(`md5/${prefix}.json?r=${encodeURIComponent(manifest.rev)}`, catalogBase(baseUrl));
  const promise = fetchJsonWithTimeout(url, fetchImpl, timeoutMs)
    .then(data => parseShardPayload(data, manifest), () => null)
    .then(val => {
      if (!val && useCache && !baseUrl && shardCache.get(cacheKey) === promise) shardCache.delete(cacheKey);
      return val;
    });
  if (useCache && !baseUrl) shardCache.set(cacheKey, promise);
  return promise;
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

export function decodeSeg10s(seg10s, durationS, peak10s = null, localWindows = null) {
  const peakInfo = normalizePeak(peak10s);
  if (peakInfo.kind === 'invalid') return null;

  if (seg10s === null || seg10s === undefined) {
    if (peakInfo.kind === 'number') {
      return { segments: [], hardest: { startS: null, endS: null, star: peakInfo.value } };
    }
    return { segments: [], hardest: peakInfo.value };
  }

  // Flat production format: signed integer array aligned 1:1 with chartWindows
  if (Array.isArray(seg10s)) {
    if (!Array.isArray(localWindows) || seg10s.length !== localWindows.length) return null;
    const segments = [];
    let dense = null, sparseBest = null;
    for (let i = 0; i < seg10s.length; i++) {
      const code = seg10s[i];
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
  if (star !== null && star < 0) return null;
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
  if (s.value !== null && s.value < 0) return false;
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
  const maps = await loadShard(prefix, manifest, { fetchImpl, baseUrl, timeoutMs: shardBudget, useCache });
  if (!maps || !hasOwn(maps, md5)) return null;
  const record = maps[md5];
  if (!isPlainObj(record)) return rejectShard();
  if (record.md5 !== undefined && (typeof record.md5 !== 'string' || record.md5.toLowerCase() !== md5)) return rejectShard();

  const text = decodeOsu(u8);
  const meta = metadata(text);
  const base = {
    title: meta.title, artist: meta.artist, version: meta.version, creator: meta.creator,
    beatmapId: meta.beatmapId || (isInt(record.beatmap_id) && record.beatmap_id > 0 ? String(record.beatmap_id) : null),
    beatmapSetId: meta.beatmapSetId, md5, mode: meta.mode, keys: meta.keys,
  };

  let chart, parsed;
  try {
    parsed = parseOsuFeat(text);
    prepareFeatureNotes(parsed);
    chart = loadChart(text);
  } catch (e) {
    if (e instanceof ChartError && REJECT_MSG[e.reason]) {
      return {
        ok: false, reason: e.reason, message: REJECT_MSG[e.reason], detail: e.message,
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

  const block = rate === 1 ? record.nm : record.dt;
  if (!isPlainObj(block)) return rejectShard();
  if (!isNum(block.total) || block.total < 0 || !isNum(block.theta)) return rejectShard();
  if (block.oor !== undefined && !isBool(block.oor) &&
      !(Array.isArray(block.oor) && block.oor.every(s => typeof s === 'string'))) {
    return rejectShard();
  }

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

  const warnOor = warnSet.has('oor') || (rate === 1
    ? (warnSet.has('oor_nm') || warnSet.has('out_of_range_nm'))
    : (warnSet.has('oor_dt') || warnSet.has('out_of_range_dt')));
  const outOfRangeReasons = oorReasons(block.total, block.theta, block.oor, warnOor, rate);
  const outOfRange = outOfRangeReasons.length > 0;

  let localWindows = null;
  if (Array.isArray(block.seg_10s)) {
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
  const reliable = !(flags.sv || flags.storyboard || outOfRange);
  const blockFlag = typeof block.flag === 'string' ? block.flag : '';
  const v4 = {
    ok: true,
    star: block.total,
    theta: block.theta,
    flag: blockFlag,
    thetaFlag: blockFlag,
    untested: odGt10,
    itemsUntested: rate !== 1 || odGt10,
    items: dimsDecoded.items,
    stamina: dimsDecoded.stamina,
    segments: segDecoded.segments,
    hardest: segDecoded.hardest,
    multidim,
    v2,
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
