import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {gunzipSync, gzipSync} from 'node:zlib';
import {hitCountForClient, maniaPp, PP_MOD_RATE} from '../docs/js/pp-math.js';
import {buildAccCurve} from '../docs/js/v5/acc-curve.js';
import {retryDisplay} from '../docs/js/v5/chart-retry.js';
import {normalizeParams} from '../docs/js/v5/personal-predictor.js';
import {gapCoeffsFor, lazerAccuracy} from '../docs/js/v5/rates.js';
import {
  convertV1, convertV1G2c, decodeRatioS1, estimatePersonalDeltaU, expectedGap, expectedGapG2c,
  loadRatioS1, playedKey,
} from '../docs/pp/ratio.js';
import {createPpLibrary, estimateTotalPp, neutralProfile, rankPp} from '../docs/pp/recommend.js';

const read = path => readFile(new URL(path, import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestBytes = await read('../docs/pp/data/ratio-s1-manifest.json');
const manifest = JSON.parse(manifestBytes);
const packed = await read('../docs/pp/data/ratio-s1-int16.bin.gz');
const raw = gunzipSync(packed);
const catalog = JSON.parse(await read('../docs/js/v5/model/catalog/manifest.json'));
const lookup = gunzipSync(await read('../docs/js/v5/model/catalog/lookup.bin.gz'));
const fixture = JSON.parse(await read('./fixtures/ratio-s1-parity.json'));
const table = await loadRatioS1();
const clients = ['stable', 'lazer'];
const chart = row => ({od:row.od, rate:row.rate, rating:{v:row.v}, ratioS1:table.get(row.bid, row.rate)});
const near = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, a + ' vs ' + b);

test('RS11 pins the release and indexes every V5 bid at all three speeds, including the zero fallback', () => {
  assert.equal(digest(manifestBytes), 'cbb5faad3a04617c0fb8fdd45db1fbb72d88ab595f080450fadd90f594cb26b4');
  assert.equal(manifest.seal, fixture.seal);
  assert.equal(table.versionKey, fixture.catalog_version_key);
  assert.equal(table.versionKey, catalog.version_key);
  assert.equal(table.count, 22668);
  assert.equal(raw.length, 92 + 22668 * 40);
  assert.equal(raw.toString('ascii', 0, 4), 'RS11');
  assert.equal(raw.toString('hex', 12, 44), catalog.version_key);
  const n = lookup.readUInt32LE(8), bids = [];
  for (let p = 44 + n * 8; p < lookup.length; p += 22 + 44 + n * 2) bids.push(lookup.readUInt32LE(p));
  assert.equal(bids.length, table.count);
  bids.sort((a,b) => a-b);
  for (const [i, bid] of bids.entries()) {
    const p = 92 + 40 * i;
    assert.equal(raw.readUInt32LE(p), bid);
    for (const [j, mod] of ['ht', 'nm', 'dt'].entries()) {
      const six = table.get(bid, mod);
      assert.ok(six instanceof Float64Array && six.length === 6);
      for (let k = 0; k < 6; k++) {
        assert.equal(six[k], raw.readInt16LE(p + 4 + 12 * j + 2 * k) * manifest.scales[k]);
      }
    }
  }
  for (const rate of Object.values(PP_MOD_RATE)) {
    const map = {rate, ratioS1:table.get(1044345, rate)};
    assert.deepEqual(map.ratioS1, new Float64Array(6));
    for (const client of clients) assert.deepEqual(convertV1(.96, map, client), convertV1G2c(.96, map, client));
  }
  assert.equal(table.get(0, 'nm'), null);
  assert.equal(table.get(bids[0], 1.25), null);
  assert.equal(table.get(bids[0], 'all'), null);
  assert.deepEqual(table.get(bids[0], 'DT'), table.get(bids[0], 1.5));
});

test('RS11 rejects bad lengths, headers, scales and unsorted or duplicate IDs even after decompression', () => {
  const decode = bytes => decodeRatioS1(bytes, manifest.scales);
  for (const bytes of [raw.subarray(0, 2), raw.subarray(1), Buffer.concat([raw, Buffer.of(0)])]) {
    assert.throws(() => decode(bytes), /控彩表/);
  }
  for (const i of [0, 4, 8, 12, 43, 44, 91]) {
    const bytes = Buffer.from(raw);
    bytes[i] ^= 1;
    assert.throws(() => decode(bytes), /控彩表/);
  }
  for (const value of [0, -1, Infinity, NaN]) {
    const bytes = Buffer.from(raw);
    bytes.writeDoubleLE(value, 44);
    assert.throws(() => decode(bytes), /量化/);
  }
  for (const bid of [raw.readUInt32LE(92), raw.readUInt32LE(92) - 1]) {
    const bytes = Buffer.from(raw);
    bytes.writeUInt32LE(bid, 132);
    assert.throws(() => decode(bytes), /编号/);
  }
});

test('missing assets and same-size corruption fail closed with an injected fetch', async () => {
  await assert.rejects(loadRatioS1({fetchImpl:async () => new Response(null, {status:404})}), /HTTP 404/);
  for (const file of [manifestBytes, packed]) {
    const fetchImpl = async url => {
      const bytes = new URL(url).pathname.endsWith('.json') ? manifestBytes : packed;
      const copy = Buffer.from(bytes);
      if (file === bytes) copy[copy.length - 1] ^= 1;
      return new Response(copy);
    };
    await assert.rejects(loadRatioS1({fetchImpl}), /SHA-256/);
  }
});

test('the PP join rejects an internally consistent V5 catalog from a different release', async () => {
  const other = structuredClone(catalog), copy = Buffer.from(lookup);
  copy[12] ^= 1;
  other.version_key = copy.toString('hex', 12, 44);
  const gzip = gzipSync(copy, {level:1});
  Object.assign(other.files['lookup.bin.gz'], {sha256:digest(gzip), bytes:gzip.length});
  const library = createPpLibrary({fetchImpl:async href => {
    const url = new URL(href);
    if (url.pathname.endsWith('/model/catalog/manifest.json')) return Response.json(other);
    if (url.pathname.endsWith('/model/catalog/lookup.bin.gz')) return new Response(gzip);
    return new Response(await readFile(url));
  }});
  await assert.rejects(library('nm'), /目录版本不一致/);
});

test('57 licensed chart speeds reproduce all 798 frozen A320, display and PP values', t => {
  assert.equal(fixture.rows.length, 57);
  let points = 0, maxAcc = 0, maxPp = 0;
  for (const row of fixture.rows) {
    const map = chart(row);
    for (let j = 0; j < 6; j++) near(map.ratioS1[j], row.ratioS1_int16_decoded[j]);
    for (const {V1, deltaU, client, A320, display, pp} of row.points) {
      const value = convertV1(V1, map, client, deltaU);
      const score = maniaPp(row.sr, value.app, hitCountForClient(row.n_obj, row.n_ln, client));
      near(value.app, A320, 1e-11);
      near(value.display, display, 1e-11);
      near(score, pp, 1e-6);
      maxAcc = Math.max(maxAcc, Math.abs(value.app - A320), Math.abs(value.display - display));
      maxPp = Math.max(maxPp, Math.abs(score - pp));
      points++;
    }
  }
  assert.equal(points, 798);
  t.diagnostic('max accuracy error ' + maxAcc + ', max PP error ' + maxPp);
});

function checkMonotone(map, client) {
  for (let d = -12; d <= 12; d++) {
    let lastApp = 0, lastDisplay = 0;
    for (let i = 800; i <= 1000; i++) {
      const v1 = i / 1000, {app, display} = convertV1(v1, map, client, d / 1000);
      assert.ok(lastApp < app && app <= v1 && lastDisplay < display && display <= v1);
      lastApp = app;
      lastDisplay = display;
    }
  }
}

test('S1 stays strictly increasing on [0.8, 1] across both clients and the full offset range', () => {
  for (const row of fixture.rows) for (const client of clients) checkMonotone(chart(row), client);
});

test('each analytic guard rescales the whole residual, including after int16 rounding', () => {
  for (const client of clients) for (const rate of [.75, 1, 1.5]) {
    const [, b, c] = gapCoeffsFor({client, rate}), root = Math.sqrt(.2);
    // Each case activates a different bound, with an independently known scale.
    for (const [h, limit] of [
      [[.2, -1, 0], b],
      [[.5, 0, -2], (1 + c + b / (2 * root)) / 2],
      [[1, 0, 0], .8 - .012 - expectedGapG2c(.8, {rate}, client)],
    ]) {
      const map = {rate, ratioS1:[...h, ...h]};
      near(expectedGap(1, map, client) - expectedGapG2c(1, map, client), h[0] * (1 - 1e-6) * limit);
      checkMonotone(map, client);
    }
  }
});

test('personal offsets subtract S1 on the matched speed and fall back exactly to G2c', () => {
  const row = fixture.rows[0], {md5, rate} = row, map = chart(row);
  for (const client of clients) {
    const point = row.points.find(p => p.client === client && p.V1 === .98);
    const play = {md5, rate, ratioClient:client, ratioV1:point.V1, ratioApp:point.A320 - .004};
    const bias = m => estimatePersonalDeltaU([play], new Map([[playedKey(md5, rate), m]]), client);
    near(bias(map).deltaU, .004 / 11);
    for (const ratioS1 of [null, undefined, [], new Array(6), [1,2,3,4,5,NaN], [Infinity,1,2,3,4,5]]) {
      const local = {...map, ratioS1};
      const gap = expectedGapG2c(point.V1, local, client);
      assert.equal(expectedGap(point.V1, local, client), gap);
      near(bias(local).deltaU, (point.V1 - play.ratioApp - gap) / 11);
      assert.notEqual(bias(local).deltaU, bias(map).deltaU);
    }
    const other = {...map, rate:1.25};
    assert.deepEqual(convertV1(.96, other, client, .02), convertV1G2c(.96, other, client, .012));
  }
});

test('lazer PP cards, totals, linked personal curve and retry endpoints share the exact decoded row', async () => {
  const params = normalizeParams(JSON.parse(await read('../docs/js/v5/model/frozen_v5_plugin_params.json')));
  const player = {...neutralProfile(7, params), count:10, u:[.1, -.12, .07, .23]};
  const library = createPpLibrary({fetchImpl:async url => new Response(await readFile(new URL(url)))});
  const client = 'lazer', deltaU = .003;
  for (const mod of ['ht', 'nm', 'dt']) {
    const maps = await library(mod);
    const [row] = rankPp(maps, player, params, {client, deltaU, minAcc:0}).results;
    const {top1} = estimateTotalPp(maps, player, params, {client, deltaU});
    assert.equal(row.pp, top1.pp);
    assert.equal(row.acc, top1.acc);
    assert.deepEqual(row.ratioS1, table.get(row.bid, mod));
    const {rating, rate} = maps.find(m => m.bid === row.bid);
    const linked = JSON.parse(JSON.stringify({deltaU, ratioS1:Array.from(row.ratioS1)}));
    const map = {rating, rate, od:row.od, ...linked};
    const curve = buildAccCurve({...map, player, params, method:'P1_prior', useLazer:true});
    assert.equal(curve.personalAcc(curve.level), row.acc);
    const repeat = {acc:.97, baseAcc:.96, lo:.93, hi:.99};
    const retry = retryDisplay(repeat, map, true, deltaU);
    for (const [key, v1] of Object.entries(repeat)) {
      const shown = convertV1(v1, map, client, deltaU).display;
      assert.equal(retry[key], shown);
      assert.equal(lazerAccuracy(v1, map, deltaU).acc, shown);
      assert.notEqual(shown, convertV1G2c(v1, map, client, deltaU).display);
    }
  }
});
