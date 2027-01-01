// Run npm run build:tosu first. V5_REFERENCE_ROOT or the sibling research
// checkout enables the extra Golden20, long-map and SDK Realm fixtures.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { unzipSync } from 'fflate';
import { scoreRealm } from './realm-fixture.mjs';
// Resolve parameters, model and lazy imports beside the actual packaged modules.
import { readMods } from '../dist/osu-star-tosu/mods.js';
import { scoreV1Acc, readResult } from '../dist/osu-star-tosu/score.js';
import { inspectBeatmap } from '../dist/osu-star-tosu/beatmap.js';
import { createV5Engine, createV5Runtime, S17_SHA256, validateResult } from '../dist/osu-star-tosu/v5-adapter.js';
import { createWorkerHandler } from '../dist/osu-star-tosu/worker.js';
import { CACHE_KEY, createReader, selection } from '../dist/osu-star-tosu/reader.js';
import { createCounter, loadDanScale } from '../dist/osu-star-tosu/counter.js';
import { localStore } from '../dist/osu-star-tosu/storage.js';
import { createRecorder } from '../dist/osu-star-tosu/recorder.js';
import { daysAway, offsetPlayer, recalibrate } from '../dist/osu-star-tosu/calibration.js';
import { LOOKUP_MANIFEST, loadLookup, openLookup } from '../dist/osu-star-tosu/lookup.js';

import { fitAccount, matchScores, parseScoresDb, parseLocalDb, parseRealmScores, loadRealmReader } from '../dist/osu-star-tosu/local-db.js';
import { createDbHandler } from '../dist/osu-star-tosu/db-worker.js';
import { createDbPanel } from '../dist/osu-star-tosu/db-panel.js';
import { scanBeatmaps } from '../dist/osu-star-tosu/unranked-scan.js';
import { packRating, ratingKey } from '../dist/osu-star-tosu/unranked-cache.js';
import { activeProfile, addScore, recordResult, configure, settings, parseProfile, directoryProfile, downloadText,
  useProfile, useDatabase, setCalibration, finishCalibration, resetCalibration } from '../dist/osu-star-tosu/profiles.js';
import { buildDanScale, cardView, danLabel, estimateDan, predictionLine, renderCard } from '../dist/osu-star-tosu/card.js';
import { DEFAULT_PARAMS as P, createPlugin, evaluateM1, explain, fitProfile, fromProfile, validateParams, solvePlayer,
  predict, predictAccuracy, toProfile, publicLevel } from '../dist/osu-star-tosu/predictor.js';

const url = name => new URL('../tosu/' + name, import.meta.url);
const web = new URL('../docs/js/v5/', import.meta.url);
const webModel = new URL('model/', web);
const releaseSource = url;
const source = name => readFileSync(releaseSource(name), 'utf8');
const digest = (input, alg = 'md5') => createHash(alg).update(input).digest('hex');
const GOLD = JSON.parse(source('fixtures/future-plugin-r1.json'));
const refs = JSON.parse(source('dan-references-v5.json'));
const danScale = buildDanScale(refs);
const release = new URL('../dist/osu-star-tosu/', import.meta.url);
const model = new URL('model/', release);
const data = process.env.V5_REFERENCE_ROOT
  ? pathToFileURL(resolve(process.env.V5_REFERENCE_ROOT, 'data') + '/')
  : new URL('../../osu-diff/data/', import.meta.url);
const hasGolden = !!process.env.V5_REFERENCE_ROOT || existsSync(new URL('v5-release-r1/manifest.json', data));
const METHODS = ['P1_prior', 'P2_prior_gh'];
const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-12, x + ' vs ' + y);
const now = 1777777777000;
const osu = '\uFEFFosu file format v14\r\n[General]\rMode: 3\n[Difficulty]\nCircleSize:4\nOverallDifficulty:8\n' +
  '[HitObjects]\n// ignore\n64,0,1000,1,0\n192,0,1100,1,0\n320,0,1200,1,0\n448,0,1300,128,0,1800:0:0:0:0:\n';
const bytes = () => new TextEncoder().encode(osu).buffer;
const md5 = digest(osu);
const other = 'a'.repeat(32);
const out = [5.678, 4.35, 4.5, 4.01, 4.416404926152097, 0.6, -0.4, 0.03, -1.25, 1.15, .2];
const result = validateResult(out);
const entry = { result, objectCount: 4 };
function frame(state = 5, { checksum = md5, owner = 'Alice', mods = {}, rs = {}, client = 'stable' } = {}) {
  return { state: { number: state }, client, profile: { name: owner },
    beatmap: { checksum, mode: { number: 3 } }, play: { mods },
    resultsScreen: { playerName: owner, mode: { number: 3 }, hits: { geki: 2, 300: 1, katu: 1 },
      createdAt: now / 1000, scoreId: 987, mods, ...rs } };
}
function memory() {
  const db = new Map();
  const storage = { getItem: key => db.get(key), setItem: (key, val) => db.set(key, val) };
  return { db, storage, store: localStore(storage) };
}

test('rate 0.25–4.00 is native and unrounded, including speed_change and old DT/NC/HT/DC', () => {
  for (let n = 25; n <= 400; n++) {
    const rate = n / 100;
    assert.equal(readMods({ rate }).rate, rate);
    assert.equal(readMods({ array: [{ acronym: 'DT', settings: { speed_change: rate } }] }).rate, rate);
  }
  for (const ac of ['DT', 'NC', 'HT', 'DC']) {
    assert.equal(readMods({ rate: 1, array: [ac] }).rate, ['DT', 'NC'].includes(ac) ? 1.5 : .75);
    assert.equal(readMods({ rate: 1.15, array: [ac] }).rate, 1.15);
    assert.equal(readMods({ rate: 1.5, array: [{ acronym: ac, settings: { speed_change: 1 } }] }).rate, 1);
  }
  assert.equal(readMods({ number: 64 + 512 }).rate, 1.5);
  assert.equal(readMods({ array: [{ settings: { speed_change: 1.15 } }] }).rate, 1.15);
  assert.equal(readMods({ name: 'HDNC' }).rate, 1.5);
  assert.equal(readMods({ rate: 1.12345 }).rate, 1.12345);
  for (const rate of [.249999, 4.01, -2, Infinity, NaN, 'abc', 0]) {
    assert.equal(readMods({ rate }).ok, false);
    assert.equal(readMods({ array: [{ acronym: 'HT', settings: { speed_change: rate } }] }).ok, false);
  }
});

test('chart changes, converts, non-4K and changing clocks are rejected, OD is a notice only', () => {
  for (const ac of ['RD', 'IN', 'HO', 'NR', 'DS', 'WU', 'WD', 'AS', '7K', '10K', 'unknown'])
    assert.equal(readMods([ac]).ok, false);
  assert.equal(readMods(['4K', 'DT', 'HT']).ok, false);
  assert.equal(readMods([{ acronym: 'DA', settings: { circle_size: 7 } }]).ok, false);
  for (const ac of ['HR', 'EZ', { acronym: 'DA', settings: { overall_difficulty: 0 } }]) {
    const m = readMods([ac]);
    assert.equal(m.notes[0], '按原谱 OD 算星，不计改判定 Mod');
    assert.equal(m.recordable, false);
    assert.equal(m.key, readMods().key);
  }
  for (const change of [{ mode: { number: 0 } }, { isConvert: true }, { stats: { cs: { original: 5 } } }]) {
    const data = frame();
    Object.assign(data.beatmap, change);
    assert.equal(selection(data).key, null);
  }
});

test('MD5 covers BOM and raw newlines, only original mania 4K gets an object count', () => {
  assert.equal(inspectBeatmap(bytes(), md5.toUpperCase()), 4);
  assert.throws(() => inspectBeatmap(bytes(), other), { code: 'md5' });
  for (const bad of [osu.replace('Mode: 3', 'Mode: 0'), osu.replace('Size:4', 'Size:7'),
    osu.replace('Difficulty:8', 'Difficulty:'), osu.split('[HitObjects]')[0]]) {
    assert.throws(() => inspectBeatmap(Buffer.from(bad), digest(bad)));
  }
});

test('C ABI grows memory, frees allocations even on error and falls back to scalar', async () => {
  const freed = [], calls = [];
  let fail = false;
  const mod = {
    _malloc: n => n === 88 ? 128 : 32, _free: ptr => freed.push(ptr),
    _ssm_create(ptr, len) { assert.deepEqual([...this.HEAPU8.slice(ptr, ptr + len)], [1, 2]); return 7; },
    _ssm_last_error: () => 66, UTF8ToString: ptr => 'error-' + ptr,
    _ssm_infer(handle, ptr, len, rate, addr) {
      assert.deepEqual([handle, ptr, len, rate], [7, 32, 3, 1.15]);
      if (fail) return -1;
      grow();
      this.HEAPF64.set(out, addr / 8);
      return 0;
    },
    _ssm_shrink: h => calls.push('shrink' + h), _ssm_destroy: h => calls.push('destroy' + h),
  };
  function grow() { mod.HEAPU8 = new Uint8Array(512); mod.HEAPF64 = new Float64Array(mod.HEAPU8.buffer); }
  grow();
  const engine = await createV5Engine({ simd: true, weights: Uint8Array.of(1, 2), loadModule(variant) {
    calls.push(variant);
    if (variant === 'simd') throw Error('unsupported');
    return mod;
  } });
  assert.throws(() => engine.infer(bytes(), 4.1), /倍速/);
  const input = Uint8Array.of(4, 5, 6);
  assert.deepEqual(engine.infer(input, 1.15), result);
  fail = true;
  assert.throws(() => engine.infer(input, 1.15), /error-66/);
  engine.shrink();
  engine.destroy();
  engine.destroy();
  assert.deepEqual(calls, ['simd', 'scalar', 'shrink7', 'destroy7']);
  assert.deepEqual(freed, [32, 128, 32, 128, 32]);
  await assert.rejects(createV5Engine({ weights: Uint8Array.of(1), abi: { ...mod, _ssm_create: () => 0 } }), /error-66/);
  assert.equal(freed.at(-1), 32);
});

test('one Worker validates checksum before loading s17, reuses the runtime and shrinks after errors', async () => {
  const sent = [];
  let count = 0, shrinks = 0;
  const handler = createWorkerHandler({ post: msg => sent.push(msg), createEngine() {
    count++;
    return createV5Runtime({ abi: { infer(data, rate, opts) {
      assert.ok(data instanceof Uint8Array);
      assert.deepEqual(opts, { model: 's17', detail: false });
      if (rate === 2) throw Error('bad map');
      return out;
    }, shrink() { shrinks++; } } });
  } });
  const call = (rate, checksum = md5) => handler({ id: sent.length, bytes: bytes(), rate, checksum });
  await call(1, other);
  await call(4.1);
  assert.equal(count, 0);
  assert.equal(sent[0].code, 'md5');
  for (const rate of [.25, 2, 4]) await call(rate);
  assert.equal(count, 1);
  assert.equal(shrinks, 3);
  assert.equal(sent[3].error, 'bad map');
  assert.deepEqual(sent[4], { id: 4, ...entry });
  assert.throws(() => validateResult({ ...result, v: [0] }));
  assert.throws(() => validateResult({ ...result, star_pub: NaN }));
});

function fakeClock() {
  const timers = new Map();
  let seq = 0;
  return {
    setTimeout(fn, delay) { timers.set(++seq, { fn, delay }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    get count() { return timers.size; },
    async fire() {
      assert.ok(timers.size, 'missing timer');
      const [id, { fn }] = timers.entries().next().value;
      timers.delete(id);
      fn();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

function rig() {
  const { db, storage, store } = memory(), clock = fakeClock(), workers = [], requests = [];
  const readerOptions = {
    clock, store,
    fetchFile(path, options) {
      requests.push({ path, ...options });
      return { ok: true, arrayBuffer: async () => bytes() };
    },
    newWorker() {
      const worker = {
        dead: false, sent: [], terminate() { this.dead = true; },
        postMessage(job, list) { assert.equal(list[0], job.bytes); this.sent.push(job); },
        emit(data = entry, id = this.sent.at(-1).id) { this.onmessage({ data: { id, ...data } }); },
      };
      workers.push(worker);
      return worker;
    },
  };
  return { db, storage, store, clock, workers, requests, readerOptions };
}

test('fast scrolling debounces, preempts in-flight work and rejects stale messages even after A → B → A', async () => {
  const { clock, readerOptions, workers, requests } = rig();
  const reader = createReader(readerOptions);
  const pick = checksum => reader.select(selection(frame(5, { checksum })));
  pick(md5); pick(other); pick(md5);
  assert.equal(clock.count, 1);
  await clock.fire();
  assert.equal(requests.length, 1);
  assert.equal(workers[0].sent[0].checksum, md5);
  pick(other);
  assert.ok(workers[0].dead);
  pick(md5);
  await clock.fire();
  workers[0].emit();
  workers[1].emit(entry, workers[0].sent[0].id);
  assert.equal(reader.view().phase, 'running');
  workers[1].emit();
  assert.deepEqual(reader.view().entry, entry);
  pick(other);
  await clock.fire();
  assert.equal(workers.length, 2);
  assert.equal(workers[1].sent.length, 2);
  reader.close();
  assert.ok(workers[1].dead);
});

test('state 2 cancels debounce, aborts a racing fetch, hard-terminates inference and requeues after play', async () => {
  const { clock, readerOptions, workers, store } = rig();
  const normal = readerOptions.fetchFile;
  let finish, signal;
  readerOptions.fetchFile = (_, opts) => new Promise(resolve => { finish = resolve; signal = opts.signal; });
  const reader = createReader(readerOptions);
  const pick = n => reader.select(selection(frame(n)));
  pick(5); pick(2);
  assert.equal(clock.count, 0);
  pick(5);
  await clock.fire();
  pick(2);
  assert.ok(signal.aborted);
  finish(normal('test', {}));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers.length, 0);
  const next = createReader({ ...readerOptions, fetchFile: normal });
  next.select(selection(frame()));
  await clock.fire();
  next.select(selection({ ...frame(), state: 2 }));
  assert.equal(workers[0].dead, true);
  workers[0].emit();
  assert.equal(store.get(CACHE_KEY), null);
  next.select(selection(frame(2, { checksum: other })));
  assert.equal(clock.count, 0);
  next.select(selection(frame(7, { checksum: other })));
  await clock.fire();
  assert.equal(workers[1].sent[0].checksum, other);
});

test('bounded MD5 retries use new task IDs, ignore old completions and never cache a failure', async () => {
  const { clock, workers, readerOptions, requests, store } = rig();
  const reader = createReader(readerOptions);
  reader.select(selection(frame()));
  for (let i = 0; i < 4; i++) {
    await clock.fire();
    workers[0].emit({ error: '不同步', code: 'md5' });
    workers[0].emit();
  }
  assert.equal(new Set(workers[0].sent.map(x => x.id)).size, 4);
  assert.equal(new Set(requests.map(x => x.path)).size, 4);
  assert.equal(reader.view().error, '不同步');
  assert.equal(clock.count, 0);
  assert.equal(store.get(CACHE_KEY), null);
  reader.select(selection(frame(5, { checksum: other })));
  await clock.fire();
  workers[0].emit({ error: '不同步', code: 'md5' });
  await clock.fire();
  workers[0].emit();
  assert.equal(reader.view().phase, 'ready');
});

test('cache separates v5-s17 builds, skips corrupt entries and reuses a valid public score', async () => {
  const { clock, readerOptions, store, workers, storage } = rig();
  assert.match(CACHE_KEY, /v5-s17/);
  const s = selection(frame());
  for (const key of ['osu-star-tosu|P1h|3|results', CACHE_KEY + 'older']) store.set(key, [[s.key, entry]]);
  store.set(CACHE_KEY, [[s.key, { result: { star_pub: 99 } }], {}]);
  const first = createReader(readerOptions);
  first.select(s);
  assert.equal(first.view().phase, 'waiting');
  await clock.fire();
  workers[0].emit();
  first.close();
  const second = createReader({ ...readerOptions, store: localStore(storage) });
  second.select(s);
  assert.deepEqual(second.view().entry, entry);
  assert.equal(clock.count, 0);
  assert.doesNotMatch(JSON.stringify(store.get(CACHE_KEY)), /Alice|player|cov6|accuracy/);
});

test('W11 curve opt-in upgrades a summary once, freezes ACC and moves cached playback time at the chosen rate', async () => {
  const { store, clock, workers, requests, readerOptions } = rig();
  const detail = { hardest: 0, rows: [[0, 800, 5.678, 4.35, 4, 1]] };
  const detailed = { ...entry, result: { ...result, detail } };
  const next = (state, live = 1000) => {
    const data = frame(state, { mods: { rate: 1.5 } });
    data.beatmap.time = { firstObject: 1000, live };
    return data;
  };
  const key = selection(next(5)).key;
  const player = solvePlayer(P, GOLD.history);
  useProfile(store, 'Alice', parseProfile(downloadText(player)));
  let shown, time, view;
  const curve = { show(value, ms) { shown = value; time = ms; }, move(ms) { time = ms; } };
  const app = createCounter({ readerOptions, store, curve, draw: value => { view = value; } });
  const toggle = showCurve => { configure(store, { showCurve }); app.refresh(); };
  app.frame(next(5));
  await clock.fire();
  assert.equal(workers[0].sent[0].detail, false);
  workers[0].emit();
  assert.equal(shown, null);
  const before = view.prediction;
  toggle(true);
  assert.equal(view.star, '5.68');
  await clock.fire();
  assert.equal(workers[0].sent[1].detail, true);
  app.frame(next(2));
  assert.ok(workers[0].dead);
  workers[0].emit(detailed);
  toggle(false);
  toggle(true);
  assert.equal(clock.count, 0);
  assert.equal(shown, undefined);
  assert.equal(store.get(CACHE_KEY)[0][1].result.detail, undefined);
  app.frame(next(5));
  await clock.fire();
  workers[1].emit(detailed);
  assert.deepEqual(shown, detail);
  assert.deepEqual(view.prediction, before);
  app.frame(next(2, 1300));
  assert.equal(time, 200);
  app.frame(next(2, 1900));
  assert.equal(time, 600);
  useProfile(store, 'Alice', null);
  app.refresh();
  assert.deepEqual(view.prediction, before);
  toggle(false);
  toggle(true);
  assert.deepEqual(shown, detail);
  assert.equal(time, 600);
  assert.equal(requests.length, 3);
  app.frame(next(5));
  assert.match(view.prediction.hint, /再打/);
  app.offline();
  const reopened = createReader(readerOptions);
  reopened.select(selection(next(2)), true);
  assert.deepEqual(reopened.lookup(key), detailed);
  reopened.select(selection(next(5)), true);
  assert.equal(clock.count, 0);
});

test('curve cache rejects forged peaks, invalid windows and nonempty gaps', () => {
  const rows = [[0, 10000, 3, 4, 8, 0], [5000, 15000, null, null, 0, 1], [10000, 20000, 6, 5, 7, 1]];
  const clean = (hardest, samples = rows) => validateResult({ ...result, detail: { hardest, rows: samples } });
  assert.deepEqual(clean(0).detail.rows, rows);
  for (const peak of [-1, 1, 2, 3, NaN]) assert.throws(() => clean(peak));
  for (const row of [[0, 10000, 0, 0, 0, 1], [0, 10000, NaN, NaN, 0, 1], [0, 10000, 4, 3, 8, 1],
    [1, 10000, 4, 3, 8, 0], [0, 9000, 4, 3, 8, 0]]) assert.throws(() => clean(0, [row, ...rows.slice(1)]));
});

test('ignored mod labels and OD warnings refresh immediately without recalculating the same chart', async () => {
  const { clock, workers, readerOptions, store } = rig();
  let view;
  const app = createCounter({ store, readerOptions, draw: x => { view = x; } });
  const pick = array => app.frame(frame(5, { mods: { array } }));
  pick(['HD']);
  await clock.fire();
  workers[0].emit();
  assert.match(view.notes, /HD/);
  for (const ac of ['FL', 'NF', 'HR']) {
    pick([ac]);
    assert.doesNotMatch(view.notes, /HD/);
    assert.match(view.notes, ac === 'HR' ? /原谱 OD/ : new RegExp(ac));
    assert.equal(view.star, '5.68');
  }
  pick(['EZ', 'HD']);
  assert.match(view.notes, /原谱 OD/);
  assert.match(view.extra, /HD/);
  pick([]);
  assert.equal(view.extra, '');
  assert.equal(view.notes, '');
  assert.equal(clock.count, 0);
  assert.equal(workers[0].sent.length, 1);
  pick(['RD']);
  assert.match(view.status, /RD/);
  pick(['7K']);
  assert.match(view.status, /7K/);
  assert.equal(view.star, '—');
  app.offline();
  assert.ok(workers[0].dead);
});

test('speed badges follow the actual Mod without a second read at the same rate', async () => {
  const { clock, workers, readerOptions, store } = rig();
  let view;
  const app = createCounter({ store, readerOptions, draw: value => { view = value; } });
  const pick = array => app.frame(frame(5, { mods: { rate: 1.25, array } }));
  pick(['DT']);
  assert.equal(view.pending, true);
  await clock.fire();
  workers[0].emit();
  assert.equal(view.pending, false);
  assert.equal(view.rate, '1.25×');
  assert.equal(view.mods, 'DT');
  pick(['NC']);
  assert.equal(view.mods, 'NC');
  pick([]);
  assert.equal(view.mods, '');
  assert.equal(clock.count, 0);
  assert.equal(workers[0].sent.length, 1);
  assert.equal(readMods({ number: 64 + 512 }).speedMod, 'NC');
  assert.equal(readMods(['DC']).speedMod, 'DC');
  assert.equal(readMods(['HT']).speedMod, 'HT');
  app.offline();
});

test('the accent depends solely on unrounded u=0 public stars, including near colour boundaries', () => {
  const player = solvePlayer(P, GOLD.history);
  const current = selection(frame());
  for (const [star_pub, theme] of [[0, 'jade'], [3.999, 'jade'], [4, 'amber'], [6.999, 'amber'],
    [7, 'coral'], [8.999, 'coral'], [9, 'iris'], [12, 'iris']]) {
    const read = { current, entry: { result: { ...result, star_pub, z_dan_pub: 13 - star_pub } } };
    assert.equal(cardView(read).theme, theme);
    assert.equal(cardView(read, { player, danScale }).theme, theme);
  }
});

test('stable V1 counts, raw precision, full plays, replay, account, score mode and failure checks', () => {
  assert.equal(scoreV1Acc({ geki: 5, 300: 10 }), 100);
  assert.equal(scoreV1Acc({ 0: 1 }), 0);
  near(scoreV1Acc({ geki: 1, 300: 1, katu: 1, 100: 1, 50: 1, 0: 1 }), 950 / 18);
  for (const hits of [{}, { geki: -1 }, { 100: .25 }, { 0: '1' }, { katu: NaN }]) assert.equal(scoreV1Acc(hits), null);
  const good = readResult(frame(7), { objectCount: 4, now });
  assert.equal(good.id, 'id:987');
  near(good.acc, 1100 / 12);
  assert.equal(good.at, now);
  assert.equal(readResult(frame(7), { objectCount: 5 }), null);
  assert.ok(readResult(frame(7, { mods: { array: ['NF', 'HD'] } })));
  for (const bad of [frame(5), frame(7, { client: 'lazer' }), frame(7, { owner: '' }),
    ...['MR', 'V2', 'AT', 'RX', 'RD', 'EZ', 'HR', 'SV2'].map(ac => frame(7, { mods: { array: [ac] } })),
    ...[{ playerName: 'Bob' }, { mode: 1 }, { isReplay: true }, { rank: 'F' },
      { scoreVersion: 2 }, { passed: false }, { hits: {} }].map(rs => frame(7, { rs }))])
    assert.equal(readResult(bad), null);
});

test('only eligible 2 → 7 transitions count, including short result screens and temporarily empty frames', () => {
  const empty = state => ({ state: { number: state } });
  function recorded(...frames) {
    const saved = [];
    const recorder = createRecorder({ clock: fakeClock(), lookup: () => entry, save: row => saved.push(row) });
    for (const f of [...frames, frame(5)]) recorder.track(f, selection(f), true);
    return saved.length;
  }
  assert.equal(recorded(frame(2), frame(7), frame(7)), 1);
  assert.equal(recorded(empty(2), frame(2), empty(2), frame(2), empty(7), frame(7), empty(7)), 1);
  assert.equal(recorded(frame(7)), 0);
  assert.equal(recorded(frame(2), frame(5), frame(7)), 0);
  assert.equal(recorded(frame(2), frame(7, { checksum: other })), 0);
  assert.equal(recorded(frame(2), frame(7, { mods: { rate: 1.15 } })), 0);
  assert.equal(recorded(frame(2), frame(7, { owner: 'Bob' })), 0);
  assert.equal(recorded(frame(2), frame(2, { owner: 'Bob' }), frame(2), frame(7)), 0);
  assert.equal(recorded({ ...frame(2), isSpectating: true }, frame(2), frame(7)), 0);
  assert.equal(recorded(frame(2, { mods: { array: ['AT'] } }), frame(7)), 0);
});

test('P1-2: an explicit conflict cancels the pending timer and cannot be undone by another good frame', () => {
  const conflicts = [
    ...[{ failed: true }, { isFailed: true }, { passed: false }, { rank: 'F' }, { grade: 'F' },
      { scoreV2: true }, { isScoreV2: true }, { scoreVersion: 2 }, { mods: ['SV2'] },
      { mods: { number: 1 << 29 } }, { playerName: 'Bob' }].map(rs => frame(7, { rs })),
    { ...frame(7), failed: true }, { ...frame(7), play: { mods: ['V2'] } },
    { ...frame(7), play: { playerName: 'Bob' } }, frame(7, { owner: 'Bob' }),
    { state: 7, resultsScreen: { playerName: 'Bob' } },
  ];
  for (const conflict of conflicts) {
    const saved = [], clock = fakeClock();
    const recorder = createRecorder({ clock, lookup: () => entry, save: row => saved.push(row.id) });
    const send = f => recorder.track(f, selection(f), true);
    send(frame(2));
    send(frame(7));
    assert.equal(clock.count, 1);
    send(conflict);
    assert.equal(clock.count, 0, JSON.stringify(conflict));
    send(frame(7));
    send(frame(5));
    recorder.flush();
    assert.deepEqual(saved, []);
    send(frame(2));
    send(frame(7, { rs: { scoreId: 988 } }));
    send(frame(5));
    assert.deepEqual(saved, ['id:988']);
  }
});

test('P1-2: conflicts while waiting for a late chart revoke a settled result, empty frames preserve it', async () => {
  for (const rs of [{ failed: true }, { scoreVersion: 2 }, { playerName: 'Bob' }, {}]) {
    const clock = fakeClock(), saved = [];
    let chart;
    const recorder = createRecorder({ clock, lookup: () => chart, save: row => saved.push(row.id) });
    const send = f => recorder.track(f, selection(f), true);
    send(frame(2));
    send(frame(7));
    await clock.fire();
    assert.deepEqual(saved, []);
    send({ state: 7, resultsScreen: rs });
    chart = entry;
    recorder.flush();
    send(frame(7));
    send(frame(5));
    assert.deepEqual(saved, Object.keys(rs).length ? [] : ['id:987']);
  }
});

test('P1-2: a correction after settlement retracts only this screen’s insertion, never an existing score', async () => {
  for (const conflict of [{ rank: 'F' }, { mods: ['V2'] }, { playerName: 'Bob' }]) {
    const { readerOptions, store, storage } = rig(), clock = fakeClock();
    store.set(CACHE_KEY, [[selection(frame()).key, entry]]);
    const app = createCounter({ readerOptions, store, draw() {}, recorderOptions: { clock, now: () => now } });
    const plays = () => activeProfile(store, 'Alice').plays;
    app.frame(frame(2));
    app.frame(frame(7));
    await clock.fire();
    assert.equal(plays(), 1);
    const otherPage = localStore(storage);
    assert.ok(addScore(otherPage, readResult(frame(7, { rs: { scoreId: 988 } }), { now }), result));
    app.frame(frame(7, { rs: conflict }));
    assert.equal(plays(), 1);
    app.frame(frame(7));
    app.frame(frame(5));
    assert.equal(plays(), 1);
    app.frame(frame(2));
    app.frame(frame(7, { rs: { scoreId: 988 } }));
    await clock.fire();
    app.frame(frame(7, { rs: conflict }));
    app.frame(frame(5));
    assert.equal(plays(), 1);
    assert.equal(addScore(otherPage, readResult(frame(7, { rs: { scoreId: 988 } })), result), false);
    app.offline();
  }
});

test('P1-2: withdrawing a late failure restores the displaced oldest play at the 1,000-play limit', () => {
  const { store, db } = memory();
  assert.ok(addScore(store, readResult(frame(7), { now }), result));
  const [key] = db.keys();
  const [sample] = store.get(key);
  const original = Array.from({ length: 1000 }, (_, i) => ({ ...sample, id: 'id:' + (i + 1), at: now - 1000 + i }));
  store.set(key, original);
  const retract = recordResult(store, readResult(frame(7, { rs: { scoreId: 1001 } }), { now }), result);
  assert.equal(store.get(key)[0].id, 'id:2');
  retract();
  assert.deepEqual(store.get(key), original);
});

test('P1-3: two overlays use a sliding 15 s window even across a clock boundary, in either arrival order', () => {
  const edge = Math.ceil(now / 15000) * 15000;
  const rs = { scoreId: null, createdAt: null };
  for (const offset of [1, 15000, -1, -15000, 15001, -15001]) {
    const { store, storage } = memory();
    const otherPage = localStore(storage);
    const record = (page, ms) => {
      const recorder = createRecorder({ clock: fakeClock(), now: () => ms, lookup: () => entry,
        save: row => addScore(page, row, result) });
      for (const f of [frame(2), frame(7, { rs }), frame(5)]) recorder.track(f, selection(f), true);
    };
    record(store, edge - 1);
    record(otherPage, edge - 1 + offset);
    assert.equal(activeProfile(store, 'Alice').plays, Math.abs(offset) <= 15000 ? 1 : 2, String(offset));
  }
});

test('P1-3: a missing ID or timestamp on just one overlay still deduplicates, reliable IDs stay authoritative', () => {
  const missing = { scoreId: undefined, createdAt: undefined };
  const strong = { scoreId: 987, createdAt: now - 60000 };
  for (const [first, second] of [[strong, missing], [missing, strong],
    [{ ...missing, createdAt: now - 60000 }, { ...missing, createdAt: now - 59000 }],
    [{ ...missing, scoreId: 987 }, missing], [{ scoreId: 0, createdAt: 'invalid' }, missing]]) {
    const { store, storage } = memory();
    assert.ok(addScore(store, readResult(frame(7, { rs: first }), { now }), result));
    assert.equal(addScore(localStore(storage), readResult(frame(7, { rs: second }), { now: now + 500 }), result), false);
    assert.equal(activeProfile(store, 'Alice').plays, 1);
  }
  const { store } = memory();
  const byId = (id, ms) => readResult(frame(7, { rs: { ...missing, score_id: id } }), { now: ms });
  assert.ok(addScore(store, byId('987', now), result));
  assert.ok(addScore(store, byId(988, now), result));
  assert.equal(addScore(store, byId(987, now + 60000), result), false);
  assert.equal(activeProfile(store, 'Alice').plays, 2);
});

test('P1-3: the fingerprint separates all six counts, MD5, rate, Mods and accounts, preserving Mod aliases', () => {
  const { store, storage } = memory();
  const hits = { geki: 2, 300: 2, katu: 2, 100: 2, 50: 2, 0: 2 };
  const play = ({ counts = hits, ...options } = {}) => readResult(frame(7, {
    ...options, rs: { scoreId: null, createdAt: null, hits: counts },
  }), { now });
  const base = play();
  assert.ok(addScore(store, base, result));
  const otherPage = localStore(storage);
  for (const key of Object.keys(hits)) {
    const changed = play({ counts: { ...hits, [key]: 3 } });
    assert.notEqual(changed.fingerprint, base.fingerprint);
    assert.ok(addScore(otherPage, changed, result), key);
  }
  const equalAcc = play({ counts: { ...hits, geki: 3, 300: 1 } });
  assert.equal(equalAcc.acc, base.acc);
  assert.equal(equalAcc.total, base.total);
  assert.ok(addScore(otherPage, equalAcc, result));
  for (const change of [{ checksum: other }, { mods: { rate: 1.00001 } }, { mods: ['HD'] },
    { mods: ['HD', 'NF'] }, { mods: ['NC'] }, { mods: ['DT'] }, { owner: 'Bob' }])
    assert.ok(addScore(otherPage, play(change), result), JSON.stringify(change));
  for (const change of [{ checksum: md5.toUpperCase() }, { mods: ['NF', 'HD'] }, { mods: { number: 64 + 512 } }])
    assert.equal(addScore(store, play(change), result), false);
  assert.equal(activeProfile(store, 'Bob').plays, 1);
  assert.doesNotMatch(downloadText(activeProfile(store, 'Alice').player), /fingerprint|observedAt|geki/);
});

test('late results and late chart loads deduplicate and never retroactively predict their own score', async () => {
  const { clock, store, workers, readerOptions } = rig(), resultClock = fakeClock();
  let view;
  const app = createCounter({ readerOptions, store, draw: x => { view = x; },
    recorderOptions: { clock: resultClock, now: () => now } });
  app.frame(frame(2));
  app.frame(frame(7, { rs: { hits: {} } }));
  await resultClock.fire();
  app.frame(frame(7));
  assert.equal(activeProfile(store, 'Alice').plays, 0);
  await clock.fire();
  workers[0].emit();
  assert.equal(activeProfile(store, 'Alice').plays, 1);
  assert.equal(view.prediction.acc, undefined);
  app.frame(frame());
  assert.match(view.prediction.acc, /%/);
  const before = view.prediction;
  app.frame(frame(2));
  app.frame(frame(7));
  await resultClock.fire();
  assert.equal(activeProfile(store, 'Alice').plays, 1);
  app.frame(frame(2));
  app.frame(frame(7, { rs: { scoreId: 988, hits: { 300: 4 } } }));
  await resultClock.fire();
  assert.deepEqual(view.prediction, before);
  assert.equal(activeProfile(store, 'Alice').plays, 2);
  app.frame(frame(5, { owner: 'Bob' }));
  assert.match(view.prediction.hint, /再打/);
  assert.equal(activeProfile(store, 'Bob').plays, 0);
});

test('future-plugin-r1 Python gold: 6 histories × 6 charts × P1/P2 and all 36 covariance entries < 1e-12', () => {
  const params = validateParams(JSON.parse(source('fixtures/params-r1.json')));
  assert.equal(params.version, 'future-plugin-r1');
  assert.deepEqual(GOLD.cases.map(c => c.n), [0, 1, 2, 3, 6, 12]);
  for (const c of GOLD.cases) {
    const player = solvePlayer(params, GOLD.history.slice(0, c.n).reverse());
    assert.equal(player.nodes, c.player.nodes);
    assert.equal(player.n, c.n);
    for (const key of ['theta', 'beta']) near(player[key], c.player[key]);
    for (const key of ['cov6', 'u']) c.player[key].forEach((x, i) => near(player[key][i], x));
    for (const method of METHODS) GOLD.targets.forEach((chart, i) => {
      near(predict(params, player, chart, method), c[method][i]);
      if (c.n) near(predictAccuracy(toProfile(player, params), chart, { params, method }).acc, c[method][i]);
    });
  }
});

test('0/1/2/3+ cold start, <88% selection bias, gap and leave-one-axis-out ACC contribution', () => {
  const current = selection(frame(5, { mods: { rate: 1.15 } }));
  const make = player => cardView({ current, entry }, { player });
  const empty = solvePlayer(P, []);
  assert.equal(make(empty).prediction.hint, '再打 1–2 局开启预计 ACC');
  assert.match(cardView({ current, entry }, { player: empty, autoRecord: false }).prediction.hint, /开启自动记局/);
  assert.equal(predictAccuracy(toProfile(empty), result).acc, null);
  for (const n of [1, 2, 3, 12]) {
    const player = solvePlayer(P, GOLD.history.slice(0, n));
    const level = { ...result, v: [0, 0, 0, 0], star_hm: player.theta };
    const estimate = predictAccuracy(toProfile(player), level);
    assert.equal(estimate.confidence, n < 3 ? 'low' : 'normal');
    near(estimate.acc, .96);
    assert.equal(predictionLine(explain(P, player, level), n).caution, n < 3 ? '初估' : '');
    const view = make(player);
    assert.equal(view.rate, '1.15×');
    assert.match(view.prediction.gap, /96% [+-]\d+\.\d\d/);
    const { axis, delta, acc } = explain(P, player, result);
    const u = [...player.u];
    u[axis] = 0;
    near(delta, acc - 100 * predict(P, { ...player, u }, result));
  }
  const low = predictionLine({ acc: 87.999, gap: -8.001, axis: 2, delta: -.8 }, 2);
  assert.equal(low.cause, '振指偏弱 -0.80%');
  assert.equal(low.impact, '振指拉低 0.80 点');
  assert.match(low.caution, /低准度/);
  const high = predictionLine({ acc: 88, gap: -8, axis: 0, delta: .35 }, 5);
  assert.equal(high.cause, '长条优势 +0.35%');
  assert.equal(high.impact, '长条拉高 0.35 个百分点');
  assert.equal(high.caution, '');
});

test('the card distinguishes avoided weaknesses from missing strengths, including low ACC with both warnings', () => {
  const base = solvePlayer(P, GOLD.history.slice(0, 2));
  const nodes = {}, doc = { getElementById: key => nodes[key] ??= { dataset: {} } };
  for (const [u, kind, reason] of [[-.35, 'weakness_avoid', '避短板'], [.35, 'strength_absent', '没吃到强项']]) {
    const player = { ...base, u: [0, u, 0, 0] };
    for (const low of [false, true]) {
      const chart = { ...result, v: [0, -.5, 0, 0], star_hm: player.theta + (low ? 1.5 : 0), s: 1 };
      const forecast = explain(P, player, chart);
      assert.equal(forecast.kind, kind);
      assert.equal(forecast.selectionBias, low);
      assert.equal(Math.sign(forecast.delta), -Math.sign(u));
      renderCard(cardView({ current: selection(frame()), entry: { result: chart } }, { player }), doc);
      assert.ok(nodes.cause.title.includes('少多押叠（' + reason + '）'));
      assert.ok(nodes.cause.textContent.includes(reason) && nodes.cause.textContent.includes('多押叠'));
      assert.equal(nodes.caution.textContent, low ? '初估·低准度仅供参考' : '初估');
    }
  }
});

test('P1-1: 1–2 plays and a low forecast expose both warnings through predictor, card and DOM', () => {
  const nodes = {};
  const doc = { getElementById: key => nodes[key] ??= { dataset: {} } };
  for (const n of [1, 2, 3]) {
    const player = solvePlayer(P, GOLD.history.slice(0, n));
    for (const low of [true, false]) {
      const chart = { ...result, v: [0, 0, 0, 0], s: 1, star_hm: player.theta + (low ? 10 : 0) };
      const forecast = explain(P, player, chart);
      assert.equal(forecast.acc < 88, low);
      assert.equal(forecast.selectionBias, low);
      assert.equal(forecast.confidence, n < 3 ? 'low' : 'normal');
      assert.equal(forecast.warnings.length, Number(n < 3) + Number(low));
      renderCard(cardView({ current: selection(frame()), entry: { result: chart } }, { player }), doc);
      const { textContent, title } = nodes.caution;
      assert.equal(textContent.includes('初估'), n < 3);
      assert.equal(textContent.includes('仅供参考'), low);
      assert.equal(title.includes('估得还不稳'), n < 3);
      assert.equal(title.includes('参考性') && title.includes('88%'), low);
    }
  }
});

test('P1-1: the strict 88% threshold precedes display rounding and is independent of sample size', () => {
  for (const n of [1, 2, 3]) for (const acc of [87.999, 88, 88.001]) {
    const line = predictionLine({ acc, gap: acc - 96, axis: 1, delta: -10.25 }, n);
    assert.equal(line.acc, '88.00%');
    assert.equal(line.caution.includes('初估'), n < 3);
    assert.equal(line.caution.includes('仅供参考'), acc < 88);
  }
});

test('W2 uses only audited 1x s17 z_dan_pub tiers from 97 unique anchors in three monotone scales', async () => {
  const anchors = [...refs.groups.flatMap(group => group.entries), ...refs.reformSingles.entries];
  assert.equal(anchors.length, 97);
  assert.equal(new Set(anchors.map(a => a.md5)).size, 97);
  assert.ok(anchors.every(a => a.s17.z_dan_pub === a.z_dan_pub));
  assert.equal(refs.provenance.weights_sha256.s17, S17_SHA256);
  assert.deepEqual(await loadDanScale((path, options) => {
    assert.equal(path.href, new URL('dan-references-v5.json', release).href);
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.redirect, 'error');
    return Response.json(refs);
  }), danScale);
  for (const [group, size, pooled, position] of [['reform', 16, 2.906907146270199, 2.5],
    ['ln', 14, 3.9949558081922776, 4.5], ['reformSingles', 15, 2.872692991632873, 2.5]]) {
    const tiers = buildDanScale(refs, group);
    assert.equal(tiers.length, size);
    near(estimateDan(pooled, tiers).position, position);
    for (const [i, point] of tiers.entries()) {
      assert.deepEqual(estimateDan(point.z_dan_pub, tiers),
        { position: point.position, label: point.label, extrapolated: false });
      if (!i) continue;
      const prev = tiers[i - 1];
      assert.ok(point.z_dan_pub - prev.z_dan_pub >= .05 && point.position > prev.position);
      near(estimateDan((prev.z_dan_pub + point.z_dan_pub) / 2, tiers).position,
        (prev.position + point.position) / 2);
    }
    for (const z of [0, 50]) assert.match(danLabel(z, tiers), /超范围/);
  }
  const broken = structuredClone(refs);
  broken.audit.scales.reform.s17.z_dan_pub.tiers.reverse();
  assert.throws(() => buildDanScale(broken), /段位/);
  assert.equal(estimateDan(4), null);
  assert.equal(cardView({ current: selection(frame()), entry }).tier, '');
});

test('dan labels use the nearest tier, with inclusive 15% ends and the midpoint on the upper side', () => {
  const tiers = [
    { z_dan_pub: 10, position: 11, label: 'Alpha' },
    { z_dan_pub: 20, position: 12, label: 'Beta' },
  ];
  for (const [f, label] of [
    [0, 'Alpha'], [.10, '≈ Alpha'], [.15, '≈ Alpha'], [.150001, 'Alpha 高'],
    [.30, 'Alpha 高'], [.49, 'Alpha 高'], [.499999, 'Alpha 高'], [.50, 'Beta 低'],
    [.70, 'Beta 低'], [.849999, 'Beta 低'], [.85, '≈ Beta'], [.90, '≈ Beta'], [1, 'Beta'],
  ]) {
    const z = 10 + 10 * f;
    const tier = estimateDan(z, tiers);
    assert.equal(tier.label, label, 'f = ' + f);
    assert.equal(tier.extrapolated, false);
    near(tier.position, 11 + f);
  }
  // The displayed scores round to the same number on either side of this cut.
  const mid = (danScale[8].z_dan_pub + danScale[9].z_dan_pub) / 2;
  const read = z_dan_pub => cardView({ current: selection(frame()), entry: { result: { ...result, z_dan_pub } } }, { danScale });
  assert.equal(read(mid - 1e-6).dan, read(mid + 1e-6).dan);
  assert.equal(read(mid - 1e-6).tier, 'REFORM 10th 高');
  assert.equal(read(mid + 1e-6).tier, 'REFORM Alpha 低');
  assert.equal(read(3.1).tier, 'REFORM 2nd–REFORM 3rd 高');
});

test('dan extrapolation includes half the local gap at either end and leaves exact anchors intact', () => {
  // Unequal gaps and non-unit positions keep distance in z_dan_pub units.
  const tiers = [
    { z_dan_pub: 5, position: 1, label: '1st' },
    { z_dan_pub: 7, position: 2.5, label: '2nd–3rd' },
    { z_dan_pub: 11, position: 17, label: 'Eta' },
  ];
  for (const [dist, low, high] of [
    [0, 'REFORM 1st', 'REFORM Eta'],
    [.000001, 'REFORM 1st 偏下（超范围）', 'REFORM Eta 偏上（超范围）'],
    [.499999, 'REFORM 1st 偏下（超范围）', 'REFORM Eta 偏上（超范围）'],
    [.5, 'REFORM 1st 偏下（超范围）', 'REFORM Eta 偏上（超范围）'],
    [.500001, '低于 REFORM 1st（超范围）', '高于 REFORM Eta（超范围）'],
    [2, '低于 REFORM 1st（超范围）', '高于 REFORM Eta（超范围）'],
  ]) {
    for (const [z, label, position] of [
      [5 - dist * 2, low, 1 - dist * 1.5],
      [11 + dist * 4, high, 17 + dist * 14.5],
    ]) {
      const tier = estimateDan(z, tiers);
      assert.equal(tier.extrapolated, dist > 0);
      near(tier.position, position);
      const card = cardView({ current: selection(frame()), entry: { result: { ...result, z_dan_pub: z } } }, { danScale: tiers });
      assert.equal(card.tier, label, 'distance = ' + dist);
      assert.equal(card.tierTitle, dist ? '' : 'REFORM 整段估算位置 ' + position.toFixed(2));
    }
  }
});

test('the three card rows use only u=0 star_pub, independent z_dan_pub and private forecast, respectively', () => {
  const current = selection(frame());
  const player = solvePlayer(P, GOLD.history);
  const view = (change, user = player) => cardView({ current, entry: { result: { ...result, ...change } } }, { player: user, danScale });
  const base = view({});
  assert.equal(base.star, '5.68');
  assert.equal(base.dan, '4.42');
  assert.equal(base.tier, 'REFORM 6th');
  assert.equal(view({ z_dan_pub: 3.604356295114805 }).tier, '≈ REFORM 4th');
  assert.equal(view({ z_dan_pub: 6.0841014979615835 }).tier, 'REFORM Alpha 低');
  assert.equal(view({ z_dan_pub: 6.553367135680757 }).tier, 'REFORM Beta 高');
  assert.equal(danLabel(2.906907146270199, danScale), '2nd–3rd');
  assert.equal(view({ star_pub: 99, z_dan: 99 }).tier, base.tier);
  assert.notEqual(view({ z_dan_pub: 10 }).tier, base.tier);
  assert.equal(view({ z_dan_pub: 10, z_dan: 11 }).star, base.star);
  assert.deepEqual(view({ star_pub: 99, z_dan_pub: 0 }).prediction, base.prediction);
  assert.equal(view({ star_pub: 99, z_dan: 0 }).dan, base.dan);
  const biased = view({}, { ...player, u: [10, 0, 0, 0] });
  assert.equal(biased.star, base.star);
  assert.equal(biased.dan, base.dan);
  assert.notEqual(biased.prediction.acc, base.prediction.acc);
  const nodes = {};
  const doc = { getElementById: key => nodes[key] ??= { dataset: {} } };
  renderCard(base, doc);
  assert.equal(nodes.star.textContent, '5.68');
  assert.equal(nodes.dan.textContent, '4.42');
  renderCard(cardView({ current, entry }, { showPrediction: false }), doc);
  assert.equal(nodes.prediction.hidden, true);
  assert.equal(nodes.acc.textContent, '');
  assert.match(source('index.html'), /实验段位/);
  assert.match(source('index.html'), /预计 ACC/);
});

test('anonymous profile round-trip rejects stale versions, score payloads, invalid axes and non-SPD covariance', () => {
  const player = solvePlayer(P, GOLD.history), text = downloadText({ ...player, name: 'Alice', history: GOLD.history });
  const clean = parseProfile(text);
  assert.deepEqual(clean.player, player);
  assert.doesNotMatch(text, /Alice|md5|history|checksum|timestamp|scoreId|plays/);
  assert.throws(() => parseProfile('{'));
  assert.throws(() => parseProfile(' '.repeat(32769)));
  for (const extra of [{ version: 2 }, { schema: 'v4' }, { paramsVersion: 'other' }, { plays: [] },
    { peakStarPub: 5 }, { peakMonth: '2025-01' }, { peakStarPub: -1, peakMonth: '2025-01' },
    { peakStarPub: 5, peakMonth: '2025-13' }, { peakStarPub: '5', peakMonth: '2025-01' },
    { peakStarPub: 5, peakMonth: '2025-12-17' }, { peakDate: '2025-12-17' }, { peakIndex: 0 },
    ...[{ theta: null }, { n: 0, nodes: 0 }, { nodes: 1000 }, { u: [0] }, { beta: 2 },
      { cov6: Array(36).fill(0) }, { history: [] }].map(patch => ({ player: { ...player, ...patch } }))]) {
    assert.throws(() => parseProfile(JSON.stringify({ ...clean, ...extra })));
  }
  assert.throws(() => validateParams({ ...P, phi: 0 }));
  assert.throws(() => predict(P, player, result, 'unknown'));
});

test('directory import is same-origin, optional, pinned to the first owner even on delayed fetch and respects manual choice', async () => {
  const { store } = memory();
  const player = solvePlayer(P, GOLD.history);
  const file = await directoryProfile((path, opts) => {
    assert.equal(path.href, new URL('profile.json', release).href);
    assert.equal(opts.mode, 'same-origin');
    assert.equal(opts.redirect, 'error');
    return new Response(downloadText(player));
  });
  assert.equal(await directoryProfile(() => new Response(null, { status: 404 })), null);
  await assert.rejects(directoryProfile(() => new Response('{"player":{}}')));
  const app = createCounter({ store, draw() {}, readerOptions: { clock: fakeClock() } });
  app.frame(frame());
  app.frame(frame(5, { owner: 'Bob' }));
  app.imported(file);
  assert.equal(activeProfile(store, 'Bob').player, null);
  app.frame(frame());
  assert.deepEqual(activeProfile(store, 'alice').player, player);
  assert.equal(useProfile(store, 'Bob', file, true), false);
  const one = solvePlayer(P, GOLD.history.slice(0, 1));
  useProfile(store, 'Alice', parseProfile(downloadText(one)));
  assert.equal(useProfile(store, 'Alice', file, true), false);
  assert.deepEqual(activeProfile(store, 'Alice').player, one);
  useProfile(store, 'Alice', null);
  assert.equal(useProfile(store, 'Alice', file, true), false);
  assert.equal(activeProfile(store, 'Alice').player, null);
  assert.throws(() => useProfile(store, '', file));
});

test('switches sync across pages and remain usable without browser storage', () => {
  for (const { store, storage } of [memory(), { store: localStore(null) }]) {
    const otherPage = storage ? localStore(storage) : store;
    assert.deepEqual(settings(store), { showPrediction: true, autoRecord: true, showCurve: false, precisionMode: false, awayDays: 14 });
    configure(store, { autoRecord: false, showCurve: true });
    assert.equal(settings(otherPage).showCurve, true);
    assert.equal(addScore(otherPage, readResult(frame(7)), result), false);
    configure(store, { showPrediction: false, autoRecord: true });
    assert.equal(settings(otherPage).showPrediction, false);
    assert.ok(addScore(otherPage, readResult(frame(7)), result));
    assert.ok(addScore(otherPage, readResult(frame(7, { owner: 'Bob' })), result));
    assert.equal(activeProfile(store, 'Alice').plays, 1);
    assert.equal(activeProfile(store, 'Bob').plays, 1);
    assert.equal(activeProfile(store, '').player, null);
  }
});

test('W4 causal adapter uses H=out11[1], refuses future history and evaluates the raw zero-play prior', () => {
  const plugin = createPlugin(P);
  const row = { ts: 1732312910, acc: .94, prior_cnt: 0, out11: out };
  const solved = plugin.solve([row]);
  assert.throws(() => solved.predict(out, row.ts));
  assert.throws(() => plugin.solve([row, { ...row, ts: row.ts - 1 }]));
  const chart = [90, ...out.slice(1)];
  chart[4] = 91;
  assert.deepEqual(solved.predict(chart, row.ts + 1), solved.predict(out, row.ts + 1));
  const prior = plugin.solve([]).predict(out, row.ts);
  near(prior.P1_prior, evaluateM1(prior.eta));
  assert.ok(prior.sigma_eta > 0);
  for (const method of METHODS)
    near(solved.predict(out, row.ts + 1)[method], predict(P, fromProfile(fitProfile([row])), result, method));
});

test('frozen V5 gold: all spline probes, states, eta, sigma_eta, P1/P2 and ablations < 1e-12', t => {
  let max = 0, count = 0;
  function near(actual, expected) {
    max = Math.max(max, Math.abs(actual - expected));
    assert.ok(max < 1e-12, actual + ' vs ' + expected);
    count++;
  }
  const vectors = JSON.parse(source('fixtures/js_golden_vectors.json'));
  const params = source('frozen_v5_plugin_params.json');
  assert.equal(vectors.synthetic, true);
  assert.equal(vectors.params_file_sha256, digest(params, 'sha256'));
  assert.equal(JSON.parse(params).weights_sha256, S17_SHA256);
  assert.equal(vectors.cases.length, 10);
  assert.equal(vectors.cases.flatMap(c => c.targets).length, 40);
  const plugin = createPlugin(P);
  for (const { eta, probability } of vectors.m1) near(plugin.m1(eta), probability);
  for (const c of vectors.cases) {
    const solved = plugin.solve(c.history);
    const { state } = solved;
    for (const field of ['theta_last', 'beta', 'n_nodes']) near(state[field], c.state[field]);
    for (const field of ['u', 'cov6']) c.state[field].forEach((x, i) => near(state[field][i], x));
    for (const { out11, expected } of c.targets) {
      const actual = solved.predict(out11, c.target_ts);
      for (const field of ['eta', 'sigma_eta', ...METHODS]) near(actual[field], expected[field]);
    }
  }
  t.diagnostic('W4 ' + count + ' values, max error ' + max);
});

// The web predictor is only used for the optional cross-import comparison.
if (existsSync(new URL('personal-predictor.js', web))) {
  test('W5 and tosu exchange anonymous files and produce identical predictions with the same frozen calibration', async () => {
    const site = await import(new URL('personal-predictor.js', web));
    const params = JSON.parse(source('frozen_v5_plugin_params.json'));
    const rows = GOLD.history.map(row => ({ ...row, timestamp: row.at, acc: row.acc / 100 }));
    const webProfile = site.fitProfile(rows, params);
    const { player } = parseProfile(JSON.stringify(site.exportAnonymousProfile(webProfile)));
    const local = solvePlayer(P, GOLD.history);
    near(local.theta, player.theta);
    for (const method of METHODS) near(site.predictAccuracy(webProfile, result, { params, method }).acc,
      predict(P, player, result, method));
    assert.deepEqual(site.importAnonymousProfile(downloadText(local)), toProfile(local));
    const historical = site.fitProfile(rows, params, { history: true });
    const snapshot = parseProfile(JSON.stringify(site.exportAnonymousProfile(historical)));
    const { store } = memory();
    useProfile(store, 'Alice', snapshot);
    const view = activeProfile(store, 'Alice');
    assert.equal(view.peakLevelPub, historical.peakLevelPub);
    assert.equal(view.peakMonth, historical.peakDate.slice(0, 7));
    assert.deepEqual(JSON.parse(downloadText(view.player, view)), snapshot);
  });
}

// Run against the exact packaged modules, independent of the website's model.
test('real s17 FP32 SIMD128 and scalar: rate endpoints, recovery after an ABI error and u=0 calibration', async () => {
  const weights = readFileSync(new URL('weights_s17_g1_4ax_pub_fp32.bin', model));
  assert.equal(digest(weights, 'sha256'), S17_SHA256);
  const loadModule = async variant => (await import(new URL('ssm_v5_fp32_' + variant + '.mjs', model))).default();
  const outputs = [];
  for (const simd of [true, false]) {
    const engine = await createV5Engine({ weights, simd, loadModule });
    try {
      assert.equal(engine.variant, simd ? 'simd' : 'scalar');
      const points = [.25, 1, 1.15, 4].map(rate => {
        const point = engine.infer(bytes(), rate);
        const { detail, ...total } = engine.infer(bytes(), rate, { detail: true });
        assert.deepEqual(point, total);
        assert.equal(detail.hardest, 0);
        assert.equal(detail.rows.length, 1);
        assert.deepEqual(detail.rows[0].slice(4), [4, 1]);
        return point;
      });
      for (const p of points) near(p.star_pub, Math.max(0, p.star_hm * 1.539439 - 2.184606));
      const sent = [];
      const handle = createWorkerHandler({ createEngine: () => engine, post: msg => sent.push(msg) });
      const le = Buffer.from(osu, 'utf16le');
      for (const data of [le, Buffer.from(le).swap16()]) {
        const file = new File([data], 'test.osu');
        const [chart] = await Array.fromAsync(scanFixture([file], 'stable', new Map(), true));
        assert.equal(chart.md5, digest(data));
        await handle({ id: 1, bytes: chart.bytes, checksum: md5, rate: 1 });
        assert.equal(sent.pop().code, 'md5');
        await handle({ id: 2, bytes: chart.bytes, checksum: chart.md5, rate: 1 });
        assert.deepEqual(sent.pop(), { id: 2, objectCount: 4, result: points[1] });
      }
      assert.throws(() => engine.infer(new Uint8Array([1]), 1));
      assert.throws(() => engine.infer(new Uint8Array([1]), 1, { detail: true }));
      engine.shrink();
      assert.deepEqual(engine.infer(bytes(), 1), points[1]);
      outputs.push(points);
    } finally { engine.destroy(); }
  }
  outputs[0].forEach((p, i) => {
    for (const key of ['star_pub', 'star_hm', 'z_dan_pub']) assert.ok(Math.abs(p[key] - outputs[1][i][key]) < 1e-5);
  });
});

if (hasGolden) for (const variant of ['simd', 'scalar']) {
  test('V5 packaged ' + variant + ' Golden20 20/20, both entries and 1,847 windows including #1443309', async t => {
    const read = name => readFileSync(new URL(name, data));
    const manifest = JSON.parse(read('v5-release-r1/manifest.json')).golden20_references;
    const snapshot = JSON.parse(read('v5-wasm-detail-build-r1/eval/measurements.json')).node[variant].golden;
    // W11 reuses W7 scalar. Compare optimized SIMD bit-for-bit with its
    // own audited output as well as checking all 11 fields against W7.
    const w11 = JSON.parse(read('v5-wasm-speed-r1/verify/simd/measurements.json')).results.Node.charts;
    const csv = read('v5-wasm-speed-r1/eval/abi-g20-m.csv').toString().trim().split(/\r?\n/).slice(1);
    const byId = Map.groupBy(csv.map(line => line.split(',')), row => row[0]);
    assert.equal(manifest.length, 20);
    assert.equal(snapshot.length, 20);
    assert.equal(csv.length, 1847);
    const engine = await createV5Engine({ simd: variant === 'simd',
      weights: readFileSync(new URL('weights_s17_g1_4ax_pub_fp32.bin', model)) });
    let maxWindow = 0, maxTotal = 0, maxVsW7 = 0, count = 0, empty = 0, sparse = 0;
    try {
      assert.equal(engine.variant, variant);
      for (let i = 0; i <= 20; i++) {
        const long = i === 20;
        const id = long ? 'M' : 'G' + String(i).padStart(2, '0');
        const chart = read(long ? 'crowd-chart-model-20261009/osu/1443309.osu'
          : 'cache/ssm-cpu-simd-r1/golden20/' + manifest[i].file);
        assert.ok(inspectBeatmap(chart, digest(chart)) > 0);
        const { detail, ...total } = engine.infer(chart, 1, { detail: true });
        if (!long) {
          const base = engine.infer(chart, 1);
          assert.deepEqual(total, base, id + ' detail changed the whole-chart result');
          assert.equal(snapshot[i].file, manifest[i].file);
          const previous = snapshot[i].s17;
          const expected = variant === 'simd' ? w11[id].s17.out : previous;
          assert.deepEqual(base, validateResult(expected), id + ' out11');
          for (const [j, value] of expected.entries()) maxVsW7 = Math.max(maxVsW7, Math.abs(value - previous[j]));
          assert.ok(maxVsW7 < 1e-9, id + ' vs W7 ' + maxVsW7);
          for (const key of ['star_pub', 'star_hm', 'z_dan_pub']) {
            maxTotal = Math.max(maxTotal, Math.abs(base[key] - manifest[i]['s17_' + key]));
          }
        } else {
          assert.equal(count, 978);
          assert.equal(detail.rows.length, 869);
          assert.equal(detail.hardest, 815);
        }
        const rows = byId.get(id);
        assert.equal(detail.rows.length, rows.length, id);
        assert.deepEqual(validateResult(JSON.parse(JSON.stringify({ ...total, detail }))).detail, detail);
        for (const [j, row] of detail.rows.entries()) {
          const [, win, start, end, pub, hm, heads, flag, hardest, star] = rows[j].map(Number);
          assert.deepEqual([j, row[0], row[1], row[4], row[5], detail.hardest],
            [win, start, end, heads, flag, hardest], id + ' window ' + j);
          if (heads) maxWindow = Math.max(maxWindow, Math.abs(pub - row[2]), Math.abs(hm - row[3]));
          else {
            assert.ok(Number.isNaN(pub) && Number.isNaN(hm));
            assert.deepEqual(row.slice(2, 4), [null, null]);
            empty++;
          }
          maxTotal = Math.max(maxTotal, Math.abs(total.star_pub - star));
          sparse += flag;
          count++;
        }
        assert.ok(maxWindow < 1e-5 && maxTotal < 1e-5, id + ' ' + maxWindow + ' ' + maxTotal);
        engine.shrink();
      }
      assert.deepEqual([count, sparse, empty], [1847, 45, 36]);
      t.diagnostic(variant + ' max total ' + maxTotal + ', max window ' + maxWindow + ', vs W7 ' + maxVsW7);
    } finally { engine.destroy(); }
  });
}

test('package uses only the two pinned single-threaded web WASM pairs with matching SHA-256', async () => {
  const auditFile = new URL('BUILD.md', webModel);
  const audit = existsSync(auditFile) && readFileSync(auditFile, 'utf8');
  const files = [];
  for (const variant of ['simd', 'scalar']) {
    for (const ext of ['mjs', 'wasm']) {
      const file = 'ssm_v5_fp32_' + variant + '.' + ext;
      const bytes = readFileSync(new URL(file, model));
      assert.ok(bytes.equals(readFileSync(url('model/' + file))));
      if (audit) {
        assert.ok(bytes.equals(readFileSync(new URL(file, webModel))));
        const row = audit.split('\n').find(line => line.includes('| ' + file + ' |'));
        assert.ok(row?.includes(digest(bytes, 'sha256')), file);
      }
      if (ext === 'wasm') assert.equal(bytes.length, variant === 'simd' ? 339308 : 357604);
      files.push(file);
    }
    const abi = await (await import(new URL('ssm_v5_fp32_' + variant + '.mjs', model))).default();
    assert.ok(abi.HEAPU8.buffer instanceof ArrayBuffer);
    assert.equal(typeof abi._ssm_prepare_chart, 'function');
  }
  assert.deepEqual(readdirSync(model).filter(f => /\.(mjs|wasm)$/.test(f)).sort(), files.sort());
});

test('release checks the offline dependency graph, exact byte counts and excludes data from both users and tests', () => {
  const script = fileURLToPath(new URL('../tools/build-tosu.mjs', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [script, '--dry-run', ...args],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const report = run();
  for (const file of ['index.html', 'style.css', 'setup.html', 'setup.css', 'sky.css', 'preview.js', 'setup.js', 'worker.js', 'md5.js', 'predictor.js',
    'v5-adapter.js', 'curve.js', 'dan-references-v5.json', 'frozen_v5_plugin_params.json', 'local-db.js', 'db-worker.js',
    'lookup.js', 'lookup.bin.gz', 'db-panel.js', 'calibration.js', 'calibration-panel.js',
    'unranked-batch.js', 'unranked-cache.js', 'unranked-panel.js', 'unranked-scan.js',
    'vendor/README.md', 'vendor/realm-reader.mjs']) assert.ok(report.includes(' ' + file + '\n'));
  assert.doesNotMatch(report, /fixtures|profile\.json|player\.js|settings\.json|s29|\.onnx|ort\.wasm|sl-worker|legacy|\.realm\b|scores\.db/);
  assert.match(source('metadata.txt'), /^Version: 0\.5\.3$/m);
  assert.match(source('README.md'), /L2 求解器/);
  assert.doesNotMatch(source('unranked-panel.js'), /showDirectoryPicker/);
  assert.match(source('setup.html'), /id="scanFiles" webkitdirectory/);
  for (const file of ['README.md', 'setup.html']) {
    assert.match(source(file), /0\.5\.3\b/);
    assert.match(source(file), /历史巅峰/);
    assert.match(source(file), /osu-star-tosu\b/);
    assert.doesNotMatch(source(file), /osu-star-tosu-v5/);
  }
  const files = [...report.matchAll(/^ *(\d+) (\S+)$/gm)];
  const total = files.reduce((sum, [, n]) => sum + Number(n), 0);
  const zip = readFileSync(new URL('../osu-star-tosu.zip', release));
  assert.ok(report.includes('ZIP SHA-256 ' + digest(zip, 'sha256')));
  const packed = unzipSync(zip);
  assert.ok(report.includes(files.length + ' files, ' + total + ' bytes, ZIP ' + zip.length + ' bytes (complete)'));
  assert.equal(Object.keys(packed).length, files.length);
  const contents = readdirSync(release, { recursive: true, withFileTypes: true });
  assert.equal(contents.filter(e => e.isFile()).length, files.length);
  for (const [, length, file] of files) {
    const bytes = readFileSync(new URL(file, release));
    assert.equal(bytes.length, Number(length));
    assert.ok(bytes.equals(packed['osu-star-tosu/' + file]), file);
    assert.equal(digest(bytes, 'sha256'), digest(readFileSync(releaseSource(file)), 'sha256'), 'release drift ' + file);
    if (/\.(?:html|css|m?js)$/.test(file)) {
      assert.doesNotMatch(bytes.toString(), /(?:https?|wss?):\/\/|\b(?:ort|onnx(?:runtime)?|SharedArrayBuffer|PThread)\b/i);
    }
  }
  if (hasGolden) assert.throws(() => run('--wasm-dir',
    fileURLToPath(new URL('v5-wasm-speed-r1/dist/', data))), /V5 WASM SHA-256/);
  assert.match(report, /4585664 model\/weights_s17/);
  assert.equal(run('--wasm-dir', fileURLToPath(model), '--weights',
    fileURLToPath(new URL('weights_s17_g1_4ax_pub_fp32.bin', model)),
    '--params', fileURLToPath(releaseSource('frozen_v5_plugin_params.json')),
    '--dan', fileURLToPath(url('dan-references-v5.json'))), report);
  assert.throws(() => run('--weights', fileURLToPath(url('md5.js'))), /s17/);
  assert.throws(() => run('--lookup', fileURLToPath(url('md5.js'))), /查表包/);
  assert.throws(() => run('--params', fileURLToPath(url('fixtures/future-plugin-r1.json'))), /预测/);
  assert.throws(() => run('--dan', fileURLToPath(url('fixtures/future-plugin-r1.json'))), /段位/);
});

const w8Hash = '2af9474cdc00229d9cbc30b7a5d9dd57';
const dayMs = 86_400_000;
function stableDb(rows) {
  const blocks = [];
  function num(n, width = 4) {
    const bytes = Buffer.alloc(width);
    if (width === 8) bytes.writeBigInt64LE(n);
    else if (width === 4) bytes.writeInt32LE(n);
    else bytes.writeUIntLE(n, 0, width);
    blocks.push(bytes);
  }
  function str(text) {
    if (!text) return num(0, 1);
    const data = Buffer.from(text);
    num(11, 1);
    let length = data.length;
    while (length >= 128) { num(128 | (length & 127), 1); length >>>= 7; }
    num(length, 1);
    blocks.push(data);
  }
  const groups = Map.groupBy(rows, r => r.md5 ?? w8Hash);
  num(20250210);
  num(groups.size);
  for (const [hash, scores] of groups) {
    str(hash);
    num(scores.length);
    for (const { mode = 3, version = 20250101, player = 'Alice', at = now, mods = 0, checksum = hash,
      counts = [21, 1, 0, 57, 1, 0], replay, width = 8, hp = '' } of scores) {
      num(mode, 1);
      num(version);
      str(checksum);
      str(player);
      str(replay);
      counts.forEach(n => num(n, 2));
      num(912345); num(70, 2); num(0, 1); num(mods);
      str(hp);
      num(BigInt(at) * 10000n + 621355968000000000n, 8);
      num(-1);
      if (width) num(width === 8 ? 12n : 12, width);
      if (mods & 8388608) num(0n, 8);
    }
  }
  return Buffer.concat(blocks);
}

let catalog;
const lookup = () => catalog ??= openLookup(LOOKUP_MANIFEST, readFileSync(new URL('lookup.bin.gz', release)));

test('W8 V5L1 full catalogue validates bytes and checks both identities, with old and gzip-aware hosts', async () => {
  const table = await lookup();
  assert.equal(table.count, 22668);
  assert.deepEqual(table.rates, [.5, .75, 1, 1.25, 1.5, 1.75, 2]);
  const chart = table.get({ beatmap_id: 193127 });
  assert.equal(chart.md5, w8Hash);
  assert.equal(chart.nm.length, 11);
  assert.deepEqual(chart, table.get({ md5: w8Hash.toUpperCase(), beatmap_id: 193127 }));
  assert.equal(table.get({ md5: w8Hash, beatmap_id: 193128 }), null);
  assert.equal(table.get({ md5: other }), null);
  const packed = readFileSync(releaseSource('lookup.bin.gz'));
  assert.equal(packed.length, 1709443);
  const { gunzipSync } = await import('node:zlib');
  for (const body of [packed, gunzipSync(packed)]) {
    const decoded = await loadLookup(async (u, opts) => {
      assert.equal(u.href, new URL('lookup.bin.gz', release).href);
      assert.equal(opts.mode, 'same-origin');
      assert.equal(opts.redirect, 'error');
      return new Response(body);
    });
    assert.deepEqual(decoded.get({ md5: w8Hash }), chart);
    body[40] ^= 1;
    await assert.rejects(loadLookup(() => new Response(body)), /SHA-256/);
  }
});

test('scores.db decodes Unicode, mixed trailer lengths, ticks, mods, judgement counts and filters bad records', () => {
  const rows = [
    { version: 20130101, width: 4, player: '星图', counts: [1, 1, 1, 1, 1, 1], hp: 'abc'.repeat(80) },
    { mods: 64 | 512, replay: other }, { mods: 64 | 512, replay: other }, { mods: 256 },
    { mods: 8388608 }, { mode: 0 }, { mods: 64 | 256 }, { checksum: other }, { player: ' ' },
    { at: now + 1 }, { at: 0 }, { counts: [0, 0, 0, 0, 0, 0] },
    ...[2, 16, 128, 2048, 262144, 1 << 29, 1 << 21].map(mods => ({ mods })),
    { version: 20110101, width: 0, player: 'Bob' },
  ];
  const buf = stableDb(rows);
  const parsed = parseScoresDb(buf, { now });
  assert.equal(parsed.total, rows.length);
  // Retain historical decoding, but the last zero-byte ID is ambiguous.
  assert.equal(parsed.integrity, 'partial');
  assert.equal(parsed.completeCount, 3);
  assert.throws(() => matchScores(parsed), /没读全/);
  assert.equal(parsed.kind, 'stable');
  assert.deepEqual(parsed.scores.map(s => [s.player, s.rate]), [['星图', 1], ['Alice', 1.5], ['Alice', .75], ['Bob', 1]]);
  assert.equal(parsed.scores[0].at, now);
  near(parsed.scores[0].acc, 950 / 18);
  for (const bad of [buf.subarray(0, 32), Buffer.alloc(8), Buffer.concat([buf, Buffer.of(1)]),
    Buffer.concat([buf.subarray(0, 8), Buffer.of(11, 255, 255, 255, 255, 255)])]) assert.throws(() => parseScoresDb(bad));
});

test('M1 · tosu refuses corrupt stable and Realm records but accepts an ordinary mod filter', async () => {
  const bytes = stableDb([{}, {md5:other}]);
  bytes.writeBigInt64LE(0n, bytes.length - 20);
  const table = await lookup();
  for (const parsed of [parseScoresDb(bytes), parseScoresDb(stableDb([{}, {checksum:other}])),
    await parseLocalDb(scoreRealm([{name:'Alice'}, {name:'Alice', stats:'{}'}]))]) {
    assert.partialDeepStrictEqual(parsed, {integrity:'partial', completeCount:1, damagedCount:1});
    assert.throws(() => matchScores(parsed, table), /没读全/);
  }
  const filtered = parseScoresDb(stableDb([{}, {mods:1 << 18}]));
  assert.partialDeepStrictEqual(filtered, {integrity:'complete', completeCount:1, damagedCount:0});
  assert.equal(fitAccount(matchScores(filtered, table), 'Alice').summary.fitCount, 1);
});

test('packaged tosu refuses a Realm judgement overflow before account selection or fitting', async () => {
  const messages = [];
  const handle = createDbHandler({ catalogue: lookup, cache: memoryRatings(), post: m => messages.push(m) });
  const file = scoreRealm([{name:'Alice'}, {name:'Alice', stats:'{"perfect":453,"miss":1}', max:'{"perfect":453}'}]);
  await handle({type:'open', file});
  await handle({type:'fit', name:'Alice'});
  assert.deepEqual(messages.map(m => m.type), ['error','error']);
  assert.partialDeepStrictEqual(messages[0], {integrity:'partial', damagedCount:1, completeCount:1});
});

test('P0-03 · tosu rejects truncated stable and Realm input before any replacement', async () => {
  const table = await lookup();
  const second = table.get({ beatmap_id: 193128 }).md5;
  const complete = stableDb([{}, { md5: second }]);
  const messages = [];
  const handle = createDbHandler({ catalogue: lookup, cache: memoryRatings(), post: m => messages.push(m) });
  const run = async file => {
    messages.length = 0;
    await handle({ type: 'open', file });
    await handle({ type: 'fit', name: 'Alice' });
    return messages;
  };
  for (const [remaining, field] of [[16, 20], [10, 12], [4, 8]]) {
    const file = complete.subarray(0, -remaining);
    const expected = { integrity: 'partial', stopOffset: complete.length - field, completeCount: 1 };
    assert.throws(() => parseScoresDb(file), expected);
    const [error, after] = await run(file);
    assert.equal(error.type, 'error');
    assert.equal(after.type, 'error', 'cannot fit a previous selection after a bad open');
    for (const key of Object.keys(expected)) assert.equal(error[key], expected[key]);
  }
  const old = stableDb([{}, { md5: second, version: 20130101 }]);
  assert.equal((await run(old.subarray(0, -4)))[0].integrity, 'partial');
  const mixed = stableDb([{version:20130101, width:4}, {md5:second, version:20130101, width:4}]);
  const [ambiguous] = await run(mixed);
  assert.equal(ambiguous.integrity, 'partial');
  assert.match(ambiguous.message, /旧式短编号.*截断.*完整备份/);
  mixed.writeInt32LE(20130101);
  assert.equal((await run(mixed))[1].summary.fitCount, 2);
  const realm = scoreRealm([{ name: 'Alice', id: 2 }, { name: 'Alice', id: 2, stats: '[' }]);
  const partial = await parseLocalDb(realm);
  assert.equal(partial.integrity, 'partial');
  assert.equal(partial.completeCount, 1);
  assert.throws(() => matchScores(partial, table), /没读全/);
  assert.partialDeepStrictEqual((await run(realm))[0], {integrity:'partial', damagedCount:1});
  assert.equal((await run(realm.slice(0, 32)))[0].integrity, 'failed');
  const [pending, empty] = await run(stableDb([{ md5: other }]));
  assert.equal(pending.accounts[0].missing, 1);
  assert.equal(empty.type, 'error');
  const [accounts, fit] = await run(complete);
  assert.equal(accounts.integrity, 'complete');
  assert.equal(fit.summary.fitCount, 2);
  assert.throws(() => fitAccount({ ...matchScores(parseScoresDb(complete), table), integrity: 'partial' }, 'Alice'),
    /没读全/);
});

test('P0-03 · tosu preserves every database and calibration key on bad summaries, empty fits and quota errors', async () => {
  const table = await lookup();
  const fit = rows => fitAccount(matchScores(parseScoresDb(stableDb(rows)), table), 'Alice');
  const original = fit([{}, { at: now - dayMs }]);
  const { profile, summary } = fit([{}, { md5: other }]);
  assert.deepEqual([summary.completeCount, summary.fitCount, summary.pendingCount], [2, 1, 1]);
  const { store, storage, db } = memory();
  configure(store, { precisionMode: true });
  useDatabase(store, 'Alice', original.profile, original.summary);
  setCalibration(store, 'Alice', { mode: 'offset', offset: -.25 });
  const read = () => activeProfile(store, 'Alice');
  const saved = read();
  const key = [...db.keys()].find(k => k.includes('|database|'));
  const { calibration, ...legacy } = store.get(key);
  // Simulate upgrading an existing install with a separate calibration key.
  store.set(key, legacy);
  store.set(key.replace('|database|', '|calibration|db|'), calibration);
  assert.deepEqual(read(), saved);
  const snapshot = [...db];
  function unchanged() {
    assert.deepEqual([...db], snapshot);
    assert.deepEqual(read(), saved);
    assert.deepEqual(activeProfile(localStore(storage), 'Alice'), saved);
  }
  for (const change of [{ integrity: 'partial' }, { integrity: 'failed' }, { integrity: undefined },
    { fitCount: 0 }, { pendingCount: 0 }, { stopOffset: 80 }, { damagedCount: 1 }]) {
    assert.throws(() => useDatabase(store, 'Alice', profile, { ...summary, ...change }), /原档案没动/);
    unchanged();
  }
  assert.throws(() => useDatabase(store, 'Alice', null, summary), /原档案没动/);
  unchanged();
  const write = storage.setItem;
  storage.setItem = (k, value) => {
    if (k === key) throw new DOMException('quota', 'QuotaExceededError');
    write(k, value);
  };
  for (const refit of [false, true]) {
    assert.throws(() => useDatabase(store, 'Alice', profile, summary, { refit }), /存储空间/);
    unchanged();
  }
  storage.setItem = write;
  useDatabase(store, 'Alice', profile, summary);
  assert.equal(read().calibration, null);
  assert.deepEqual(read().player, profile.player);
});

test('scores.db → W8 → per-account P1 prior, historical peak, privacy and reversible opt-in', async () => {
  const table = await lookup();
  const input = stableDb([
    { at: now - 40 * dayMs }, { player: 'alice', mods: 64 }, { player: 'Bob' }, { md5: other },
    { md5: table.get({ beatmap_id: 193128 }).md5, at: now - dayMs, mods: 256 },
  ]);
  const parsed = await parseLocalDb(new File([input], 'scores.db'), { now });
  const matched = matchScores(parsed, table);
  assert.deepEqual(matched.accounts, [
    { name: 'Alice', count: 3, missing: 1, custom: 0, unranked: 0, refined: 0 },
    { name: 'Bob', count: 1, missing: 0, custom: 0, unranked: 0, refined: 0 },
  ]);
  const rows = matched.groups.get('alice'), chart = table.get({ md5: w8Hash });
  assert.deepEqual(rows[0].v, chart.nm.slice(5, 9));
  near(rows[0].star_hm, chart.nm[1]);
  near(rows[0].s, chart.nm[9]);
  near(publicLevel(rows[1].star_hm), chart.stars[4]);
  const { profile, summary } = fitAccount(matched, 'ALICE');
  assert.throws(() => fitAccount(matched, 'missing'));
  const expected = solvePlayer(P, rows);
  assert.deepEqual(profile.player, expected);
  near(predict(P, profile.player, result), predict(P, expected, result, 'P1_prior'));
  const levels = fitProfile(rows, P, { history: true }).history.map(h => h.level);
  near(summary.peakTheta, Math.max(...levels));
  assert.equal(summary.lastPlayUtcMs, now);
  const { db, store } = memory();
  const previous = solvePlayer(P, GOLD.history);
  useProfile(store, 'Alice', JSON.parse(downloadText(previous)));
  assert.throws(() => useDatabase(store, 'Alice', profile, summary));
  configure(store, { precisionMode: true });
  useDatabase(store, 'Alice', profile, { ...summary, rows, player: 'Bob' });
  const view = activeProfile(store, 'alice');
  assert.deepEqual(view.player, expected);
  near(view.peakLevelPub, publicLevel(summary.peakTheta));
  assert.equal(view.peakIndex, levels.indexOf(summary.peakTheta));
  assert.equal(view.peakDate, summary.peakDate);
  assert.equal(view.peakMonth, profile.peakMonth);
  assert.equal(view.plays, 0);
  assert.equal(view.lastPlayUtcMs, now);
  assert.equal(activeProfile(store, 'Bob').player, null);
  const stored = [...db.values()].join('');
  assert.ok(!stored.includes(w8Hash) && stored.length < 4000);
  assert.doesNotMatch(stored, /"acc"|Bob|md5|replay|counts|scoreInfo|scores\.db/);
  configure(store, { precisionMode: false });
  assert.deepEqual(activeProfile(store, 'Alice').player, previous);
  configure(store, { precisionMode: true });
  assert.deepEqual(activeProfile(store, 'Alice').player, expected);
});

const w19 = new URL('lazer-realm-wasm-r1/', data);
const standardRealm = new URL('fixtures/standard.realm', w19);
const hasRealm = !!process.env.V5_REFERENCE_ROOT || existsSync(standardRealm);
const fixtureOwner = 'V5 fixture';

if (hasRealm) test('W19 release is byte-identical to the manifest and parses the official Realm 24 sample by pages', async () => {
  const manifest = JSON.parse(readFileSync(new URL('dist/manifest.json', w19)));
  const original = readFileSync(new URL('dist/realm-reader.mjs', w19));
  const module = await loadRealmReader();
  assert.deepEqual(Object.keys(module).sort(), manifest.exports.slice().sort());
  assert.equal(original.length, 36134);
  assert.equal(original.length, manifest.files[manifest.entry].bytes);
  assert.equal(digest(original, 'sha256'), manifest.files[manifest.entry].sha256);
  for (const file of [releaseSource('vendor/realm-reader.mjs'), new URL('vendor/realm-reader.mjs', release)]) {
    assert.ok(original.equals(readFileSync(file)));
  }
  const bytes = readFileSync(standardRealm);
  assert.equal(digest(bytes, 'sha256'), '45e3651f18249e68b1e6485ebd701555240f020df0e4b546fdde2d19e8e74557');
  assert.equal(module.isRealmFileHeader(bytes.subarray(0, 24)), true);
  // File.slice() must be used, even when the database would fit in a single page.
  class PagedFile extends File { arrayBuffer() { throw Error('Unexpected whole-database allocation'); } }
  const file = new PagedFile([bytes], 'standard.realm');
  const raw = await module.readLazerClientRealm(file);
  assert.deepEqual([raw.formatVersion, raw.totalScores, raw.maniaScores.length], [24, 17, 14]);
  const eligible = raw.maniaScores.filter(r => r.passed === true && !r.deleted && r.keys === 4);
  assert.equal(eligible.length, 11);
  const parsed = await parseLocalDb(file);
  assert.deepEqual(parsed, await parseLocalDb(bytes));
  assert.deepEqual(parsed, { kind: 'lazer', total: 17, integrity: 'complete', stopOffset: null, completeCount: 11, damagedCount: 0,
    warnings: raw.warnings, scores: eligible.map(r => ({
    player: r.playerName, md5: r.beatmapMd5, at: r.dateUtcMs, acc: r.accuracyV1 * 100, rate: r.rate,
    beatmapFileHash: r.beatmapFileHash,
  })) });
  for (const [i, r] of eligible.entries()) {
    const { perfect, great, good, ok, meh, miss } = r.stats;
    near(parsed.scores[i].acc, scoreV1Acc({ geki: perfect, 300: great, katu: good, 100: ok, 50: meh, 0: miss }));
    assert.notEqual(parsed.scores[i].acc, r.accuracyRaw * 100);
  }
  assert.deepEqual(parsed.scores.map(s => s.rate), [1, 1.25, 1.5, 1, 1.5, .85, .75, 1.15, 1.4, 1, 1.25]);
});

if (hasRealm) test('W19 standard.realm → exact W8 hashes → 3 P1 samples → recency, calibration and lossless reset', async () => {
  const file = new File([readFileSync(standardRealm)], 'standard.realm');
  const table = await lookup();
  const matched = matchScores(await parseLocalDb(file), table);
  assert.deepEqual(matched.accounts[0], { name: fixtureOwner, count: 3, missing: 0, custom: 0, unranked: 0, refined: 0 });
  assert.deepEqual(matched.accounts.slice(1).map(a => [a.count, a.missing]), [[0, 3], [0, 2], [0, 2], [0, 1]]);
  const rows = matched.groups.get(fixtureOwner.toLowerCase());
  assert.deepEqual(rows.map(r => table.get({ md5: r.md5 }).beatmap_id), [193127, 193128, 193129]);
  assert.deepEqual(rows.map(r => r.rate), [1, 1.25, 1.5]);
  const fitted = fitAccount(matched, fixtureOwner);
  const { profile, summary } = fitted;
  assert.deepEqual(profile.player, solvePlayer(P, rows));
  near(profile.player.theta, 3.6839710270126482);
  near(profile.player.beta, -.0818066190725419);
  [.00281042885293594, -.004584710135048391, .0976232611655233, .001253710365380311]
    .forEach((expected, i) => near(profile.player.u[i], expected));
  assert.deepEqual(summary, { kind: 'lazer', total: 17, matched: 3, lastPlayUtcMs: 1755389065037,
    integrity: 'complete', stopOffset: null, completeCount: 3, fitCount: 3, pendingCount: 0,
    peakTheta: profile.player.theta, peakIndex: 0, peakDate: '2025-08-17' });
  const messages = [];
  const worker = createDbHandler({ post: msg => messages.push(msg), catalogue: lookup, cache: memoryRatings() });
  await worker({ type: 'open', file });
  await worker({ type: 'fit', name: fixtureOwner });
  assert.deepEqual(messages, [{ type: 'accounts', accounts: matched.accounts, kind: 'lazer', total: 17, cacheFailed: false,
    integrity: 'complete', stopOffset: null, completeCount: 11,
    warnings: matched.warnings },
    { type: 'fit', ...fitted }]);
  const { store, db } = memory();
  configure(store, { precisionMode: true });
  useDatabase(store, fixtureOwner, profile, summary);
  const read = () => activeProfile(store, fixtureOwner);
  const before = read();
  assert.ok(before.away >= 14);
  assert.equal(before.lastPlayUtcMs, summary.lastPlayUtcMs);
  assert.equal(activeProfile(store, 'Alice').player, null);
  assert.ok(!JSON.stringify([...db]).includes(w8Hash));
  setCalibration(store, fixtureOwner, { mode: 'manual', samples: [{ star_pub: 3.6, acc: 94 }] });
  const after = read();
  assert.equal(after.away, 0);
  assert.notEqual(after.player.theta, before.player.theta);
  assert.deepEqual(after.player.u, before.player.u);
  assert.equal(after.player.beta, before.player.beta);
  resetCalibration(store, fixtureOwner);
  assert.deepEqual(read(), before);
});

test('tosu ships the same account rules as the website and merges offline plays in either order', async () => {
  const webRules = readFileSync(new URL('../docs/tizhi/js/v5-accounts.js', import.meta.url), 'utf8');
  assert.ok(source('local-db.js').includes(webRules.trim()));
  const table = await lookup();
  const offline = [null, -1, 0, 1].map(id => ({ name: ' aLiCe ', id }));
  const user = { name: 'Alice', id: 2 };
  for (const rows of [offline, [user, ...offline], [...offline, user]]) {
    const parsed = await parseLocalDb(scoreRealm(rows));
    const matched = matchScores(parsed, table);
    assert.equal(matched.accounts.length, 1);
    assert.equal(matched.accounts[0].count, rows.length);
    if (rows.includes(user)) assert.equal(matched.accounts[0].name, 'Alice');
    assert.equal(fitAccount(matched, 'alice').summary.matched, rows.length);
    assert.doesNotMatch(parsed.warnings.join(' '), /多个在线/);
  }
  const maniaScores = ['', '2', '1'].map((playerOnlineId, i) => ({
    playerName: 'Alice', playerOnlineId, rate: 1, mods: [], accuracyV1: .99, keys: 4, passed: true,
    beatmapMd5: w8Hash, dateUtcMs: now - i,
  }));
  const parsed = parseRealmScores({ totalScores: 3, maniaScores });
  assert.deepEqual(parsed.scores.map(p => p.player), Array(3).fill('Alice'));
});

test('tosu splits conflicting IDs before dedupe and sends the choice and warning to setup without score rows', async () => {
  const table = await lookup();
  const alice = { name: 'Alice', id: 2, time: 0 };
  const samePlay = { name: 'ALICE', id: 9876, time: 0 };
  const extra = { ...samePlay, time: 1, stats: '{"perfect":400,"miss":54}' };
  for (const offline of [[], [{ name:'alice', id:1, time:0 }, { name:'ALIce', id:null, time:2 }]]) {
    const expected = { 'Alice (#2)': 1, 'Alice (#9876)': 2 };
    if (offline.length) expected['Alice (离线/无ID)'] = 2;
    for (const rows of [[...offline, samePlay, extra, alice, alice], [alice, alice, extra, samePlay, ...offline]]) {
      const file = scoreRealm(rows);
      const matched = matchScores(await parseLocalDb(file), table);
      assert.deepEqual(Object.fromEntries(matched.accounts.map(a => [a.name, a.count])), expected);
      assert.deepEqual(matched.groups.get('alice (#2)').map(r => r.acc), [100]);
      assert.ok(matched.groups.get('alice (#9876)').some(r => r.acc < 90));
      assert.throws(() => fitAccount(matched, 'Alice'), /没有可用于估算/);
      const messages = [];
      const worker = createDbHandler({ post: m => messages.push(m), catalogue: lookup, cache: memoryRatings() });
      await worker({ type: 'open', file });
      await worker({ type: 'fit', name: 'Alice (#2)' });
      assert.deepEqual(messages[0].accounts, matched.accounts);
      assert.match(messages[0].warnings.join(' '), /同名.*在线 ID.*选择/);
      assert.equal(messages[0].warnings.join(' ').includes('离线/无ID'), !!offline.length);
      assert.equal(messages[1].summary.matched, 1);
      assert.doesNotMatch(JSON.stringify(messages), /"scores"|"acc"|md5|dateUtcMs/);
    }
  }
});

test('tosu keeps Guest and valid plays when neighbours have bad names, accuracy, mods or statistics', async () => {
  const parsed = await parseLocalDb(scoreRealm([
    { id: 2 }, { id: 77, accuracy: 1.0000001 }, { mods:'{' }, { stats:'[' }, { max:'oops' },
    { name:' ' }, { name:'Guest', id:0 }, { id: 55, mods:'["RD"]' },
  ]));
  assert.deepEqual(parsed.scores.map(p => p.player), ['Name', 'Guest']);
  assert.match(parsed.warnings.join(' '), /跳过 4 条原始准度.*跳过 2 条玩家名/);
  await assert.rejects(parseLocalDb(scoreRealm([{ id: 2 }, { stats:'[', userLink:88 }])), /无法读取/);
});

test('W19 T-DB preflight, strict pass/keys/deletion gates, nulls, speed_change and separate accounts', async () => {
  const table = await lookup();
  const header = Buffer.alloc(24);
  header.write('T-DB', 16);
  header[20] = 24;
  const file = new File([header], 'client.realm');
  const base = { playerName: 'Alice', keys: 4, passed: true, deleted: false, beatmapMd5: w8Hash, dateUtcMs: now,
    rate: 1.15, accuracyRaw: .01, accuracyV1: 950 / 1800, mods: [{ acronym: 'NC', settings: { speed_change: 1.15 } }] };
  const bob = { ...base, playerName: 'Bob', rate: .85, accuracyV1: 800 / 900,
    mods: [{ Acronym: 'DC', Settings: { SpeedChange: .85 } }] };
  const bad = [{ passed: false }, { passed: null }, { passed: 1 }, { deleted: true }, { keys: 7 }, { keys: null },
    { rate: null }, { rate: 3 }, { accuracyV1: null }, { accuracyV1: 92 }, { dateUtcMs: now + 1 },
    { dateUtcMs: null }, { beatmapMd5: null }, { playerName: '' }, { mods: ['DT', 'HT'] }, { mods: ['HR'] }];
  const maniaScores = [base, base, bob, ...bad.map(v => ({ ...base, playerName: 'Excluded', ...v }))];
  let calls = 0;
  const { isRealmFileHeader } = await loadRealmReader();
  const load = async () => ({ isRealmFileHeader, async readLazerClientRealm(input) {
    calls++;
    assert.equal(input, file);
    return { totalScores: maniaScores.length, maniaScores };
  } });
  const opts = { now, loadRealmReader: load };
  await assert.rejects(parseLocalDb(new File([Buffer.alloc(64)], 'client.realm'), opts), /T-DB/);
  await assert.rejects(parseLocalDb(file, { loadRealmReader: async () => ({}) }), /readLazerClientRealm/);
  await assert.rejects(parseLocalDb(header.subarray(0, 20), opts), /版本/);
  await assert.rejects(parseLocalDb(file), /无法读取/);
  assert.equal(calls, 0);
  const parsed = await parseLocalDb(file, opts);
  assert.equal(calls, 1);
  assert.deepEqual(parsed.scores.map(r => r.rate), [1.15, .85]);
  near(parsed.scores[0].acc, 950 / 18);
  near(parsed.scores[1].acc, 800 / 9);
  assert.equal(parsed.damagedCount, 6);
  assert.throws(() => matchScores(parsed, table), /没读全/);
  const clean = parseRealmScores({totalScores:3, maniaScores:[base, base, bob]}, {now});
  assert.deepEqual(clean.scores, parsed.scores);
  const matched = matchScores(clean, table);
  const chart = table.get({ md5: w8Hash });
  const alice = matched.groups.get('alice')[0], otherPlayer = matched.groups.get('bob')[0];
  near(publicLevel(alice.star_hm), chart.nm[0] * .4 + chart.stars[3] * .6);
  near(publicLevel(otherPlayer.star_hm), chart.stars[1] * .6 + chart.nm[0] * .4);
  assert.deepEqual(fitAccount(matched, 'Bob').profile.player, solvePlayer(P, [otherPlayer]));
  assert.deepEqual(fitAccount(matched, 'Alice').profile.player, solvePlayer(P, [alice]));
});

test('database worker returns only counts and fitted parameters, suppresses stale responses and raw errors', async () => {
  const messages = [], slow = Promise.withResolvers();
  const handle = createDbHandler({ post: m => messages.push(m), catalogue: lookup, open(file) {
    if (file === 'slow') return slow.promise;
    if (file === 'broken') throw Error('private path and raw scores');
    return parseLocalDb(file);
  } });
  const late = handle({ type: 'open', file: 'slow' });
  await handle({ type: 'open', file: stableDb([{}, { player: 'Bob' }]) });
  slow.resolve(parseScoresDb(stableDb([{ player: 'Eve' }])));
  await late;
  await handle({ type: 'fit', name: 'Alice' });
  await handle({ type: 'open', file: 'broken' });
  assert.deepEqual(messages.map(x => x.type), ['accounts', 'fit', 'error']);
  assert.equal(messages[1].summary.matched, 1);
  assert.doesNotMatch(JSON.stringify(messages), /private|md5|Eve|"acc"|"scores"|"rows"/);
  assert.ok(!JSON.stringify(messages).includes(w8Hash));
});

test('recency uses full UTC days, configurable inclusive threshold, no undated or future alerts', () => {
  assert.equal(daysAway(now - 14 * dayMs + 1, undefined, now), 0);
  assert.equal(daysAway(now - 14 * dayMs, undefined, now), 14);
  assert.equal(daysAway(now - 28 * dayMs, 29, now), 0);
  assert.equal(daysAway(now - 28 * dayMs, 28, now), 28);
  for (const x of [now + 1, NaN, 0, null, undefined]) assert.equal(daysAway(x, 1, now), 0);
  const { store } = memory();
  useProfile(store, 'Alice', JSON.parse(downloadText(solvePlayer(P, GOLD.history))));
  assert.equal(activeProfile(store, 'Alice').away, 0);
  const at = Date.now() - 28 * dayMs;
  addScore(store, { ...readResult(frame(7)), at }, result);
  assert.equal(activeProfile(store, 'Alice').away, 28);
  configure(store, { awayDays: 29 });
  assert.equal(activeProfile(store, 'Alice').away, 0);
  configure(store, { awayDays: 0 });
  assert.equal(settings(store).awayDays, 14);
});

test('1–3 P1 observations move theta monotonically toward current form, freezing four axes, beta and public rows', () => {
  const historical = solvePlayer(P, GOLD.history);
  const base = structuredClone(historical);
  const before = cardView({ current: selection(frame()), entry }, { player: base, danScale });
  const chart = { ...result, star_hm: base.theta, s: 1.27 };
  for (const delta of [-.35, .35]) {
    const target = offsetPlayer(base, delta);
    const ratings = [chart, { star_pub: publicLevel(base.theta) }, { ...chart, v: chart.v.map(x => -x) }];
    const samples = ratings.map(r => ({ ...r, acc: 100 * predict(P, target, r) }));
    let error = Math.abs(delta);
    for (let i = 1; i <= 3; i++) {
      const current = recalibrate(base, samples.slice(0, i));
      const shift = publicLevel(current.theta) - publicLevel(base.theta);
      near(shift, delta * i / (i + .30));
      assert.ok(Math.abs(shift - delta) < error);
      error = Math.abs(shift - delta);
      assert.deepEqual({ ...current, theta: base.theta }, base);
      const view = cardView({ current: selection(frame()), entry }, { player: current, danScale });
      assert.deepEqual([view.star, view.dan, view.tier, view.theme], [before.star, before.dan, before.tier, before.theme]);
    }
    assert.ok(error < .04);
  }
  const fail = { ...chart, acc: 0 };
  const steady = { ...chart, acc: predict(P, base, chart) * 100 };
  const change = rows => Math.abs((recalibrate(base, rows).theta - base.theta) * P.pub_scale_a);
  assert.ok(change([fail]) <= .600001);
  assert.ok(change([fail, steady, steady]) < .1);
  assert.deepEqual(base, historical);
  for (const bad of [[], [fail, fail, fail, fail], [{ star_pub: 6, acc: 101 }], [{ acc: 98 }]]) {
    assert.throws(() => recalibrate(base, bad));
  }
  for (const n of [-1.5, 0, 1.5]) near(offsetPlayer(base, n).theta, base.theta + n / P.pub_scale_a);
  for (const n of [-1.51, 1.51, NaN]) assert.throws(() => offsetPlayer(base, n));
});

test('local 14-day peak survives calibration and anonymous transfer without revealing its day or node', () => {
  const { store } = memory();
  const chart = { star_hm: 5, s: 1, v: [.2, .3, .5, -.2] };
  const rows = [92, 99, 88].map((acc, i) => ({ owner: 'Alice', id: 'id:' + i, acc, rate: 1,
    at: Date.UTC(2025, i * 3, 9), checksum: String(i).padStart(32, '0') }));
  for (const row of rows) assert.ok(addScore(store, row, chart));
  const fit = fitProfile(rows.map(r => ({ ...chart, at: r.at, acc: r.acc / 100, md5: r.checksum })), P, { history: true });
  const peak = publicLevel(fit.history[1].level);
  assert.ok(peak > publicLevel(fit.level));
  const read = () => activeProfile(store, 'Alice');
  const before = read();
  assert.equal(before.peakIndex, 1);
  assert.equal(before.peakDate, '2025-04-09');
  assert.equal(before.peakLevelPub, peak);
  setCalibration(store, 'Alice', { mode: 'offset', offset: -.5 });
  const lower = read();
  assert.ok(lower.player.theta < before.player.theta);
  assert.equal(lower.peakIndex, 1);
  assert.equal(lower.peakDate, before.peakDate);
  assert.equal(lower.peakLevelPub, peak);
  const oldCal = { ...lower.calibration, peakDate: undefined, peakIndex: undefined };
  const legacyStore = { get: k => k.includes('|calibration|regular|') ? oldCal : store.get(k) };
  assert.equal(activeProfile(legacyStore, 'Alice').peakDate, before.peakDate);
  const text = downloadText(lower.player, lower);
  assert.doesNotMatch(text, /Alice|md5|timestamp|peakDate|peakIndex|2025-04-09|calibrat|history/);
  const file = parseProfile(text);
  assert.equal(file.peakStarPub, peak);
  assert.equal(file.peakMonth, '2025-04');
  useProfile(store, 'Bob', file);
  setCalibration(store, 'Bob', { mode: 'offset', offset: .25 });
  const imported = activeProfile(store, 'Bob');
  assert.equal(imported.peakLevelPub, peak);
  assert.equal(imported.peakMonth, file.peakMonth);
  assert.equal(imported.peakDate, undefined);
  assert.equal(imported.away, 0);
  near(imported.calibration.deltaLevel, publicLevel(imported.player.theta) - peak);
  useProfile(store, 'Bob', JSON.parse(downloadText(lower.player)));
  assert.equal(activeProfile(store, 'Bob').peakLevelPub, undefined);
  resetCalibration(store, 'Alice');
  assert.deepEqual(read(), before);
});

test('manual, slider and automatic fits use the original baseline and report the historical peak, reset is lossless', () => {
  const { db, store } = memory();
  const baseline = solvePlayer(P, GOLD.history);
  const profile = JSON.parse(downloadText(baseline));
  configure(store, { precisionMode: true });
  const peakTheta = baseline.theta + .25;
  useDatabase(store, 'Alice', profile, { kind: 'stable', total: 5000, matched: baseline.n,
    integrity: 'complete', stopOffset: null, completeCount: baseline.n, fitCount: baseline.n, pendingCount: 0,
    lastPlayUtcMs: now - 28 * dayMs, peakTheta });
  const read = () => activeProfile(store, 'Alice');
  const original = read(), raw = [...db.entries()];
  setCalibration(store, 'Alice', { mode: 'manual', samples: [{ star_pub: 5.5, acc: 95, secret: 'raw' }] }, now);
  assert.equal(read().calibration.calibratedAt, now);
  assert.equal(read().lastPlayUtcMs, now);
  assert.deepEqual(read().calibration.samples, [{ star_pub: 5.5, acc: 95 }]);
  for (const shift of [.3, -.35, 1.5]) {
    setCalibration(store, 'Alice', { mode: 'offset', offset: shift }, now);
    assert.deepEqual(read().player, offsetPlayer(baseline, shift));
    near(read().calibration.deltaLevel, shift - .25 * P.pub_scale_a);
  }
  setCalibration(store, 'Alice', { mode: 'auto' }, now);
  assert.equal(read().calibration.active, true);
  assert.deepEqual(read().player, baseline);
  assert.equal(activeProfile(store, 'Bob').calibration, null);
  configure(store, { precisionMode: false });
  assert.equal(read().calibration, null);
  configure(store, { precisionMode: true });
  resetCalibration(store, 'Alice');
  assert.deepEqual(read(), original);
  for (const [key, value] of raw) assert.equal(db.get(key), value);
  assert.equal(downloadText(read().player), downloadText(baseline));
});

test('live calibration ignores replays, duplicates and corrections, stops at three even with automatic history off', async () => {
  const { store, storage, readerOptions } = rig(), clock = fakeClock();
  const second = localStore(storage);
  const read = () => activeProfile(store, 'Alice');
  store.set(CACHE_KEY, [[selection(frame()).key, entry]]);
  addScore(store, { ...readResult(frame(7), { now }), at: now - 30 * dayMs }, result);
  configure(store, { autoRecord: false });
  const original = read();
  setCalibration(store, 'Alice', { mode: 'auto' }, now);
  const views = [];
  const app = createCounter({ readerOptions, store, draw: v => views.push(v), recorderOptions: { clock, now: () => now } });
  const resultFrame = (i, rs = {}) => frame(7, { rs: { scoreId: 1000 + i, ...rs } });
  const play = (i, rs) => { app.frame(frame()); app.frame(frame(2)); app.frame(resultFrame(i, rs)); app.frame(frame()); };
  play(1, { isReplay: true });
  play(1, { hits: { geki: 3 } });
  play(1, { playerName: 'Bob' });
  play(1, { failed: true });
  assert.equal(read().calibration.samples.length, 0);
  for (let i = 1; i <= 3; i++) {
    play(i);
    assert.equal(read().calibration.samples.length, i);
    assert.equal(read().calibration.active, i < 3);
    assert.equal(read().plays, original.plays);
    assert.deepEqual(read().player.u, original.player.u);
    assert.equal(read().player.beta, original.player.beta);
    assert.equal(recordResult(second, readResult(resultFrame(i), { now }), result), false);
  }
  const done = read();
  play(4);
  assert.deepEqual(read(), done);
  assert.ok(views.some(v => v.reminder === '校准 1/3' && v.dan === result.z_dan_pub.toFixed(2)));
  resetCalibration(store, 'Alice');
  assert.deepEqual(read(), original);
  setCalibration(store, 'Alice', { mode: 'auto' }, now);
  app.refresh();
  app.frame(frame(2)); app.frame(resultFrame(5));
  await clock.fire();
  assert.equal(read().calibration.samples.length, 1);
  app.frame(resultFrame(5, { grade: 'F' }));
  assert.equal(read().calibration.samples.length, 0);
  play(6);
  finishCalibration(store, 'Alice');
  assert.equal(read().calibration.active, false);
  assert.equal(read().calibration.samples.length, 1);
  resetCalibration(store, 'Alice');
  assert.deepEqual(read(), original);
  app.offline();
});

test('live lazer judgements enter only an explicitly armed calibration, with the selected custom rate', () => {
  const mods = { array: [{ acronym: 'DT', settings: { speed_change: 1.15 } }] };
  const f = frame(7, { mods, client: 'lazer', rs: { hits: { perfect: 1, great: 1, good: 1, miss: 1 } } });
  assert.equal(readResult(f), null);
  const r = readResult(f, { objectCount: 4, calibrating: true });
  assert.equal(r.rate, 1.15);
  near(r.acc, 800 / 12);
  assert.equal(readResult(f, { objectCount: 5, calibrating: true }), null);
});

// TOSU_V5_CHROME=1 runs the released files in an isolated Chrome profile.
// TOSU_V5_SCREENSHOT=1 also captures the real standard.realm import.
if (process.env.TOSU_V5_CHROME === '1') test('Chrome · offline tosu, stable, live calibration and W19 standard.realm drag/drop', async () => {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const { mkdtempSync, realpathSync, rmSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  assert.ok(existsSync(chrome), 'Set CHROME_PATH to a Chrome executable');
  const fixtures = realpathSync(url('fixtures/'));
  const sockets = new Set(), unexpected = [];
  let readerRequests = 0, initial = frame();
  const files = new Set(readdirSync(release, { recursive: true }).map(s => '/' + s.replaceAll('\\', '/')));
  const mime = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript',
    mjs: 'text/javascript', wasm: 'application/wasm', json: 'application/json' };
  const server = createServer((req, res) => {
    const path = req.url;
    if (req.method === 'GET') {
      if (path === '/') {
        res.setHeader('Content-Type', mime.html);
        return res.end('<!doctype html><link rel="icon" href="data:,">' +
          '<iframe id="settings" width="360" height="850" src="setup.html"></iframe>' +
          '<iframe id="overlay" width="460" height="124" src="index.html"></iframe>');
      }
      if (path === '/files/beatmap/file?k=' + md5 + '&try=0') return res.end(osu);
      if (path === '/vendor/realm-reader.mjs') {
        readerRequests++;
        // Exercise the host's octet-stream fallback using the packaged W19 bytes.
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.end(readFileSync(new URL('vendor/realm-reader.mjs', release)));
      }
      const file = path === '/index.html?preview=1' ? '/index.html' : path;
      if (files.has(file) && file.includes('.')) {
        res.setHeader('Content-Type', mime[file.split('.').at(-1)] || 'application/octet-stream');
        return res.end(readFileSync(new URL(file.slice(1), release)));
      }
    }
    unexpected.push(req.method + ' ' + path);
    res.writeHead(404).end();
  });
  function send(socket, data) {
    const payload = Buffer.from(JSON.stringify(data));
    assert.ok(payload.length >= 126 && payload.length < 65536);
    socket.write(Buffer.concat([Buffer.from([129, 126, payload.length >> 8, payload.length & 255]), payload]));
  }
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/websocket/v2') { unexpected.push(req.url); return socket.destroy(); }
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.on('data', buf => {
      if ((buf[0] & 15) < 8) unexpected.push('outbound WebSocket data');
      if ((buf[0] & 15) === 8) socket.end(Buffer.from([136, 0]));
    });
    send(socket, initial);
  });

  const dir = mkdtempSync(join(fixtures, 'tmp-chrome-'));
  let child, exited, cdp, browser, session;
  async function until(probe, description) {
    const limit = Date.now() + 15000;
    while (Date.now() < limit && (browser ? browser.isConnected() : child.exitCode === null)) {
      const value = await probe();
      if (value) return value;
      await sleep(60);
    }
    throw Error('Chrome timeout: ' + description);
  }
  async function launch(origin) {
    // Use the same pipe transport as the web tests on hosts where the
    // standalone Chrome renderer crashes before the first navigation.
    if (process.env.V5_PLAYWRIGHT_MODULE) {
      const {createRequire} = await import('node:module');
      const {chromium} = createRequire(import.meta.url)(process.env.V5_PLAYWRIGHT_MODULE);
      browser = await chromium.launch({executablePath:chrome, headless:true,
        args:['--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
      const page = await browser.newPage();
      session = await page.context().newCDPSession(page);
      await page.goto(origin);
      return;
    }
    child = spawn(chrome, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-background-networking', '--disable-component-update', '--disable-extensions', '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--remote-debugging-port=0',
      '--disable-crashpad-for-testing', '--disable-crash-reporter', '--disable-background-timer-throttling',
      '--user-data-dir=' + dir, origin], { windowsHide: true, stdio: 'ignore', cwd: dir,
        env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir } });
    exited = once(child, 'exit').catch(() => {});
    const portFile = join(dir, 'DevToolsActivePort');
    const port = await until(() => existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0]), 'startup');
    const page = await until(async () => {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
      return list.find(t => t.type === 'page' && t.url === origin);
    }, 'test page');
    cdp = new WebSocket(page.webSocketDebuggerUrl);
    await once(cdp, 'open', { signal: AbortSignal.timeout(5000) });
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port + '/';
    await launch(origin);
    let serial = 0;
    async function command(method, params) {
      if (session) {
        const result = await session.send(method, params);
        if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
        return result;
      }
      const id = ++serial;
      const { promise, resolve, reject } = Promise.withResolvers();
      const timer = setTimeout(() => reject(Error('Chrome script timeout')), 5000);
      cdp.onmessage = event => {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        if (msg.error || msg.result.exceptionDetails) reject(Error(JSON.stringify(msg.error || msg.result.exceptionDetails)));
        else resolve(msg.result);
      };
      cdp.send(JSON.stringify({ id, method, params }));
      return promise.finally(() => clearTimeout(timer));
    }
    const evaluate = async expression => (await command('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true })).result.value;
    const wait = expression => until(() => evaluate(expression), expression).catch(async error => {
      const status = await evaluate(`['state', 'dbStatus', 'dbSummary', 'scanStatus', 'awayHint', 'calStatus', 'status'].map(id =>
        window.ui?.(id)?.textContent ?? window.card?.(id)?.textContent)`).catch(() => []);
      throw Error(error.message + ' ' + JSON.stringify({ status, unexpected }));
    });
    await wait("document.readyState === 'complete' && !!document.getElementById('settings')");
    await evaluate(`(async () => {
      const { activeProfile } = await import(location.origin + '/profiles.js');
      const { localStore } = await import(location.origin + '/storage.js');
      window.profile = () => activeProfile(localStore(), 'Alice');
      window.ui = id => document.getElementById('settings').contentDocument.getElementById(id);
      window.card = id => document.getElementById('overlay').contentDocument.getElementById(id);
      window.stars = () => [card('star').textContent, card('dan').textContent];
    })()`);
    await wait("ui('state').textContent.includes('Alice') && stars().every(s => /^\\d+\\.\\d+$/.test(s))");
    assert.equal(sockets.size, 2, 'preview must not open its own socket');
    assert.ok(await evaluate("!ui('precisionMode').checked && ui('dbPanel').hidden"));
    const originalStars = await evaluate('stars()');
    const hash = '2af9474cdc00229d9cbc30b7a5d9dd57';
    const binary = stableDb(['Alice', 'Bob'].map(player => ({ player, md5: hash, at: Date.now() - 28 * 86400000 - 10000 })));
    await evaluate(`(() => {
      ui('precisionMode').click();
      const dt = new DataTransfer();
      window.dbFixture = new File([Uint8Array.from(atob('${binary.toString('base64')}'), c => c.charCodeAt(0))], 'scores.db');
      dt.items.add(dbFixture);
      ui('dbDrop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    })()`);
    await wait("!ui('dbPanel').hidden && !ui('dbChoose').hidden && !ui('dbApply').disabled");
    assert.ok(await evaluate("ui('dbAccount').length === 2 && ui('dbAccount').selectedOptions[0].text.includes('Alice')"));
    await evaluate("ui('dbApply').click()");
    await wait("!ui('awayHint').hidden && ui('awayHint').textContent.includes('28') && !!card('acc').textContent");
    await wait("card('reminder').textContent.includes('可校准') && !card('rank').hidden");
    assert.ok(await evaluate(`!JSON.stringify(localStorage).includes('${hash}') && !JSON.stringify(localStorage).includes('Bob')`));
    const baseline = await evaluate('profile().player');
    // Mock the picker with a browser-local handle. Exercise real permission,
    // File, Worker and IndexedDB paths without an OS file dialog.
    await evaluate(`(async () => {
      const w = ui('dbPick').ownerDocument.defaultView;
      const dir = await w.navigator.storage.getDirectory();
      const handle = await dir.getFileHandle('scores.db', {create:true});
      const writer = await handle.createWritable();
      await writer.write(dbFixture);
      await writer.close();
      w.showOpenFilePicker = async () => [handle];
      ui('dbPick').click();
    })()`);
    await wait("!ui('dbReload').hidden && !ui('dbChoose').hidden");
    await evaluate("ui('dbApply').click()");
    await wait("ui('dbChoose').hidden && ui('dbStatus').textContent.includes('已更新')");
    await evaluate("ui('dbReload').click()");
    await wait("!ui('dbChoose').hidden && ui('dbAccount').value === 'Alice'");
    await evaluate("ui('precisionMode').click()");
    assert.equal(await evaluate('profile().player'), null);
    await evaluate("ui('precisionMode').click()");
    await wait("!ui('dbReload').hidden && ui('dbChoose').hidden");
    assert.deepEqual(await evaluate('profile().player'), baseline);
    await evaluate("ui('calOffset').value = '-0.35'; ui('calOffset').dispatchEvent(new Event('input'))");
    near(await evaluate('profile().player.theta'), baseline.theta - .35 / P.pub_scale_a);
    await evaluate("ui('calReset').click()");
    assert.deepEqual(await evaluate('profile().player'), baseline);
    await evaluate(`(() => {
      ui('calManual').open = true;
      for (const [id, value] of [['calStar1', '5.50'], ['calAcc1', '95.25']]) {
        ui(id).value = value;
        ui(id).dispatchEvent(new Event('input', { bubbles: true }));
      }
      ui('calApply').click();
    })()`);
    await wait('profile().calibration?.samples.length === 1');
    assert.deepEqual(await evaluate('profile().player.u'), baseline.u);
    await evaluate("ui('calReset').click()");
    assert.deepEqual(await evaluate('profile().player'), baseline);
    await evaluate(`(() => {
      ui('calManual').open = true;
      ui('calRows').querySelector('button').click();
      ui('calAcc1').value = '96.1';
      ui('calApply').click();
    })()`);
    await wait('profile().calibration?.samples[0].v.length === 4');
    await evaluate("ui('calReset').click()");
    await evaluate("ui('calStart').click()");
    await wait('profile().calibration?.active');
    for (let i = 1; i <= 3; i++) {
      for (const socket of sockets) {
        send(socket, frame(2));
        send(socket, frame(7, { rs: { createdAt: Date.now(), scoreId: 7000 + i } }));
      }
      await wait('profile().calibration.samples.length === ' + i);
      for (const socket of sockets) send(socket, frame(5));
      await wait("!ui('calReset').disabled");
    }
    await wait("!profile().calibration.active && ui('calStatus').textContent.includes('3')");
    assert.deepEqual(await evaluate('profile().player.u'), baseline.u);
    assert.deepEqual(await evaluate('stars()'), originalStars);
    const themes = new Set();
    for (let i = 0; i < 2; i++) {
      const [theme, overflow] = await evaluate(`(() => {
        ui('theme').click();
        const root = ui('theme').ownerDocument.documentElement;
        return [root.dataset.theme, root.scrollWidth - root.clientWidth];
      })()`);
      assert.equal(overflow, 0);
      themes.add(theme);
    }
    assert.deepEqual(themes, new Set(['dark', 'light']));
    assert.equal(await evaluate('profile().plays'), 0);
    assert.ok(await evaluate(`(async () => {
      const { predictionLine, cardView, renderCard } = await import('./card.js');
      const box = card('card'), row = card('prediction');
      box.classList.add('with-curve');
      if (box.offsetWidth !== 460 || box.offsetHeight !== 124) return false;
      for (const n of [2, 4]) for (const acc of [84, 89]) for (const kind of ['weakness_avoid', 'strength_absent']) {
        const delta = kind === 'weakness_avoid' ? 10.25 : -10.25;
        const prediction = predictionLine({ acc, gap: acc - 96, axis: 1, delta, kind }, n);
        renderCard({ ...cardView({}), prediction }, box.ownerDocument);
        if (row.scrollWidth > row.clientWidth || row.scrollHeight > row.clientHeight) return false;
      }
      return true;
    })()`), 'the main reason and both warnings must fit the compact OBS row');
    // A settings-only session must also work on a cold, custom-speed chart.
    await evaluate("document.getElementById('overlay').remove(); ui('calReset').click(); ui('calStart').click()");
    await until(() => sockets.size === 1, 'only the settings listener remains');
    const mods = { array: [{ acronym: 'DT', settings: { speed_change: 1.15 } }] };
    const [settingsSocket] = sockets;
    send(settingsSocket, frame(2, { mods, client: 'lazer' }));
    send(settingsSocket, frame(7, { mods, client: 'lazer', rs: { createdAt: Date.now(), scoreId: 8001 } }));
    await wait('profile().calibration?.samples.length === 1');
    send(settingsSocket, frame(5, { mods }));
    await evaluate("ui('calStart').click()");
    await wait('profile().calibration?.active === false');
    assert.equal(await evaluate('profile().plays'), 0);
    await evaluate("ui('calReset').click()");
    assert.deepEqual(await evaluate('profile().player'), baseline);
    assert.equal(readerRequests, 0);
    // Navigate to the real, top-level setup page with a fresh account. Chrome
    // drags the original fixture from disk, without a server route for it.
    await evaluate("ui('precisionMode').click()");
    initial = frame(5, { client: 'lazer', owner: fixtureOwner, checksum: '' });
    await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1600, deviceScaleFactor: 1.5, mobile: false });
    await command('Page.navigate', { url: origin + 'setup.html' });
    await wait("location.pathname === '/setup.html' && document.readyState === 'complete' && document.getElementById('state')?.textContent.includes('V5 fixture')");
    await until(() => sockets.size === 1 && !sockets.has(settingsSocket), 'lazer test socket');
    await evaluate(`(async () => {
      const { activeProfile } = await import('./profiles.js');
      const { localStore } = await import('./storage.js');
      window.profile = () => activeProfile(localStore(), 'V5 fixture');
      window.ui = id => document.getElementById(id);
      if (document.documentElement.dataset.theme !== 'dark') ui('theme').click();
    })()`);
    assert.ok(await evaluate("!ui('precisionMode').checked && ui('dbPanel').hidden && !profile().player"));
    const point = await evaluate(`(() => {
      ui('precisionMode').click();
      ui('dbDrop').scrollIntoView({block:'center'});
      const r = ui('dbDrop').getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + 15 };
    })()`);
    const drag = { items: [], files: [fileURLToPath(standardRealm)], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await command('Input.dispatchDragEvent', { type, ...point, data: drag });
    }
    await wait("!ui('dbChoose').hidden && ui('dbAccount').value === 'V5 fixture'");
    assert.equal(await evaluate("ui('dbAccount').selectedOptions[0].text"), 'V5 fixture · 3 局');
    assert.ok(await evaluate("!profile().player"));
    await evaluate("ui('dbApply').click()");
    await wait("profile().summary?.kind === 'lazer' && !ui('awayHint').hidden && ui('dbSummary').textContent.includes('3 局 / 全库 17 条')");
    const imported = await evaluate('profile()');
    const parsed = await parseLocalDb(readFileSync(standardRealm));
    const expected = fitAccount(matchScores(parsed, await lookup()), fixtureOwner);
    assert.deepEqual(imported.summary, expected.summary);
    near(imported.player.theta, expected.profile.player.theta);
    near(imported.player.beta, expected.profile.player.beta);
    imported.player.u.forEach((v, i) => near(v, expected.profile.player.u[i]));
    const stars = imported.player.u.map((u, i) => u * [.5061, .1912, .3886, .1879][i] * P.pub_scale_a);
    assert.deepEqual(await evaluate("Array.from(ui('axes').querySelectorAll('.axis b'), b => b.textContent)"),
      stars.map(v => Math.abs(v) < .005 ? '0.00★' : (v > 0 ? '+' : '') + v.toFixed(2) + '★'));
    assert.equal(await evaluate("ui('calLevel').textContent"), '3.49★');
    assert.ok(await evaluate("ui('awayHint').textContent.includes(profile().away + ' 天') && profile().away >= 14"));
    assert.equal(readerRequests, 1);
    assert.ok(await evaluate(`!JSON.stringify(localStorage).includes('${hash}') && !JSON.stringify(localStorage).includes('测试玩家')`));
    await evaluate("window.scrollTo(0, 0); document.fonts.ready.then(() => true)");
    await sleep(350);
    const layout = await evaluate(`(() => {
      const main = document.querySelector('main'), footer = document.querySelector('footer');
      const cards = ['.precision', '.calibration'].map(s => main.querySelector(s));
      return { width: innerWidth, height: Math.ceil(footer.getBoundingClientRect().bottom),
        intact: cards.every(c => c.scrollWidth <= c.clientWidth && c.getBoundingClientRect().bottom <= innerHeight) };
    })()`);
    assert.equal(layout.intact, true);
    if (process.env.TOSU_V5_SCREENSHOT === '1') {
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const folder = new URL('out/v5-ui-preview/tosu/', import.meta.url);
      mkdirSync(folder, { recursive: true });
      const { data } = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: layout.width, height: layout.height, scale: 1 } });
      writeFileSync(new URL('tosu-setup-localdb.png', folder), Buffer.from(data, 'base64'));
    }
    await evaluate("ui('calStart').click()");
    await wait('profile().calibration?.active');
    const [lazerSocket] = sockets;
    const play = { client: 'lazer', owner: fixtureOwner, mods };
    send(lazerSocket, frame(2, play));
    send(lazerSocket, frame(7, { ...play, rs: { createdAt: Date.now(), scoreId: 9001 } }));
    await wait('profile().calibration.samples.length === 1');
    send(lazerSocket, frame(5, play));
    await evaluate("ui('calStart').click()");
    await wait("!profile().calibration.active && ui('awayHint').hidden");
    const recalibrated = await evaluate('profile()');
    assert.notEqual(recalibrated.player.theta, imported.player.theta);
    assert.deepEqual(recalibrated.player.u, imported.player.u);
    assert.equal(recalibrated.player.beta, imported.player.beta);
    assert.equal(recalibrated.plays, 0);
    await evaluate("ui('calReset').click()");
    assert.deepEqual(await evaluate('profile()'), imported);
    send(lazerSocket, frame(5, { owner: 'Mika', checksum: '' }));
    await wait("ui('state').textContent.includes('Mika')");
    await chromeUnranked({ evaluate, command, wait });
    assert.deepEqual(unexpected, []);
  } finally {
    if (cdp?.readyState === WebSocket.OPEN) cdp.send(JSON.stringify({ id: 999999, method: 'Browser.close' }));
    cdp?.close();
    await browser?.close();
    if (child) {
      await Promise.race([exited, sleep(3500, null, { ref: false })]);
      if (child.exitCode === null) child.kill();
      await exited;
    }
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(dirname(realpathSync(dir)), fixtures);
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

// TOSU_V5_UNRANKED_SCREENSHOT=1 captures the actual post-merge setup page.
async function chromeUnranked({ evaluate, command, wait }) {
  const chart = spacing => osu.split('[HitObjects]')[0] + '[HitObjects]\n' +
    Array.from({ length: 720 }, (_, i) => (64 + i % 4 * 128) + ',192,' + (1000 + i * spacing) + ',1,0').join('\n');
  const a = chart(58), b = chart(83), c = chart(99);
  const fresh = Date.now() - dayMs;
  const stable = stableDb(Array.from({ length: 36 }, (_, i) => ({
    player: 'Mika', md5: [w8Hash, digest(a), digest(b)][i % 3], at: fresh - i * dayMs,
    mods: i % 4 === 1 ? 64 : 0, counts: [162, 7 + i % 7, 2, 509 - i % 7, 35, 5],
  })));
  await evaluate(`(async () => {
    const { activeProfile } = await import('./profiles.js');
    const { localStore } = await import('./storage.js');
    window.profile = () => activeProfile(localStore(), 'Mika');
    window.dropDb = (base64, name = 'scores.db') => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], name));
      ui('dbDrop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    };
    window.cachedRatings = async () => {
      const { createRatingCache } = await import('./unranked-cache.js');
      const local = createRatingCache();
      try { return Array.from(await local.getMany(${JSON.stringify([a, b].flatMap(text =>
        [1, 1.5].map(rate => ratingKey(digest(text), rate))))})); }
      finally { local.close(); }
    };
    window.authorizations = [];
    window.showDirectoryPicker = async () => {
      authorizations.push('native');
      throw new DOMException('Blocked under AppData', 'AbortError');
    };
    window.selectFolder = entries => {
      ui('scanFiles').onclick = event => {
        event.preventDefault();
        if (!entries) return ui('scanFiles').dispatchEvent(new Event('cancel'));
        const dt = new DataTransfer();
        for (const [path, text] of entries) {
          const file = new File([text], path.split('/').at(-1));
          Object.defineProperty(file, 'webkitRelativePath', { value: path });
          dt.items.add(file);
        }
        authorizations.push(entries[0][0].split('/')[0]);
        ui('scanFiles').files = dt.files;
        ui('scanFiles').dispatchEvent(new Event('change'));
      };
    };
    window.previewData = () => ['star', 'dan', 'acc'].map(id => ui('preview').contentDocument.getElementById(id).textContent);
    window.stableImport = () => dropDb('${stable.toString('base64')}');
    stableImport();
  })()`);
  await wait("!ui('unranked').hidden && ui('unrankedCount').textContent.includes('还有 24 局')");
  assert.deepEqual(await evaluate('authorizations'), []);
  assert.deepEqual(await evaluate('cachedRatings()'), []);
  assert.ok(await evaluate("ui('scanPlayed').checked && !ui('scanAll').checked && ui('scanFiles').webkitdirectory"));
  await evaluate("ui('dbApply').click()");
  await wait("profile().summary?.matched === 12 && !ui('scanPick').disabled");
  const before = await evaluate('[profile().player, previewData()]');
  await evaluate("selectFolder(null); ui('scanPick').click()");
  assert.ok(await evaluate("!ui('scanPick').disabled && ui('scanStop').hidden"));
  await evaluate(`selectFolder([['Songs/set/a.osu', ${JSON.stringify(a)}], ['Songs/set/b.osu', ${JSON.stringify(b)}],
    ['Songs/set/sound.mp3', 'ignored']]); ui('scanThreads').value = '2'; ui('scanPick').click()`);
  await wait("ui('scanStatus').textContent.includes('补算完成') && profile().summary?.unranked === 24");
  assert.deepEqual(await evaluate('authorizations'), ['Songs']);
  assert.ok(await evaluate("ui('dbSummary').textContent.includes('已采用 36 局（含本地 Unranked 24 局）')"));
  assert.ok(await evaluate("ui('scanStop').hidden && ui('scanProgress').position === 1 && ui('scanStatus').textContent.includes('项/秒')"));
  assert.ok(await evaluate("ui('axes').querySelectorAll('.axis').length === 4 && ui('calLevel').textContent.endsWith('★')"));
  const [player, preview] = await evaluate('[profile().player, previewData()]');
  assert.notDeepEqual(player.u, before[0].u);
  assert.notEqual(player.theta, before[0].theta);
  assert.notEqual(preview[2], before[1][2]);
  assert.deepEqual(preview.slice(0, 2), before[1].slice(0, 2));
  // Read the raw store as well. The public cache API would itself sanitize a
  // bad entry and therefore cannot establish the on-disk privacy guarantee.
  const saved = await evaluate(`(async () => {
    const request = r => new Promise((ok, fail) => {
      r.onsuccess = () => ok(r.result);
      r.onerror = () => fail(r.error);
    });
    const db = await request(indexedDB.open('osu-star-tosu-v5-ratings'));
    try {
      const store = db.transaction('out11').objectStore('out11');
      const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
      return keys.map((key, i) => [key, values[i]]);
    } finally { db.close(); }
  })()`);
  assert.equal(saved.length, 4);
  assert.deepEqual(saved, (await evaluate('cachedRatings()')).sort(([a], [b]) => a.localeCompare(b)));
  for (const [key, out11] of saved) {
    assert.ok(key.startsWith('v5-s17:') && out11.length === 11 && out11.every(Number.isFinite));
    assert.ok(!await evaluate(`JSON.stringify(localStorage).includes('${key.split(':')[1]}')`));
  }
  await evaluate("window.scrollTo(0, 0); document.fonts.ready.then(() => true)");
  const bounds = await evaluate(`({
    width: innerWidth, height: Math.ceil(document.querySelector('footer').getBoundingClientRect().bottom),
    fits: ['unranked', 'dbPanel'].every(id => ui(id).scrollWidth <= ui(id).clientWidth)
  })`);
  assert.equal(bounds.fits, true);
  if (process.env.TOSU_V5_UNRANKED_SCREENSHOT === '1') {
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const folder = new URL('out/v5-ui-preview/tosu/', import.meta.url);
    mkdirSync(folder, { recursive: true });
    const shot = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: bounds.width, height: bounds.height, scale: 1 } });
    writeFileSync(new URL('tosu-setup-unranked.png', folder), Buffer.from(shot.data, 'base64'));
  }
  await command('Emulation.setDeviceMetricsOverride', { width: 360, height: 860, deviceScaleFactor: 1, mobile: false });
  assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth"));
  await evaluate('stableImport()');
  await wait("!ui('dbChoose').hidden && ui('unrankedHint').textContent.includes('复用本地缓存 24 局')");
  await evaluate("ui('dbApply').click()");
  await wait("ui('dbChoose').hidden && profile().summary?.matched === 36");
  assert.deepEqual(await evaluate('profile().player'), player);
  assert.deepEqual(await evaluate('authorizations'), ['Songs']);
  // Request more than two IDB batches and ensure malformed stored arrays
  // cannot be used on a future import.
  assert.deepEqual(await evaluate(`(async () => {
    const { createRatingCache, ratingKey } = await import('./unranked-cache.js');
    const keys = Array.from({length: 1060}, (_, i) => ratingKey(i.toString(16).padStart(32, '0'), 1));
    const conn = indexedDB.open('osu-star-tosu-v5-ratings');
    const db = await new Promise(resolve => conn.onsuccess = () => resolve(conn.result));
    const tx = db.transaction('out11', 'readwrite'), store = tx.objectStore('out11');
    store.put([1,2], keys[0]);
    store.put(${JSON.stringify(out)}, keys[1025]);
    await new Promise(resolve => tx.oncomplete = resolve);
    db.close();
    const cache = createRatingCache();
    try { return Array.from((await cache.getMany(keys)).keys()); }
    finally { cache.close(); }
  })()`), [ratingKey((1025).toString(16).padStart(32, '0'), 1)]);

  // Rebind one SDK fixture chart in memory, keeping Realm field widths and
  // object links intact. The real W19 reader must recover the custom clock.
  const realmBytes = readFileSync(standardRealm);
  const raw = await (await loadRealmReader()).readLazerClientRealm(realmBytes);
  const row = raw.maniaScores.find(r => r.rate === 1.15);
  const sha = digest(c, 'sha256');
  for (const [old, value] of [[row.beatmapMd5, digest(c)], [row.beatmapFileHash, sha]]) {
    assert.ok(realmBytes.includes(old));
    for (let i = realmBytes.indexOf(old); i !== -1; i = realmBytes.indexOf(old, i + value.length)) realmBytes.write(value, i);
  }
  await evaluate(`(async () => {
    selectFolder([['files/${sha.slice(0, 2)}/${sha[0]}/${sha}', ${JSON.stringify(c)}]]);
    dropDb('${realmBytes.toString('base64')}', 'client.realm');
  })()`);
  await wait("!ui('dbChoose').hidden && ui('dbAccount').length > 2");
  await evaluate(`ui('dbAccount').value = ${JSON.stringify(row.playerName)}; ui('dbAccount').dispatchEvent(new Event('change'))`);
  assert.ok(await evaluate("ui('dbApply').disabled && !ui('scanPick').disabled"));
  await evaluate("ui('scanPick').click()");
  await wait("profile().summary?.kind === 'lazer' && profile().summary.unranked === 1");
  assert.deepEqual(await evaluate('authorizations'), ['Songs', 'files']);
  assert.ok(await evaluate("ui('scanStatus').textContent.includes('已检查 1 个文件')"));
  assert.ok(!await evaluate(`JSON.stringify(localStorage).includes('${sha}')`));

  // Stop a dual-worker full directory run and verify at least one committed cache entry.
  await evaluate(`(() => {
    const base = ${JSON.stringify(a)};
    selectFolder(Array.from({length: 200}, (_, i) => ['files/map' + i + '.osu', base + '\\n//' + i]));
    const observer = new MutationObserver(() => {
      if (/实算 [1-9]/.test(ui('scanStatus').textContent) && !ui('scanStop').hidden) {
        observer.disconnect();
        ui('scanStop').click();
      }
    });
    observer.observe(ui('scanStatus'), {childList:true});
    ui('scanAll').click();
    ui('scanPick').click();
  })()`);
  await wait("ui('scanStop').hidden && ui('scanStatus').textContent.includes('已停止')");
  assert.ok(await evaluate(`(async () => {
    const {createRatingCache} = await import('./unranked-cache.js');
    const cache = createRatingCache();
    const hits = await cache.getMany(['${ratingKey(digest(a + '\n//0'), 1)}', '${ratingKey(digest(a + '\n//1'), 1)}']);
    cache.close();
    return hits.size > 0 && profile().summary.matched === 1;
  })()`));
}

// Use the same instrumented files for directory handles and webkitdirectory.
class ScanFile extends File {
  touched = 0;
  constructor(path, data) {
    super([data], path.split('/').at(-1));
    this.webkitRelativePath = path;
  }
  slice(...args) {
    const part = super.slice(...args);
    this.touched += part.size;
    return part;
  }
  arrayBuffer() { this.touched += this.size; return super.arrayBuffer(); }
  text() { this.touched += this.size; return super.text(); }
}

function scanDirectory(files) {
  let walks = 0;
  function dir(name) {
    const children = new Map();
    const get = async key => {
      if (!children.has(key)) throw new DOMException('Missing entry', 'NotFoundError');
      return children.get(key);
    };
    return { kind: 'directory', name, children, getDirectoryHandle: get, getFileHandle: get,
      async *values() { walks++; yield* children.values(); },
      async *entries() { walks++; yield* children; },
      get walks() { return walks; } };
  }
  const root = dir(files[0].webkitRelativePath.split('/')[0]);
  for (const file of files) {
    let parent = root;
    for (const part of file.webkitRelativePath.split('/').slice(1, -1)) {
      if (!parent.children.has(part)) parent.children.set(part, dir(part));
      parent = parent.children.get(part);
    }
    parent.children.set(file.name, { kind: 'file', name: file.name, getFile: async () => file });
  }
  return root;
}

function scanFixture(source, kind, targets = new Map(), all = false, signal = new AbortController().signal) {
  const stats = { scanned: 0, filtered: 0, errors: 0, onScan() {} };
  return scanBeatmaps({ source, kind, targets, all, signal, stats });
}

function memoryRatings() {
  const entries = new Map();
  return {
    entries, async getMany(keys) {
      return new Map(Array.from(keys).filter(k => entries.has(k)).map(k => [k, entries.get(k)]));
    },
    async put(key, values) { entries.set(key, structuredClone(values)); },
  };
}

// Exercise real database parsing, file streaming, transfers, worker protocol
// and P1 fits. Replace only the expensive synchronous WASM call for scheduling.
function dbBatch({ cache = memoryRatings(), open, respond = (job, done) => setImmediate(done) } = {}) {
  const sent = [], jobs = [];
  let active = 0, peak = 0, terminated = 0;
  const handler = createDbHandler({ cache, open, catalogue: lookup, post: m => sent.push(structuredClone(m)),
    createWorker: () => ({
      postMessage(message, transfer) {
        const job = structuredClone(message, { transfer });
        jobs.push(job);
        peak = Math.max(peak, ++active);
        respond(job, () => {
          active--;
          this.onmessage({ data: { id: job.id, result: { ...result, star_hm: result.star_hm * job.rate } } });
        });
      },
      terminate() { terminated++; },
    }),
  });
  return { sent, jobs, cache, handler, counts: () => [peak, terminated] };
}

test('Unranked per-clock out11 keys validate and strip unrelated model and personal fields', () => {
  assert.equal(ratingKey(md5.toUpperCase(), 1.12345), 'v5-s17:' + md5 + ':1.12345');
  assert.throws(() => ratingKey('Alice', 1));
  assert.throws(() => ratingKey(md5, 4.1));
  assert.deepEqual(packRating({ ...result, player: 'Alice', path: 'Songs', accuracy: .98 }), out);
  assert.throws(() => packRating(out.slice(1)));
  assert.throws(() => packRating(out.with(7, NaN)));
});

test('Unranked import deduplicates work for 10,000 plays, retaining every valid repeat and existing W8 matches', async () => {
  const chart = (await lookup()).get({ md5: w8Hash });
  const data = { kind: 'stable', total: 10000, integrity: 'complete', stopOffset: null, completeCount: 10000,
    scores: Array.from({ length: 10000 }, (_, i) => ({
    player: 'Alice', md5: i < 2000 ? w8Hash : md5, rate: i % 2 ? 1.5 : 1, at: now - i * 1000, acc: 96,
  })) };
  const cache = memoryRatings(), reads = [];
  cache.getMany = async keys => {
    reads.push(...keys);
    return new Map([...keys].map(key => [key, out]));
  };
  const messages = [];
  const handle = createDbHandler({ cache, open: async () => data, post: m => messages.push(m),
    catalogue: async () => ({ rates: LOOKUP_MANIFEST.config.grid,
      get: ({ md5 }) => md5 === w8Hash ? { ...chart, flags: 7 } : null }) });
  await handle({ type: 'open' });
  assert.deepEqual(reads, [ratingKey(md5, 1), ratingKey(md5, 1.5)]);
  assert.deepEqual(messages[0].accounts.map(a => [a.count, a.unranked, a.missing]), [[10000, 8000, 0]]);
  await handle({ type: 'fit', name: 'Alice' });
  assert.equal(messages[1].profile.player.n, 10000);
  assert.ok(JSON.stringify(messages).length < 3000);
});

test('Unranked scores.db merges repeats and clocks once, updates P1 ACC / axes and rebases calibration', async () => {
  const file = stableDb([{ at: now - 45 * dayMs }, { md5, at: now - dayMs }, { md5, at: now, mods: 64 },
    { md5, at: now - 1000 }, { md5: other, player: 'Bob' }]);
  const { sent, jobs, cache, handler, counts } = dbBatch();
  await handler({ type: 'open', file });
  assert.deepEqual(sent[0].accounts.map(a => [a.name, a.count, a.missing]), [['Alice', 1, 3], ['Bob', 0, 1]]);
  await handler({ type: 'fit', name: 'Alice' });
  const first = sent.at(-1), { store, db } = memory();
  assert.equal(first.profile.player.n, 1);
  configure(store, { precisionMode: true });
  useDatabase(store, 'Alice', first.profile, first.summary);
  setCalibration(store, 'Alice', { mode: 'offset', offset: -.25 });
  assert.equal(jobs.length, 0);
  await handler({ type: 'scan', name: 'Alice', source: scanDirectory([new ScanFile('Songs/set/a.osu', osu)]) });
  assert.deepEqual(counts(), [1, 1]);
  assert.deepEqual(jobs.map(j => [j.rate, digest(Buffer.from(j.bytes))]), [[1, md5], [1.5, md5]]);
  const { fit, stats, item } = sent.at(-1);
  assert.deepEqual([stats.computed, item.missing, fit.summary.unranked, fit.summary.matched], [2, 0, 3, 4]);
  assert.equal(fit.summary.lastPlayUtcMs, now);
  const parsed = parseScoresDb(file);
  const ranked = matchScores(parsed, await lookup()).groups.get('alice');
  const played = parsed.scores.filter(r => r.md5 === md5).map(r =>
    ({ ...r, star_hm: result.star_hm * r.rate, s: result.s, v: result.v }));
  const expected = solvePlayer(P, [...ranked, ...played]);
  assert.deepEqual(fit.profile.player, expected);
  assert.notDeepEqual(expected.u, first.profile.player.u);
  assert.notEqual(predict(P, expected, result), predict(P, first.profile.player, result));
  useDatabase(store, 'Alice', fit.profile, fit.summary, { refit: true });
  const view = activeProfile(store, 'Alice');
  near(view.player.theta, expected.theta - .25 / P.pub_scale_a);
  assert.deepEqual(view.player.u, expected.u);
  resetCalibration(store, 'Alice');
  assert.deepEqual(activeProfile(store, 'Alice').player, expected);
  assert.equal(activeProfile(store, 'Alice').summary.unranked, 3);
  assert.doesNotMatch(JSON.stringify([...db]), /md5|Bob|out11|\.osu|"acc"/);
  assert.doesNotMatch(JSON.stringify(sent), /md5|\.osu|"acc"|checksum|out11|beatmapFileHash/);
  assert.deepEqual([...cache.entries.keys()], [ratingKey(md5, 1), ratingKey(md5, 1.5)]);
  const warm = dbBatch({ cache });
  await warm.handler({ type: 'open', file });
  await warm.handler({ type: 'fit', name: 'Alice' });
  assert.deepEqual(warm.sent.at(-1).profile, fit.profile);
  assert.equal(warm.jobs.length, 0);
});

test('Unranked lazer SHA-256 targeting, wide clocks, external storyboards and in-place interpolation upgrade', async () => {
  const target = scanBlob(osu), storyboard = scanBlob(osu + '\n');
  const rows = [1.15, 2.25, 1, 1.15].map((rate, i) => ({
    passed: true, keys: 4, playerName: 'Alice', rate, dateUtcMs: now - i * dayMs, accuracyV1: .958,
    mods: [{ acronym: 'DT', settings: { speed_change: rate } }],
    beatmapMd5: [md5, md5, digest(osu + '\n'), w8Hash][i],
    beatmapFileHash: i === 3 ? 'f'.repeat(64) : (i === 2 ? storyboard : target).name.toUpperCase(),
    hasExternalStoryboard: i === 2,
  }));
  const header = Buffer.alloc(24);
  header.write('T-DB', 16);
  const open = file => parseLocalDb(file, { loadRealmReader: async () => ({
    isRealmFileHeader: () => true, readLazerClientRealm: () => ({ totalScores: 4, maniaScores: rows }),
  }) });
  const batch = dbBatch({ open });
  await batch.handler({ type: 'open', file: header });
  assert.deepEqual(batch.sent[0].accounts.map(a => [a.count, a.missing, a.custom]), [[1, 2, 1]]);
  // The known chart's file is absent. This is a different cold SHA from the two clocks above.
  const source = scanDirectory([storyboard, target]);
  await batch.handler({ type: 'scan', name: 'Alice', source });
  assert.equal(source.walks, 0);
  assert.equal(storyboard.touched, 0);
  assert.deepEqual(batch.jobs.map(j => j.rate), [1.15, 2.25]);
  assert.deepEqual([batch.sent.at(-1).fit.summary.matched, batch.sent.at(-1).fit.summary.unranked], [3, 2]);
  batch.cache.entries.set(ratingKey(w8Hash, 1.15), out);
  await batch.handler({ type: 'open', file: header });
  await batch.handler({ type: 'fit', name: 'Alice' });
  assert.equal(batch.sent.at(-1).summary.refined, 1);
  assert.equal(batch.sent.at(-1).profile.player.n, 3);
  assert.ok(!JSON.stringify(batch.sent).includes(target.name));
});

test('Unranked stop preempts the active job, keeps the partial fit and resumes only cold work', async () => {
  const files = [osu, osu + '\n', osu + '\n\n'].map((data, i) => new ScanFile('Songs/' + i + '.osu', data));
  const file = stableDb([{}, { md5 }, { md5: digest(osu + '\n') }, { md5: digest(osu + '\n\n') }]);
  const waiting = Promise.withResolvers();
  const batch = dbBatch({ respond(job, done) { if (job.checksum === md5) done(); else waiting.resolve(); } });
  await batch.handler({ type: 'open', file });
  const running = batch.handler({ type: 'scan', source: files, name: 'Alice', threads: 1 });
  await waiting.promise;
  await batch.handler({ type: 'stop' });
  await running;
  const { stats, fit } = batch.sent.at(-1);
  assert.deepEqual([stats.stopped, stats.computed, fit.summary.matched, fit.summary.unranked], [true, 1, 2, 1]);
  assert.equal(files[2].touched, 0);
  assert.deepEqual([...batch.cache.entries.keys()], [ratingKey(md5, 1)]);
  assert.deepEqual(batch.counts(), [1, 1]);
  const retry = dbBatch({ cache: batch.cache });
  await retry.handler({ type: 'open', file });
  await retry.handler({ type: 'scan', source: files, name: 'Alice', threads: 2 });
  assert.deepEqual(retry.counts(), [2, 2]);
  assert.equal(retry.sent.at(-1).fit.summary.matched, 4);
  assert.deepEqual(retry.jobs.map(j => j.checksum), [digest(osu + '\n'), digest(osu + '\n\n')]);
});

test('Unranked all mode caches unplayed 1× only, never fits extras, deduplicates and survives IDB denial', async () => {
  const file = stableDb([{ md5, mods: 64 }]);
  const source = [osu, osu + '\n', osu].map((data, i) => new ScanFile('Songs/' + i + '.osu', data));
  const batch = dbBatch();
  await batch.handler({ type: 'open', file });
  await batch.handler({ type: 'scan', source, all: true, name: 'Alice' });
  assert.deepEqual([...batch.cache.entries.keys()], [ratingKey(md5, 1.5), ratingKey(md5, 1), ratingKey(digest(osu + '\n'), 1)]);
  assert.equal(batch.sent.at(-1).fit.summary.matched, 1);
  await batch.handler({ type: 'scan', source, all: true, name: 'Alice' });
  assert.equal(batch.sent.at(-1).stats.cached, 2);
  assert.equal(batch.sent.at(-1).stats.computed, 0);
  const restricted = dbBatch({ cache: { getMany() { throw Error('private'); }, put() { throw Error('quota'); } } });
  await restricted.handler({ type: 'open', file });
  await restricted.handler({ type: 'scan', source, name: 'Alice' });
  assert.equal(restricted.sent.at(-1).fit.summary.unranked, 1);
  assert.equal(restricted.sent.at(-1).stats.cacheFailed, true);
  assert.doesNotMatch(JSON.stringify(restricted.sent), /private|quota/);
});

test('authorized Songs handles and lists skip media, sniff non-4K and exclude SV, embedded and sibling storyboards', async () => {
  const normal = osu.replace('[HitObjects]', '[Events]\n0,0,"bg.png",0,0\n[TimingPoints]\n' +
    '0,500,4,2,0,70,1,0\n1150,-100,4,2,0,70,0,0\n[HitObjects]');
  for (const handles of [true, false]) {
    const media = ['music.mp3', 'video.mp4', 'bg.png', 'other.osu.bak'].map(f => new ScanFile('Songs/a/' + f, osu));
    const seven = new ScanFile('Songs/a/7k.osu', osu.replace('Size:4', 'Size:7') + ' '.repeat(1024 * 1024));
    const storyboard = new ScanFile('Songs/b/script.OSB', '[Events]');
    const files = [...media, seven, new ScanFile('Songs/a/sv.osu', normal.replace('-100', '-50')),
      new ScanFile('Songs/a/sb.osu', normal.replace('0,0,"bg.png"', 'Sprite,Foreground,Centre,"bg.png"')),
      new ScanFile('Songs/b/external.osu', osu), storyboard, new ScanFile('Songs/c/4K.OSU', normal)];
    const found = await Array.fromAsync(scanFixture(handles ? scanDirectory(files) : files, 'stable', new Map(), true));
    assert.deepEqual(found.map(f => f.md5), [digest(normal)]);
    assert.ok(found[0].bytes instanceof ArrayBuffer);
    assert.deepEqual(Buffer.from(found[0].bytes), Buffer.from(normal));
    assert.ok([...media, storyboard].every(f => f.touched === 0));
    assert.ok(seven.touched > 0 && seven.touched < seven.size);
  }
});

test('Songs target scan stops at the final checksum and honours cancellation between results', async () => {
  const a = new ScanFile('Songs/a.osu', osu + '\n'), b = new ScanFile('Songs/b.osu', osu);
  const c = new ScanFile('Songs/c.osu', osu + '\n\n');
  const found = await Array.fromAsync(scanFixture([a, b, c], 'stable', new Map([[md5, { rates: new Set([1, 1.5]) }]])));
  assert.deepEqual(found.map(f => f.md5), [md5]);
  assert.equal(c.touched, 0);
  const stop = new AbortController();
  const stream = scanFixture(scanDirectory([a, b, c]), 'stable', new Map(), true, stop.signal);
  assert.equal((await stream.next()).done, false);
  stop.abort();
  assert.equal((await stream.next()).done, true);
  assert.equal(c.touched, 0);
});

function scanBlob(contents, reverse = false) {
  const hash = digest(contents, 'sha256'), path = [hash.slice(0, 2), hash[0]];
  return new ScanFile('files/' + (reverse ? path.reverse() : path).join('/') + '/' + hash, contents);
}

test('lazer uses SHA-256 paths without listing or reading unrelated blobs and verifies the original MD5', async () => {
  for (const reverse of [false, true]) {
    const media = scanBlob('unrelated'), target = scanBlob(osu, reverse);
    const root = scanDirectory([media, target]);
    for (const source of [root, [media, target]]) {
      for (const expected of [md5, other]) {
        const targets = new Map([[expected, { hash: target.name, rates: new Set([1.15]) }]]);
        const found = await Array.fromAsync(scanFixture(source, 'lazer', targets));
        assert.deepEqual(found.map(f => f.md5), expected === md5 ? [md5] : []);
      }
    }
    assert.equal(root.walks, 0);
    assert.equal(media.touched, 0);
  }
});

test('lazer sniffs only a short magic header on media when a hash is missing or all charts are requested', async () => {
  for (const all of [false, true]) {
    const media = scanBlob('OggS' + ' '.repeat(131072));
    const files = [media, scanBlob(osu + '\n'), scanBlob(osu)];
    const targets = new Map([[md5, { rates: new Set([1]) }]]);
    const found = await Array.fromAsync(scanFixture(all ? files : scanDirectory(files), 'lazer', targets, all));
    assert.deepEqual(found.map(f => f.md5).sort(), all ? [digest(osu + '\n'), md5].sort() : [md5]);
    assert.ok(media.touched > 0 && media.touched <= 256);
  }
});

const tick = () => new Promise(resolve => setImmediate(resolve));

test('one read through 1 MiB, including long metadata, invalid 7K and precise lazer files', async () => {
  const limit = 1024 * 1024;
  const padded = osu.replace('[Difficulty]', '// ' + 'x'.repeat(8192) + '\n[Difficulty]');
  const bytes = Buffer.alloc(limit, 32);
  bytes.write(padded);
  for (const [kind, file, targets] of [
    ['stable', new ScanFile('Songs/set/a.osu', bytes), new Map()],
    ['lazer', new ScanFile('files/a.osu', bytes), new Map()],
    ['lazer', scanBlob(bytes), new Map([[digest(bytes), { hash: digest(bytes, 'sha256') }]])],
  ]) {
    let original, reads = 0;
    file.arrayBuffer = async () => {
      reads++;
      return original = await File.prototype.arrayBuffer.call(file);
    };
    const found = await Array.fromAsync(scanFixture([file], kind, targets, !targets.size));
    assert.equal(found.length, 1);
    assert.equal(found[0].md5, digest(bytes));
    assert.equal(reads, 1);
    assert.equal(file.touched, 0, 'no slice before the full read');
    assert.ok(found[0].bytes === original);
  }
  const seven = new ScanFile('Songs/7k.osu', osu.replace('Size:4', 'Size:7') + ' '.repeat(131072));
  const invalid = [0, 16 * limit + 1].map(size => ({ name: size + '.osu', size }));
  const stats = { errors: 0, scanned: 0, filtered: 0 };
  const found = await Array.fromAsync(scanBeatmaps({ source: [...invalid, seven], kind: 'stable', all: true, stats }));
  assert.deepEqual(found, []);
  assert.equal(seven.touched, seven.size);
  assert.deepEqual(stats, { errors: 0, scanned: 1, filtered: 1 });
});

test('extensionless media use 64 raw bytes and no decoder calls, UTF-8 and both UTF-16 BOMs survive hashing', async () => {
  const media = ['OggS', 'ID3', '\uFEFFOsu File formAt X', '\u0000osu file format v14', 'osu file format\ufffdv14']
    .map(s => scanBlob(s + 'x'.repeat(2048)));
  const decode = TextDecoder.prototype.decode;
  let calls = 0;
  try {
    TextDecoder.prototype.decode = function (...args) { calls++; return decode.apply(this, args); };
    assert.deepEqual(await Array.fromAsync(scanFixture(media, 'lazer', new Map(), true)), []);
  } finally { TextDecoder.prototype.decode = decode; }
  assert.equal(calls, 0);
  assert.ok(media.every(file => file.touched === 64));
  const text = osu.replace('osu file format v', '\t \r\nOsU FiLE Format V');
  const le = Buffer.from(text, 'utf16le');
  const contents = [Buffer.from(text), le, Buffer.from(le).swap16()];
  const files = contents.map(data => scanBlob(data));
  const found = await Array.fromAsync(scanFixture(files, 'lazer', new Map(), true));
  assert.deepEqual(found.map(f => f.md5).sort(), contents.map(data => digest(data)).sort());
  assert.ok(files.every(file => file.touched === file.size + 64));
});

test('walk overlaps bounded subdirectories, honours late .osb siblings and stops before the next sets', async () => {
  let active = 0, peak = 0, opened = 0;
  const files = Array.from({ length: 100 }, (_, i) => new ScanFile('Songs/' + i + '/a.osu', osu + (i <= 1 ? '' : i)));
  const root = scanDirectory([...files, new ScanFile('Songs/0/end.osb', 'story')]);
  for (const dir of root.children.values()) {
    const values = dir.values;
    dir.values = async function* () {
      opened++;
      peak = Math.max(peak, ++active);
      try { await tick(); yield* values(); }
      finally { active--; }
    };
  }
  const found = await Array.fromAsync(scanFixture(root, 'stable', new Map([[md5, {}]])));
  assert.deepEqual(found.map(f => f.md5), [md5]);
  assert.ok(peak >= 2 && peak <= 12);
  assert.ok(opened < files.length);
  assert.equal(files[0].touched, 0);
  assert.equal(files.at(-1).touched, 0);
  assert.equal(active, 0);
});

test('precise lookup overlaps bounded handle requests, shares buckets and stops listing at the last hash', async () => {
  const texts = Array.from({ length: 55 }, (_, i) => osu + '\n//' + i);
  const files = texts.map(s => scanBlob(s));
  const targets = new Map(texts.map((s, i) => [digest(s), { hash: files[i].name }]));
  const map = new Map(files.map(f => [f.name, f]));
  let active = 0, peak = 0, listed = 0, buckets = 0;
  const root = {
    kind: 'directory',
    async *values() { listed++; },
    async getDirectoryHandle() { buckets++; return this; },
    async getFileHandle(name) {
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return { name, getFile: () => map.get(name) };
    },
  };
  const found = await Array.fromAsync(scanFixture(root, 'lazer', targets));
  assert.deepEqual(new Set(found.map(f => f.md5)), new Set(targets.keys()));
  assert.ok(peak > 1 && peak <= 24);
  assert.equal(listed, 0);
  assert.equal(buckets, 2 * new Set(files.map(f => f.name.slice(0, 2))).size);
  const media = scanBlob('noise');
  let pastEnd = 0;
  const source = [media, files[0], ...files, { get name() { pastEnd++; return 'late'; } }];
  assert.equal((await Array.fromAsync(scanFixture(source, 'lazer', targets))).length, files.length);
  assert.equal(pastEnd, 0);
  assert.equal(media.touched, 0);
  assert.ok(files.every(f => f.touched === f.size * 2));
});

test('read budget covers both pending reads and ready bytes when the consumer stalls, large reads are exclusive', async () => {
  const limit = 1024 * 1024;
  let held = 0, peak = 0, largeOverlap = false;
  const files = Array.from({ length: 26 }, (_, index) => {
    const size = index === 13 || index === 14 ? limit + 1 : limit;
    const header = Buffer.from(osu + '\n//' + index);
    return {
      name: index + '.osu', size,
      slice() { return new Blob([header]); },
      async arrayBuffer() {
        if (size > limit && held) largeOverlap = true;
        held += size;
        peak = Math.max(peak, held);
        await tick();
        const data = new Uint8Array(size);
        data.set(header);
        return data.buffer;
      },
    };
  });
  let count = 0;
  for await (const { bytes } of scanFixture(files, 'stable', new Map(), true)) {
    await tick();
    if (bytes.byteLength > limit && held !== bytes.byteLength) largeOverlap = true;
    held -= bytes.byteLength;
    count++;
  }
  assert.equal(count, files.length);
  assert.equal(held, 0);
  assert.equal(largeOverlap, false);
  assert.ok(peak >= 4 * limit && peak <= 8 * limit, 'outstanding bytes: ' + peak);
});

test('abort unblocks stalled reads and directory IPC without late progress, retries or leaked rejections', async () => {
  for (const phase of ['read', 'walk', 'locate']) {
    const stop = new AbortController(), gate = Promise.withResolvers(), started = Promise.withResolvers();
    let calls = 0, progress = 0;
    const stall = () => { calls++; started.resolve(); return gate.promise; };
    const source = phase === 'read' ? Array.from({ length: 100 }, () => ({ name: 'a.osu', size: 1024, arrayBuffer: stall })) :
      { kind: 'directory', async *values() { await stall(); }, getDirectoryHandle: stall };
    const targets = new Map([[md5, { hash: digest(osu, 'sha256') }]]);
    const stats = { scanned: 0, filtered: 0, errors: 0, onScan() { progress++; } };
    const stream = scanBeatmaps({ source, targets, stats, kind: phase === 'locate' ? 'lazer' : 'stable', signal: stop.signal });
    const pending = stream.next();
    await started.promise;
    await tick();
    stop.abort();
    const before = [calls, progress, stats.errors];
    const stopped = await Promise.race([pending, tick().then(() => null)]);
    gate.reject(Error('late I/O'));
    await tick();
    assert.equal(stopped?.done, true, phase);
    assert.deepEqual([calls, progress, stats.errors], before);
  }
});

test('scores.db selection fits one combined history, keeps cold-only accounts on apply and never saves other players', async () => {
  const extra = osu + '\n//extra';
  const file = stableDb([
    { player: 'Anna', at: now - 45 * dayMs }, { player: 'Anna', md5, at: now - dayMs },
    { player: 'Alt', md5, at: now - 2 * dayMs }, { player: 'Alt', md5, mods: 64 },
    { player: 'Alt', md5: digest(extra), at: now - 3 * dayMs },
    { player: 'Other', at: now - 10 }, { player: 'Other', md5 }, { player: 'Other', md5: other },
  ]);
  const names = ['Alt', 'Anna', ' ANNA '];
  const batch = dbBatch();
  await batch.handler({ type: 'open', file });
  const parsed = parseScoresDb(file);
  const matched = matchScores(parsed, await lookup());
  for (const bad of [[], ['Anna', 'unknown'], [''], [null]]) assert.throws(() => fitAccount(matched, bad));
  await batch.handler({ type: 'fit', names });
  assert.equal(batch.sent.at(-1).summary.matched, 1);
  const source = [new ScanFile('Songs/a.osu', osu), new ScanFile('Songs/b.osu', extra)];
  await batch.handler({ type: 'scan', source, names });
  const { fit, item, stats } = batch.sent.at(-1);
  assert.deepEqual([stats.target, stats.resolved, stats.computed], [3, 3, 3]);
  assert.deepEqual([item.count, item.unranked, item.missing], [5, 4, 0]);
  assert.equal(fit.summary.lastPlayUtcMs, now);
  assert.equal(fit.summary.total, 8);
  assert.equal(fit.summary.unranked, 4);
  const plays = parsed.scores.filter(r => r.player !== 'Other' && r.md5 !== w8Hash)
    .map(r => ({ ...r, star_hm: result.star_hm * r.rate, s: result.s, v: result.v }));
  assert.deepEqual(fit.profile.player, solvePlayer(P, [...matched.groups.get('anna'), ...plays]));
  const { store, db } = memory();
  configure(store, { precisionMode: true });
  useDatabase(store, 'Current', fit.profile, fit.summary);
  assert.deepEqual(activeProfile(store, 'Current').player, fit.profile.player);
  assert.equal(activeProfile(store, 'Alt').player, null);
  assert.doesNotMatch(JSON.stringify([...db]), /Anna|Alt|Other|"acc"|md5|replay|scores\.db/);
  assert.doesNotMatch(JSON.stringify(batch.sent), /"acc"|md5|checksum|\.osu|"scores"/);
  await batch.handler({ type: 'fit', name: 'Other' });
  assert.equal(batch.sent.at(-1).type, 'error');
  const warm = dbBatch({ cache: batch.cache });
  await warm.handler({ type: 'open', file });
  await warm.handler({ type: 'fit', names: ['Anna', 'Alt'] });
  assert.deepEqual(warm.sent.at(-1).profile, fit.profile);
  assert.deepEqual(warm.sent.at(-1).summary, fit.summary);
});

test('lazer split IDs merge only when checked, share SHA and rate work and replace custom clocks in place', async () => {
  const target = scanBlob(osu), otherFile = scanBlob(osu + '\n');
  const rows = [
    [2, md5, 1], [77, md5, 1], [77, md5, 1.15], [2, w8Hash, 1.15], [77, w8Hash, 1.15],
    [123, digest(osu + '\n'), 1], [null, md5, 1.5],
  ].map(([playerOnlineId, beatmapMd5, rate], i) => ({
    playerName: 'Alice', playerOnlineId, beatmapMd5, passed: true, keys: 4, rate,
    beatmapFileHash: i === 0 ? null : beatmapMd5 === md5 ? target.name :
      beatmapMd5 === w8Hash ? 'e'.repeat(64) : otherFile.name,
    dateUtcMs: now - i * dayMs, accuracyV1: .95, mods: [],
  }));
  const open = () => parseRealmScores({ totalScores: rows.length, maniaScores: rows });
  const names = ['Alice (#2)', 'Alice (#77)'];
  const cache = memoryRatings();
  cache.entries.set(ratingKey(w8Hash, 1.15), out);
  const batch = dbBatch({ open, cache });
  await batch.handler({ type: 'open' });
  assert.equal(batch.sent[0].accounts.length, 4);
  const source = scanDirectory([otherFile, target]);
  await batch.handler({ type: 'scan', names, source });
  const { item, stats, fit } = batch.sent.at(-1);
  assert.equal(source.walks, 0);
  assert.equal(otherFile.touched, 0);
  assert.equal(target.touched, target.size);
  assert.deepEqual(batch.jobs.map(j => j.rate), [1, 1.15]);
  assert.deepEqual([stats.target, stats.computed, item.missing, item.custom], [2, 2, 0, 0]);
  assert.deepEqual([fit.profile.player.n, fit.summary.unranked, fit.summary.refined], [5, 3, 2]);
  assert.doesNotMatch(JSON.stringify([fit.profile, fit.summary]), /Alice|#77|beatmap|"acc"|md5/);
});

test('abort drains accepted writes, terminates both slots and ignores late results while merging cold-only accounts', async () => {
  const second = osu + '\n';
  const file = stableDb([{ player: 'Alice', md5 }, { player: 'Alt', md5: digest(second) }]);
  const cache = memoryRatings(), write = Promise.withResolvers(), started = Promise.withResolvers();
  const first = Promise.withResolvers();
  const put = cache.put;
  cache.put = async (...args) => { first.resolve(); await write.promise; await put(...args); };
  let late;
  const batch = dbBatch({ cache, respond(job, done) {
    if (job.checksum === md5) done();
    else { late = done; started.resolve(); }
  } });
  await batch.handler({ type: 'open', file });
  const source = [new ScanFile('Songs/a.osu', osu), new ScanFile('Songs/b.osu', second)];
  const scan = batch.handler({ type: 'scan', source, names: ['Alice', 'Alt'], threads: 2 });
  await Promise.all([first.promise, started.promise]);
  await batch.handler({ type: 'stop' });
  assert.equal(batch.counts()[1], 2);
  late();
  await tick();
  assert.notEqual(batch.sent.at(-1).type, 'done');
  write.resolve();
  await scan;
  const { fit, stats, item } = batch.sent.at(-1);
  assert.deepEqual([stats.stopped, stats.computed, item.missing, fit.summary.matched], [true, 1, 1, 1]);
  assert.deepEqual([...cache.entries.keys()], [ratingKey(md5, 1)]);
});

function panelFixture(t) {
  const html = source('setup.html');
  const nodes = new Map();
  const element = () => ({
    classList: { toggle() {}, remove() {} }, children: [],
    append(...children) { this.children.push(...children); },
    replaceChildren(fragment) { this.children = fragment?.children ?? []; },
    get elements() { return this.children.map(label => label.children[0]); },
    removeAttribute() {}, click() {},
  });
  const ui = id => {
    if (!nodes.has(id)) {
      assert.ok(html.includes('id="' + id + '"'), id);
      nodes.set(id, element());
    }
    return nodes.get(id);
  };
  const tasks = [];
  let panel;
  t.after(() => panel?.close());
  function install(key, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = value;
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  install('document', { getElementById: ui, createElement: element, createDocumentFragment: element });
  install('Option', class { constructor(text, value) { Object.assign(this, { text, value }); } });
  install('Worker', class {
    sent = [];
    constructor() { tasks.push(this); }
    postMessage(message) { this.sent.push(structuredClone(message)); }
    emit(data) { this.onmessage({ data }); }
    terminate() { this.dead = true; }
  });
  const { db, store, storage } = memory();
  configure(store, { precisionMode: true });
  panel = createDbPanel({ store, refresh() {} });
  const update = (owner, playing = false) => panel.update({ owner, enabled: true, playing });
  const open = async rows => {
    const file = stableDb(rows), batch = dbBatch();
    await batch.handler({ type: 'open', file });
    ui('dbFile').files = [file];
    ui('dbFile').onchange();
    const task = tasks.at(-1);
    task.emit({ type: 'ready' });
    task.emit(batch.sent[0]);
    return { task, batch };
  };
  return {db, store, storage, update, open, ui};
}

test('Minor 1 · a zero-gain scan that hits quota stops after fail() clears the selection', async t => {
  const {storage, store, db, update, open, ui} = panelFixture(t);
  update('Alice');
  const {task, batch} = await open([{}, {md5:other}]);
  ui('dbApply').onclick();
  await batch.handler(task.sent.at(-1));
  task.emit(batch.sent.at(-1));
  const before = structuredClone(db), profile = activeProfile(store, 'Alice');
  assert.equal(profile.player.n, 1);
  ui('scanPick').onclick();
  ui('scanFiles').files = [new ScanFile('Songs/unrelated.osu', osu)];
  await ui('scanFiles').onchange();
  await batch.handler({...task.sent.at(-1), source:ui('scanFiles').files});
  const done = batch.sent.at(-1);
  assert.equal(done.type, 'done');
  assert.ok(done.fit);
  assert.equal(done.stats.resolved, 0);
  let attempts = 0;
  storage.setItem = () => { attempts++; throw new DOMException('quota', 'QuotaExceededError'); };
  assert.doesNotThrow(() => task.emit(done));
  assert.equal(attempts, 1);
  assert.equal(task.dead, true);
  assert.match(ui('dbStatus').textContent, /存储空间不足.*原档案没动/);
  assert.deepEqual(db, before);
  assert.deepEqual(activeProfile(store, 'Alice'), profile);
});

test('setup keeps the single-player dropdown in sync, locks the checked accounts and saves interrupted fits only to the original owner', async t => {
  const {db, store, update, open, ui} = panelFixture(t);
  update('Current');
  await open([{ player: 'Solo' }]);
  assert.equal(ui('dbAccount').value, 'Solo');
  assert.ok(ui('dbMerge').hidden && !ui('dbApply').disabled);
  await open([{ player: 'Different' }, { player: 'Alt' }]);
  assert.equal(ui('dbAccount').value, '');
  assert.ok(ui('dbApply').disabled);
  const rows = [{ player: 'Current' }, { player: 'Current', md5 }, { player: 'Alt', md5 },
    { player: 'Third', md5: other }];
  for (const playing of [false, true]) {
    const owner = playing ? 'Next' : 'Current';
    update(owner);
    const { task, batch } = await open(rows.map(row => row.player === 'Current' ? { ...row, player: owner } : row));
    const select = ui('dbAccount'), checks = ui('dbChecks');
    assert.equal(select.value, owner);
    assert.equal(select.children[0].text, owner + ' · 1 局 · 待补算 1 局');
    assert.equal(checks.elements[0].checked, true);
    assert.equal(ui('dbMerge').hidden, false);
    select.value = 'Alt';
    select.onchange();
    assert.deepEqual(checks.elements.filter(box => box.checked).map(box => box.value), ['Alt']);
    assert.ok(ui('dbApply').disabled && !ui('scanPick').disabled);
    checks.elements.find(box => box.value === 'Alt').checked = false;
    checks.onchange();
    assert.ok(ui('dbApply').disabled && ui('unranked').hidden);
    for (const box of checks.elements) box.checked = box.value !== 'Third';
    checks.onchange();
    assert.match(ui('unrankedCount').textContent, /还有 2 局/);
    assert.match(ui('dbStatus').textContent, /旧档 0 局.*完整 3 局，可拟合 1 局，待匹配 2 局/);
    assert.ok(!ui('dbApply').disabled && select.hidden);
    ui('dbApply').onclick();
    assert.ok(checks.disabled);
    assert.deepEqual(task.sent.at(-1).names, [owner, 'Alt']);
    await batch.handler(task.sent.at(-1));
    task.emit(batch.sent.at(-1));
    assert.equal(activeProfile(store, owner).player.n, 1);
    assert.ok(ui('dbChoose').hidden);
    ui('scanPick').onclick();
    ui('scanFiles').files = [new ScanFile('Songs/a.osu', osu)];
    await ui('scanFiles').onchange();
    const request = task.sent.at(-1);
    assert.deepEqual(request.names, [owner, 'Alt']);
    await batch.handler({ ...request, source: ui('scanFiles').files });
    update('Next', playing);
    assert.equal(task.sent.at(-1).type, 'stop');
    task.emit(batch.sent.at(-1));
    assert.equal(task.dead, true);
    assert.equal(activeProfile(store, owner).player.n, 3);
    if (!playing) assert.equal(activeProfile(store, 'Next').player, null);
  }
  assert.doesNotMatch(JSON.stringify([...db.values()]), /Alt|Third|md5|"acc"|\.osu/);
});

test('mixed lazer targets finish direct lookup before fallback without reopening the known blob', async () => {
  const a = scanBlob(osu), b = scanBlob(osu + '\n');
  const media = scanBlob('OggS' + 'x'.repeat(4096));
  const targets = new Map([[md5, { hash: a.name }], [digest(osu + '\n'), {}]]);
  const found = await Array.fromAsync(scanFixture(scanDirectory([media, b, a]), 'lazer', targets));
  assert.deepEqual(found.map(match => match.md5), [...targets.keys()]);
  assert.deepEqual([a.touched, b.touched, media.touched], [a.size, b.size + 64, 64]);
});

test('stop preempts unplayed cache lookups without waiting for late IndexedDB errors', async () => {
  const cache = memoryRatings(), started = Promise.withResolvers(), read = Promise.withResolvers();
  cache.getMany = () => { started.resolve(); return read.promise; };
  const batch = dbBatch({ cache });
  await batch.handler({ type: 'open', file: stableDb([{}]) });
  const scan = batch.handler({ type: 'scan', source: [new ScanFile('Songs/x.osu', osu)], name: 'Alice', all: true });
  await started.promise;
  await batch.handler({ type: 'stop' });
  await tick();
  const last = batch.sent.at(-1);
  read.reject(Error('late failure'));
  await scan;
  assert.equal(last.type, 'done');
  assert.equal(last.stats.stopped, true);
  assert.deepEqual(batch.jobs, []);
  assert.equal(batch.sent.at(-1), last);
});
