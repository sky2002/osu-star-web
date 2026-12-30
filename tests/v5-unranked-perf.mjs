// node --expose-gc tests/v5-unranked-perf.mjs --bench
// Append --base=03efea6 to load the pre-change scanner from Git without
// switching the working tree. Peak = sampled heapUsed + arrayBuffers delta
// after fixtures/catalog warmup. The model is stubbed, the scan and fit are real.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setImmediate as turn} from 'node:timers/promises';
import test from 'node:test';
import {normalizeParams} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {loadDan5Describer} from '../docs/tizhi/js/v5-dan5-catalog.js';
import {wireImport} from '../docs/tizhi/js/v5-folders.js';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {readV5Realm} from '../docs/tizhi/js/realm-v5-adapter.mjs';
import {scoreRealm} from './realm-fixture.mjs';

const bench = process.argv.includes('--bench');
const base = process.argv.find(a => a.startsWith('--base='))?.slice(7);
if (bench && base) {
  assert.match(base, /^[0-9a-f]{7,40}$/);
  const {execFileSync} = await import('node:child_process');
  const {registerHooks} = await import('node:module');
  const sources = new Map(['', '-worker', '-scan'].map(suffix => {
    const path = 'docs/tizhi/js/v5-unranked' + suffix + '.js';
    return [new URL('../' + path, import.meta.url).href,
      execFileSync('git', ['show', base + ':' + path], {windowsHide:true})];
  }));
  registerHooks({load(url, options, next) {
    const source = sources.get(url.split('?')[0]);
    return source ? {format:'module', shortCircuit:true, source} : next(url, options);
  }});
}
const {runUnranked} = await import('../docs/tizhi/js/v5-unranked.js');
const {scanDirectory} = await import('../docs/tizhi/js/v5-unranked-scan.js');
const MiB = 1 << 20;
const params = normalizeParams(JSON.parse(await readFile(
  new URL('../docs/js/v5/model/frozen_v5_plugin_params.json', import.meta.url))));
const hash = (bytes, algo = 'md5') => createHash(algo).update(bytes).digest('hex');
const chart = i => Buffer.from(`osu file format v14
[General]
Mode:3
[Metadata]
Title:Perf ${i}
Version:4K
[Difficulty]
CircleSize:4
[TimingPoints]
0,500,4,2,0,100,1,0
[HitObjects]
${Array.from({length:32}, (_, j) => `${64 + j % 4 * 128},192,${1000 + j * 125},1,0,0:0:0:0:`).join('\n')}
`);
function file(path, bytes) {
  const f = new File([bytes], path.split('/').at(-1));
  Object.defineProperty(f, 'webkitRelativePath', {value:path});
  return f;
}
const hashed = bytes => file('files/xx/x/' + hash(bytes, 'sha256'), bytes);
const rating = {star_pub:5, star_nat:5, star_hm:5, z_dan:1, z_dan_pub:1, s:1, g:.1, v:[0,0,0,1]};
const play = (i, known) => ({
  id:'p' + i, md5:hash(chart(i)), rate:1, at:Date.UTC(2025,0,1) + i * 60000,
  source:'stable', total:32, acc:96, ...(known ? {beatmapFileHash:hash(chart(i), 'sha256')} : {}),
});

// Exercise the production scanner and both ends of the message protocol in
// one isolate. Clone the actual Files, including any explicitly copied paths.
async function transport(t, metrics, sample) {
  const scope = {};
  globalThis.self = scope;
  t.after(() => { delete globalThis.self; delete globalThis.Worker; });
  await import('../docs/tizhi/js/v5-unranked-worker.js?' + encodeURIComponent(t.name));
  globalThis.Worker = class {
    constructor() {
      scope.postMessage = message => {
        sample();
        const data = structuredClone(message);
        setImmediate(() => { if (!this.closed) this.onmessage({data}); });
      };
    }
    postMessage(message) {
      if (message.part) {
        metrics.sent += message.part.length;
        metrics.maxPart = Math.max(metrics.maxPart, message.part.length);
        for (const item of message.part) if (item.path) metrics.paths++;
      }
      const data = structuredClone(message);
      sample();
      setImmediate(() => { if (!this.closed) scope.onmessage({data}); });
    }
    terminate() { this.closed = true; delete globalThis.Worker; }
  };
  for (const op of ['arrayBuffer', 'slice']) {
    const original = File.prototype[op];
    const descriptor = Object.getOwnPropertyDescriptor(File.prototype, op);
    File.prototype[op] = function(...args) {
      if (++metrics.reads % 256 === 0) sample();
      return original.apply(this, args);
    };
    t.after(() => {
      if (descriptor) Object.defineProperty(File.prototype, op, descriptor);
      else delete File.prototype[op];
    });
  }
}

async function context(t, rows, metrics) {
  const store = await openProfileStore({name:t.name, modelVersion:params.version, indexedDB:null});
  t.after(() => store.close());
  if (rows.length) await store.saveSnapshot({player:'Bench', plays:rows});
  return {params, store, concurrency:2, createClient:() => ({
    async importFiles([input]) {
      metrics.firstRead ??= metrics.reads;
      const md5 = hash(new Uint8Array(await Blob.prototype.arrayBuffer.call(input)));
      return {charts:[{chartId:md5, md5, n_obj:32, n_ln:0}]};
    },
    async infer() { await turn(); return rating; },
    close() {},
  })};
}

function lazerFiles() {
  // Shared backing for synthetic large assets, as in a disk-backed picker.
  const media = ['ID3', 'OggS', '\x89PNG', 'RIFF', '\xff\xd8\xff'].map(header =>
    new Blob([Buffer.from(header, 'latin1'), Buffer.alloc(128)]));
  const video = new Blob([Buffer.alloc(17 * MiB)]);
  return Array.from({length:20000}, (_, i) => file('files/xx/x/' + hash(String(i), 'sha256'),
    i % 10 ? media[i % media.length] : video));
}
for (const kind of ['precise', 'mixed', 'stable', 'stable-spread', 'all']) {
  test('picker and pipeline / ' + kind, async t => {
    await loadDan5Describer();
    const metrics = {sent:0, paths:0, maxPart:0, reads:0};
    const stable = kind.startsWith('stable'), all = kind === 'all';
    const count = stable ? 50 : 200;
    const rows = all ? [] : Array.from({length:count}, (_, i) =>
      play(kind === 'stable-spread' ? i * 200 + 199 : i, kind === 'precise' || (kind === 'mixed' && i % 2 === 0)));
    const ctx = await context(t, rows, metrics);
    const files = stable
      ? Array.from({length:10000}, (_, i) => file('Songs/private/' + i + '.osu', chart(i)))
      : lazerFiles();
    if (!stable) files.splice(1000, 0, ...Array.from({length:count}, (_, i) => hashed(chart(i))));
    let base, peak = 0;
    function sample() {
      const {heapUsed, arrayBuffers} = process.memoryUsage();
      base ??= heapUsed + arrayBuffers;
      peak = Math.max(peak, heapUsed + arrayBuffers - base);
    }
    await transport(t, metrics, sample);
    global.gc?.();
    sample();
    const start = performance.now();
    const result = await runUnranked(files, {...ctx, mode:all ? 'all' : 'pending'});
    const ms = Math.round(performance.now() - start);
    sample();
    const peakMiB = +(peak / MiB).toFixed(1);
    t.diagnostic(JSON.stringify({kind, ms, peakMiB, ...metrics}));
    assert.equal(result.computed, count);
    assert.equal(result.missing, 0);
    if (bench) return;
    assert.equal(metrics.paths, 0);
    assert.ok(metrics.maxPart <= 512);
    if (kind === 'precise') assert.equal(metrics.sent, count);
    if (kind === 'mixed') assert.ok(metrics.sent < 2000);
    if (kind === 'stable') assert.ok(metrics.reads <= 50 + 31);
    if (kind === 'stable-spread') assert.equal(metrics.reads, 10000);
    if (all) {
      assert.equal(metrics.sent, 18200);
      assert.ok(metrics.firstRead < 2000);
    }
    // The full sweep also includes V8's uncollected short-lived Blob wrappers.
    // Check live work bounds independently below with the model stalled.
    assert.ok(peakMiB < (all || kind === 'stable-spread' ? 128 : 64));
  });
}

const regression = bench ? () => {} : test;
regression('150k precise picker skips all unrelated metadata and keeps a linked replay above 16 MiB', async () => {
  const {fileParts} = await import('../docs/tizhi/js/v5-unranked-scan.js');
  const map = hashed(chart(1)), replay = {name:'f'.repeat(64), size:17 * MiB};
  const targets = new Map([[hash(chart(1)), {beatmapFileHash:map.name.toUpperCase(),
    replayFileHashes:[replay.name]}]]);
  const source = {*[Symbol.iterator]() {
    yield map;
    for (let i = 0; i < 150000; i++) yield {
      name:i.toString(16).padStart(64, '0'),
      get size() { assert.fail('unrelated size'); },
      get webkitRelativePath() { assert.fail('unrelated path'); },
    };
    yield replay;
  }};
  const sent = [];
  for await (const part of fileParts(source, targets, () => {})) sent.push(...part);
  assert.deepEqual(sent, [replay, map]);
});

regression('mixed handle addresses come first, are not retried, and both hashes must match', async () => {
  const a = hashed(chart(1)), b = hashed(chart(2)), c = hashed(chart(3));
  const fake = file('files/' + hash(chart(4), 'sha256'), chart(5));
  const order = [], found = [];
  const handles = [b, a, c, fake].map(f => ({kind:'file', name:f.name,
    async getFile() { order.push(f.name); return f; }}));
  const root = {kind:'directory', name:'files',
    async getDirectoryHandle() { return this; },
    async getFileHandle(key) { return handles.find(h => h.name === key); },
    async *values() { order.push('walk'); yield* handles; }};
  const targets = new Map([[hash(chart(1)), {beatmapFileHash:a.name}], [hash(chart(2)), {}],
    [hash(chart(4)), {beatmapFileHash:fake.name}], [hash(chart(6)), {beatmapFileHash:c.name}]]);
  const result = await scanDirectory(root, {targets, onBatch:batch => found.push(...batch)});
  assert.deepEqual(order.slice(0, 3).sort(), [a.name, c.name, fake.name].sort());
  assert.deepEqual(order.slice(3), ['walk', b.name]);
  assert.deepEqual(found.map(c => c.md5), [hash(chart(1)), hash(chart(2))]);
  assert.deepEqual([result.missing, result.invalid], [2, 2]);
});

regression('parallel handle walk stops with a bounded prefix, after screening the whole matching pack', async () => {
  let listed = 0, opened = 0, dirs = 0, peak = 0, reads = 0, readPeak = 0;
  const found = [];
  const root = {kind:'directory', name:'Songs', async *values() {
    for (let i = 0; i < 1000; i++) {
      listed++;
      yield {kind:'directory', name:String(i), async *values() {
        peak = Math.max(peak, ++dirs);
        await turn();
        dirs--;
        yield {name:i + '.osu', kind:'file', async getFile() {
          opened++;
          readPeak = Math.max(readPeak, ++reads);
          await turn();
          reads--;
          return file(i + '.osu', chart(i));
        }};
        if (i === 0) yield {name:'fx.OSB', kind:'file', getFile:assert.fail};
      }};
    }
  }};
  const result = await scanDirectory(root, {targets:new Map([[hash(chart(0)), {}]]),
    onBatch:batch => found.push(...batch)});
  assert.deepEqual([result.sb, result.missing, found[0].is_sb], [1, 0, true]);
  assert.ok(listed < 60 && opened <= 24);
  assert.ok(peak > 1 && peak <= 12);
  assert.ok(readPeak > 8 && readPeak <= 24);
});

regression('binary prefix, BOMs, boundary-spanning headers, file size gates and one-shot stable reads', async () => {
  const text = '\ufeff \t\n' + chart(12).toString().replace('osu file', 'OsU FiLe')
    .replace('[Difficulty]', '//'+ 'x'.repeat(4050) + '\n[Difficulty]');
  const maps = [Buffer.from(text), Buffer.from(text, 'utf16le'), Buffer.from(text, 'utf16le').swap16()].map(hashed);
  const stable = file('Songs/a.osu', chart(13));
  const media = hashed(Buffer.alloc(1024)), bad = hashed(Buffer.from('osu file format v!'));
  const empty = {name:'1'.repeat(64), size:0}, huge = {name:'2'.repeat(64), size:17 * MiB};
  const files = [stable, media, bad, ...maps];
  const reads = [];
  for (const f of files) {
    const log = [];
    reads.push(log);
    f.slice = (a, b) => { log.push(b); return Blob.prototype.slice.call(f, a, b); };
    f.arrayBuffer = () => { log.push('full'); return Blob.prototype.arrayBuffer.call(f); };
  }
  const result = await scanDirectory([...files, empty, huge]);
  assert.equal(result.visited, files.length);
  assert.equal(result.found, 4);
  assert.deepEqual(reads, [['full'], [64], [64], ...maps.map(() => [64,'full'])]);
});

regression('a blocked model bounds read-ahead, then pause, resume and stop keep committed outputs', async t => {
  const metrics = {reads:0}, ctx = await context(t, [], metrics);
  const files = Array.from({length:180}, (_, i) => {
    const f = file('Songs/private/' + i + '.osu', chart(i));
    f.arrayBuffer = () => { metrics.reads++; return Blob.prototype.arrayBuffer.call(f); };
    return f;
  });
  const first = Promise.withResolvers(), release = Promise.withResolvers();
  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  const stop = new AbortController(), client = ctx.createClient();
  let waiting = false, calls = 0, closed = false;
  const job = runUnranked(files, {...ctx, mode:'all', concurrency:1, signal:stop.signal,
    createClient:() => ({...client, close() { closed = true; }, async infer() {
      if (!calls++) { first.resolve(); await release.promise; }
      return rating;
    }}),
    checkpoint() { if (waiting) { paused.resolve(); return resume.promise; } },
    onProgress(s) {
      if (s.phase !== 'compute') return;
      if (s.computed === 1) waiting = true;
      if (s.computed === 2) stop.abort();
      if (s.scanning) assert.equal(s.eta, null);
    },
  });
  await first.promise;
  await turn();
  assert.ok(metrics.reads <= 24, 'backpressure while first inference stalls');
  release.resolve();
  await paused.promise;
  await turn();
  assert.equal(calls, 1);
  assert.ok(await ctx.store.getRating(hash(chart(0)), 1));
  waiting = false;
  resume.resolve();
  const result = await job;
  assert.deepEqual([result.phase, result.computed, calls, closed], ['stopped', 2, 2, true]);
  assert.ok(metrics.reads < files.length);
  assert.ok(await ctx.store.getRating(hash(chart(1)), 1));
});

regression('a late duplicate with an external storyboard retracts a committed star and excludes the play', async t => {
  const p = play(0), ctx = await context(t, [p], {});
  const maps = Array.from({length:48}, (_, i) => file('Songs/A/' + i + '.osu', chart(i)));
  let written = false;
  const copy = file('Songs/B/copy.osu', chart(0));
  copy.arrayBuffer = async () => {
    written = !!(await ctx.store.getRating(p.md5, 1))?.star_pub;
    return Blob.prototype.arrayBuffer.call(copy);
  };
  const result = await runUnranked([...maps, copy, file('Songs/B/fx.osb', 'story')],
    {...ctx, mode:'all', concurrency:1});
  assert.ok(written);
  assert.equal(result.sb, 1);
  assert.equal((await ctx.store.getRating(p.md5, 1)).is_sb, true);
  const [row] = await ctx.store.listPlays();
  assert.equal(row.excluded, true);
  assert.equal(row.rating, null);
  assert.equal(await ctx.store.getProfile(), null);
});

regression('picker stop during pause releases a blocked batch without a resume notification', async t => {
  const metrics = {sent:0, reads:0, paths:0, maxPart:0};
  const ctx = await context(t, [], metrics), stop = new AbortController();
  const paused = Promise.withResolvers(), held = Promise.withResolvers();
  const files = Array.from({length:600}, (_, i) => file('Songs/a/' + i + '.osu', chart(i)));
  await transport(t, metrics, () => {});
  let waiting = false;
  const job = runUnranked(files, {...ctx, mode:'all', concurrency:1, signal:stop.signal,
    onProgress(s) { if (s.scanning && s.computed === 1) waiting = true; },
    checkpoint() { if (waiting) { paused.resolve(); return held.promise; } },
  });
  await paused.promise;
  stop.abort();
  const result = await job;
  assert.deepEqual([result.phase, result.computed], ['stopped', 1]);
  assert.ok(metrics.sent < files.length);
  assert.ok(await ctx.store.getRating(hash(chart(0)), 1));
});

regression('drop enumerates 12 directories and 24 Files at most, preserving paged order and paths', async t => {
  let drop, reading = 0, peak = 0, opening = 0, filePeak = 0;
  const done = Promise.withResolvers();
  const nodes = new Map();
  globalThis.document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, {classList:{toggle() {}}});
      return nodes.get(id);
    },
    addEventListener(type, fn) { if (type === 'drop') drop = fn; },
  };
  t.after(() => { delete globalThis.document; });
  wireImport({store:{subscribe() {}}, history:done.resolve});
  function folder(name, pages) {
    return {name, isDirectory:true, createReader() {
      let busy = false;
      return {readEntries(cb) {
        assert.ok(!busy);
        busy = true;
        peak = Math.max(peak, ++reading);
        setImmediate(() => { reading--; busy = false; cb(pages.shift() ?? []); });
      }};
    }};
  }
  function entry(i, name) {
    return {isFile:true, name, fullPath:'/Songs/' + i + '/' + name, file(cb) {
      filePeak = Math.max(filePeak, ++opening);
      setImmediate(() => { opening--; cb(new File(['x'], name)); });
    }};
  }
  const subdirs = Array.from({length:25}, (_, i) => folder(String(i),
    [[entry(i, 'a.osu'), entry(i, 'b.osu'), entry(i, 'x.mp3')], [entry(i, 'story.osb')]]));
  const root = folder('Songs', [subdirs, [folder('__MACOSX', [[entry(26, 'skip.osu')]])]]);
  drop({preventDefault() {}, stopImmediatePropagation() {},
    dataTransfer:{items:[{kind:'file', webkitGetAsEntry:() => root}]}});
  const files = await done.promise;
  assert.deepEqual([peak, filePeak], [12, 24]);
  assert.deepEqual(files.map(f => f.webkitRelativePath), subdirs.flatMap(({name}) =>
    ['a.osu','b.osu','story.osb'].map(f => 'Songs/' + name + '/' + f)));
});

regression('linked Realm checks match W19 order and failure counts with eight reads, large reads alone', async () => {
  const assets = Array.from({length:18}, (_, i) => hashed(i === 9
    ? Buffer.concat([chart(i), Buffer.alloc(MiB, 32)]) : chart(i)));
  const rows = assets.map(f => ({max:f.name}));
  rows.push(rows[0], rows[1]);
  // Reuse the fixture's last string column as Score.BeatmapHash. Shorten
  // its final string offset and the byte count of the column-name node.
  const bytes = Buffer.from(await scoreRealm(rows).arrayBuffer());
  const start = bytes.indexOf('RulesetID'), end = bytes.indexOf('MaximumStatisticsJson');
  const length = end + bytes.write('BeatmapHash\0', end) - start;
  bytes.writeUInt32LE(length, start - 16);
  bytes.writeUIntBE(length, start - 3, 3);
  const db = new File([bytes], 'client.realm');
  assets[1] = file(assets[1].name, 'substitution');
  assets[3] = file(assets[3].name, '');
  const unrelated = hashed(Buffer.alloc(10));
  unrelated.arrayBuffer = assert.fail;
  const input = [db, unrelated, ...assets];
  const expected = await readV5Realm(input, {readHistory});
  let active = 0, peak = 0, large = false;
  for (const f of assets) {
    f.arrayBuffer = async () => {
      assert.ok(!large);
      if (f.size > MiB) { assert.equal(active, 0); large = true; }
      peak = Math.max(peak, ++active);
      await turn();
      const buffer = await Blob.prototype.arrayBuffer.call(f);
      active--;
      large = false;
      return buffer;
    };
  }
  const result = await readHistory(input);
  assert.equal(peak, 8);
  assert.deepEqual(result.scores, expected.scores);
  assert.deepEqual(result.warnings, expected.warnings);
  assert.match(result.warnings.join(' '), /2 个关联文件未通过校验/);
  assert.deepEqual(result.chartFiles.map(f => f.name), expected.chartFiles.map(f => f.name));
});
