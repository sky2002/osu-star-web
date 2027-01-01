import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';
import {scoreRealm} from './realm-fixture.mjs';
import {transactionFixture} from './fixtures/v5-profile-store.mjs';
import {createV5Catalog} from '../docs/js/v5/catalog.js';
import {normalizeParams, predictAccuracy} from '../docs/js/v5/personal-predictor.js';
import {openProfileStore} from '../docs/js/v5/profile-store.js';
import {estimateGapOffset} from '../docs/js/v5/rates.js';
import {buildRetryIndex, loadRetryModel, predictRetry, retryKey} from '../docs/js/v5/retry-predictor.js';
import {acceptHistoryFile} from '../docs/js/v5/ui.js';
import {loadDan5Catalog, loadDan5Model} from '../docs/tizhi/js/v5-dan5-catalog.js';
import {calculateDan5} from '../docs/tizhi/js/v5-dan5-engine.js';
import {importHistory, refreshHistory, rejudgeScanned} from '../docs/tizhi/js/v5-import.js';
import {saveCalibration} from '../docs/tizhi/js/v5-calibration.js';
import {rejudgeLazer} from '../docs/tizhi/js/v5-import-reader.js';

const docs = new URL('../docs/', import.meta.url);
const read = path => readFile(new URL(path, docs), 'utf8');
const params = normalizeParams(JSON.parse(await read('js/v5/model/frozen_v5_plugin_params.json')));
const fetchImpl = async url => new Response(await readFile(new URL(url)));
const client = createV5Catalog({fetchImpl});
const md5 = '2af9474cdc00229d9cbc30b7a5d9dd57'; // 422 objects including 32 holds
const at = Date.UTC(2025, 0, 1);
const hash = (input, algorithm = 'md5') => createHash(algorithm).update(input).digest('hex');
const num = (value, size = 4) => {
  const bytes = Buffer.alloc(size);
  if (size === 8) bytes.writeBigInt64LE(value);
  else bytes.writeIntLE(value, 0, size);
  return bytes;
};
const str = s => Buffer.concat([Buffer.from([11, Buffer.byteLength(s)]), Buffer.from(s)]);
function header(player, time, checksum = md5, native = false) {
  const counts = native ? [0, 0, 0, 2, 0, 1] : [60, 0, 0, 362, 0, 0];
  return Buffer.concat([Buffer.from([3]), num(native ? 30000019 : 20201101), str(checksum),
    str(player), str(hash(String(time))), ...counts.map(n => num(n, 2)), num(900000), num(422, 2),
    Buffer.from([0]), num(native ? 256 : 0), Buffer.from([0]), num(621355968000000000n + BigInt(time) * 10000n, 8)]);
}
function stable(...rows) {
  return new File([Buffer.concat([num(20250101), num(1), str(md5), num(rows.length),
    ...rows.flatMap(([name, time = at]) => [header(name, time), num(-1), num(0n, 8)])])], 'scores.db');
}
const scores = (...rows) => new File([JSON.stringify(rows.map(([player, user_id, time = at]) =>
  ({player, user_id, mode:3, md5, at:time, statistics:{perfect:454}})))], 'scores.json');
async function context(t, indexedDB = null) {
  const store = await openProfileStore({name:t.name, indexedDB, modelVersion:params.version});
  t.after(() => store.close());
  return {store, client, params};
}

test('all three page entries use the shared avatar pickers, CSP and directory rules', async () => {
  const shell = await read('js/v5/ui.js');
  assert.match(shell, /<input [^>]*accept="\.realm,\.realm\.bak,\.realm\.backup,\.osr,\.json,\.db,\.zip,\.osu,\.osz,\.osb" id="history-files">/);
  assert.match(shell, /multiple webkitdirectory hidden id="history-folder-files"/);
  assert.match(shell, /id="profile"[\s\S]+id="history-folder"[^>]*>.*选文件夹/);
  assert.doesNotMatch(await read('tizhi/js/v5-folders.js'), /history-files|history-folder-files/);
  for (const [page, entry] of [['index.html', 'js/v5/app.js'], ['pp/index.html', 'pp/app.js'],
    ['tizhi/index.html', 'tizhi/js/v5-app.js']]) {
    const html = await read(page);
    assert.match(html, /script-src 'self' 'wasm-unsafe-eval' 'sha256-/);
    assert.match(html, /worker-src 'self' blob:/);
    assert.match(await read(entry), /from '.*\/ui\.js\?v=\d{8}[a-z]*'[\s\S]*await setup\(/);
  }
  const paths = ['client.realm', 'files/a/' + 'a'.repeat(64), 'scores.db', 'Songs/song.osu',
    'scores.json', 'client.realm.lock', 'client.realm.note', 'client.realm.management/A.osr',
    'client.realm.bak', 'other.realm', 'osu!.db', '__MACOSX/old.osu', 'song.mp3'];
  for (const prop of ['fullPath', 'webkitRelativePath']) {
    assert.deepEqual(paths.filter(path => acceptHistoryFile({name:path.split('/').pop(), [prop]:'root/' + path})),
      paths.slice(0, 5));
  }
  assert.ok(acceptHistoryFile({name:'client.realm.backup'}));
  assert.ok(!acceptHistoryFile({name:'client.realm.lock'}));
});

test('stable database with two names and colliding replay hashes binds only checked accounts', async t => {
  const ctx = await context(t);
  const db = stable(['Main'], ['Side'], ['Main', at + 1], ['Side'], ['Guest']);
  const result = await importHistory([db], {...ctx, choosePlayer(players, warning, state) {
    assert.deepEqual(players[0], {name:'Main', count:2});
    assert.deepEqual([...state.preselected], ['Main']);
    assert.equal(state.details.get('Side').source, 'stable');
    return ['Main', 'Side'];
  }});
  assert.equal(result.player, 'Main + Side');
  assert.equal(result.matched, 3);
  assert.equal(new Set(result.plays.map(p => p.id)).size, 3);
  assert.equal((await importHistory([db], ctx)).total, 3);
  const more = stable(['Side', at + 2], ['Main']);
  assert.equal((await importHistory([more], {...ctx, choosePlayer:assert.fail})).total, 4);
  const third = await importHistory([db], {...ctx, choosePlayer(players, warning, state) {
    assert.deepEqual([...state.preselected].sort(), ['Main', 'Side']);
    assert.equal(state.count, 4);
    return {players:['Guest'], mode:'merge'};
  }});
  assert.equal(third.player, 'Main 等 3 个账号');
  assert.equal(third.matched, 5);
  assert.deepEqual((await ctx.store.getAccounts()).map(a => a.name), ['Main', 'Side', 'Guest']);
});

test('a stable play migrated to Realm counts once in either order without losing other accounts or native plays', async t => {
  const db = stable(['A'], ['B']);
  const realm = scoreRealm([
    {name:'A', id:42, time:0, legacy:true, stats:'{"perfect":362,"great":60}'},
    {name:'A', id:42, time:1, legacy:false},
  ]);
  for (const drops of [[[db, realm]], [[db], [realm]], [[realm], [db]]]) {
    const ctx = await context(t, transactionFixture());
    const choosePlayer = players => {
      if (drops.length === 1) assert.deepEqual(players, [{name:'A', count:2}, {name:'B', count:1}]);
      return players.map(p => p.name);
    };
    for (const files of drops) await importHistory(files, {...ctx, choosePlayer});
    for (const files of [[db], [realm], [realm, db]]) {
      const result = await importHistory(files, {...ctx, choosePlayer:assert.fail});
      assert.equal(result.total, 3);
      assert.equal(result.profile.count, 3);
      assert.equal(result.plays.filter(p => p.source === 'stable').length, 2);
      assert.equal(result.plays.find(p => p.at === at && !p.account).userId, 42);
      assert.equal((await ctx.store.listPlays()).length, 3);
    }
  }
});

test('one scores.db + client.realm import fits both clients and shares only anonymous parameters', async t => {
  const indexedDB = transactionFixture();
  const ctx = await context(t, indexedDB);
  const db = stable(['FirstUser', Date.UTC(2024, 8, 1)], ['FirstUser', at - 1000]);
  const realm = scoreRealm([{name:'SecondUser', id:87, time:0}, {name:'FirstUser', id:42, time:0}]);
  const result = await importHistory([db, realm], {...ctx, choosePlayer(players, warning, state) {
    assert.deepEqual(players, [{name:'FirstUser', count:3}, {name:'SecondUser', count:1}]);
    assert.equal(state.details.get('FirstUser').source, 'stable + lazer');
    assert.equal(state.details.get('SecondUser').source, 'lazer');
    return {players:players.map(p => p.name), mode:'merge'};
  }});
  const {profile, plays} = result;
  assert.equal(profile.count, 4);
  assert.equal(result.player, 'FirstUser + SecondUser');
  assert.ok(plays.every(p => !p.player && !p.replayFile));
  assert.deepEqual(plays.filter(p => p.source === 'lazer').map(p => p.userId), [42, 87]);
  assert.ok(profile.u.length === 4 && profile.u.every(Number.isFinite) && profile.u.some(Boolean));
  assert.ok(profile.history.length > 1 && Number.isFinite(profile.peakLevelPub));
  const {skills} = calculateDan5(plays, profile, await loadDan5Model(), await loadDan5Catalog(), params);
  assert.equal(skills.length, 5);
  assert.ok(skills.every(s => Number.isFinite(s.grade)));
  for (const source of ['stable', 'lazer']) {
    assert.equal(estimateGapOffset(plays, source, p => ({...p, od:8})).count, 2);
  }
  const history = buildRetryIndex(plays).get(retryKey(md5, 1));
  assert.equal(history.n, 4);
  const mu = predictAccuracy(profile, plays[0].rating, {params}).acc;
  const retry = predictRetry(await loadRetryModel({fetchImpl}), {mu, history, nowSec:at / 1000 + 600});
  assert.ok(Number.isFinite(retry.acc));
  for (const peer of [await context(t, indexedDB), await context(t, indexedDB)]) {
    assert.equal(await peer.store.getPlayer(), result.player);
    assert.deepEqual(await peer.store.getProfile(), profile);
    assert.equal((await importHistory([realm, db], {...peer, choosePlayer:assert.fail})).total, 4);
  }
  const text = await ctx.store.exportProfile();
  assert.doesNotMatch(text, /FirstUser|SecondUser|userId|account|plays|history|md5|lazer|replay|timestamp|ratio/i);
  const {level:theta, u, beta, cov6, count:n, nodeCount:nodes} = profile;
  assert.deepEqual(JSON.parse(text), {schema:'osu-star-v5-profile', version:1, paramsVersion:params.version,
    player:{theta, u, beta, cov6, n, nodes}, peakStarPub:profile.peakLevelPub, peakMonth:profile.peakDate.slice(0,7)});
});

for (const mode of ['merge','replace']) for (const persistent of [false, true]) {
  test(`${mode} a later lazer account into stable, ${persistent ? 'IndexedDB' : 'memory'}`, async t => {
    const ctx = await context(t, persistent ? transactionFixture() : null);
    const db = stable(['Alpha']);
    const realm = scoreRealm([{name:'Beta', id:55}]);
    await importHistory([db], ctx);
    const events = [];
    ctx.store.subscribe(event => events.push(event.type));
    const result = await importHistory([realm], {...ctx, choosePlayer(players, warning, state) {
      assert.equal(state.owner, 'Alpha');
      assert.equal(state.count, 1);
      assert.deepEqual([...state.preselected], ['Beta']);
      return {players:['Beta'], mode};
    }});
    assert.deepEqual(events, ['save']);
    assert.equal(result.player, mode === 'merge' ? 'Alpha + Beta' : 'Beta');
    assert.equal(result.profile.count, mode === 'merge' ? 2 : 1);
    assert.deepEqual(await ctx.store.getSnapshot(), {profile:result.profile, plays:result.plays});
    assert.equal((await ctx.store.getAccounts()).length, result.total);
    assert.equal((await importHistory([realm], {...ctx, choosePlayer:assert.fail})).total, result.total);
    if (mode === 'replace') await assert.rejects(importHistory([db], ctx), /账号/);
  });
}

test('the shared dialog can replace a calibrated merge with a subset of the same database', async t => {
  const ctx = await context(t, transactionFixture());
  const db = stable(['Old', Date.UTC(2023, 1, 1)], ['Keep']);
  const {profile} = await importHistory([db], {...ctx, choosePlayer:() => ['Old', 'Keep']});
  await saveCalibration({...ctx, profile}, -.3);
  assert.equal((await ctx.store.getProfile()).calibration.delta, -.3);
  const result = await importHistory([db], {...ctx, reviewIdConflicts:true, choosePlayer(players, warning, state) {
    assert.deepEqual([...state.preselected].sort(), ['Keep', 'Old']);
    return {players:['Keep'], mode:'replace'};
  }});
  assert.equal(result.player, 'Keep');
  assert.deepEqual((await ctx.store.getAccounts()).map(a => a.name), ['Keep']);
  const fresh = await context(t, transactionFixture());
  await importHistory([stable(['Keep'])], fresh);
  assert.deepEqual(await ctx.store.getSnapshot(), await fresh.store.getSnapshot());
  assert.equal(await ctx.store.exportProfile(), await fresh.store.exportProfile());
});

test('conflicting IDs require consent, preserve distinct slots, and dedupe single or split drops', async t => {
  const ctx = await context(t);
  const one = scores(['Alias', 32]), two = scores(['Alias', 70]);
  await importHistory([one], ctx);
  await assert.rejects(importHistory([two], ctx), /账号/);
  const result = await importHistory([two], {...ctx, choosePlayer(players, warning, state) {
    assert.match(warning, /#32/);
    assert.equal(state.details.get('Alias').userId, 70);
    return {players:['Alias'], mode:'merge'};
  }});
  assert.deepEqual(result.plays.map(p => p.userId), [32, 70]);
  assert.equal(result.player, 'Alias (#32) + Alias (#70)');
  for (const input of [[one], [two], [one, two]]) {
    const saved = await importHistory(input, {...ctx, choosePlayer:assert.fail});
    assert.deepEqual(saved.plays.map(p => p.userId), [32, 70]);
  }
  await assert.rejects(importHistory([scores(['Alias', 99])], ctx), /账号/);
  await assert.rejects(importHistory([scores(['Alias'])], ctx), /账号/);
});

test('a subset of an already split Realm cannot reassign offline plays to the remaining online ID', async t => {
  const ctx = await context(t);
  const rows = [2, 3, 1].map(id => ({name:'Twin', id, time:1}));
  const result = await importHistory([scoreRealm(rows)], {...ctx, choosePlayer:players => players.map(p => p.name)});
  assert.equal(result.total, 3);
  const replayed = await importHistory([scoreRealm([rows[2], rows[0]])], {...ctx, choosePlayer:assert.fail});
  assert.deepEqual(replayed.plays, result.plays);
  const more = await importHistory([scoreRealm([{...rows[2], time:2}, {...rows[0], time:2}])],
    {...ctx, choosePlayer:assert.fail});
  assert.equal(more.total, 5);
  for (const row of more.plays.slice(3)) {
    assert.equal(row.account, result.plays.find(p => p.userId === row.userId).account);
  }
});

test('an ID-only import can acquire its real name from a renamed backup without adding a duplicate', async t => {
  const ctx = await context(t);
  const initial = await importHistory([scores([undefined, 47])], ctx);
  assert.equal(initial.player, 'osu! #47');
  const backup = new File([scoreRealm([{name:'Local', id:47}])], 'archived.realm.bak');
  const next = await importHistory([backup], {...ctx, choosePlayer:assert.fail});
  assert.equal(next.total, 1);
  assert.equal(await ctx.store.getPlayer(), 'Local');
  assert.equal((await ctx.store.getAccounts())[0].name, 'Local');
  assert.deepEqual(await ctx.store.getProfile(), initial.profile);
});

test('legacy owner migration, cancellation and failed replacement leave the old snapshot intact', async t => {
  const ctx = await context(t);
  await ctx.store.setPlayer('Local');
  const db = stable(['Local'], ['Other']);
  assert.equal((await importHistory([db], ctx)).total, 1);
  const before = await ctx.store.getSnapshot();
  const next = scoreRealm([{name:'New', id:9}]);
  for (const choice of [null, undefined, [], {players:[], mode:'replace'}]) {
    await assert.rejects(importHistory([next], {...ctx, choosePlayer:() => choice}), {name:'AbortError'});
  }
  await assert.rejects(importHistory([next], ctx), /账号/);
  await assert.rejects(importHistory([next], {...ctx, choosePlayer:() => ['Unknown']}), /账号/);
  const invalid = scoreRealm([{name:'New', id:9, stats:'{"perfect":2}'}]);
  await assert.rejects(importHistory([invalid], {...ctx, choosePlayer:() =>
    ({players:['New'], mode:'replace'})}), /保留原档案/);
  assert.deepEqual(await ctx.store.getSnapshot(), before);
  assert.equal(await ctx.store.getPlayer(), 'Local');
  assert.equal((await importHistory([db], {...ctx, choosePlayer:() => 'Local'})).total, 1);
});

test('an aborted replacement transaction preserves the owner, bindings, scores and fitted profile', async t => {
  const indexedDB = transactionFixture(), ctx = await context(t, indexedDB);
  await importHistory([stable(['Old'])], ctx);
  const before = await ctx.store.getSnapshot(), accounts = await ctx.store.getAccounts();
  const events = [];
  ctx.store.subscribe(event => events.push(event));
  const original = indexedDB.db.transaction;
  indexedDB.db.transaction = function(names, mode) {
    const tx = original(names, mode);
    if (mode === 'readwrite' && names.includes('plays')) {
      const open = tx.objectStore;
      tx.objectStore = name => {
        const store = open(name);
        if (name === 'plays') store.put = () => { throw Error('quota'); };
        return store;
      };
    }
    return tx;
  };
  await assert.rejects(importHistory([scores(['Next', 52])], {...ctx,
    choosePlayer:() => ({players:['Next'], mode:'replace'})}), /quota/);
  assert.equal(await ctx.store.getPlayer(), 'Old');
  assert.deepEqual(await ctx.store.getAccounts(), accounts);
  assert.deepEqual(await ctx.store.getSnapshot(), before);
  assert.deepEqual(events, []);
});

const map = Buffer.from(`osu file format v14
[General]
Mode:3
[Metadata]
Title:Account link
Version:4K
[Difficulty]
CircleSize:4
OverallDifficulty:5
[TimingPoints]
0,500,4,2,0,100,1,0
[HitObjects]
64,192,1000,1,0,0:0:0:0:
192,192,1500,1,0,0:0:0:0:
320,192,2000,1,0,0:0:0:0:
`);

// The same synthetic DC/MR timeline as v5-lazer-import. The second account
// must pass the actual SHA, player, timestamp, mod and judgement checks.
function linkedFile(name) {
  function packed(s) {
    const data = Buffer.from(s, 'base64');
    return Buffer.concat([num(data.length), data]);
  }
  const frames = packed('XQAAgAD//////////wAYHx8EWDEQe20aAwg856TnPNSW4EdXig/FAx4fRY3mMChiIxb//mtAAA==');
  const info = packed('XQAAgAD//////////wA9iImnM6k3P/XEghJ2CoyRHaMBmhTYKocNNwS1b4hYQuZOEKagd/a53jE9UXu7qWRqE1lgFMELdhSVgh9g0uqLry9qJm99ALiQCoLyrjDZQUoeRjOC+aKOUaRusapAUn03P2pDmvvdcMCEHD9SI//hMsAA');
  const bytes = Buffer.concat([header(name, at, hash(map), true), frames, num(0n, 8), info]);
  return new File([bytes], hash(bytes, 'sha256'));
}

test('a later directory scan can rejudge the second account without weakening player checks', async t => {
  const ctx = await context(t);
  await importHistory([stable(['One'])], ctx);
  const replay = linkedFile('Two');
  const db = scoreRealm([{name:'Two', id:51, max:replay.name, accuracy:2/3, stats:'{"perfect":2,"miss":1}',
    mods:'[{"acronym":"DC","settings":{"speed_change":0.85}},{"acronym":"MR"}]'}]);
  // Adapt the last text column in the binary fixture to store the linked SHA.
  const bytes = Buffer.from(await db.arrayBuffer());
  const start = bytes.indexOf('RulesetID'), end = bytes.indexOf('MaximumStatisticsJson');
  const length = end + bytes.write('ReplayFileHash\0', end) - start;
  bytes.writeUInt32LE(length, start - 16);
  bytes.writeUIntBE(length, start - 3, 3);
  bytes.write(hash(map), bytes.indexOf(md5));
  const result = await importHistory([new File([bytes], 'client.realm')], {...ctx, choosePlayer:() => ['Two']});
  assert.equal(result.player, 'One + Two');
  const [, play] = await ctx.store.listPlays();
  assert.equal(play.replayFileHash, replay.name);
  assert.equal(play.userId, 51);
  assert.equal(play.player, undefined);
  const chart = {md5:hash(map), chartId:'local', n_obj:3, n_ln:0};
  const changes = new Map();
  const options = {store:ctx.store, player:result.player, client:{rejudgeLazer:(_, inputs) => rejudgeLazer(map, inputs)}};
  const scan = file => rejudgeScanned({...chart, replays:new Map([[file.name, file]])},
    [{...play, replayFileHash:file.name}], options, changes);
  assert.equal(await scan(linkedFile('One')), true);
  assert.equal(changes.size, 0);
  assert.equal(await scan(replay), false);
  assert.equal(changes.get(play.id).acc, 800 / 9);
  await ctx.store.putRating(chart.md5, .85, {...chart, screened:true, source:'unranked',
    star_pub:4, star_hm:4, s:1, g:.2, v:[.5,-.1,.1,.2]});
  const after = await refreshHistory({...ctx, rejudged:changes});
  assert.equal(after.profile.count, 2);
  assert.equal(after.plays[1].sourceKind, 'lazer-rejudge');
  assert.equal(after.plays[1].acc, 800 / 9);
  assert.equal(after.plays[1].ratioV1, 2/3);
});

// Optional, just like v5-realm-web. Serve only local docs files in an
// isolated Chrome context, without writing user data or temporary fixtures.
if (process.env.V5_PLAYWRIGHT_MODULE) test('Chrome avatar and account controls sync all three tabs', async t => {
  const {chromium} = createRequire(import.meta.url)(process.env.V5_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({channel:'chrome', headless:true, args:['--disable-gpu']});
  t.after(() => browser.close());
  const ctx = await browser.newContext({locale:'zh-CN', viewport:{width:1280, height:900}});
  ctx.setDefaultTimeout(15000);
  const origin = 'http://localhost', errors = [], requests = [];
  let preview = false;
  const types = {js:'text/javascript', mjs:'text/javascript', html:'text/html; charset=utf-8',
    css:'text/css', json:'application/json', wasm:'application/wasm'};
  await ctx.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/\/$/, '/index.html').slice(1);
    const file = new URL(path, docs);
    if (url.origin !== origin || !file.href.startsWith(docs.href)) return route.abort();
    requests.push(path);
    if (preview && path.endsWith('/frozen_v5_plugin_params.json'))
      return route.fulfill({body:'{}', contentType:types.json});
    const body = await readFile(file).catch(() => null);
    if (!body) return route.fulfill({status:404});
    await route.fulfill({body, contentType:types[path.split('.').pop()] ?? 'application/octet-stream'});
  });
  const tabs = [];
  for (const path of ['/', '/pp/', '/tizhi/']) {
    const page = await ctx.newPage();
    tabs.push(page);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.goto(origin + path, {waitUntil:'networkidle'});
    await page.click('[data-profile]');
    assert.match(await page.innerText('#profile'), /scores\.db.*client\.realm.*files\//);
    assert.match(await page.getAttribute('#history-files', 'accept'), /\.realm,.*\.json,\.db/);
    const [folder] = await Promise.all([page.waitForEvent('filechooser'), page.click('#history-folder')]);
    assert.equal(await folder.element().getAttribute('id'), 'history-folder-files');
    assert.equal(await page.isVisible('#profile'), false);
  }
  async function pick(page, files) {
    await page.click('[data-profile]');
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#profile [data-history]')]);
    await chooser.setFiles(await Promise.all(files.map(async f =>
      ({name:f.name, mimeType:'application/octet-stream', buffer:Buffer.from(await f.arrayBuffer())}))));
    await page.waitForSelector('#choose[open]');
  }
  const [main, pp, journal] = tabs;
  async function synced(name) {
    for (const tab of tabs) await tab.waitForFunction(value => document.querySelector('#account').textContent === value, name);
  }
  await pick(main, [stable(['A'], ['A', at+1], ['B'])]);
  assert.deepEqual(await main.locator('#players :checked').evaluateAll(nodes => nodes.map(n => n.value)), ['A']);
  assert.equal(await main.isVisible('#choose-mode'), false);
  await main.click('#choose-none');
  assert.ok(await main.isDisabled('#choose-confirm'));
  await main.click('#choose-all');
  assert.equal(await main.innerText('#choose-total'), '已选 2 个账号 · 共 3 局');
  await main.click('#choose-confirm');
  await synced('A + B');
  await pp.setViewportSize({width:360, height:720});
  // Simulate a native directory selection with webkitRelativePath intact.
  const realm = scoreRealm([{name:'C', id:71}]);
  const local = [{player:'C', user_id:71, mode:3, md5:hash(map), at, statistics:{perfect:3}}];
  await pp.locator('#history-folder-files').evaluate((input, files) => {
    const list = new DataTransfer();
    for (const [path, bytes] of files) {
      const file = new File([Uint8Array.from(bytes)], path.split('/').pop());
      Object.defineProperty(file, 'webkitRelativePath', {value:'osu/' + path});
      list.items.add(file);
    }
    input.files = list.files;
    input.dispatchEvent(new Event('change'));
  }, [['client.realm', [...new Uint8Array(await realm.arrayBuffer())]], ['client.realm.lock', []],
    ['client.realm.management/client.realm', []], ['files/map.osu', [...map]],
    ['scores.json', [...Buffer.from(JSON.stringify(local))]]]);
  await pp.waitForSelector('#choose[open]');
  assert.match(await pp.innerText('#choose-owner'), /A \+ B.*3 局/);
  assert.ok(await pp.isChecked('#choose-merge'));
  assert.match(await pp.innerText('#players'), /lazer/);
  assert.ok(await pp.locator('#choose').evaluate(el => el.scrollWidth <= el.clientWidth));
  await pp.click('#choose-confirm');
  await synced('A 等 3 个账号');
  assert.ok(requests.some(path => path.endsWith('.wasm')));
  assert.match(await pp.getAttribute('[data-profile]', 'title'), /A、B、C.*5 \/ 5/);
  await journal.waitForFunction(() => document.querySelector('#summary').textContent.includes('已匹配 5 局'));
  await pick(journal, [scores(['C', 71], ['D', 98])]);
  assert.deepEqual(await journal.locator('#players :checked').evaluateAll(nodes => nodes.map(n => n.value)), ['C']);
  await journal.click('#choose-none');
  await journal.check('#players [value="D"]');
  await journal.check('#choose-replace');
  await journal.click('#choose-confirm');
  await journal.waitForSelector('#confirm-replace[open]');
  assert.match(await journal.innerText('#replace-summary'), /原档共 5 局.*完整 1 局.*可拟合 1 局.*待匹配 0 局/);
  await journal.click('#replace-approve');
  await synced('D');
  await main.reload({waitUntil:'networkidle'});
  assert.equal(await main.innerText('#account'), 'D');
  assert.match(await pp.innerText('#profile-summary'), /1 局/);
  await pick(main, [scoreRealm([{name:'D', id:98, time:0}, {name:'D', id:99, time:0}])]);
  assert.deepEqual(await main.locator('#players :checked').evaluateAll(nodes => nodes.map(n => n.value)), ['D (#98)']);
  await main.click('#choose-all');
  await main.click('#choose-confirm');
  await synced('D (#98) + D (#99)');
  assert.match(await main.getAttribute('[data-profile]', 'title'), /2 \/ 2/);

  // Preserve every key in the real origin, including solver slots and ratings.
  const snapshot = () => main.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('osu-star-v5-local');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction([...db.objectStoreNames]);
      const reads = [...db.objectStoreNames].map(name => {
        const table = tx.objectStore(name);
        return [name, table.getAllKeys(), table.getAll()];
      });
      tx.oncomplete = () => {
        db.close();
        resolve(reads.map(([name, keys, values]) => [name, keys.result, values.result]));
      };
      tx.onabort = () => reject(tx.error);
    };
  }));
  const before = await snapshot();
  const file = {name:'scores.db', mimeType:'application/octet-stream',
    buffer:Buffer.from(await stable(['E'], ['E', at + 1]).arrayBuffer())};
  await main.setInputFiles('#history-files', {...file, buffer:file.buffer.subarray(0, -1)});
  await main.waitForFunction(() => document.querySelector('#status').textContent.includes('已保留原档案'));
  assert.ok(!await main.isVisible('#choose'));
  assert.deepEqual(await snapshot(), before);
  // Ignore this context's warm CacheStorage to exercise calibration failure
  // across reloads while the other tabs still have a live official handle.
  preview = true;
  for (const tab of [pp, journal, main]) {
    await tab.addInitScript(() => Object.defineProperty(window, 'caches', {value:undefined}));
    await tab.reload({waitUntil:'networkidle'});
    assert.match(await tab.innerText('#account'), /只读/);
    for (const selector of ['#profile [data-history]', '#history-folder', '#clear', '#choose-replace',
      ...(tab === journal ? ['#choose-files', '#folder', '#retry'] : tab === main ? ['#manual'] : [])])
      assert.ok(await tab.isDisabled(selector), selector);
    await tab.setInputFiles('#history-files', file);
    assert.match(await tab.innerText('#status'), /只读/);
    assert.ok(!await tab.isVisible('#choose'));
    assert.deepEqual(await snapshot(), before);
  }
  preview = false;
  for (const tab of tabs) await tab.reload({waitUntil:'networkidle'});
  await synced('D (#98) + D (#99)');
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(errors, []);
});
