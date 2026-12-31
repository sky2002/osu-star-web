import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync, gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createV5Catalog } from '../docs/js/v5/catalog.js'
import { estimateDan } from '../docs/js/v5/dan-scale.js'
import { createWorkerHandler } from '../docs/js/v5/worker.js'

const md5 = 'ab'.repeat(16)
const chart = {
  md5, title: 'Blue Sky', title_u: '蓝天', version: '4K Heart', artist: 'Signal', bid: 43, bsid: 11,
  n_obj: 321, n_ln: 45,
  nm: { star_pub: 4, star_hm: 4.1, z_dan_pub: 7, v: [-2, 1, 0, 0], s: 0.8, g: 0.2 },
  rates: { '0.25': { star_pub: 0 }, '1.01': { star_pub: 4.05 }, '4.00': { star_pub: 11 } },
}
const source = { model_version: 'v5-catalog-r1', rev: 'demo', maps: { [md5]: chart } }
const pack = data => gzipSync(JSON.stringify(data))
const key = '13'.repeat(32)
const spec = data => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })

// Independent writer for the two W4 little-endian streams, including the
// optional R15 half-tick anchor. A millistar must never be used for a fit.
function stream(light, flags = 0, version = key, id = md5) {
  const grid = [.625, 1, 4]
  const out = Buffer.alloc(44 + 8 * grid.length + 22 + (light ? 44 + grid.length * 2 : grid.length * 44))
  out.write(light ? 'V5L1' : 'V5D1')
  out.writeUInt32LE(1, 4)
  out.writeUInt32LE(grid.length, 8)
  out.write(version, 12, 'hex')
  let p = 44
  for (const rate of grid) p = out.writeDoubleLE(rate, p)
  p = out.writeUInt32LE(43, p)
  p += out.write(id, p, 'hex')
  p = out.writeUInt8(1, p)
  p = out.writeUInt8(flags, p)
  for (const star of light ? [4] : [2, 4, 11.125]) {
    for (const value of [star, 4.1, 4.07, 6, 7, -2, 1, 0, 0, .8, .2]) p = out.writeFloatLE(value, p)
  }
  if (light) for (const star of [2000, 4000, 11125]) p = out.writeUInt16LE(star, p)
  assert.equal(p, out.length)
  return gzipSync(out)
}

test('V5 目录按精确倍速返回实测点，仅有公共星时不补个人系数和段位', async () => {
  const catalog = createV5Catalog({ manifest: source })
  const rating = await catalog.lookup(md5.toUpperCase())
  assert.equal(rating.title, '蓝天')
  assert.equal(rating.n_obj, 321)
  assert.equal(rating.n_ln, 45)
  assert.equal(rating.star_pub, 4)
  assert.equal(rating.z_dan_pub, 7)
  assert.deepEqual(rating.v, chart.nm.v)
  assert.deepEqual(await catalog.curve(md5), [
    { rate: .25, star_pub: 0 }, { rate: 1, star_pub: 4 },
    { rate: 1.01, star_pub: 4.05 }, { rate: 4, star_pub: 11 },
  ])
  const other = await catalog.lookup(md5, 1.01)
  assert.equal(other.z_dan_pub, undefined)
  assert.equal(other.v, undefined)
  assert.equal(await catalog.lookup(md5, 1.005), null)
  assert.equal(await catalog.lookup(md5, 2), null)
})

function fixture() {
  const index = pack({
    cols: ['bid', 'bsid', 'md5', 'title', 'version', 'creator', 'title_u', 'n_obj', 'n_ln'],
    rows: [[43, 11, md5, chart.title, chart.version, 'Tester', chart.title_u, 321, 45]],
  })
  const summary = stream(true), shard = stream(false)
  const manifest = {
    count: 1, version_key: key, config: { schema: 'v5-catalog-r1/1', model: 's17_g1_4ax', grid: [.625, 1, 4] },
    search_index: { path: 'search-index.json.gz', ...spec(index) },
    files: { 'lookup.bin.gz': spec(summary), 'by-md5/a.bin.gz': spec(shard) },
  }
  const files = {
    'manifest.json': JSON.stringify(manifest),
    'lookup.bin.gz': summary,
    'by-md5/a.bin.gz': shard,
    'search-index.json.gz': index,
  }
  return { files, manifest }
}

test('W4 目录按 MD5 前缀分片，校验 gzip 检索表，查询文本只在本地使用', async () => {
  const { files, manifest } = fixture()
  const seen = []
  const fetchImpl = async url => {
    const path = new URL(url).pathname.slice(1)
    seen.push(url)
    return files[path] ? new Response(files[path]) : new Response(null, { status: 404 })
  }
  const catalog = createV5Catalog({ baseUrl: 'https://catalog.test/', fetchImpl })
  assert.equal(seen.length, 0)
  assert.equal((await catalog.lookup(md5)).star_pub, 4)
  assert.deepEqual(await catalog.curve(md5), [
    { rate: .625, star_pub: 2 }, { rate: 1, star_pub: 4 }, { rate: 4, star_pub: 11.125 },
  ])
  assert.equal(await catalog.lookup(md5, .63), null)
  assert.equal(seen.length, 2)
  const rows = await catalog.lookupMany([{ md5, rate: 4 }, { md5: 'test' }, { md5 }, { md5: 'ab' + '0'.repeat(30) }])
  assert.deepEqual(rows.map(row => row?.star_pub), [11.125, undefined, 4, undefined])
  assert.equal(rows[0].z_dan_pub, 7)
  assert.deepEqual(rows[0].v, chart.nm.v)
  assert.equal(rows[0].n_obj, 321)
  assert.equal(rows[0].title, '蓝天')
  for (const query of ['blue 4K', '蓝天', 'TESTER', '43', 'https://osu.ppy.sh/beatmapsets/11#mania/43', md5]) {
    assert.equal((await catalog.search(query))[0].md5, md5)
  }
  assert.deepEqual(await catalog.search('privateQuery'), [])
  assert.deepEqual(await catalog.search('blue', { offset: 1 }), [])
  assert.equal(seen.length, 4)
  assert.ok(seen.every(url => !url.includes('privateQuery') && !url.includes(md5)))
  manifest.search_index.sha256 = 'f'.repeat(64)
  assert.deepEqual(await createV5Catalog({ manifest, baseUrl: 'https://catalog.test/', fetchImpl, retries: 0 }).search('blue'), [])
  for (const bad of [stream(true, 128), stream(true, 0, 'ab'.repeat(32)), stream(false)]) {
    const broken = createV5Catalog({
      retries: 0,
      manifest: { ...manifest, files: { 'lookup.bin.gz': spec(bad) } },
      fetchImpl: async () => new Response(bad),
    })
    assert.equal(await broken.lookup(md5), null)
    assert.deepEqual(await broken.curve(md5), [])
  }
})

// Simulate an exhausted retry budget in one attempt. Automatic recovery
// using the default budget is covered by v5-catalog-recovery.mjs.
test('P1-A 清单、总表或元数据重试耗尽，合并并发请求且下次搜索只重试失败项', async () => {
  const { files } = fixture()
  const paths = ['manifest.json', 'lookup.bin.gz', 'search-index.json.gz']
  for (const fail of paths) {
    const seen = []
    const catalog = createV5Catalog({ baseUrl: 'https://catalog.test/', retries: 0, fetchImpl: async url => {
      const path = new URL(url).pathname.slice(1)
      const broken = path === fail && !seen.includes(path)
      seen.push(path)
      if (!broken) return new Response(files[path])
      if (path === 'manifest.json') throw new Error('offline')
      if (path === 'lookup.bin.gz') return new Response(Buffer.alloc(files[path].length))
      return new Response(null, { status: 503 })
    } })
    await Promise.all([
      assert.rejects(catalog.search('blue', { throwOnFailure: true }), { code: 'V5_CATALOG', message: /目录.*下载/ }),
      catalog.search('blue').then(rows => assert.deepEqual(rows, [])),
    ])
    const before = paths.slice(0, paths.indexOf(fail) + 1)
    assert.deepEqual(seen, before)
    assert.equal((await catalog.search('blue', { throwOnFailure: true }))[0].n_obj, 321)
    assert.deepEqual(await catalog.search('nothing here', { throwOnFailure: true }), [])
    assert.equal((await catalog.curve(md5)).length, 3)
    assert.deepEqual(seen, [...before, ...paths.slice(before.length - 1)])
  }
})

test('P1-A 首请求超时即使网络未响应 abort 也能重新加载，迟到的旧清单不会覆盖成功缓存', async () => {
  let calls = 0, stale, first
  const catalog = createV5Catalog({ timeoutMs: 25, retries: 0, fetchImpl: async (url, { signal }) => {
    if (++calls > 1) return Response.json(source)
    first = signal
    return new Promise(resolve => { stale = resolve })
  } })
  assert.deepEqual(await catalog.search('blue'), [])
  assert.equal(first.aborted, true)
  assert.equal((await catalog.lookup(md5)).star_pub, 4)
  stale(Response.json({ ...source, maps: {} }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await catalog.search('blue'))[0].n_obj, 321)
  assert.equal(calls, 2)
})

test('P1-A 同一个 Worker 在目录初始化失败和首次断网后均可重搜，区分失败与零结果', async () => {
  let starts = 0, requests = 0, result
  const handle = createWorkerHandler({
    postMessage: message => { result = message },
    catalogFactory: async () => {
      if (++starts === 1) throw new Error('load failed')
      return createV5Catalog({ retries: 0, fetchImpl: async () => {
        if (++requests === 1) throw new Error('offline')
        return Response.json(source)
      } })
    },
  })
  const search = (id, query = 'blue') => handle({
    op: 'search', id, query, scope: 'catalogSearch', catalog: true, throwOnFailure: true,
  })
  await search(1)
  assert.equal(result.type, 'error')
  await search(2)
  assert.equal(result.type, 'error')
  assert.match(result.message, /目录.*下载/)
  assert.equal(result.code, 'V5_CATALOG')
  await search(3)
  assert.equal(result.value[0].chartId, md5)
  await search(4, 'unmatched')
  assert.deepEqual(result.value, [])
  assert.equal(requests, 2)
  assert.equal(starts, 2)
})

test('P1-A 变速明细首败可单独重试，历史查询也能在元数据恢复后补上物件数', async () => {
  const { files } = fixture()
  const seen = []
  const catalog = createV5Catalog({ baseUrl: 'https://catalog.test/', retries: 0, fetchImpl: async url => {
    const path = new URL(url).pathname.slice(1)
    const broken = !seen.includes(path) && ['by-md5/a.bin.gz', 'search-index.json.gz'].includes(path)
    seen.push(path)
    if (broken) throw new Error('first request failed')
    return new Response(files[path])
  } })
  assert.equal(await catalog.lookup(md5, 4), null)
  assert.equal((await catalog.lookup(md5, 4)).star_pub, 11.125)
  const rows = [{ md5, rate: 4 }]
  assert.equal((await catalog.lookupMany(rows))[0].n_obj, undefined)
  assert.equal((await catalog.lookupMany(rows))[0].n_obj, 321)
  assert.deepEqual(seen, ['manifest.json', 'lookup.bin.gz', 'by-md5/a.bin.gz', 'by-md5/a.bin.gz',
    'search-index.json.gz', 'search-index.json.gz'])
})

test('P1-C 单条或多条变速历史总是按 0–f 预热，重试集合不取决于玩家 MD5，单谱仍按需查询', async () => {
  const { files, manifest } = fixture()
  const prefixes = [...'0123456789abcdef']
  for (const prefix of prefixes) {
    const path = 'by-md5/' + prefix + '.bin.gz'
    files[path] ??= stream(false, 0, key, prefix + '0'.repeat(31))
    manifest.files[path] = spec(files[path])
  }
  const seen = []
  const failures = new Set(['3', 'a'])
  const create = () => createV5Catalog({ baseUrl: 'https://catalog.test/', manifest, retries: 0, fetchImpl: async url => {
    const path = new URL(url).pathname.slice(1)
    assert.ok(!url.includes(md5))
    if (path.startsWith('by-md5/')) {
      const prefix = path[7]
      seen.push(prefix)
      if (failures.delete(prefix)) return new Response(null, { status: 503 })
    }
    return new Response(files[path])
  } })
  const history = create()
  const dt = { md5, rate: 4 }, unknown = { md5: 'f'.repeat(32), rate: 4 }
  assert.equal((await history.lookupMany([{ md5 }]))[0].star_pub, 4)
  assert.deepEqual(seen, [])
  const [one, many] = await Promise.all([
    history.lookupMany([dt]), history.lookupMany([unknown, dt, { md5 }]),
  ])
  assert.deepEqual(one, [null])
  assert.deepEqual(many.slice(0, 2), [null, null])
  assert.equal(many[2].star_pub, 4)
  assert.deepEqual(seen.splice(0), prefixes)
  assert.deepEqual(await history.lookupMany([unknown]), [null])
  assert.deepEqual(seen.splice(0), ['3', 'a'])
  const [matched] = await history.lookupMany([dt])
  assert.equal(matched.star_pub, 11.125)
  assert.equal(matched.n_obj, 321)
  assert.deepEqual(matched.v, chart.nm.v)
  assert.deepEqual(seen, [])
  assert.deepEqual(await create().lookupMany([unknown]), [null])
  assert.deepEqual(seen.splice(0), prefixes)
  assert.equal((await create().lookup(md5, 4)).star_pub, 11.125)
  assert.deepEqual(seen, ['a'])
})

test('缺目录、模型不匹配和旧版星数均回退；取消时不再分发查询', async () => {
  for (const options of [
    { fetchImpl: async () => { throw new Error('offline') } },
    { manifest: { ...source, model_version: 'v4-2026-11-23' } },
    { manifest: { ...source, enabled: false } },
  ]) {
    const catalog = createV5Catalog({ ...options, retries: 0 })
    assert.deepEqual(await catalog.search('Blue'), [])
    assert.equal(await catalog.lookup(md5), null)
    assert.deepEqual(await catalog.curve(md5), [])
  }
  const stale = { ...source, maps: { [md5]: { nm: { total: 4, star: 4 } } } }
  assert.equal(await createV5Catalog({ manifest: stale }).lookup(md5), null)
  const catalog = createV5Catalog({ manifest: source })
  await assert.rejects(catalog.lookupMany([{ md5 }], { isCancelled: () => true }), { name: 'AbortError' })
})

const model = new URL('../docs/js/v5/model/', import.meta.url)
const packaged = JSON.parse(readFileSync(new URL('catalog/manifest.json', model)))
const localFetch = async url => new Response(readFileSync(new URL(url)))

test('W8 检索列和物件计数逐行对应原始清单，旧星数不进入搜索元数据', () => {
  const unpack = path => gunzipSync(readFileSync(new URL(path, model))).toString('utf8')
  const index = JSON.parse(unpack('catalog-metadata.json.gz'))
  const names = JSON.parse(unpack('../../../catalog/v4/search-index.json.gz'))
  const inventory = unpack('../../../catalog/v4/all.jsonl.gz').trim().split('\n')
  assert.deepEqual(index.cols, ['bid','bsid','md5','artist','title','version','creator','artist_u','title_u','n_obj','n_ln'])
  for (const rows of [index.rows, names.rows, inventory]) assert.equal(rows.length, 22668)
  for (const [i, line] of inventory.entries()) {
    const source = JSON.parse(line), name = names.rows[i]
    assert.deepEqual(name.slice(0, 3), [source.beatmap_id, source.beatmapset_id, source.md5])
    assert.deepEqual(index.rows[i], [...name.slice(0, 7), name[11] ?? null, name[12] ?? null, source.n_obj, source.n_ln])
  }
})

test('W8 的 22,668 张原速读数、段位和七点曲线仅依赖总表，全部变速明细只读取 16 个共享分片', async () => {
  const weights = readFileSync(new URL('weights_s17_g1_4ax_pub_fp32.bin', model))
  assert.equal(spec(weights).sha256, packaged.config.weights_sha256)
  const source = readFileSync(new URL('../docs/catalog/v4/all.jsonl.gz', import.meta.url))
  assert.equal(spec(source).sha256, packaged.config.v4_sha256)
  assert.equal(packaged.scope, 'full')
  assert.equal(packaged.count, 22668)
  assert.equal(packaged.success, 22668)
  const grid = [.5, .75, 1, 1.25, 1.5, 1.75, 2]
  assert.deepEqual(packaged.config.grid, grid)
  const refs = JSON.parse(readFileSync(new URL('dan-references-v5.json', model)))
  const seen = []
  const catalog = createV5Catalog({ fetchImpl: async url => {
    seen.push(new URL(url).pathname.slice(model.pathname.length))
    return localFetch(url)
  } })
  const rows = await catalog.search('', { limit: Infinity })
  assert.equal(rows.length, 22668)
  assert.equal(new Set(rows.map(row => row.beatmapId)).size, rows.length)
  assert.equal(new Set(rows.map(row => row.md5)).size, rows.length)
  const curves = []
  for (const { md5 } of rows) {
    const curve = await catalog.curve(md5)
    assert.deepEqual(curve.map(point => point.rate), grid)
    curves.push(curve)
  }
  const summaryFiles = ['catalog/manifest.json', 'catalog/lookup.bin.gz', 'catalog-metadata.json.gz']
  // Check 1x first. No per-map request or detail shard for the complete
  // search, seven-point curves, full precision 1x and dan estimate.
  for (const rate of [1, ...grid.filter(rate => rate !== 1)]) {
    const results = await catalog.lookupMany(rows.map(({ md5 }) => ({ md5, rate })))
    assert.equal(results.length, rows.length)
    const index = grid.indexOf(rate)
    for (const [i, reading] of results.entries()) {
      const row = rows[i]
      assert.equal(reading?.md5, row.md5)
      assert.equal(reading.rate, rate)
      assert.ok(reading.title && reading.title === row.title)
      assert.equal(reading.n_obj, row.n_obj)
      assert.equal(reading.n_ln, row.n_ln)
      assert.ok(Math.abs(reading.star_pub - curves[i][index].star_pub) < .000501)
      assert.ok([reading.star_hm, reading.star_nat, reading.z_dan, reading.z_dan_pub,
        ...reading.v, reading.s, reading.g].every(Number.isFinite))
      if (rate === 1) {
        assert.equal(row.star_pub, reading.star_pub)
        assert.ok(estimateDan(reading, refs)?.label)
      }
    }
    if (rate === 1) assert.deepEqual(seen, summaryFiles)
  }
  const shards = Array.from('0123456789abcdef', prefix => `catalog/by-md5/${prefix}.bin.gz`)
  assert.deepEqual(seen.sort(), [...summaryFiles, ...shards].sort())
  // Independently recorded from the W4 s17 checkpoint for beatmap 429550.
  const nm = await catalog.lookup('1e4fa63fb68ed3d25f7c893f33706803')
  assert.equal(nm.star_pub, Math.fround(4.0718463830092855))
  assert.equal(nm.z_dan_pub, Math.fround(4.009847929438593))
})

test('W8 仅同源完整目录可以按需读取元数据，同名多难度同时可检索', async () => {
  const seen = []
  const fetchImpl = async url => { seen.push(url); return localFetch(url) }
  const catalog = createV5Catalog({ manifest: packaged, fetchImpl })
  assert.equal((await catalog.curve('1e4fa63fb68ed3d25f7c893f33706803')).length, 7)
  assert.equal(seen.length, 1)
  const rows = await catalog.search('M.A.M.A.')
  assert.deepEqual(rows.map(row => row.beatmapId), [429548, 429549, 429550, 429551, 429552])
  assert.equal((await catalog.search('M.A.M.A. MX'))[0].beatmapId, 429550)
  assert.equal(seen.filter(path => path.includes('catalog-metadata')).length, 1)
  for (const override of [
    { config: { ...packaged.config, v4_sha256: '0'.repeat(64) } },
    { complete: false }, { scope: 'smoke' },
  ]) {
    const catalog = createV5Catalog({ manifest: { ...packaged, ...override }, fetchImpl })
    assert.deepEqual(await catalog.search('M.A.M.A.'), [])
  }
  assert.equal(seen.filter(path => path.includes('catalog-metadata')).length, 1)
})
