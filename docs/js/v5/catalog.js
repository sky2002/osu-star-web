// Worker-side V5 catalog. No request at import time, no query or score sent
// over the network. Local inference may treat missing files as cache misses.
import { withCatalogRetry, waitForCatalog, catalogError, fetchCatalogBytes, readCatalogManifest } from './catalog-retry.js?v=20270101b'

const base = new URL('./model/catalog/', import.meta.url)
// W8 ships binary ratings only. Bind the separate search metadata to the
// exact input inventory, and join each row by both MD5 and beatmap ID.
const fullSource = '315a769794a90af1107cc8ebf457eef116d37523b13eac36a09c8aa57444695c'
const fullIndex = {
  path: 'catalog-metadata.json.gz', count: 22668, bytes: 1299501, raw_bytes: 3383160,
  sha256: '061e2bab92dfa6f6411dd988ea09407393a9b581f6c3f1bab14c83ed84dd4adf',
}
const hash = x => typeof x === 'string' && /^[a-f0-9]{32}$/i.test(x) ? x.toLowerCase() : null
const validStar = x => Number.isFinite(x) && x >= 0
const fold = x => String(x ?? '').normalize('NFKC').toLowerCase()
const tick = rate => {
  const t = Math.round(rate * 100)
  return t >= 25 && t <= 400 && Math.abs(t - rate * 100) < 1e-6 ? t : null
}

// A sparse curve provides only the measured anchors. Never borrow a neighbouring
// rate's personal coefficients or fabricate a dan score by interpolating stars.
function readings(chart) {
  const points = new Map()
  function put(rate, block) {
    const t = tick(rate)
    const star_pub = typeof block === 'number' ? block : block?.star_pub
    if (!t || !validStar(star_pub)) return
    const out = { rate: t / 100, star_pub, mode: 'single', source: 'catalog' }
    for (const key of ['star_hm', 'star_nat', 'z_dan', 'z_dan_pub', 's', 'g']) {
      if (Number.isFinite(block[key])) out[key] = block[key]
    }
    const v = block.v ?? [block.v0, block.v1, block.v2, block.v3]
    if (Array.isArray(v) && v.length === 4 && v.every(Number.isFinite)) out.v = [...v]
    if (Array.isArray(block.segments)) out.segments = block.segments
    points.set(t, out)
  }
  if (Array.isArray(chart.curve)) for (const point of chart.curve) put(point?.rate, point)
  for (const [rate, block] of Object.entries(chart.rates ?? {})) put(rate, block)
  put(0.75, chart.ht)
  put(1, chart.nm ?? chart)
  put(1.5, chart.dt)
  return points
}

// v5-catalog-r1/pack.py. Use a byte offset index instead of materializing
// 11 floats and an array per chart per speed on low-memory devices.
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
function binaryIndex(bytes, info, prefix = '') {
  if (!bytes || bytes.length < 44) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const getHex = (offset, n) => {
    let result = ''
    for (let i = offset; i < offset + n; i++) result += hex[bytes[i]]
    return result
  }
  const tag = String.fromCharCode(...bytes.subarray(0, 4))
  const light = prefix === ''
  if (tag !== (light ? 'V5L1' : 'V5D1') || getHex(12, 32) !== info.version_key) return null
  const count = view.getUint32(4, true), n = view.getUint32(8, true)
  const start = 44 + n * 8, stride = 22 + (light ? 44 + n * 2 : n * 44)
  if (!n || n > 376 || start + count * stride !== bytes.length) return null
  if (light && count !== info.count) return null
  const grid = info.config.grid
  if (!Array.isArray(grid) || grid.length !== n || !grid.includes(1) || grid.some((rate, i) =>
    rate !== view.getFloat64(44 + i * 8, true) || rate < .25 || rate > 4 ||
    (i > 0 && rate <= grid[i - 1]))) return null
  const offsets = new Map()
  for (let at = start; at < bytes.length; at += stride) {
    // Bit 7 marks a V5 parse failure, whereas bit 3 concerns the old engine only.
    if (bytes[at + 21] & 128) continue
    const id = getHex(at + 4, 16)
    if (offsets.has(id) || !id.startsWith(prefix)) return null
    offsets.set(id, at + 22)
  }
  function read(md5, t) {
    const index = grid.indexOf(t / 100), offset = offsets.get(md5)
    if (!offset || index < 0 || (light && t !== 100)) return null
    const p = offset + (light ? 0 : index * 44)
    const y = Array.from({ length: 11 }, (_, i) => view.getFloat32(p + i * 4, true))
    if (y[0] < 0 || !y.every(Number.isFinite)) return null
    const [star_pub, star_hm, star_nat, z_dan, z_dan_pub] = y
    return { md5, rate: t / 100, star_pub, star_hm, star_nat, z_dan, z_dan_pub,
      v: y.slice(5, 9), s: y[9], g: y[10], mode: 'single', source: 'catalog' }
  }
  function curve(md5) {
    const offset = offsets.get(md5)
    if (!offset || !light) return []
    return grid.map((rate, i) => ({ rate, star_pub: view.getUint16(offset + 44 + i * 2, true) / 1000 }))
      .filter(point => point.star_pub < 65.535)
  }
  function identify(md5) {
    const offset = offsets.get(md5)
    if (!offset) return null
    return { beatmapId: view.getUint32(offset - 22, true), star_pub: view.getFloat32(offset, true),
      approved: bytes[offset - 2], flags: bytes[offset - 1] }
  }
  return { grid, read, curve, identify, has: id => offsets.has(id), keys: () => offsets.keys() }
}

function metadata(row) {
  const star = row.star_pub ?? row.nm?.star_pub
  return {
    md5: hash(row.md5),
    title: row.title_u || row.title || '',
    artist: row.artist_u || row.artist || '',
    creator: row.creator || '',
    version: row.version || '',
    beatmapId: row.bid ?? row.beatmap_id,
    beatmapSetId: row.bsid ?? row.beatmapset_id,
    notes: row.n_obj,
    n_obj: row.n_obj,
    n_ln: row.n_ln,
    star_pub: validStar(star) ? star : null,
  }
}

function searchRows(index, summary) {
  const rows = new Map()
  const source = index.rows ?? Object.entries(index.maps ?? {}).map(([md5, row]) => ({ ...row, md5 }))
  for (let row of source) {
    if (Array.isArray(row)) row = Object.fromEntries(index.cols.map((key, i) => [key, row[i]]))
    if (!hash(row?.md5) || row.status === 'excluded') continue
    const item = metadata(row)
    if (summary) {
      const record = summary.identify(item.md5)
      if (!record || record.beatmapId !== item.beatmapId || !validStar(record.star_pub)) continue
      item.star_pub = record.star_pub
    }
    const text = fold([item.artist, item.title, row.title, row.artist, item.version, item.creator].join(' '))
    rows.set(item.md5, { item, text })
  }
  return rows
}

function matcher(query) {
  const q = fold(query).trim().slice(0, 256)
  const bid = q.match(/(?:#mania|\/beatmaps|\/b)\/(\d+)/)?.[1]
  if (bid) return ({ item }) => String(item.beatmapId) === bid
  const set = q.match(/\/(?:beatmapsets|s)\/(\d+)/)?.[1]
  if (set) return ({ item }) => String(item.beatmapSetId) === set
  if (hash(q)) return ({ item }) => item.md5 === q
  const tokens = q.split(/\s+/)
  return ({ item, text }) => String(item.beatmapId) === q || String(item.beatmapSetId) === q ||
    tokens.every(token => text.includes(token))
}

/** v5-catalog-r1/1 + optional compressed metadata (search_index).
 * Small local catalogs can instead pass {model_version:'v5', maps:{[md5]:chart}}.
 * A 1x lookup needs only V5L1. Interactive selections may fetch a V5D1
 * shard. Bulk history always warms the same set in the same order.
 * preload() verifies the search inventory, never the variable-rate shards.
 * With throwOnFailure, lookupMany preserves partial readings in error.rows.
 */
export function createV5Catalog({
  baseUrl = base, manifest, fetchImpl = globalThis.fetch, timeoutMs, retries, retryDelayMs,
} = {}) {
  const root = new URL(baseUrl, base)
  const retryOptions = { timeoutMs, retries, retryDelayMs }
  // Coalesce concurrent requests, but retain only validated resources. A
  // transient miss must be gone before a caller can issue the next search.
  const resources = new Map()
  function cached(key, load, local = false) {
    if (!resources.has(key)) {
      // Share the entire retry cycle, including validation. A cancelled search
      // must not abort another search or a preload waiting on the same bytes.
      const request = withCatalogRetry(async signal => {
        const value = await load(signal)
        if (value == null) throw catalogError()
        return value
      }, local ? { ...retryOptions, retries: 0 } : retryOptions).catch(() => {
        resources.delete(key)
        return null
      })
      resources.set(key, request)
    }
    return resources.get(key)
  }

  async function read(signal, path, info, meta) {
    if (!/^[\w.-]+(?:\/[\w.-]+)*\.(?:json|bin)(?:\.gz)?$/.test(path) || path.includes('..')) return null
    const url = new URL(path, meta === fullIndex ? new URL('../', base) : root)
    if (!info) return readCatalogManifest(url, { fetchImpl, signal })
    if (!meta?.sha256) return null
    url.searchParams.set('r', info.version_key)
    let bytes = await fetchCatalogBytes(url, {
      version: info.version_key, fetch: fetchImpl,
      signal, sha256: meta.sha256, bytes: meta.bytes,
    })
    if (bytes[0] === 31 && bytes[1] === 139) {
      const { gunzipSync } = await import('../../vendor/fflate/fflate.mjs')
      bytes = gunzipSync(bytes)
    }
    if (meta.raw_bytes !== undefined && meta.raw_bytes !== bytes.length) return null
    if (path.endsWith('.bin.gz')) return bytes
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  }

  function load() {
    return cached('manifest', async signal => {
      const info = await (manifest ?? read(signal, 'manifest.json'))
      if (!info || info.enabled === false) return null
      if (info.maps) return /^v5(?:$|[-_])/i.test(info.model_version) ? info : null
      if (info.config?.schema !== 'v5-catalog-r1/1' || info.config.model !== 's17_g1_4ax' ||
          !/^[a-f0-9]{64}$/.test(info.version_key) || !info.files?.['lookup.bin.gz']) return null
      return info
    }, manifest != null)
  }

  function lookupTable(info) {
    if (info.maps) return null
    return cached('lookup', async signal =>
      binaryIndex(await read(signal, 'lookup.bin.gz', info, info.files['lookup.bin.gz']), info))
  }

  function searchTable(info, table) {
    const full = info.scope === 'full' && info.complete && info.count === fullIndex.count &&
      info.config?.v4_sha256 === fullSource
    const spec = info.search_index ?? (full && fullIndex)
    if (!spec && !info.maps && !info.rows) return null
    return cached('search', async signal => {
      const data = spec ? await read(signal, spec.path, info, spec) : info
      if (!data) return null
      const rows = searchRows(data, table)
      if ((spec && !rows.size) || (spec === fullIndex && rows.size !== info.success)) return null
      return rows
    }, !spec)
  }

  function shard(info, prefix) {
    const path = `by-md5/${prefix}.bin.gz`
    if (!info.files[path]) return null
    return cached(path, async signal => binaryIndex(await read(signal, path, info, info.files[path]), info, prefix))
  }

  function points(maps, md5) {
    const row = maps?.[md5]
    if (!row || row.status === 'excluded' || (row.md5 && hash(row.md5) !== md5)) return null
    return readings(row)
  }

  async function readMany(requests, { signal, isCancelled, withMetadata = true, throwOnFailure = false }, interactive) {
    const results = Array(requests.length).fill(null)
    if (!requests.length) return results
    function check() {
      if (isCancelled?.()) throw new DOMException('目录查询已取消', 'AbortError')
      signal?.throwIfAborted()
    }
    function failed() {
      if (throwOnFailure) throw catalogError(interactive ? undefined : results)
      return results
    }
    check()
    const info = await waitForCatalog(load(), signal)
    check()
    if (!info) return failed()
    const table = await waitForCatalog(lookupTable(info), signal)
    check()
    if (!info.maps && !table) return failed()
    const meta = table && withMetadata ? await waitForCatalog(searchTable(info, table), signal) : null
    check()
    let incomplete = !!table && withMetadata && !meta
    const details = new Map()
    // Decide before testing MD5 membership. Even a one-play history or an
    // unknown map must not reveal which prefix is interesting. Keep failures
    // in this snapshot so a requested prefix never gets a selective retry.
    if (table && requests.some(({ rate = 1 }) => {
      const t = tick(rate)
      return t !== 100 && table.grid.includes(t / 100)
    })) {
      const id = interactive && hash(requests[0].md5)
      const prefixes = interactive ? (id && table.has(id) ? id[0] : '') : '0123456789abcdef'
      // Start the fixed batch together so an outage costs one retry window.
      await waitForCatalog(Promise.all(Array.from(prefixes, async prefix => {
        details.set(prefix, await shard(info, prefix))
      })), signal)
    }
    check()
    requests.forEach(({ md5, rate = 1 }, i) => {
      const key = hash(md5), t = tick(rate)
      if (!key || !t || (table && !table.has(key))) return
      const data = t === 100 ? table : details.get(key[0])
      // Only a known chart at a supported rate needs this shard. Never
      // re-request a player's prefix here, even after a partial failure.
      const block = info.maps ? points(info.maps, key)?.get(t) : data?.read(key, t)
      if (table && table.grid.includes(t / 100) && !block) incomplete = true
      if (!block) return
      const result = results[i] = { ...block, md5: key }
      const source = info.maps?.[key] ?? meta?.get(key)?.item
      if (!source) return
      if (source.title_u || source.title) result.title = source.title_u || source.title
      if (source.version) result.version = source.version
      for (const field of ['n_obj', 'n_ln']) {
        if (Number.isSafeInteger(source[field]) && source[field] >= 0) result[field] = source[field]
      }
    })
    return incomplete ? failed() : results
  }

  function lookupMany(requests, options = {}) {
    return readMany(requests, options, false)
  }

  async function lookup(md5, rate = 1, options = {}) {
    return (await readMany([{ md5, rate }], { ...options, withMetadata: false }, true))[0]
  }

  async function curve(md5, { throwOnFailure = false, signal } = {}) {
    const key = hash(md5)
    if (!key) return []
    signal?.throwIfAborted()
    const info = await waitForCatalog(load(), signal)
    const table = info && await waitForCatalog(lookupTable(info), signal)
    if (throwOnFailure && !info?.maps && !table) throw catalogError()
    if (!info) return []
    if (!info.maps) return table?.curve(key) ?? []
    const data = points(info.maps, key)
    if (!data) return []
    return [...data.values()].sort((a, b) => a.rate - b.rate)
      .map(({ rate, star_pub }) => ({ rate, star_pub }))
  }

  async function metadataIndex({ throwOnFailure = false, signal } = {}) {
    signal?.throwIfAborted()
    const info = await waitForCatalog(load(), signal)
    const table = info && await waitForCatalog(lookupTable(info), signal)
    const records = (info?.maps || table) && await waitForCatalog(searchTable(info, table), signal)
    if (!records && throwOnFailure) throw catalogError()
    return records
  }

  async function preload() {
    await metadataIndex({ throwOnFailure: true })
  }

  // Full, player-independent inventory. Only measured float32 outputs enter
  // predictions. The light table's millistar curve cannot substitute for DT.
  async function ranked(rate) {
    const info = await load()
    const table = info?.complete && await lookupTable(info)
    if (!table) throw catalogError()
    if (info.config.v4_sha256 !== fullSource || !table.grid.includes(rate)) {
      throw Error('V5 完整目录暂不可用，请重试。')
    }
    const details = rate === 1 ? null : await Promise.all(
      Array.from('0123456789abcdef', prefix => shard(info, prefix)))
    if (details?.some(part => !part)) throw catalogError()
    const ratings = []
    for (const md5 of table.keys()) {
      const {beatmapId, approved, flags} = table.identify(md5)
      // 1 = Ranked. Skip SV, embedded storyboard, .osb, exclusions and failures.
      if (approved !== 1 || (flags & 0x8f)) continue
      const block = details ? details[parseInt(md5[0], 16)] : table
      if (details && block.identify(md5)?.beatmapId !== beatmapId) throw Error('变速目录与原速版本不一致。')
      const rating = block.read(md5, tick(rate))
      if (rating?.s > 0) ratings.push({bid: beatmapId, rating})
    }
    return {source: info.config.v4_sha256, versionKey: info.version_key, ratings}
  }

  async function search(query, { limit = 50, offset = 0, throwOnFailure = false, signal } = {}) {
    if (limit <= 0) return []
    const records = await metadataIndex({ throwOnFailure, signal })
    if (!records) return []
    const matches = matcher(query)
    const result = []
    for (const row of records.values()) {
      if (!matches(row) || offset-- > 0) continue
      result.push(row.item)
      if (result.length >= limit) break
    }
    return result
  }

  return { preload, lookup, curve, search, lookupMany, ranked, metadataIndex }
}
