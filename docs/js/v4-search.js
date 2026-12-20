// Zero-server search, osu! URL / ID parser, and static catalog lookup for 4K ranked/loved charts.
import {
  ALLOWED_MODEL_VERSIONS,
  buildCatalogOnlyResult,
  catalogBase,
  evictCatalogShard,
  fetchJsonWithTimeout,
  getCatalogManifest,
  loadCatalogShard,
  shardExt,
} from './v4-catalog.js';

export const SEARCH_INDEX_TIMEOUT_MS = 15000;
export const CATALOG_LOOKUP_TIMEOUT_MS = 8000;
export const MAX_SEARCH_QUERY_LEN = 200;
export const MAX_SEARCH_TOKENS = 12;
export const CATALOG_LOCAL_ONLY_NOTE =
  '当前为静态目录查询结果（已收录 HT / NoMod 与 DT 的 v4 星数）；如需计算其他倍速、自定义 OD、对比旧版或直视谱面，请拖入本地 .osu / .osz 文件。';

const MD5_RE = /^[0-9a-f]{32}$/;
const POS_INT_RE = /^[1-9]\d{0,14}$/;
const SAFE_INDEX_PATH_RE = /^[a-z0-9._-]+\.json(?:\.gz)?$/i;
const OSU_SET_MAP_RE = /^(?:(?:https?:\/\/)?(?:(?:old|lazer|www)\.)?osu\.ppy\.sh)?\/beatmapsets\/(\d+)#(?:mania|osu|taiko|fruits)\/(\d+)(?:[/?#]|$)/i;
const OSU_MAP_RE = /^(?:(?:https?:\/\/)?(?:(?:old|lazer|www)\.)?osu\.ppy\.sh)?\/(?:b|beatmaps)\/(\d+)(?:[/?#]|$)/i;
const OSU_SET_RE = /^(?:(?:https?:\/\/)?(?:(?:old|lazer|www)\.)?osu\.ppy\.sh)?\/(?:beatmapsets|s)\/(\d+)(?:[/?#]|$)/i;
const SHARE_QUERY_RE = /[?&]b=(\d+)(?:[&#]|$)/i;

const hasOwn = (obj, key) => Object.hasOwn(obj, key);
const isPlainObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isInt = x => typeof x === 'number' && Number.isInteger(x);
const isOptStar = x => x === null || (typeof x === 'number' && Number.isFinite(x) && x >= 0);

let searchIndexPromise = null;
let loadedSearchIndex = null;
const bidShardCache = new Map();

export function resetSearchCache() {
  searchIndexPromise = null;
  loadedSearchIndex = null;
  bidShardCache.clear();
}

export function evictSearchIndex(expectedIndex = null) {
  if (expectedIndex && loadedSearchIndex !== expectedIndex) return;
  searchIndexPromise = null;
  loadedSearchIndex = null;
}

export function evictBidPointerShard(beatmapId, manifest) {
  const id = parsePositiveIntId(beatmapId);
  if (!id || !manifest?.rev) return;
  const bucket = String(id % 100).padStart(2, '0');
  bidShardCache.delete(`${manifest.rev}:${bucket}`);
}

export function getLoadedSearchIndex() {
  return loadedSearchIndex;
}

export function catalogNotFoundMessage(sourceCutoff = '2026-12-01') {
  return `未在全站 4K 上架谱（截至 ${sourceCutoff}）中找到匹配谱面；未上架谱可直接把 .osu / .osz 文件拖入下方计算。`;
}

export function parsePositiveIntId(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!POS_INT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseUrlBeatmapParam(search) {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search);
    return parsePositiveIntId(params.get('b'));
  } catch {
    return null;
  }
}

export function parseSearchQuery(raw) {
  const text = String(raw || '').trim();
  if (!text) return { kind: 'empty', raw: '' };

  if (text.length <= 512) {
    const setMap = text.match(OSU_SET_MAP_RE);
    if (setMap) {
      const beatmapSetId = parsePositiveIntId(setMap[1]);
      const beatmapId = parsePositiveIntId(setMap[2]);
      if (beatmapId) return { kind: 'beatmap', beatmapId, beatmapSetId, raw: text };
    }

    const singleMap = text.match(OSU_MAP_RE);
    if (singleMap) {
      const beatmapId = parsePositiveIntId(singleMap[1]);
      if (beatmapId) return { kind: 'beatmap', beatmapId, beatmapSetId: null, raw: text };
    }

    const setOnly = text.match(OSU_SET_RE);
    if (setOnly) {
      const beatmapSetId = parsePositiveIntId(setOnly[1]);
      if (beatmapSetId) return { kind: 'beatmapset', beatmapSetId, raw: text };
    }

    if (/^(?:https?:\/\/|\?)/i.test(text) || /(?:osu\.ppy\.sh|\.github\.io)/i.test(text)) {
      const queryMatch = text.match(SHARE_QUERY_RE);
      if (queryMatch) {
        const beatmapId = parsePositiveIntId(queryMatch[1]);
        if (beatmapId) return { kind: 'beatmap', beatmapId, beatmapSetId: null, raw: text };
      }
    }

    if (/^\d+$/.test(text)) {
      const id = parsePositiveIntId(text);
      if (id) return { kind: 'id', id, raw: text };
    }
  }

  const truncatedLength = text.length > MAX_SEARCH_QUERY_LEN;
  const clipped = truncatedLength ? text.slice(0, MAX_SEARCH_QUERY_LEN).trim() : text;
  const uniqueTokens = [...new Set(clipped.toLowerCase().split(/\s+/).filter(Boolean))];
  const truncatedTokens = uniqueTokens.length > MAX_SEARCH_TOKENS;
  const tokens = truncatedTokens ? uniqueTokens.slice(0, MAX_SEARCH_TOKENS) : uniqueTokens;
  return {
    kind: tokens.length ? 'text' : 'empty',
    raw: clipped,
    tokens,
    truncated: truncatedLength || truncatedTokens,
  };
}

export function buildSearchIndex(doc, { expectedCount = null } = {}) {
  if (!isPlainObj(doc)) return null;
  if (doc.schema_version !== 1) return null;
  if (typeof doc.model_version !== 'string' || !ALLOWED_MODEL_VERSIONS.has(doc.model_version)) return null;
  if (!Array.isArray(doc.rows) || doc.rows.length === 0) return null;
  if (expectedCount !== null && doc.rows.length !== expectedCount) return null;

  const entries = [];
  const byBid = new Map();
  const byBsid = new Map();
  const seenMd5 = new Set();

  for (const row of doc.rows) {
    if (!Array.isArray(row) || row.length < 11) return null;
    const [bid, bsid, md5Raw, artist, title, version, creator, approved, nmStar, dtStar, statusCode] = row;
    if (!isInt(bid) || bid <= 0 || byBid.has(bid)) return null;
    if (!isInt(bsid) || bsid < 0) return null;
    if (typeof md5Raw !== 'string' || !MD5_RE.test(md5Raw) || seenMd5.has(md5Raw)) return null;
    if (typeof artist !== 'string' || typeof title !== 'string' || typeof version !== 'string' || typeof creator !== 'string') return null;
    if (approved !== 1 && approved !== 4) return null;
    if (!isOptStar(nmStar) || !isOptStar(dtStar)) return null;
    if (statusCode !== 0 && statusCode !== 1 && statusCode !== 2) return null;

    const artistU = row.length > 11 && typeof row[11] === 'string' ? row[11] : '';
    const titleU = row.length > 12 && typeof row[12] === 'string' ? row[12] : '';
    const displayArtist = artistU || artist;
    const displayTitle = titleU || title;

    const entry = {
      bid,
      bsid,
      md5: md5Raw,
      artist,
      title,
      version,
      creator,
      artistU,
      titleU,
      displayArtist,
      displayTitle,
      approved,
      nmStar,
      dtStar,
      statusCode,
      _a: artist.toLowerCase(),
      _au: artistU.toLowerCase(),
      _t: title.toLowerCase(),
      _tu: titleU.toLowerCase(),
      _v: version.toLowerCase(),
      _c: creator.toLowerCase(),
      _hay: [artist, artistU, title, titleU, version, creator].filter(Boolean).join(' ').toLowerCase(),
    };
    entries.push(entry);
    byBid.set(bid, entry);
    seenMd5.add(md5Raw);
    if (bsid > 0) {
      let group = byBsid.get(bsid);
      if (!group) {
        group = [];
        byBsid.set(bsid, group);
      }
      group.push(entry);
    }
  }

  for (const group of byBsid.values()) {
    group.sort((a, b) => (a.nmStar ?? Infinity) - (b.nmStar ?? Infinity) || a.bid - b.bid);
  }

  return {
    schemaVersion: doc.schema_version,
    modelVersion: doc.model_version,
    sourceCutoff: typeof doc.source_cutoff === 'string' && doc.source_cutoff ? doc.source_cutoff : '2026-12-01',
    count: entries.length,
    entries,
    byBid,
    byBsid,
  };
}

export async function loadSearchIndex({
  fetchImpl = globalThis.fetch,
  baseUrl = null,
  timeoutMs = SEARCH_INDEX_TIMEOUT_MS,
  useCache = true,
} = {}) {
  if (typeof fetchImpl !== 'function') return null;
  if (useCache && !baseUrl && searchIndexPromise) return searchIndexPromise;

  const task = (async () => {
    const manifest = await getCatalogManifest({ fetchImpl, baseUrl, timeoutMs: Math.min(timeoutMs, CATALOG_LOOKUP_TIMEOUT_MS), useCache });
    if (!manifest || !manifest.enabled) return null;
    const rawPath = manifest.search_index?.path;
    const pathRel = typeof rawPath === 'string' && SAFE_INDEX_PATH_RE.test(rawPath)
      ? rawPath
      : (manifest.search_index?.encoding === 'gzip' ? 'search-index.json.gz' : 'search-index.json');
    const url = new URL(`${pathRel}?r=${encodeURIComponent(manifest.rev)}`, catalogBase(baseUrl));
    const doc = await fetchJsonWithTimeout(url, fetchImpl, timeoutMs);
    const expectedCount = isInt(manifest.count) && manifest.count > 0 ? manifest.count : null;
    const index = buildSearchIndex(doc, { expectedCount });
    if (index && useCache && !baseUrl) loadedSearchIndex = index;
    return index;
  })().then(val => {
    if (!val && useCache && !baseUrl && searchIndexPromise === task) {
      searchIndexPromise = null;
      loadedSearchIndex = null;
    }
    return val;
  }, () => {
    if (useCache && !baseUrl && searchIndexPromise === task) {
      searchIndexPromise = null;
      loadedSearchIndex = null;
    }
    return null;
  });

  if (useCache && !baseUrl) searchIndexPromise = task;
  return task;
}

function scoreTextEntry(entry, tokens, qLower) {
  let score = 0;
  if (entry._t === qLower || (entry._tu && entry._tu === qLower)) score += 1000;
  else if (entry._t.startsWith(qLower) || (entry._tu && entry._tu.startsWith(qLower))) score += 600;
  else if (entry._t.includes(qLower) || (entry._tu && entry._tu.includes(qLower))) score += 300;

  if (entry._a === qLower || (entry._au && entry._au === qLower)) score += 220;
  else if (entry._a.startsWith(qLower) || (entry._au && entry._au.startsWith(qLower))) score += 150;
  else if (entry._a.includes(qLower) || (entry._au && entry._au.includes(qLower))) score += 90;

  if (entry._c === qLower) score += 180;
  else if (entry._c.startsWith(qLower)) score += 100;

  if (entry._v === qLower) score += 140;
  else if (entry._v.startsWith(qLower)) score += 80;

  for (const tok of tokens) {
    if (entry._t.includes(tok) || (entry._tu && entry._tu.includes(tok))) {
      score += 45;
      if (entry._t.startsWith(tok) || (entry._tu && entry._tu.startsWith(tok))) score += 20;
    }
    if (entry._a.includes(tok) || (entry._au && entry._au.includes(tok))) score += 30;
    if (entry._c.includes(tok)) score += 25;
    if (entry._v.includes(tok)) score += 20;
  }

  if (entry.approved === 1) score += 5;
  if (entry.statusCode === 0) score += 3;
  score -= Math.min(entry.displayTitle.length, 60) * 0.05;
  return score;
}

function searchByTokens(index, tokens, qLower, limit, excludeBids = null) {
  if (limit <= 0) return { total: 0, items: [] };
  const scored = [];
  for (const entry of index.entries) {
    if (excludeBids && excludeBids.has(entry.bid)) continue;
    let matched = true;
    for (let i = 0; i < tokens.length; i++) {
      if (!entry._hay.includes(tokens[i])) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    scored.push({ entry, score: scoreTextEntry(entry, tokens, qLower) });
  }
  scored.sort((a, b) =>
    (b.score - a.score) ||
    ((a.entry.approved === 1 ? 0 : 1) - (b.entry.approved === 1 ? 0 : 1)) ||
    (a.entry.bid - b.entry.bid)
  );
  return { total: scored.length, items: scored.slice(0, limit).map(x => x.entry) };
}

export function searchCatalogIndex(index, rawQuery, { limit = 25 } = {}) {
  const parsed = parseSearchQuery(rawQuery);
  if (!index || parsed.kind === 'empty') {
    return { parsed, items: [], total: 0, exactBid: null, exactSet: false, exactSetCount: 0, truncated: false };
  }

  if (parsed.kind === 'beatmap') {
    const exactBid = index.byBid.get(parsed.beatmapId) || null;
    if (exactBid) {
      return { parsed, items: [exactBid], total: 1, exactBid, exactSet: false, exactSetCount: 0, truncated: false };
    }
    return { parsed, items: [], total: 0, exactBid: null, exactSet: false, exactSetCount: 0, truncated: false };
  }

  if (parsed.kind === 'beatmapset') {
    const diffs = index.byBsid.get(parsed.beatmapSetId) || [];
    return {
      parsed,
      items: diffs.slice(),
      total: diffs.length,
      exactBid: null,
      exactSet: diffs.length > 0,
      exactSetCount: diffs.length,
      truncated: false,
    };
  }

  if (parsed.kind === 'id') {
    const exactBid = index.byBid.get(parsed.id) || null;
    const setDiffs = index.byBsid.get(parsed.id) || [];
    const seen = new Set();
    const exactItems = [];
    if (exactBid) {
      exactItems.push(exactBid);
      seen.add(exactBid.bid);
    }
    for (const d of setDiffs) {
      if (!seen.has(d.bid)) {
        exactItems.push(d);
        seen.add(d.bid);
      }
    }
    const extraBudget = Math.max(0, limit - exactItems.length);
    const textHit = extraBudget > 0
      ? searchByTokens(index, [parsed.raw.toLowerCase()], parsed.raw.toLowerCase(), extraBudget, seen)
      : { total: 0, items: [] };
    const items = exactItems.concat(textHit.items);
    const total = exactItems.length + textHit.total;
    return {
      parsed,
      items,
      total,
      exactBid,
      exactSet: setDiffs.length > 0,
      exactSetCount: setDiffs.length,
      truncated: false,
    };
  }

  const qLower = parsed.raw.toLowerCase();
  const hit = searchByTokens(index, parsed.tokens, qLower, limit);
  return {
    parsed,
    items: hit.items,
    total: hit.total,
    exactBid: null,
    exactSet: false,
    exactSetCount: 0,
    truncated: Boolean(parsed.truncated),
  };
}

function validBidPointerShard(data, expectedBucket = null) {
  if (!isPlainObj(data)) return null;
  const entries = Object.entries(data);
  if (entries.length === 0) return null;
  const bucketNum = expectedBucket !== null ? Number(expectedBucket) : null;
  for (const [k, v] of entries) {
    if (!POS_INT_RE.test(k)) return null;
    if (bucketNum !== null && (Number(k) % 100) !== bucketNum) return null;
    if (typeof v !== 'string' || !MD5_RE.test(v)) return null;
  }
  return data;
}

export async function loadBidPointerShard(bucket, manifest, {
  fetchImpl = globalThis.fetch,
  baseUrl = null,
  timeoutMs = CATALOG_LOOKUP_TIMEOUT_MS,
  useCache = true,
} = {}) {
  const cacheKey = `${manifest.rev}:${bucket}`;
  if (useCache && !baseUrl && bidShardCache.has(cacheKey)) return bidShardCache.get(cacheKey);
  const ext = shardExt(manifest, 'bid');
  const url = new URL(`bid/${bucket}${ext}?r=${encodeURIComponent(manifest.rev)}`, catalogBase(baseUrl));
  const promise = fetchJsonWithTimeout(url, fetchImpl, timeoutMs)
    .then(data => validBidPointerShard(data, bucket), () => null)
    .then(val => {
      if (!val && useCache && !baseUrl && bidShardCache.get(cacheKey) === promise) bidShardCache.delete(cacheKey);
      return val;
    });
  if (useCache && !baseUrl) bidShardCache.set(cacheKey, promise);
  return promise;
}

export async function resolveMd5ByBeatmapId(beatmapId, manifest, opts = {}) {
  const id = parsePositiveIntId(beatmapId);
  if (!id || !manifest) return { ok: true, md5: null };
  const bucket = String(id % 100).padStart(2, '0');
  const shard = await loadBidPointerShard(bucket, manifest, opts);
  if (!shard) return { ok: false, md5: null };
  const md5 = hasOwn(shard, String(id)) ? shard[String(id)] : null;
  return { ok: true, md5 };
}

export function metaFromIndexEntry(entry) {
  if (!entry) return null;
  return {
    beatmapId: String(entry.bid),
    beatmapSetId: entry.bsid ? String(entry.bsid) : null,
    md5: entry.md5,
    artist: entry.artist,
    title: entry.title,
    artistUnicode: entry.artistU || '',
    titleUnicode: entry.titleU || '',
    displayArtist: entry.displayArtist || entry.artistU || entry.artist || '',
    displayTitle: entry.displayTitle || entry.titleU || entry.title || '',
    version: entry.version,
    creator: entry.creator,
    approved: entry.approved,
  };
}

export function availableCatalogRates(record) {
  if (!isPlainObj(record)) return [];
  const out = [];
  if (isPlainObj(record.ht)) out.push(0.75);
  if (isPlainObj(record.nm)) out.push(1);
  if (isPlainObj(record.dt)) out.push(1.5);
  return out;
}

export function rebuildCatalogResultForRate(record, manifest, meta, rate) {
  return buildCatalogOnlyResult({ record, manifest, meta, rate, elapsedMs: 0 });
}

export function catalogRecordMatchesQuery(record, { beatmapId = null, md5 = null } = {}) {
  if (!isPlainObj(record)) return false;
  const recBid = parsePositiveIntId(record.beatmap_id);
  const recMd5 = typeof record.md5 === 'string' && MD5_RE.test(record.md5.toLowerCase())
    ? record.md5.toLowerCase()
    : null;
  const hasBidArg = beatmapId !== null && beatmapId !== undefined && beatmapId !== '';
  const hasMd5Arg = md5 !== null && md5 !== undefined && md5 !== '';
  const reqBid = parsePositiveIntId(beatmapId);
  const reqMd5 = typeof md5 === 'string' && MD5_RE.test(md5.toLowerCase())
    ? md5.toLowerCase()
    : null;
  if ((hasBidArg && reqBid === null) || (hasMd5Arg && !reqMd5)) return false;
  if (reqBid === null && reqMd5 === null) return false;
  if (reqBid !== null && reqMd5 !== null) {
    return recBid === reqBid && recMd5 === reqMd5;
  }
  if (reqBid !== null) return recBid === reqBid;
  return recMd5 === reqMd5;
}

export function catalogIdentityMatchesRecord(record, candidate) {
  if (!isPlainObj(record) || !isPlainObj(candidate)) return false;
  const recBid = parsePositiveIntId(record.beatmap_id);
  const recMd5 = typeof record.md5 === 'string' && MD5_RE.test(record.md5.toLowerCase())
    ? record.md5.toLowerCase()
    : null;
  if (recBid === null || recMd5 === null) return false;
  const candBid = parsePositiveIntId(candidate.bid ?? candidate.beatmapId ?? candidate.beatmap_id);
  const candMd5 = typeof candidate.md5 === 'string' && MD5_RE.test(candidate.md5.toLowerCase())
    ? candidate.md5.toLowerCase()
    : null;
  if (candBid === null || candMd5 === null) return false;
  return candBid === recBid && candMd5 === recMd5;
}

export function createCatalogSelectGuard() {
  let seq = 0;
  return {
    next() { return ++seq; },
    invalidate() { return ++seq; },
    isCurrent(token) { return token === seq; },
    current() { return seq; },
  };
}

export async function lookupCatalogBeatmap({
  beatmapId = null,
  md5 = null,
  meta = null,
  fromSearchIndex = false,
  rate = 1,
  fetchImpl = globalThis.fetch,
  baseUrl = null,
  timeoutMs = CATALOG_LOOKUP_TIMEOUT_MS,
  useCache = true,
} = {}) {
  const t0 = performance.now();
  const manifest = await getCatalogManifest({ fetchImpl, baseUrl, timeoutMs, useCache });
  if (!manifest) {
    return { status: 'error', message: '静态目录加载失败，请检查网络后重试。' };
  }
  if (!manifest.enabled) {
    return { status: 'disabled', message: '静态预计算目录暂未启用，请拖入本地 .osu / .osz 文件计算。' };
  }

  const sourceCutoff = manifest.source_cutoff || '2026-12-01';
  let targetMd5 = typeof md5 === 'string' && MD5_RE.test(md5.toLowerCase()) ? md5.toLowerCase() : null;
  let resolvedMeta = meta ? { ...meta } : null;
  const bidNum = parsePositiveIntId(beatmapId ?? meta?.beatmapId);
  let usedBidShard = false;
  let usedSearchIndex = Boolean(fromSearchIndex) ||
    Boolean(useCache && !baseUrl && targetMd5 && bidNum && loadedSearchIndex?.byBid.get(bidNum)?.md5 === targetMd5);

  if (!targetMd5) {
    if (!bidNum) {
      return { status: 'not_found', sourceCutoff, message: catalogNotFoundMessage(sourceCutoff) };
    }
    if (useCache && !baseUrl && loadedSearchIndex) {
      const entry = loadedSearchIndex.byBid.get(bidNum);
      if (!entry) {
        return { status: 'not_found', sourceCutoff, message: catalogNotFoundMessage(sourceCutoff) };
      }
      targetMd5 = entry.md5;
      usedSearchIndex = true;
      if (!resolvedMeta) resolvedMeta = metaFromIndexEntry(entry);
    } else {
      const ptr = await resolveMd5ByBeatmapId(bidNum, manifest, { fetchImpl, baseUrl, timeoutMs, useCache });
      if (!ptr.ok) {
        return { status: 'error', message: '谱面索引分片加载失败，请稍后重试。' };
      }
      if (!ptr.md5) {
        return { status: 'not_found', sourceCutoff, message: catalogNotFoundMessage(sourceCutoff) };
      }
      targetMd5 = ptr.md5;
      usedBidShard = true;
    }
  }

  const prefix = targetMd5.slice(0, 2);
  const evictBad = () => {
    if (!useCache || baseUrl) return;
    evictCatalogShard(prefix, manifest);
    if (usedBidShard && bidNum) evictBidPointerShard(bidNum, manifest);
    if (usedSearchIndex) evictSearchIndex();
  };

  const maps = await loadCatalogShard(prefix, manifest, { fetchImpl, baseUrl, timeoutMs, useCache });
  if (!maps) {
    return { status: 'error', message: '谱面静态分片加载失败，请稍后重试。' };
  }
  if (!hasOwn(maps, targetMd5)) {
    evictBad();
    return { status: 'not_found', sourceCutoff, message: catalogNotFoundMessage(sourceCutoff) };
  }

  const record = maps[targetMd5];
  if (!isPlainObj(record) || typeof record.md5 !== 'string' || record.md5.toLowerCase() !== targetMd5) {
    evictBad();
    return { status: 'error', message: '静态目录记录校验未通过，请稍后重试或拖入本地 .osu 文件计算。' };
  }
  if (bidNum !== null && (!isInt(record.beatmap_id) || record.beatmap_id !== bidNum)) {
    evictBad();
    return { status: 'error', message: '静态目录记录身份不匹配，请稍后重试或拖入本地 .osu 文件计算。' };
  }
  if (resolvedMeta && !catalogIdentityMatchesRecord(record, resolvedMeta)) {
    evictBad();
    return { status: 'error', message: '静态目录记录身份不匹配，请稍后重试或拖入本地 .osu 文件计算。' };
  }

  let cardRate = (rate === 0.75 || rate === 1 || rate === 1.5) ? rate : 1;
  let requestedRateAvailable = true;
  if (cardRate === 0.75 && !hasOwn(record, 'ht')) {
    cardRate = 1;
    requestedRateAvailable = false;
  }
  const elapsedMs = performance.now() - t0;
  const result = buildCatalogOnlyResult({ record, manifest, meta: resolvedMeta, rate: cardRate, elapsedMs });
  if (!result) {
    evictBad();
    return { status: 'error', message: '静态目录记录校验未通过，请稍后重试或拖入本地 .osu 文件计算。' };
  }

  return {
    status: result.ok ? 'ok' : 'rejected',
    result,
    record,
    manifest,
    meta: resolvedMeta,
    sourceCutoff,
    requestedRateAvailable,
  };
}
