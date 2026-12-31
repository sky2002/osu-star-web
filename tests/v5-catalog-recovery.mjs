import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createV5Catalog } from '../docs/js/v5/catalog.js'
import { fetchCatalogBytes, withCatalogRetry } from '../docs/js/v5/catalog-retry.js'

// Public chart in the packaged W8 inventory. All requests stay in memory or
// use the repository's static files, including the intentionally broken ones.
const md5 = '1e4fa63fb68ed3d25f7c893f33706803'
const unknown = '0'.repeat(32)
const strict = { throwOnFailure: true }
const manifest = 'catalog/manifest.json', lookup = 'catalog/lookup.bin.gz'
const metadata = 'catalog-metadata.json.gz'
const model = new URL('../docs/js/v5/model/', import.meta.url)
const prefixes = [...'0123456789abcdef']
const shard = prefix => 'catalog/by-md5/' + prefix + '.bin.gz'
const unavailable = () => new Response(null, { status: 503 })
const failure = { code: 'V5_CATALOG', message: /目录.*下载/ }

const asset = new URL(manifest, model)
const bytes = readFileSync(asset)
const pin = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }

test('站点内置清单绑定发布字节数和摘要，自定义目录独立校验', async t => {
  // Give the real modules their deployed URL while loading source from disk.
  // A file: import deliberately skips the bundled manifest pin for fixtures.
  const site = 'https://example.test/osu-star-web/js/v5/'
  const hook = registerHooks({
    load(url, context, next) {
      if (!url.startsWith(site)) return next(url, context)
      return next(new URL('../docs/js/v5/' + url.slice(site.length), import.meta.url).href, context)
    },
  })
  t.after(() => hook.deregister())
  const { readCatalogManifest } = await import(site + 'catalog-retry.js')
  const url = new URL('model/catalog/manifest.json', site)
  const read = data => readCatalogManifest(url, { fetchImpl: async () => new Response(data) })
  assert.deepEqual(await read(bytes), JSON.parse(bytes))
  await assert.rejects(read(bytes.subarray(1)), /文件大小/)
  await assert.rejects(read(bytes.toString().replace('version_key', 'Version_key')), /SHA-256/)
  const custom = new URL('custom/manifest.json', site)
  const info = await readCatalogManifest(custom, { fetchImpl: async (path, init) => {
    assert.equal(path, custom.href)
    assert.equal(init.cache, 'no-cache')
    return Response.json({ model_version: 'v5', maps: {} })
  } })
  assert.deepEqual(info, { model_version: 'v5', maps: {} })
})

function browserApi(t, object, key, value) {
  const original = Object.getOwnPropertyDescriptor(object, key)
  Object.defineProperty(object, key, { configurable: true, writable: true, value })
  t.after(() => {
    if (original) Object.defineProperty(object, key, original)
    else delete object[key]
  })
}

// Aborting a queued request can stop it from starting. After acquisition the
// lock only passes to the next reader when the callback settles.
function installStorage(t) {
  const cache = new Map(), queues = new Map()
  const storage = { open: async () => ({
    match: async key => cache.get(key)?.clone(),
    put: async (key, value) => cache.set(key, value),
  }) }
  const locks = {
    held: 0,
    request(name, { signal }, run) {
      const next = (queues.get(name) ?? Promise.resolve()).then(async () => {
        signal?.throwIfAborted()
        locks.held++
        try { return await run() }
        finally { locks.held-- }
      })
      queues.set(name, next.catch(() => {}))
      return next
    },
  }
  browserApi(t, navigator, 'locks', locks)
  browserApi(t, globalThis, 'caches', storage)
  return { locks, storage }
}

test('关闭浏览器存储、缺少 Web Locks 或禁止加锁时都能下载', async t => {
  installStorage(t)
  let calls = 0
  const read = () => fetchCatalogBytes(asset, {
    ...pin, version: calls, fetch: async () => { calls++; return new Response(bytes) },
  })
  navigator.locks = undefined
  assert.deepEqual(Buffer.from(await read()), bytes)
  navigator.locks = { request: async () => { throw new DOMException('denied', 'SecurityError') } }
  assert.deepEqual(Buffer.from(await read()), bytes)
  Object.defineProperty(globalThis, 'caches', { configurable: true, get() { throw Error('storage disabled') } })
  assert.deepEqual(Buffer.from(await read()), bytes)
  assert.equal(calls, 3)
})

test('两个读者共享校验过的缓存，持锁下载失败不会额外发起请求', async t => {
  const { locks } = installStorage(t)
  let calls = 0
  const read = () => fetchCatalogBytes(asset, {
    ...pin, fetch: async () => { calls++; return new Response(bytes) },
  })
  const both = await Promise.all([read(), read()])
  for (const result of both) assert.deepEqual(Buffer.from(result), bytes)
  assert.equal(calls, 1)
  await assert.rejects(fetchCatalogBytes(asset, {
    ...pin, version: 'other', fetch: async () => { calls++; return unavailable() },
  }), /503/)
  assert.equal(calls, 2)
  assert.equal(locks.held, 0)
})

test('已持锁的缓存读取卡死会释放锁，超时后绕开存储重试并继续校验', async t => {
  const { locks, storage } = installStorage(t)
  const stalled = Promise.withResolvers(), opens = []
  let downloads = 0
  storage.open = () => { opens.push(locks.held); return stalled.promise }
  const read = data => withCatalogRetry(signal => fetchCatalogBytes(asset, {
    ...pin, signal, fetch: async () => { downloads++; return new Response(data) },
  }), { timeoutMs: 150, retries: 1, retryDelayMs: 0 })
  assert.deepEqual(Buffer.from(await read(bytes)), bytes)
  assert.equal(locks.held, 0)
  assert.deepEqual(opens, [1])
  assert.equal(downloads, 1)
  const damaged = Buffer.from(bytes)
  damaged[0] ^= 1
  await assert.rejects(read(damaged), /SHA-256/)
  assert.equal(locks.held, 0)
  stalled.resolve(null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(downloads, 2)
})

test('每次尝试结束都解绑取消监听，退避期间取消不再重试', async () => {
  const controller = new AbortController(), signals = []
  const run = async signal => {
    signals.push(signal)
    if (signals.length === 1) throw Error('offline')
    return 'ok'
  }
  assert.equal(await withCatalogRetry(run, { signal: controller.signal, retryDelayMs: 0 }), 'ok')
  assert.equal(signals.length, 2)
  for (const signal of [controller.signal, ...signals]) assert.equal(getEventListeners(signal, 'abort').length, 0)
  const pending = withCatalogRetry(signal => {
    signals.push(signal)
    throw Error('offline')
  }, { signal: controller.signal, retryDelayMs: 1000 })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(signals.length, 3)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('同步取消后即使加载器卡住或直接抛错，也只报告取消', async () => {
  for (const throws of [false, true]) {
    const controller = new AbortController()
    await assert.rejects(withCatalogRetry(() => {
      controller.abort()
      if (throws) throw Error('offline')
      return new Promise(() => {})
    }, { signal: controller.signal }), { name: 'AbortError' })
  }
})

function fixture(intercept, options = {}) {
  const calls = []
  const catalog = createV5Catalog({ retryDelayMs: 0, ...options, fetchImpl: async (url, init) => {
    const path = new URL(url).pathname.slice(model.pathname.length)
    calls.push(path)
    const attempt = calls.filter(item => item === path).length
    return await intercept(path, attempt, init) ?? new Response(readFileSync(new URL(url)))
  } })
  return { catalog, calls }
}

test('开页预热和搜索共用重试，清单内容错误、总表损坏和元数据断网都能自动恢复', async () => {
  const { catalog, calls } = fixture((path, n) => {
    if (n > 1) return
    if (path === manifest) return Response.json({})
    if (path === lookup) {
      const damaged = readFileSync(new URL(lookup, model))
      damaged[0] ^= 1
      return new Response(damaged)
    }
    if (path === metadata) throw Error('offline')
  })
  const [, hits, [rating]] = await Promise.all([
    catalog.preload(), catalog.search(md5, strict), catalog.lookupMany([{ md5 }], strict),
  ])
  assert.equal(hits[0].md5, md5)
  assert.equal(rating.title, hits[0].title)
  assert.deepEqual(await catalog.search('definitely missing title', strict), [])
  assert.deepEqual(await catalog.lookupMany([{ md5: unknown }, { md5, rate: 1.01 }], strict), [null, null])
  await catalog.preload()
  assert.deepEqual(calls, [manifest, manifest, lookup, lookup, metadata, metadata])
})

test('超时能自动恢复，迟到的旧响应不覆盖新清单', async () => {
  let stale, first
  const { catalog, calls } = fixture((path, n, { signal }) => {
    if (n > 1) return Response.json({ model_version: 'v5', maps: { [md5]: { title: 'ok', star_pub: 4 } } })
    first = signal
    return new Promise(resolve => { stale = resolve })
  }, { timeoutMs: 25 })
  await catalog.preload()
  assert.ok(first.aborted)
  stale(Response.json({ model_version: 'v5', maps: {} }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await catalog.search('ok', strict))[0].md5, md5)
  assert.deepEqual(calls, [manifest, manifest])
})

test('取消历史查询立即停止等待，预热仍能用同一次下载完成', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers(), download = Promise.withResolvers()
  const { catalog, calls } = fixture((path, n, { signal }) => {
    started.resolve(signal)
    return download.promise
  })
  const preload = catalog.preload()
  const history = catalog.lookupMany([{ md5 }], { ...strict, signal: controller.signal })
  const shared = await started.promise
  controller.abort()
  const cancelled = assert.rejects(history, { name: 'AbortError' })
  const immediate = await Promise.race([cancelled.then(() => true), new Promise(resolve => setImmediate(resolve, false))])
  download.resolve(Response.json({ model_version: 'v5', maps: {} }))
  await Promise.all([cancelled, preload])
  assert.ok(immediate)
  assert.equal(shared.aborted, false)
  assert.deepEqual(calls, [manifest])
})

test('清单或总表持续失败时，严格查询报告故障，可选查询仍允许本地回退', async () => {
  for (const fail of [manifest, lookup]) {
    const { catalog, calls } = fixture(path => path === fail ? unavailable() : undefined)
    await Promise.all([
      assert.rejects(catalog.preload(), failure),
      assert.rejects(catalog.search('missing', strict), failure),
      assert.rejects(catalog.curve(md5, strict), failure),
      assert.rejects(catalog.lookup(md5, 1, strict), failure),
      assert.rejects(catalog.lookupMany([{ md5 }], strict), { ...failure, rows: [null] }),
      catalog.lookupMany([{ md5 }]).then(rows => assert.deepEqual(rows, [null])),
    ])
    assert.equal(calls.filter(path => path === fail).length, 3)
  }
})

test('元数据失败保留原速读数，恢复后只重新取元数据', async () => {
  let down = true
  const { catalog, calls } = fixture(path => path === metadata && down ? unavailable() : undefined)
  await Promise.all([
    assert.rejects(catalog.preload(), failure),
    assert.rejects(catalog.lookupMany([{ md5 }], strict), error => {
      assert.equal(error.code, failure.code)
      assert.equal(error.rows[0].md5, md5)
      assert.equal(error.rows[0].n_obj, undefined)
      return true
    }),
  ])
  down = false
  assert.ok((await catalog.lookupMany([{ md5 }], strict))[0].n_obj > 0)
  assert.deepEqual(calls, [manifest, lookup, metadata, metadata, metadata, metadata])
})

test('变速历史并行预热所有分片，失败重试与玩家无关，原速保留且未收录谱正常返回空', async () => {
  let down = true
  const { catalog, calls } = fixture(path => {
    if (down && [shard('1'), shard('e')].includes(path)) return unavailable()
  })
  const dt = { md5, rate: 1.5 }, miss = { md5: unknown, rate: 1.5 }
  const rows = [{ md5 }, dt, miss]
  const [, missing] = await Promise.all([
    assert.rejects(catalog.lookupMany(rows, strict), error => {
      assert.equal(error.code, failure.code)
      assert.equal(error.rows[0].md5, md5)
      assert.deepEqual(error.rows.slice(1), [null, null])
      return true
    }),
    catalog.lookupMany([miss], strict),
  ])
  assert.deepEqual(missing, [null])
  const retries = [shard('1'), shard('e')]
  const batch = calls.filter(path => path.startsWith('catalog/by-md5/'))
  assert.deepEqual(batch.slice(0, prefixes.length), prefixes.map(shard))
  assert.deepEqual(batch.slice(prefixes.length).sort(), [...retries, ...retries].sort())
  const before = calls.length
  down = false
  assert.deepEqual(await catalog.lookupMany([miss], strict), [null])
  assert.equal((await catalog.lookupMany([dt], strict))[0].rate, dt.rate)
  assert.deepEqual(calls.slice(before), retries)
})
