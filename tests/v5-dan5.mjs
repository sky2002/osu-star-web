import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {gunzipSync} from 'node:zlib';
import {unzipSync} from '../docs/vendor/fflate/fflate.mjs';
import {createV5Catalog} from '../docs/js/v5/catalog.js';
import {normalizeParams, evaluateM1, publicLevel} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {createV5Runtime} from '../docs/js/v5/wasm-loader.js';
import {createWorkerHandler} from '../docs/js/v5/worker.js';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';
import {offsetProfile} from '../docs/tizhi/js/v5-calibration.js';
import {chartName} from '../docs/tizhi/js/v5-chart-name.js';
import {loadDan5Catalog, loadDan5Model} from '../docs/tizhi/js/v5-dan5-catalog.js';
import {calculateDan5, creditPlay, formatDan, invertM1, peakProfile, scoreV2} from '../docs/tizhi/js/v5-dan5-engine.js';
import {analyzeDan5, describeDan5} from '../docs/tizhi/js/v5-dan5-geom.js';
import {createDan5Panel} from '../docs/tizhi/js/v5-dan5-panel.js';
import {addManualPlays, importHistory, previewDemo, refreshHistory, rejudgeScanned, withDan5Ratings} from '../docs/tizhi/js/v5-import.js';
import {readHistory} from '../docs/tizhi/js/v5-import-reader.js';
import {ratioFromCounts} from '../docs/tizhi/js/v5-lazer.js';
import {scanDirectory} from '../docs/tizhi/js/v5-unranked-scan.js';
import {runUnranked} from '../docs/tizhi/js/v5-unranked.js';

const url = path => new URL(path, import.meta.url);
const data = name => readFile(url('../docs/tizhi/data/' + name));
const hash = (bytes, alg = 'sha256') => createHash(alg).update(bytes).digest('hex');
const fetch = async src => new Response(await readFile(new URL(src)));
const frozen = await readFile(url('../docs/js/v5/model/frozen_v5_plugin_params.json'));
const params = normalizeParams(JSON.parse(frozen));
const model = await loadDan5Model(), catalog = await loadDan5Catalog();
// Read only in Node, directly from the sibling export. Never serve this file.
const reference = process.env.V5_REFERENCE_ROOT;
const fixturePath = 'data/dan5-rhythm-r1/web_export/parity-fixtures.json';
const external = reference ? pathToFileURL(resolve(reference, fixturePath)) : url('../../osu-diff/' + fixturePath);
const fixtures = existsSync(external) ? JSON.parse(await readFile(external)) : null;
// Standalone web checkouts lack the research export. Keep unrelated V5 tests runnable.
const parity = fixtures ? test : test.skip;
const error = (x, y) => Math.abs(x - y);
const vectorError = (xs, ys) => {
  assert.equal(xs.length, ys.length);
  return Math.max(...xs.map((x, i) => error(x, ys[i])));
};

test('pinned release bytes and all 22,668 rows align with the original lookup', async () => {
  const meta = await data('dan5-manifest.json'), m = JSON.parse(meta);
  assert.equal(hash(meta), '631439e90b61adbd3b8fe97c84360d7c4141fd0cee5785b166ed44827bb849b5');
  assert.equal(meta.length, 1941);
  assert.equal(m.files['dan5-model.json'].raw_bytes, 47445);
  assert.equal(m.files['dan5-model.json'].sha256, '0c1166d61d886ed16be2cdaf6c6060d17ac9c313b60043dd985f52a9423a2c68');
  assert.equal(m.files['catalog-dan5.bin.gz'].sha256, 'e3fe96c4bb9a0a6117468119952e61be02c897b996a677fcdad6a3f096c4b90a');
  assert.deepEqual(m.official_counts, {course:29, single:74, ln:15});
  assert.equal(hash(frozen), m.m1_params_sha256);
  if (fixtures) assert.equal(m.catalog_version_key, fixtures.catalog_version_key);
  assert.equal(model.catalog_version_key, m.catalog_version_key);
  assert.equal(existsSync(url('../docs/tizhi/data/parity-fixtures.json')), false);
  for (const {filename, sha256, raw_bytes, gzip_bytes, raw_sha256} of Object.values(m.files)) {
    const bytes = await data(filename), gz = filename.endsWith('.gz');
    assert.equal(bytes.length, gz ? gzip_bytes : raw_bytes);
    assert.equal(hash(bytes), sha256);
    assert.equal(hash(gz ? gunzipSync(bytes) : bytes), raw_sha256);
  }
  const lookup = await readFile(url('../docs/js/v5/model/catalog/lookup.bin.gz'));
  assert.equal(hash(lookup), m.lookup_sha256);
  const a = gunzipSync(lookup), b = gunzipSync(await data('catalog-dan5.bin.gz'));
  for (const [bytes, magic, stride] of [[a,'V5L1',7], [b,'DN51',12]]) {
    assert.equal(bytes.toString('ascii', 0, 4), magic);
    assert.equal(bytes.readUInt32LE(4), 22668);
    assert.equal(bytes.readUInt32LE(8), stride);
    assert.equal(bytes.toString('hex', 12, 44), m.catalog_version_key);
  }
  assert.equal(b.length, 44 + 22668 * 12);
  assert.equal(catalog.md5Index.size, 22668);
  const songs = new Set();
  for (let i = 0; i < 22668; i++) {
    const p = 100 + 80 * i, j = 44 + 12 * i, md5 = a.toString('hex', p + 4, p + 20);
    const chart = catalog.get(md5);
    assert.equal(catalog.md5Index.get(md5), i);
    assert.equal(catalog.excluded.has(md5), !!(a[p + 21] & 0x87));
    assert.equal(b.subarray(j, j + 5).reduce((s,x) => s + x, 0), 255);
    assert.deepEqual(chart, {w:Array.from(b.subarray(j, j + 5), v => v / 255),
      od:b[j + 5] / 10, dur:b.readUInt16LE(j + 6), lnFrac:b[j + 8] / 255,
      vibro:b[j + 9] / 255, songGroup:b.readUInt16LE(j + 10)});
    songs.add(chart.songGroup);
  }
  assert.equal(songs.size, m.song_groups);
  assert.equal(catalog.get('missing'), undefined);
});

parity('all 40 real charts reproduce 43 raw features, 5 probabilities and 4 chart readings', t => {
  let features = 0, weights = 0;
  const extra = {od:0, dur:0, lnFrac:0, vibro:0};
  assert.equal(fixtures.charts.length, 40);
  for (const c of fixtures.charts) {
    assert.equal(catalog.md5Index.get(c.md5), c.catalog_index);
    const a = analyzeDan5(Buffer.from(c.osu), model.geom5);
    assert.equal(a.features.length, 43);
    assert.equal(a.w.length, 5);
    features = Math.max(features, vectorError(a.features, c.features));
    weights = Math.max(weights, vectorError(a.w, c.w));
    const expected = {od:c.od, dur:c.dur, lnFrac:c.ln_frac, vibro:c.g_vibro};
    for (const key in extra) extra[key] = Math.max(extra[key], error(a[key], expected[key]));
  }
  t.diagnostic(JSON.stringify({features, weights, ...extra}));
  assert.ok(features < 1e-6 && weights < 1e-5 && Math.max(...Object.values(extra)) < 1e-6);
});

test('BOM, UTF-16 (both byte orders), CRLF, unsorted objects and song identity', () => {
  const header = '[Metadata]\nArtist: A ｂ\nTitle: Test! (1.5x)\nBeatmapSetID:23\n' +
    '[Difficulty]\nOverallDifficulty:7.5\n[HitObjects]\n';
  const objects = ['64,192,1000,1,0', '192,192,2000,128,0,2500:0:0:0:0:'];
  const sorted = analyzeDan5(header + objects.join('\n'), model.geom5);
  const text = header + objects.reverse().join('\n');
  const le = Buffer.from('\uFEFF' + text.replaceAll('\n', '\r\n'), 'utf16le');
  for (const input of [text, Buffer.from('\uFEFF' + text), le, Buffer.from(le).swap16()]) {
    const result = analyzeDan5(input, model.geom5);
    assert.equal(result.od, 7.5);
    assert.equal(result.dur, 1.5);
    assert.deepEqual(result.features, sorted.features);
    assert.equal(result.songKey, 'ab:test');
  }
  assert.equal(describeDan5(text.replace('Artist:', 'Other:'), model.geom5).songKey, '#23');
  assert.equal(describeDan5('no notes', model.geom5), null);
});

function journalPlay(p, i) {
  const dan5 = {w:p.w, od:p.od, dur:p.dur, lnFrac:p.ln_frac, vibro:p.g_vibro, songGroup:p.song_group};
  return {...p, md5:p.md5 ?? String(i), acc:p.accV1 * 100, at:Date.UTC(2025, 0, 1) + i,
    rating:{z_dan_pub:p.z_dan_pub, s:p.s, v:p.v, dan5}};
}

// Independent r11 reference. Interpolate by a linear scan and fold the
// representative songs backwards, starting with the peak as the remainder.
const near = (a, b) => assert.ok(error(a, b) < 1e-12, `${a} vs ${b}`);
function s1({acc, rating:{z_dan_pub:z, s}}, k) {
  const {x, y, cap} = model.rulers[k];
  const clip = g => Math.max(1, Math.min(cap, g));
  function read(v) {
    const i = x.findIndex(t => t >= v);
    if (i <= 0) return clip(i === 0 ? y[0] : y.at(-1));
    const t = (v - x[i-1]) / (x[i] - x[i-1]);
    return clip(y[i-1] * (1 - t) + y[i] * t);
  }
  const h = model.pub_scale_a * (invertM1(acc / 100, params) - invertM1(.96, params));
  const base = read(z), raw = read(z + h / (h > 0 ? Math.max(.87, s) : s)) - base;
  const delta = h > 0 ? 1.5 * Math.tanh(raw / 1.5) : Math.max(-1.5, raw);
  return {base, delta, credited:clip(base + delta)};
}
const r11 = (values, peak) => values.reduceRight((rest, g) => .05 * g + .95 * rest, peak);

parity('12 end-to-end profiles, every qualifying attempt, fallback, course and official clear', t => {
  let max = 0, attempts = 0;
  assert.equal(fixtures.players.length, 12);
  for (const {id, profile, plays, expected} of fixtures.players) {
    const rows = plays.map(journalPlay);
    const result = calculateDan5(rows, profile, model, catalog, params);
    const close = (a,b) => {
      const d = error(a, b);
      assert.ok(d < 1e-6, id + ' ' + a + ' vs ' + b);
      max = Math.max(max, d);
    };
    for (const s of expected.skills) {
      const r = result.skills[s.k];
      assert.equal(r.have, s.n, id);
      assert.equal(r.rows.length, s.n, id);
      assert.equal(r.status, s.n < 4 ? 'sparse' : s.n < 15 ? 'rough' : 'reference');
      assert.equal(new Set(r.rows.map(x => x.song)).size, s.n);
      if (s.k === 4) {
        close(r.grade, s.dan);
        assert.equal(r.grade, s.dan, id);
      } else {
        const values = r.rows.map(row => s1(row.play, s.k).credited);
        near(r.grade, r11(values, s.b1_dan));
      }
      close(r.fallbackZ, s.b1_z);
      close(r.fallbackGrade, s.b1_dan);
    }
    close(result.course.grade, expected.course.dan);
    assert.equal(result.course.grade, expected.course.dan, id);
    close(result.course.z_dan_pub, expected.course.z_dan_pub);
    assert.deepEqual(result.official.map(({md5, k, group, dan, label}) => ({md5, k, group, dan, label})),
      // The frozen r3 fixture still contains the former Finalmaps Speed clear.
      expected.official.filter(p => p.md5 !== 'c639942dce58bc3d32dd5db6a7a8f9fd'), id);
    const credited = rows.flatMap((p, i) => creditPlay(p, model, catalog, params).map(r => ({i, ...r})))
      .sort((a, b) => a.k - b.k || a.i - b.i);
    assert.equal(credited.length, expected.credited.length);
    expected.credited.forEach((row, i) => {
      const a = credited[i];
      assert.deepEqual([a.i, a.k, a.source, a.usedV1Fallback], [row.i, row.k, row.source, row.source === 'legacy']);
      for (const field of ['acc', 'base']) close(a[field], row[field]);
      if (row.k === 4) {
        close(a.delta, row.delta);
        close(a.credited, row.value);
      } else {
        const ref = s1(rows[row.i], row.k);
        near(a.delta, ref.delta);
        near(a.credited, ref.credited);
      }
      attempts++;
    });
  }
  t.diagnostic(JSON.stringify({attempts, max}));
  assert.equal(attempts, 154);
});

test('inverse tails, grade formatting, exact ScoreV2 and all fallback priorities', async () => {
  for (const ac of [.001, .91, .96, .97, .999999])
    assert.ok(error(evaluateM1(invertM1(ac, params), params), ac) < 1e-9);
  assert.deepEqual([formatDan(10), formatDan(10.42), formatDan(10.8), formatDan(9,true),
    formatDan(15,true), formatDan(17)], ['≈ 10th','10th 高','Alpha 低','≈ LN 9th','≈ LN 15th','≈ Eta']);
  const counts = {ngeki:123, n300:54, nkatu:6, n100:2, n50:1, nmiss:3};
  const pair = ratioFromCounts(counts, 'stable');
  const expected = (305*123 + 300*54 + 200*6 + 100*2 + 50)/(305*189);
  assert.equal(pair.accV2, expected);
  assert.ok(error(scoreV2({...pair, accV2:NaN, acc:20, splitJudgements:true}).accV2, expected) < 1e-15);
  assert.deepEqual(scoreV2({...pair, accV2:0}), {accV2:0, usedV1Fallback:false});
  assert.deepEqual(scoreV2({splitJudgements:true, acc:97}), {accV2:.97, usedV1Fallback:false});
  assert.deepEqual(scoreV2({acc:97}), {accV2:.97, usedV1Fallback:true});
  const entries = [[], ['SV2']].map((mods, i) => ({md5:'a'.repeat(32), mode:3, player:'A',
    at:Date.UTC(2025,0,1)+i, mods, counts}));
  const read = await readHistory([new File([JSON.stringify(entries)], 'scores.json')]);
  assert.deepEqual(read.scores.map(p => p.accV2), [expected, expected]);
  assert.equal(read.scores[1].ratioApp, undefined);
});

test('stable V2 replay headers and scanned lazer rejudgements keep their six-grade accuracy', async t => {
  await import('../docs/tizhi/js/demo-assets.js');
  const [name, encoded] = globalThis.TZ.demoReplayAssets.find(([n]) => n.endsWith('.osr'));
  const bytes = Buffer.from(encoded, 'base64');
  const reader = new globalThis.TZ.binary.Reader(bytes);
  reader.take(5);
  for (let i = 0; i < 3; i++) reader.string();
  [6, 1, 0, 93, 0, 0].forEach(n => bytes.writeUInt16LE(n, reader.take(2)));
  reader.take(7);
  bytes.writeUInt32LE(1 << 29, reader.pos);
  const {scores:[stable]} = await readHistory([new File([bytes], name)]);
  const exact = (6*300 + 100 + 93*305) / 30500;
  assert.equal(stable.accV2, exact);
  assert.equal(stable.splitJudgements, true);
  assert.equal(stable.ratioApp, undefined);

  const store = await openProfileStore({name:t.name, indexedDB:null});
  t.after(() => store.close());
  const p = {...oldPlay, id:'play', source:'lazer', sourceKind:'lazer-counts', total:110, verifiedTotal:110,
    splitJudgements:true, accV2:.965, ratioV1:.97, ratioApp:.96, replayFileHash:'linked'};
  await store.putPlays([p]);
  const chart = {md5:p.md5, n_obj:100, n_ln:10, replays:new Map([['linked', new File([], 'linked')]])};
  const client = {async rejudgeLazer() { return [{total:100, acc:29800/300, accV2:exact}]; }};
  const rejudged = new Map();
  await rejudgeScanned(chart, [p], {store,client}, rejudged);
  await refreshHistory({store,params,rejudged});
  const [saved] = await store.listPlays();
  assert.equal(saved.sourceKind, 'lazer-rejudge');
  assert.deepEqual([saved.accV2, saved.ratioV1, saved.ratioApp], [exact,.97,.96]);
});

const profile = {level:5, u:[0,0,0,0]};
const rating = {star_pub:5, star_hm:4, g:0, v:[0,0,0,0], s:1};
const atPeak = {level:5.5, u:[.2,-.1,.05,.15]};
const rusty = {
  level:5, u:atPeak.u, beta:0, count:30, nodeCount:2, paramsVersion:params.version,
  cov6:Array.from({length:36}, (_,i) => i % 7 === 0 ? 1 : 0),
  history:[{day:19000, level:atPeak.level}, {day:19014, level:5}],
};

function subjectPlay(k, i, {z = 5.5 - i / 200, s = 1, rate = 1, acc = k === 4 ? 97.5 : 96} = {}) {
  return {title:`Song ${i}`, md5:`local-${k}-${i}`, rate, acc, rating:{...rating, s, z_dan_pub:z,
    dan5:{songGroup:i, w:[0,1,2,3,4].map(x => Number(x === k)),
      od:8, dur:180, lnFrac:k === 4 ? .8 : 0, vibro:0}}};
}
const songs = (k, n) => Array.from({length:n}, (_, i) => subjectPlay(k, i));
const skillFor = (k, plays, player = profile) => calculateDan5(plays, player, model, catalog, params).skills[k];

test('S1 floors only positive slopes at 0.87, soft caps every rice subject and never halves jack', () => {
  for (let k = 0; k < 4; k++) {
    function delta(acc, s) {
      const p = subjectPlay(k, 0, {z:5, acc, s});
      const [row] = creditPlay(p, model, catalog, params), ref = s1(p, k);
      for (const key of ['base','delta','credited']) near(row[key], ref[key]);
      return row.delta;
    }
    assert.equal(delta(97, .42), delta(97, .87));
    assert.ok(delta(97, 1.5) < delta(97, .87));
    const high = delta(100, .42);
    assert.ok(high > 1.49 && high < 1.5);
    assert.equal(delta(96, .42), 0);
    assert.ok(delta(95.9, .42) < delta(95.9, .87));
    assert.equal(delta(91, .42), -1.5);
  }
});

test('r11 rice weights and peak remainder at 0, 1, 3, 4, 20, 50, 100 and 101 songs', () => {
  for (let k = 0; k < 4; k++) {
    for (const n of [0,1,3,4,20,50,100,101]) {
      const plays = songs(k, n), skill = skillFor(k, plays);
      const have = Math.min(n, 100), tail = .95 ** have;
      const expected = plays.map(p => s1(p, k).credited).sort((a,b) => b-a);
      assert.equal(skill.mode, 'pp95_tail');
      assert.equal(skill.eligibleCount, n);
      assert.equal(skill.eligibleRows.length, n);
      assert.equal(skill.have, have);
      assert.equal(skill.rows.length, have);
      assert.equal(skill.status, have < 4 ? 'sparse' : have < 15 ? 'rough' : 'reference');
      near(skill.tailWeight, tail);
      near(skill.songWeight, 1 - tail);
      near(skill.tailContribution, tail * skill.fallbackGrade);
      near(skill.grade, r11(expected.slice(0, have), skill.fallbackGrade));
      skill.eligibleRows.forEach((row, i) => {
        const w = i < have ? .05 * .95 ** i : 0;
        assert.equal(row.counted, i < have);
        assert.equal(row.reason, i < have ? 'counted' : 'overflow');
        near(row.credited, expected[i]);
        near(row.weight, w);
        near(row.contribution, w * expected[i]);
      });
    }
  }
});

test('rice deduplication keeps first ties, removes strays down to four and renormalizes without a peak', () => {
  const top = [2,0,1,3].map(i => subjectPlay(0, i, {z:7}));
  const low = [4,5].map(i => subjectPlay(0, i, {z:2}));
  const plays = [subjectPlay(0, 2), ...top, {...top[0], rate:1.1}, ...low];
  const r = skillFor(0, plays);
  assert.deepEqual(r.rows.map(row => row.play), top);
  assert.equal(r.eligibleCount, 6);
  assert.equal(r.tailWeight, .95 ** 4);
  for (const row of r.eligibleRows.slice(4))
    assert.deepEqual([row.reason,row.counted,row.weight,row.contribution], ['stray',false,0,0]);
  for (const n of [0,1,3,4,20,101]) {
    const sample = songs(2, n), skill = skillFor(2, sample, null);
    assert.equal(skill.fallbackGrade, null);
    assert.equal(skill.tailContribution, 0);
    if (n < 4) assert.equal(skill.grade, null);
    else {
      const values = sample.slice(0, 100).map(p => s1(p, 2).credited);
      near(skill.grade, r11(values, 0) / (1 - .95 ** values.length));
    }
  }
});

function lnArchive(n) {
  const plays = songs(4, n);
  plays[0] = subjectPlay(4, 0, {z:6});
  return [...plays, subjectPlay(4, 0, {rate:1.1, z:5.8}), subjectPlay(4, 0, {rate:1.2, z:6.2}),
    subjectPlay(4, 0, {rate:1.100001, z:5}), subjectPlay(4, 0, {rate:1.2, z:5.9})];
}

test('LN keeps both hard caps and bars, and separate rates cannot displace scoring songs', () => {
  for (const v2 of [false, true]) {
    function credit(acc) {
      const p = subjectPlay(4, 0, {z:5, s:.42, acc});
      if (v2) p.accV2 = acc / 100;
      return creditPlay(p, model, catalog, params)[0];
    }
    assert.equal(credit(v2 ? 97 : 97.5).delta, 0);
    assert.equal(credit(92).delta, -1.5);
    assert.equal(credit(100).delta, 1.5);
  }
  const plays = lnArchive(24);
  const winners = [plays[25], ...plays.slice(1, 20)];
  const expected = winners.map(p => creditPlay(p, model, catalog, params)[0]);
  const skill = skillFor(4, plays);
  assert.equal(skill.mode, 'top20_equal');
  assert.equal(skill.have, 20);
  assert.equal(skill.eligibleCount, 26);
  assert.deepEqual(skill.rows, expected);
  assert.equal(skill.grade, expected.reduce((sum, r) => sum + r.credited, 0) / 20);
  const list = skill.eligibleRows;
  assert.deepEqual(list.slice(0, 3).map(r => r.play.rate), [1.2,1,1.1]);
  assert.equal(list[2].play, plays[24]);
  assert.equal(list[21].reason, 'counted');
  assert.deepEqual(list.filter(r => r.counted).map(r => r.play), winners);
  for (const row of list) {
    const counted = winners.includes(row.play);
    assert.equal(row.reason, counted ? 'counted' : row.song === 0 ? 'same_song_rate' : 'outside_top20');
    assert.equal(row.weight, counted ? 1 / 20 : 0);
    near(row.contribution, row.weight * row.credited);
  }
});

test('LN marks all sparse rates uncounted and separates trimmed songs from those outside the top 20', () => {
  const sparse = skillFor(4, lnArchive(3));
  assert.equal(sparse.have, 3);
  assert.equal(sparse.grade, sparse.fallbackGrade);
  assert.equal(sparse.eligibleCount, 5);
  assert.ok(sparse.eligibleRows.every(r => !r.counted && !r.weight && r.reason === 'sparse'));
  const plays = songs(4, 24).map((p,i) => i < 6 ? p : subjectPlay(4, i, {z:2}));
  const ln = skillFor(4, [...plays, {...plays[0], rate:1.1}]);
  assert.equal(ln.have, 6);
  assert.equal(ln.rows[0].play, plays[0]);
  assert.equal(ln.eligibleRows[1].reason, 'same_song_rate');
  assert.equal(ln.eligibleRows.filter(r => r.reason === 'stray').length, 14);
  assert.equal(ln.eligibleRows.filter(r => r.reason === 'outside_top20').length, 4);
  assert.ok(ln.eligibleRows.every(r => r.weight === (r.counted ? 1 / 6 : 0)));
});

function sparseGrades(player) {
  const plays = [1,2,3].map(i => ({md5:String(i), rate:1, acc:97, rating:{
    ...rating, z_dan_pub:5, dan5:{w:[1,0,0,0,0], od:8, dur:150, lnFrac:0, vibro:0},
  }}));
  const {course, skills} = calculateDan5(plays, player, model, catalog, params);
  assert.equal(skills[0].have, 3);
  for (const skill of skills) {
    assert.equal(skill.status, 'sparse');
    if (skill.have) near(skill.grade, r11(skill.rows.map(row => row.credited), skill.fallbackGrade));
    else assert.equal(skill.grade, skill.fallbackGrade);
  }
  return {course:course.grade, fallback:skills.map(s => s.fallbackGrade), grades:skills.map(s => s.grade)};
}

test('course and sparse subjects use the highest valid observation after a decline', () => {
  assert.equal(peakProfile(atPeak, params), atPeak);
  const expected = sparseGrades(atPeak);
  const current = sparseGrades({...atPeak, level:rusty.level});
  assert.ok(current.course < expected.course);
  assert.ok(current.fallback.every((g, k) => g < expected.fallback[k]));
  assert.deepEqual(sparseGrades(rusty), expected);
  const stale = {...rusty, peakIndex:1, peakLevelPub:9, history:[...rusty.history, {day:NaN, level:9}]};
  assert.deepEqual(sparseGrades(stale), expected);
});

test('negative and above-peak calibration leave course and sparse grades unchanged', () => {
  const expected = sparseGrades(atPeak);
  const down = offsetProfile(rusty, -.8, params), up = offsetProfile(rusty, 1, params);
  assert.ok(down.level < rusty.level && up.level > atPeak.level);
  assert.deepEqual(sparseGrades(down), expected);
  assert.deepEqual(sparseGrades(up), expected);
  const {history, ...base} = rusty;
  for (const delta of [-.8, 1]) {
    assert.equal(peakProfile(offsetProfile(base, delta, params), params).level, base.level);
  }
});

test('a saved public peak without history restores course and sparse grades', () => {
  const saved = {level:rusty.level, u:rusty.u, peakLevelPub:publicLevel(atPeak.level, params)};
  assert.deepEqual(sparseGrades(saved), sparseGrades(atPeak));
  assert.equal(peakProfile(saved, {...params, star_field:'star_pub'}).level, saved.peakLevelPub);
  const higher = {...saved, level:6};
  assert.equal(peakProfile(higher, params), higher);
});

function officialPlay(k, grade, acc, at = Date.UTC(2025, 0, 1)) {
  const [md5] = Object.entries(model.official).find(([,m]) => m.k === k && m.dan === grade);
  return {md5, rate:1, acc, at, source:'stable'};
}

test('all official REFORM courses and four subjects cover 1st–Eta, LN covers 1st–15th', () => {
  const entries = Object.values(model.official);
  assert.equal(entries.length, 29 + 74 + 15);
  for (const [group, count] of [['course',29], ['single',74], ['ln',15]]) {
    assert.equal(entries.filter(item => item.group === group).length, count);
  }
  for (let k = 0; k < 6; k++) {
    const grades = new Set(entries.filter(item => item.k === k).map(item => item.dan));
    assert.deepEqual(grades, new Set(Array.from({length:k === 4 ? 15 : 17}, (_,i) => i + 1)));
  }
});

function localPlay(title, dur, version = '') {
  return {title, version, md5:hash(title + version, 'md5'), rate:1, acc:97, source:'stable',
    rating:{...rating, z_dan_pub:5, dan5:{w:[1,0,0,0,0], od:8, dur, lnFrac:0, vibro:0}}};
}

test('emik Zeta and its four singles grant only their own clears, including Finixe as 乱', async t => {
  const ids = ['178c29a03712fcdf629cd47a75a31baf', 'a98b4b0f34252cb389a642688f00e26b',
    'c18fb6460f0ba3bf2dd026bdeacb517f', '3cb84b2fa42aeb0afd66f68e47cf7c3e'];
  const courseId = '7fab4c2623aac25d74f9300bfc4394c1';
  const expected = [...ids, courseId].sort();
  assert.deepEqual(Object.keys(model.official).filter(m => model.official[m].dan === 16).sort(), expected);
  const plays = [...ids, courseId].map(md5 => ({...localPlay('Zeta', 145), md5, acc:96}));
  const result = calculateDan5(plays, profile, model, catalog, params);
  assert.equal(result.course.official.md5, courseId);
  assert.deepEqual(result.skills.slice(0,4).map(s => s.official.md5), ids);
  assert.ok(result.skills.every(s => !s.have));
  for (const change of [{acc:95.99}, {rate:1.5}, {source:'manual'}, {failed:true}]) {
    assert.deepEqual(calculateDan5(plays.map(p => ({...p,...change})), profile, model, catalog, params).official, []);
  }
  const old = ['6874be90ddd6e242e810f66d0025b3f7','c639942dce58bc3d32dd5db6a7a8f9fd'];
  assert.deepEqual(calculateDan5(old.map(md5 => ({...plays[2],md5})), profile, model, catalog, params).official, []);
  const get = panelDOM(t);
  await createDan5Panel({})({profile, plays, matched:plays.length, params}, plays);
  assert.match(get('dan5-course').textContent, /实过 REFORM Zeta · 96\.0%/);
  assert.match(get('dan5-cards').children[2].textContent, /实过 REFORM Zeta 乱 · 96\.0%/);
});

test('both REFORM 6th badges render at 1× without adding representative songs', async t => {
  const plays = [
    {...localPlay('Dan ~ REFORM ~ 2nd Pack', 480, '~ 6th ~ (Marathon)'),
      md5:'19a5effec96c0af6728364e6b9aee39c', acc:97.13},
    {...localPlay('M-A ~ 6th', 180), md5:'d66a3062345fe73299df668bd9ca18aa', acc:96.5},
  ];
  const {course, skills, official} = calculateDan5(plays, profile, model, catalog, params);
  assert.equal(official.length, 2);
  assert.equal(course.official.md5, plays[0].md5);
  assert.equal(skills[3].official.md5, plays[1].md5);
  assert.ok(skills.every(s => !s.have));
  for (const play of plays) assert.deepEqual(creditPlay(play, model, catalog, params), []);
  const get = panelDOM(t);
  await createDan5Panel({})({profile, plays, matched:plays.length, params}, plays);
  assert.match(get('dan5-course').textContent, /实过 REFORM 6th · 97\.1%/);
  assert.match(get('dan5-cards').children[3].textContent, /实过 REFORM 6th 切 · 96\.5%/);
});

test('REFORM INTRO 1st–3rd hashes never count as clears or representative songs, even without metadata', () => {
  const plays = [
    '42549601029cfa933678d2f3e99eb772',
    '574c25b8ce4cace4eb18f0003d4f8466',
    'ad443dee0e185b1d473dedb546d37ebe',
  ].map(md5 => ({...localPlay('', 480), md5:md5.toUpperCase()}));
  const {official, course, skills} = calculateDan5(plays, profile, model, catalog, params);
  assert.deepEqual(official, []);
  assert.equal(course.official, null);
  assert.ok(skills.every(s => !s.have && !s.official));
});

test('long local courses stay out of the list while long singles and short dan practice stay in', () => {
  const courses = [localPlay('Malody 4K Extra 5th Dan', 480), localPlay('Eternal-Team 4K Regular Course v1', 480)];
  const singles = [localPlay('Dans la mer de son', 400), localPlay('Ice Angel', 400, 'Marathon'),
    localPlay('Galaxy Collapse', 402), localPlay('Dan ~ Practice Pack', 180, 'Single')];
  const {skills, official} = calculateDan5([...courses, ...singles], profile, model, catalog, params);
  assert.deepEqual(official, []);
  assert.deepEqual(skills.flatMap(s => s.rows.map(row => row.play.title)), singles.map(p => p.title));
});

test('course terms in Version use original seconds and never filter catalog charts', () => {
  for (const version of ['Dan', 'Courses', '6dan', '8.4Dan', '10thDan', '段位', '整段', '考段']) {
    const fast = {...localPlay('Pack', 360, version), rate:1.5};
    const slow = {...localPlay('Pack', 359.99, version), rate:.75};
    assert.deepEqual(creditPlay(fast, model, catalog, params), [], version);
    assert.equal(creditPlay(slow, model, catalog, params).length, 1, version);
  }
  const known = {...localPlay('5th Dan', 480, 'Course'), md5:'5347737A100DCE957D6161DC6F6E0757'};
  assert.ok(catalog.get(known.md5).dur >= 360);
  assert.ok(creditPlay(known, model, catalog, params).length);
});

test('official passes keep the best real grade, date and accuracy independently of representative songs', () => {
  const plays = [officialPlay(5, 10, 96), officialPlay(2, 16, 98),
    {...officialPlay(4, 11, 97), accV2:.96}, officialPlay(5, 10, 98, Date.UTC(2025, 5, 1))];
  const {course, skills} = calculateDan5(plays, profile, model, catalog, params);
  assert.deepEqual([course.official.grade, course.official.acc, course.official.at], [10,.98,plays.at(-1).at]);
  assert.equal(skills[4].official.grade, 11);
  assert.equal(skills[2].official.grade, 16);
  assert.ok(skills.every(s => !s.have));
  const fake = ['incomplete','excluded','needsReplay','variable'].map(flag => ({...plays[0], [flag]:true}));
  fake.push({...plays[0], source:'manual'}, {...plays[2], accV2:undefined, acc:100});
  assert.equal(calculateDan5(fake, profile, model, catalog, params).official.length, 0);
});

const at = Date.UTC(2025, 2, 1);
const oldPlay = {md5:'2af9474cdc00229d9cbc30b7a5d9dd57', rate:1, rating, acc:97, at, source:'stable'};
test('五科目录缺失只在影响段位时提醒，保留可读的原速成绩', async () => {
  const rows = [oldPlay, {...oldPlay, rate:1.5}];
  let notices = 0;
  const client = {lookupMany: async (requests, opts) => {
    assert.equal(opts.throwOnFailure, true);
    throw Object.assign(Error('offline'), {code:'V5_CATALOG', rows:requests.map(r =>
      r.rate === 1 ? {...rating, z_dan_pub:1.5} : null)});
  }};
  const recovered = await withDan5Ratings(rows, {client}, catalog, () => false, () => notices++);
  assert.equal(recovered[0].rating.z_dan_pub, 1.5);
  assert.equal(recovered[1], rows[1]);
  assert.equal(notices, 1);
  await withDan5Ratings([recovered[0]], {client}, catalog, () => false, () => notices++);
  assert.equal(notices, 1);
});

test('old archives hydrate once per speed from verified cache then exact grid without writing or refitting', async () => {
  const local = {...oldPlay, md5:'b'.repeat(32), ratingSource:'unranked'};
  const plays = [oldPlay, {...oldPlay, at:at+1}, {...oldPlay, rate:1.5}, local];
  const before = structuredClone(plays);
  const dan5 = {w:[1,0,0,0,0], od:8, dur:123, vibro:0, lnFrac:0, songKey:'artist:title'};
  const store = {async getRatings(requests) {
    assert.equal(requests.length, 3);
    return [{z_dan_pub:5}, null, {z_dan_pub:6, dan5}];
  }};
  const client = {async lookupMany(rows, opts) {
    assert.deepEqual(rows, [{md5:oldPlay.md5, rate:1.5}]);
    assert.equal(opts.scope, 'dan5-lookup');
    return [{z_dan_pub:7}];
  }};
  const view = await withDan5Ratings(plays, {store,client}, catalog);
  assert.deepEqual(plays, before);
  assert.deepEqual(view.map(p => p.rating.z_dan_pub), [5,5,7,6]);
  assert.deepEqual(view.at(-1).rating.dan5, dan5);
  assert.equal(await withDan5Ratings(view, {}, catalog), view);
  assert.ok(creditPlay(view[0], model, catalog, params).length);
  const rows = [view.at(-1), {...view.at(-1), acc:100, md5:'e'.repeat(32)}];
  const [jack] = calculateDan5(rows, profile, model, catalog, params).skills;
  assert.equal(jack.have, 1);
  assert.equal(jack.rows[0].play.acc, 100);
});

test('complete old ratings hydrate names across speeds without changing any readings or saving', async t => {
  const client = createV5Catalog({fetchImpl:fetch});
  const {md5} = oldPlay;
  const [hit] = await client.lookupMany([{md5}]);
  assert.equal(hit.version, '4K HD');
  const title = hit.title, local = 'a'.repeat(32);
  const saved = {...oldPlay, title, rating:{...rating, z_dan_pub:6}};
  const plays = [saved, {...saved, rate:1.17}, {...saved, source:'manual', title:title + ' · 4K HD'},
    {...saved, md5:local, rate:.85, title:'REFORM Dan Pack', rating:{...saved.rating, dan5:{}}}];
  const before = structuredClone(plays);
  const store = {async getRatings(rows) {
    return rows.map(r => r.md5 === local && r.rate === 1 ? {version:'10th Dan', z_dan_pub:8} : saved.rating);
  }};
  const lookup = t.mock.method(client, 'lookupMany');
  const view = await withDan5Ratings(plays, {client, store}, catalog);
  assert.deepEqual(lookup.mock.calls.map(c => c.arguments[0]), [[{md5, rate:1}]]);
  assert.deepEqual(plays, before);
  assert.deepEqual(view.map(p => p.version), ['4K HD', '4K HD', '4K HD', '10th Dan']);
  assert.equal(view[2].title, title);
  view.forEach((p,i) => assert.equal(p.rating, plays[i].rating));
});

test('a name-only 1× catalog lookup cannot overwrite the cached dan reading', async () => {
  const store = {getRatings:async () => [{z_dan_pub:5}]};
  const client = {lookupMany:async () => [{version:'4K HD', z_dan_pub:8}]};
  const [view] = await withDan5Ratings([oldPlay], {store, client}, catalog);
  assert.equal(view.version, '4K HD');
  assert.equal(view.rating.z_dan_pub, 5);
});

function packMap(version) {
  return Buffer.from('osu file format v14\n[General]\nMode:3\n[Metadata]\nTitle:REFORM Dan Pack\nArtist:Test\n' +
    'Version:  ' + version + '  \n' +
    '[Difficulty]\nCircleSize:4\nOverallDifficulty:8\n[TimingPoints]\n0,500,4,2,0,100,1,0\n[HitObjects]\n' +
    Array.from({length:96}, (_, i) => [64 + 128*(i%4),192,1000+125*i,1,0,'0:0:0:0:'].join(',')).join('\n'));
}

test('directory metadata trims and bounds Version without interpreting markup', async () => {
  const version = '<img src=x onerror=alert(1)>' + '段'.repeat(300);
  const charts = [];
  await scanDirectory([new File([packMap(version)], 'version.osu')], {
    onBatch:batch => charts.push(...batch),
  });
  assert.equal(charts[0].version, version.slice(0, 256));
});

async function localContext(t) {
  const store = await openProfileStore({name:t.name, indexedDB:null});
  const runtime = await createV5Runtime({fetch});
  const worker = {terminate() {}, postMessage:message => void handle(message)};
  const handle = createWorkerHandler({postMessage:data => worker.onmessage({data}),
    runtimeFactory:() => runtime, catalogFactory:() => ({lookupMany:rows => rows.map(() => null)})});
  const client = new V5WorkerClient({worker});
  t.after(() => { store.close(); client.close(); runtime.dispose(); });
  return {store, client, params};
}

for (const scan of [false, true]) test((scan ? 'directory scan' : 'direct .osu import') +
    ' preserves each difficulty of a same-title dan pack', async t => {
  panelDOM(t);
  const ctx = await localContext(t), versions = ['10th Dan', 'Alpha'];
  const maps = versions.map(packMap), files = maps.map((bytes, i) => new File([bytes], i + '.osu'));
  const scores = maps.map((bytes, i) => ({player:'A', md5:hash(bytes, 'md5'), at:at+i,
    mode:3, keys:4, rate:1, statistics:{perfect:91, great:5}}));
  const history = new File([JSON.stringify(scores)], 'scores.json');
  await importHistory(scan ? [history] : [history, ...files], ctx);
  if (scan) {
    const stats = await runUnranked(files, {...ctx, concurrency:1, createClient:() => ctx.client});
    assert.equal(stats.computed, 2);
  }
  const plays = await ctx.store.listPlays();
  assert.equal(plays.length, 2);
  for (const [i, {md5}] of scores.entries()) {
    const play = plays.find(p => p.md5 === md5);
    assert.equal(play.version, versions[i]);
    assert.equal((await ctx.store.getRating(md5, 1)).version, versions[i]);
    assert.equal(chartName('strong', play).textContent, 'REFORM Dan Pack [' + versions[i] + ']');
  }
});

test('direct file import and old local rescan store only a lightweight description, with no refit', async t => {
  const {store, client} = await localContext(t);
  const osu = packMap('10th Dan'), md5 = hash(osu, 'md5'), file = new File([osu], 'test.osu');
  const row = {player:'A', md5, at, mode:3, keys:4, rate:.85, statistics:{perfect:91, great:5}};
  const result = await importHistory([file, new File([JSON.stringify([row])], 'scores.json')], {store,client,params});
  const [p] = result.plays, cached = await store.getRating(md5, .85);
  assert.equal(p.accV2, (91*305 + 5*300)/(96*305));
  assert.ok(Number.isFinite(p.rating.z_dan_pub));
  assert.deepEqual(p.rating.dan5, describeDan5(osu, model.geom5));
  assert.deepEqual(cached.dan5, p.rating.dan5);
  assert.deepEqual(Object.keys(cached.dan5).sort(), ['dur','lnFrac','od','songKey','vibro','w']);
  const {dan5, z_dan_pub, ...legacy} = p.rating;
  delete cached.dan5;
  delete cached.version;
  await store.putRating(md5, p.rate, cached);
  await store.putPlays([{...p, version:undefined, rating:legacy}]);
  const save = t.mock.method(store, 'saveSnapshot');
  const stats = await runUnranked([file], {params,store,createClient:() => assert.fail('cached chart recalculated')});
  assert.equal(stats.computed, 0);
  assert.equal(save.mock.calls.length, 1);
  assert.equal(save.mock.calls[0].arguments[0].profile, undefined);
  assert.deepEqual((await store.listPlays())[0], p);
  assert.equal((await store.getRating(md5, .85)).version, '10th Dan');
  assert.deepEqual((await store.getRating(md5, .85)).dan5, dan5);
  assert.deepEqual(await store.getProfile(), result.profile);
});

// Small DOM surface for Node. Treat even a single HTML sink as a failure.
function panelDOM(t) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.open = false; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(k, v) { this.attrs[k] = v; }
    set textContent(s) { this.children = s === '' ? [] : [String(s)]; }
    get textContent() { return this.children.map(c => c.textContent ?? c).join(''); }
    set innerHTML(_) { assert.fail('HTML sink'); }
    click() { this.onclick(); }
  }
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, new Element(id));
    return nodes.get(id);
  }
  globalThis.document = {createElement:tag => new Element(tag), getElementById:get};
  t.after(() => { delete globalThis.document; });
  return get;
}

function tableParts(list) {
  const table = list.children.find(node => node.tag === 'table');
  const [head, body, foot] = table.children;
  const more = list.children.find(node => node.tag === 'button');
  return {header:head.children[0].children, body, foot, more};
}

test('rice details keep names in column two, show weights and a separate peak footer, and toggle 50/101', async t => {
  const get = panelDOM(t), render = createDan5Panel({});
  const plays = songs(0, 101), list = get('dan5-list');
  await render({profile, plays, matched:plays.length, params}, plays);
  const cards = get('dan5-cards').children;
  assert.match(cards[0].textContent, /计入 100 首/);
  assert.doesNotMatch(cards[0].textContent, /托底/);
  assert.ok(cards.slice(0, 4).every(c => !c.textContent.includes('/20')));
  cards[0].click();
  const {header, body, foot, more} = tableParts(list);
  assert.equal(header.length, 6);
  assert.equal(header[5].textContent, '权重');
  assert.equal(body.children.length, 50);
  assert.equal(body.children[0].children[1].textContent, 'Song 0');
  assert.equal(body.children[0].children[5].textContent, '5.00%');
  assert.equal(body.children[1].children[5].textContent, '4.75%');
  assert.match(list.textContent, /代表曲占 99\.41%，历史巅峰托底 0\.59%（约/);
  assert.match(foot.textContent, /托底历史巅峰档案.*段0\.59%/);
  assert.equal(more.textContent, '展开全部 101 首');
  more.click();
  assert.equal(more.attrs['aria-expanded'], 'true');
  assert.equal(body.children.length, 101);
  assert.equal(body.children[100].children[5].textContent, '百首外');
  assert.equal(body.children[100].className, 'dan5-uncounted');
  assert.equal(more.textContent, '收起至前 50 首');
  more.click();
  assert.equal(body.children.length, 50);
  assert.equal(more.attrs['aria-expanded'], 'false');
  get('dan5-tabs').children[1].click();
  assert.match(list.textContent, /历史巅峰托底 100\.00%/);
  assert.equal(tableParts(list).body.children.length, 0);
  assert.ok(!tableParts(list).more);
});

test('LN details show counted rates beyond rank 20, reference rows and the full 50/54 toggle', async t => {
  const get = panelDOM(t), plays = lnArchive(52), list = get('dan5-list');
  await createDan5Panel({})({profile, plays, matched:plays.length, params}, plays);
  get('dan5-cards').children[4].click();
  const {header, body, foot, more} = tableParts(list);
  assert.match(list.textContent, /同歌最高前 20 首直接平均.*不同倍速列出全部合格长条谱/);
  assert.equal(foot, undefined);
  assert.equal(header[5].textContent, '状态');
  assert.equal(body.children.length, 50);
  const cell = (i, j) => body.children[i].children[j].textContent;
  assert.deepEqual([0,1,2].map(i => cell(i, 2)), ['1.20×','1.00×','1.10×']);
  assert.deepEqual([0,1,2,21,22].map(i => cell(i, 5)), ['计入','同歌另速','同歌另速','计入','榜外参考']);
  assert.equal(body.children[1].className, 'dan5-uncounted');
  assert.equal(more.textContent, '展开全部 54 首');
  more.click();
  assert.equal(body.children.length, 54);
  assert.equal(cell(53, 5), '榜外参考');
  assert.equal(more.textContent, '收起至前 50 首');
  more.click();
  assert.equal(body.children.length, 50);
});

test('sparse and trimmed rows have distinct rice and LN labels, including when the peak is missing', async t => {
  const get = panelDOM(t), render = createDan5Panel({}), list = get('dan5-list');
  const show = (plays, profile) => render({profile, plays, matched:plays.length, params}, plays);
  await show([...songs(0, 3), ...songs(4, 3)], profile);
  const [jack] = get('dan5-cards').children;
  assert.match(jack.textContent, /3 首 · 巅峰托底/);
  jack.click();
  assert.match(list.textContent, /代表曲占 14\.26%，历史巅峰托底 85\.74%/);
  const tabs = get('dan5-tabs').children;
  tabs[4].click();
  assert.equal(tableParts(list).body.children[0].children[5].textContent, '未计入');
  await show([0,4].flatMap(k => [...songs(k, 5), subjectPlay(k, 5, {z:2})]), profile);
  const lastLabel = () => tableParts(list).body.children.at(-1).children[5].textContent;
  assert.equal(lastLabel(), '偏低未计');
  tabs[0].click();
  assert.equal(lastLabel(), '偏低未计');
  await show(songs(0, 4), null);
  assert.match(list.textContent, /暂无历史巅峰档案/);
  assert.equal(tableParts(list).foot, undefined);
  assert.equal(tableParts(list).body.children[0].children[5].textContent, '26.96%');
  assert.doesNotMatch(get('dan5-cards').textContent, /托底|NaN/);
});

test('manual selections and both name cells use text only, with one suffix and safe fallbacks', async t => {
  panelDOM(t);
  const store = await openProfileStore({name:t.name, indexedDB:null});
  t.after(() => store.close());
  const version = '<img src=x onerror=alert(1)>';
  await addManualPlays([{...oldPlay, title:'Song', version}], {store, params});
  const [manual] = await store.listPlays();
  assert.deepEqual([manual.title, manual.version], ['Song', version]);
  for (const tag of ['td', 'strong']) {
    const name = p => chartName(tag, p).textContent;
    assert.equal(name(manual), 'Song [' + version + ']');
    assert.equal(name({title:'Song [Alpha]', version:'Alpha'}), 'Song [Alpha]');
    assert.equal(name({version:'Alpha'}), '[Alpha]');
    assert.equal(name({title:'Song'}), 'Song');
    assert.equal(name({}), '本地谱面');
  }
});

test('the eight real demo readings render all five fallback cards, leave no hints or stale content', async t => {
  const demo = await previewDemo({params}), get = panelDOM(t);
  const runtime = await createV5Runtime({fetch});
  t.after(() => runtime.dispose());
  const maps = new Map();
  for (const [name, encoded] of globalThis.TZ.demoReplayAssets) {
    if (name.endsWith('.osr')) continue;
    const bytes = Buffer.from(encoded, 'base64');
    for (const b of name.endsWith('.osz') ? Object.values(unzipSync(bytes)) : [bytes]) maps.set(hash(b,'md5'), b);
  }
  assert.equal(demo.plays.length, 8);
  for (const {md5, rate, rating, version} of demo.plays) {
    const b = maps.get(md5), g = describeDan5(b, model.geom5);
    assert.equal(version, /^Version:(.*)$/m.exec(new TextDecoder().decode(b))[1].trim());
    assert.ok(error(rating.z_dan_pub, (await runtime.infer(b, rate)).z_dan_pub) < 1e-6);
    assert.equal(rating.dan5.songKey, g.songKey);
    for (const k of ['od','dur','lnFrac','vibro']) assert.ok(error(rating.dan5[k], g[k]) < 1e-6);
    assert.ok(vectorError(rating.dan5.w, g.w) < 1e-5);
  }
  const render = createDan5Panel({});
  await render({...demo, params});
  assert.ok(!get('dan5').hidden && get('dan5-tip').hidden && get('dan5-error').hidden);
  const cards = get('dan5-cards');
  assert.equal(cards.children.length, 5);
  assert.equal(cards.textContent.match(/巅峰托底/g).length, 4);
  assert.match(cards.children[4].textContent, /粗估 · [0-3]\/20/);
  assert.match(get('dan5-course').textContent, /综合整段参考/);
  cards.children[4].click();
  assert.match(get('dan5-list').textContent, /不足 4 首，先按历史巅峰水平和偏科粗估。/);
  await render({matched:0});
  assert.ok(get('dan5').hidden);
  assert.equal(get('dan5-list').textContent, '');
});

test('cards, tabs, exact official badges, untrusted titles, legacy hint and stale reads', async t => {
  const get = panelDOM(t);
  const title = '<img src=x onerror=alert(1)>';
  const rows = [4, 14, 15, 20, 24].flatMap((n,k) => Array.from({length:n}, (_,i) => ({
    md5:String(k*100+i), rate:1, title, acc:97.5, rating:{...rating, z_dan_pub:5+i/50, dan5:{
      od:8, dur:180, lnFrac:k===4 ? .8 : 0, vibro:0, w:[0,1,2,3,4].map(x => Number(x===k)),
    }},
  })));
  rows.at(-1).accV2 = .98; // Mix a known V2 with legacy-only LN records.
  const official = [officialPlay(5,10,98), {...officialPlay(4,11,97), accV2:.96}];
  const state = {profile, plays:[...rows, ...official], matched:rows.length, params};
  const pending = Promise.withResolvers();
  const render = createDan5Panel({store:{getRatings:async rows =>
    rows.some(row => row.md5 === 'c'.repeat(32)) ? pending.promise : []}});
  await render(state);
  const cards = get('dan5-cards').children, tabs = get('dan5-tabs').children;
  assert.match(get('dan5-course').textContent, /实过 REFORM 10th · 98.0%/);
  assert.match(cards[4].textContent, /实过 LN 11th/);
  assert.match(cards[0].textContent, /计入 4 首 · 托底 81%/);
  assert.match(cards[3].textContent, /计入 20 首 · 托底 36%/);
  assert.match(cards[4].textContent, /计入 20\/20 首/);
  cards[0].click();
  assert.equal(get('dan5-details').open, true);
  assert.match(get('dan5-list').textContent, /% V1/);
  tabs[4].click();
  const list = get('dan5-list');
  assert.equal(list.textContent.split(title).length - 1, 24);
  assert.equal(list.textContent.match(/榜外参考/g).length, 4);
  assert.match(list.textContent, /98\.00% V2/);
  assert.match(list.textContent, /97\.50% V1/);
  assert.equal(tabs[4].attrs['aria-pressed'], 'true');
  cards[4].click();
  assert.equal(get('dan5-details').open, false);
  const stale = render({...state, plays:[{...oldPlay, md5:'c'.repeat(32)}]});
  await new Promise(resolve => setImmediate(resolve));
  await render({matched:0});
  pending.resolve([null]);
  await stale;
  assert.ok(get('dan5').hidden);
  await render({...state, plays:[{...oldPlay, md5:'c'.repeat(32)}]});
  assert.equal(get('dan5-tip').hidden, false);
  assert.match(get('dan5-tip-text').textContent, /重扫/);
  await render({...state, plays:[{...oldPlay, rating:{...rating,z_dan_pub:5}}]});
  assert.match(get('dan5-tip-text').textContent, /高段乱键/);
});

test('the historical peak note stays visible above the collapsed dan5 help', async () => {
  const html = await readFile(url('../docs/tizhi/index.html'), 'utf8');
  assert.match(html, /<p id="dan5-note" class="muted small">按历史最高表现估算，不随近期手生或临时校准变动。<\/p>\s*<div id="dan5-info"[^>]* hidden>/);
});

test('strict journal CSP, no inline handlers and no internal terminology in new player copy', async () => {
  const html = await readFile(url('../docs/tizhi/index.html'), 'utf8');
  assert.match(html, /default-src 'none'; script-src 'self'/);
  assert.equal((html.match(/<script(?![^>]*src=)/g) ?? []).length, 1);
  assert.doesNotMatch(html, /\son\w+\s*=/i);
  assert.match(html, /id="overview"[\s\S]+id="dan5"[\s\S]+id="log"/);
  const panel = await readFile(url('../docs/tizhi/js/v5-dan5-panel.js'), 'utf8');
  assert.doesNotMatch(panel + html, /C1K1|\bM1\b|PAVA|\bB1\b|z_dan_pub|out11|g_vibro|quorum|LOSO|Spearman/i);
  assert.doesNotMatch(panel, /innerHTML|insertAdjacentHTML/);
});
