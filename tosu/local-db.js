// Only the database Worker handles local files. The stable layout, including
// migrated replay trailers, follows the reader used by 四轨手记.
import { scoreV1Acc } from './score.js';
import { DEFAULT_PARAMS, exportAnonymousProfile, fitProfile } from './predictor.js';
import { ratingKey } from './unranked-cache.js';

const MD5 = /^[a-f0-9]{32}$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const EPOCH_TICKS = 621355968000000000n;
const MIN_DATE = Date.UTC(2007, 0, 1);
const validVersion = n => n >= 20070101 && n < 30000000;
const validCount = n => n >= 0 && n <= 2_000_000;
const validDate = (at, now) => Number.isSafeInteger(at) && at >= MIN_DATE && at <= now;
const account = name => name.trim().toLowerCase();
function playerName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length <= 64 && !/[\x00-\x1f\x7f]/.test(name) ? name : '';
}

// Never forward reader exceptions (which may include a raw record or path)
// to the UI. All LocalDbError messages are constant strings.
export class LocalDbError extends Error {}

class Reader {
  constructor(input) {
    this.data = input instanceof ArrayBuffer ? new Uint8Array(input) :
      ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : null;
    if (!this.data) throw new LocalDbError('请选择本地成绩库文件（scores.db 或 client.realm）。');
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    this.pos = 0;
  }
  take(n) {
    const start = this.pos;
    if (n < 0 || n > this.data.length - start) throw new LocalDbError('scores.db 没读全，可能游戏还在写入，退出游戏后再试一次。');
    this.pos += n;
    return start;
  }
  byte() { return this.view.getUint8(this.take(1)); }
  short() { return this.view.getUint16(this.take(2), true); }
  int() { return this.view.getInt32(this.take(4), true); }
  ticks() { return this.view.getBigInt64(this.take(8), true); }
  string(skip = false) {
    const tag = this.byte();
    if (!tag) return '';
    if (tag !== 11) throw new LocalDbError('scores.db 文件内容损坏，没法读取。');
    let length = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const part = this.byte();
      length += (part & 127) * 2 ** shift;
      if (length > 1024 * 1024) break;
      if (part & 128) continue;
      const start = this.take(length);
      if (skip) return '';
      try { return utf8.decode(this.data.subarray(start, this.pos)); }
      catch { throw new LocalDbError('scores.db 里的文字格式损坏，没法读取。'); }
    }
    throw new LocalDbError('scores.db 里的文字长度异常，没法读取。');
  }
  boundary(pos, next) {
    if (next === 'end') return pos === this.data.length;
    if (next === 'score') {
      if (pos + 5 > this.data.length || this.data[pos] > 3 || !validVersion(this.view.getInt32(pos + 1, true))) return false;
      pos += 5;
    }
    if (pos + 34 > this.data.length || this.data[pos] !== 11 || this.data[pos + 1] !== 32) return false;
    for (let i = pos + 2; i < pos + 34; i++) {
      const b = this.data[i];
      if (!(b >= 48 && b <= 57 || b >= 65 && b <= 70 || b >= 97 && b <= 102)) return false;
    }
    return true;
  }
  trailer(dbVersion, version, mods, next) {
    // Older replays may keep their original shorter ID after a database upgrade.
    const extra = mods & 8388608 ? 8 : 0;
    const width = v => extra + (v >= 20140721 ? 8 : v >= 20121008 ? 4 : 0);
    const usual = width(dbVersion), old = width(version);
    const historical = old < usual && !this.boundary(this.pos + usual, next) &&
      this.boundary(this.pos + old, next);
    // A following record proves a shorter width. EOF cannot distinguish
    // migration from truncation, even in a file with other short IDs.
    this.take(historical ? old : usual);
    return historical && next === 'end';
  }
}

// In particular, no automated play, altered judgement window, fail protection,
// randomisation or ScoreV2. Only native 4K checksums exist in the W8 table.
const STABLE_MODS = 8 | 32 | 64 | 256 | 512 | 16384 | 32768 | 1048576 | 1073741824;
function stableRate(mods) {
  const fast = mods & (64 | 512), slow = mods & 256;
  return mods & ~STABLE_MODS || fast && slow ? null : fast ? 1.5 : slow ? .75 : 1;
}

function unique(seen, player, identity) {
  const key = account(player) + '\0' + identity;
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export function parseScoresDb(input, { now = Date.now() } = {}) {
  const reader = new Reader(input);
  const scores = [];
  try { return readStable(reader, scores, now); }
  catch (error) {
    if (error instanceof LocalDbError) Object.assign(error, {
      integrity: scores.length ? 'partial' : 'failed', stopOffset: reader.pos, completeCount: scores.length,
    });
    throw error;
  }
}

function readStable(reader, scores, now) {
  const version = reader.int(), maps = reader.int();
  if (!validVersion(version) || !validCount(maps)) throw new LocalDbError('这不是正常的 stable scores.db 文件，请确认没选错。');
  const seen = new Set();
  let total = 0, stopOffset = null, completeCount, damagedCount = 0;
  for (let i = 0; i < maps; i++) {
    const group = reader.string().toLowerCase(), count = reader.int();
    if (!validCount(count)) throw new LocalDbError('scores.db 里的成绩记录损坏，没法读取。');
    total += count;
    for (let j = 0; j < count; j++) {
      const mode = reader.byte(), replayVersion = reader.int(), md5 = reader.string().toLowerCase();
      const player = playerName(reader.string()), hash = reader.string().toLowerCase();
      const great = reader.short(), ok = reader.short(), meh = reader.short();
      const perfect = reader.short(), good = reader.short(), miss = reader.short();
      const score = reader.int(), combo = reader.short();
      reader.take(1); // perfect combo
      const mods = reader.int();
      reader.string(true); // optional HP history
      const at = Number((reader.ticks() - EPOCH_TICKS) / 10000n);
      const size = reader.int();
      if (size < -1) throw new LocalDbError('scores.db 里的回放数据损坏，没法读取。');
      if (size > 0) reader.take(size);
      const start = reader.pos;
      if (reader.trailer(version, replayVersion, mods, j + 1 < count ? 'score' : i + 1 < maps ? 'map' : 'end')) {
        stopOffset = start;
        completeCount = scores.length;
      }
      const rate = stableRate(mods);
      if (mode > 3 || !validVersion(replayVersion) || md5 !== group ||
          !MD5.test(md5) || !validDate(at, now)) { damagedCount++; continue; }
      if (mode !== 3) continue;
      const acc = scoreV1Acc({ geki: perfect, 300: great, katu: good, 100: ok, 50: meh, 0: miss });
      if (!player || acc == null) { damagedCount++; continue; }
      if (!rate) continue;
      const identity = MD5.test(hash) && !/^0+$/.test(hash) ? hash :
        [md5, at, mods, score, combo, great, ok, meh, perfect, good, miss].join('/');
      if (unique(seen, player, identity)) scores.push({ player, md5, at, acc, rate });
    }
  }
  if (reader.pos !== reader.data.length) throw new LocalDbError('scores.db 文件末尾有多余数据，请确认文件完整没选错。');
  completeCount ??= scores.length;
  const integrity = stopOffset === null && !damagedCount ? 'complete' : completeCount ? 'partial' : 'failed';
  return { kind: 'stable', total, scores, integrity, stopOffset, completeCount, damagedCount };
}

export async function loadRealmReader() {
  try {
    const url = new URL('./vendor/realm-reader.mjs', import.meta.url);
    if (url.protocol === 'file:') return await import(url.href);
    const res = await fetch(url, { mode: 'same-origin', redirect: 'error' });
    if (!res.ok) throw new Error();
    if (/^(?:application|text)\/(?:java|ecma)script\b/i.test(res.headers.get('content-type'))) {
      return await import(url.href);
    }
    // Old tosu builds can serve a standalone .mjs as octet-stream.
    const src = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: 'text/javascript' }));
    try { return await import(src); }
    finally { URL.revokeObjectURL(src); }
  } catch {
    throw new LocalDbError('未能加载内置的 lazer 读取器，请检查插件目录中的 vendor/realm-reader.mjs。');
  }
}

const LAZER_MODS = new Set(['NM', 'NF', 'HD', 'FI', 'SD', 'PF', 'DT', 'NC', 'HT', 'DC', 'MR', '4K', 'AC', 'CL']);
const speedMods = new Set(['DT', 'NC', 'HT', 'DC']);
const speedOptions = new Set(['speed_change', 'SpeedChange', 'speedChange', 'adjust_pitch', 'AdjustPitch', 'adjustPitch']);
function eligibleMods(mods, rate) {
  if (!Array.isArray(mods)) return false;
  let speed = false;
  for (const mod of mods) {
    const code = typeof mod === 'string' ? mod : mod?.acronym ?? mod?.Acronym;
    const name = typeof code === 'string' && code.toUpperCase();
    if (!LAZER_MODS.has(name)) return false;
    const cfg = mod.settings ?? mod.Settings ?? {};
    if (typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    const keys = Object.keys(cfg);
    if (speedMods.has(name)) {
      if (speed || keys.some(k => !speedOptions.has(k))) return false;
      const clock = cfg.speed_change ?? cfg.SpeedChange ?? cfg.speedChange;
      if (clock != null && (!['number', 'string'].includes(typeof clock) || Number(clock) !== rate)) return false;
      speed = true;
    } else if (name === 'AC') {
      if (keys.some(k => !['minimum_accuracy', 'accuracy_judge_mode', 'restart'].includes(k))) return false;
    } else if (name !== 'SD' && name !== 'PF' && keys.length) return false;
  }
  return true;
}

// Keep this section in sync with docs/tizhi/js/v5-accounts.js. The offline
// plugin ships independently from the website.
// RealmUser and APIUser default to 1. Guest/system is 0. Only IDs above
// 1 identify an account, including in legacy exports and saved histories.
export function onlineId(value) {
  const id = typeof value === 'string' ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 1 ? id : null;
}

// The index in this list is stable across appends. Old histories implicitly
// belong to index zero, including plays with no online ID of their own.
export function localAccounts(owner, saved, plays) {
  if (saved?.length) return saved.map(a => ({...a}));
  if (!owner) return [];
  const suffix = plays.find(p => p.accountSuffix)?.accountSuffix || '';
  const userId = onlineId(plays.find(p => onlineId(p.userId))?.userId);
  return [{name:owner.slice(0, owner.length - suffix.length), suffix, userId}];
}

export function displayName(accounts) {
  const names = accounts.map(a => a.name + a.suffix);
  return names.length > 2 ? names[0] + ' 等 ' + names.length + ' 个账号' : names.join(' + ');
}

const synthetic = (name, id) => id && name === 'osu! #' + id;
const idSuffix = id => id ? ' (#' + id + ')' : ' (离线/无ID)';

// Use the original name, never a generated display label, to find a
// binding. In particular a literal "Name (#2)" cannot claim "Name".
function matchAccount({name, userId, suffix}, accounts, uniqueId) {
  const same = accounts.filter(a => a.name.toLowerCase() === name.toLowerCase());
  const exact = same.find(a => a.userId === userId);
  if (exact) return exact;
  if (same.length === 1 && !suffix && !same[0].suffix && !same[0].split) {
    const [a] = same;
    if (!userId || !a.userId) return a;
  }
  if (!same.length && userId && uniqueId) {
    const byId = accounts.filter(a => a.userId === userId);
    if (byId.length === 1 && (synthetic(name, userId) || synthetic(byId[0].name, userId))) return byId[0];
  }
}

export function accountCandidates(scores, accounts, warnings) {
  // A later subset of a split database can have just one real ID left.
  // Keep its offline group separate even when the reader saw no conflict.
  const split = new Set(accounts.filter(a => a.split || a.suffix).map(a => a.name.toLowerCase()));
  if (split.size && scores.some(p => !p.userId && !p.accountSuffix && split.has(p.player.toLowerCase()))) {
    const unsplit = scores.filter(p => !p.accountSuffix);
    groupPlayers(unsplit, warnings, split);
  }
  // Alias ID-only API exports only when there is one unambiguous spelling.
  // Two private servers can assign the same number to different people.
  const names = new Map();
  for (const {player, userId} of scores) {
    if (!userId || synthetic(player, userId)) continue;
    if (!names.has(userId)) names.set(userId, player);
    else if (names.get(userId) !== player) names.set(userId, null);
  }
  const groups = new Map();
  for (const row of scores) {
    const label = synthetic(row.player, row.userId) ? names.get(row.userId) ?? row.player : row.player;
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, {label, rows:[], ids:new Set(), sources:new Set()});
    const group = groups.get(key);
    group.rows.push(row);
    group.ids.add(row.id);
    group.sources.add(row.source);
    group.suffix ??= row.accountSuffix;
    const id = onlineId(row.userId);
    if (id && group.userId && group.userId !== id) throw Error('发现同名但不是同一个号（账号编号对不上），没法自动合并。');
    group.userId ??= id;
  }
  for (const g of groups.values()) {
    // A loose lazer replay and a hash-less API row can describe one play.
    // Count the same aliases as addScores, retaining distinct replay hashes.
    for (const p of g.rows) {
      if (p.source === 'lazer' && p.id.startsWith('replay:')) g.ids.delete('lazer:' + [p.md5, p.at, p.rate].join(':'));
    }
    const suffix = g.suffix || '';
    g.account = {name:g.label.slice(0, g.label.length - suffix.length), suffix, userId:g.userId};
    g.match = matchAccount(g.account, accounts, names.get(g.userId) !== null);
    g.source = ['stable', 'lazer'].filter(s => g.sources.has(s)).join(' + ');
  }
  return groups;
}

export function bindAccount(accounts, group, replace) {
  const account = !replace && group.match ? group.match : group.account;
  let index = accounts.indexOf(account);
  if (index < 0) {
    // Two single-ID imports may introduce a namesake across separate drops.
    const sibling = accounts.find(a => a.name.toLowerCase() === account.name.toLowerCase());
    if (sibling) {
      sibling.suffix ||= idSuffix(sibling.userId);
      account.suffix ||= idSuffix(account.userId);
    }
    index = accounts.push(account) - 1;
  } else if (synthetic(account.name, account.userId)) {
    // A later named Realm supplies the name needed for linked replay checks.
    Object.assign(account, group.account);
  }
  if (group.suffix && !account.suffix) account.split = true;
  account.userId ??= group.userId;
  for (const row of group.rows) {
    if (index) row.account = index;
    if (account.suffix) row.accountSuffix = account.suffix;
    else delete row.accountSuffix;
  }
  return group.rows;
}

// Group eligible plays before deduplication. A later row can turn an
// apparently unambiguous name into two accounts plus an offline group.
export function groupPlayers(scores, warnings, knownSplits) {
  const groups = new Map();
  for (const {player, userId} of scores) {
    const key = player.toLowerCase(), id = onlineId(userId);
    let group = groups.get(key);
    if (!group) {
      group = {name: player, first: Infinity, ids: new Set()};
      groups.set(key, group);
    }
    // Prefer the spelling of the lowest real ID, even if it arrived last.
    const rank = id ?? Infinity;
    if (rank < group.first || (rank === group.first && player < group.name)) {
      group.name = player;
      group.first = rank;
    }
    group.ids.add(id);
  }
  let conflicts = 0, offline = false;
  for (const group of groups.values()) {
    const hasOffline = group.ids.has(null);
    if (group.ids.size - Number(hasOffline) < 2 &&
        !(hasOffline && group.ids.size > 1 && knownSplits?.has(group.name.toLowerCase()))) continue;
    conflicts++;
    offline ||= group.ids.has(null);
    group.labels = new Map();
    for (const id of group.ids) {
      let label = group.name + idSuffix(id);
      // A literal username in an imported replay can itself look like a label.
      while (groups.has(label.toLowerCase())) label += '·';
      group.labels.set(id, label);
    }
  }
  for (const score of scores) {
    const group = groups.get(score.player.toLowerCase());
    if (group.labels) {
      score.player = group.labels.get(onlineId(score.userId));
      score.accountSuffix = score.player.slice(group.name.length);
    } else score.player = group.name;
  }
  if (conflicts) warnings.unshift('发现 ' + conflicts + ' 组同名但不是同一个号（在线 ID 不同），已帮你分开列出。' +
    (offline ? '没有编号的离线成绩单列在「离线/无ID」。' : '') + '请在列表中选择你自己的号。');
}

// Match v5-lazer.js on W19's six grades, excluding ticks and bonuses.
const gradeTotal = stats => ['perfect','great','good','ok','meh','miss'].reduce((n,key) => n + (stats?.[key] ?? 0), 0);

// W19 already resolved the mania ruleset, pass state, six ScoreV1 judgements
// and custom clock. Never substitute accuracyRaw or turn a null rate into 1×.
export function parseRealmScores(data, { now = Date.now() } = {}) {
  const rows = data?.maniaScores, total = data?.totalScores;
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < rows.length) {
    throw new LocalDbError('lazer 读取器返回格式无效，请检查插件版本。');
  }
  const scores = [], seen = new Set(), warnings = [...(data.warnings ?? [])];
  let skipped = 0, damagedCount = 0;
  for (const row of rows) {
    if (row?.passed !== true || row.deleted || row.keys !== 4) continue;
    const { beatmapMd5: hash, dateUtcMs: at, accuracyV1, rate } = row;
    const player = playerName(row.playerName);
    if (!player || typeof hash !== 'string' || !MD5.test(hash) || !validDate(at, now) ||
        (row.maximumStatistics != null && gradeTotal(row.stats) !== gradeTotal(row.maximumStatistics)) ||
        (row.accuracyRaw != null && (!Number.isFinite(row.accuracyRaw) || row.accuracyRaw < 0 || row.accuracyRaw > 1)) ||
        !Number.isFinite(accuracyV1) || accuracyV1 < 0 || accuracyV1 > 1) {
      damagedCount++;
      skipped++;
      continue;
    }
    if (!Number.isFinite(rate) || rate < .25 || rate > 4 || !eligibleMods(row.mods, rate)) {
      skipped++;
      continue;
    }
    const score = { player, userId: onlineId(row.playerOnlineId), md5: hash.toLowerCase(), at, acc: accuracyV1 * 100, rate };
    if (typeof row.beatmapFileHash === 'string' && /^[0-9a-f]{64}$/i.test(row.beatmapFileHash)) {
      score.beatmapFileHash = row.beatmapFileHash.toLowerCase();
    }
    if (row.hasExternalStoryboard === true) score.hasExternalStoryboard = true;
    scores.push(score);
  }
  if (skipped) warnings.push('已跳过 ' + skipped + ' 条玩家名、谱面、时间、准度或模组无效的四轨成绩。');
  groupPlayers(scores, warnings);
  const distinct = [];
  for (const { userId, accountSuffix, ...score } of scores) {
    const { player, md5, at, rate, acc } = score;
    if (unique(seen, player, [md5, at, rate, acc].join('/'))) distinct.push(score);
  }
  // W19 rejects broken structures but can still omit malformed score payloads.
  // Its other warnings (e.g. unsupported clocks) are ordinary eligibility filters.
  for (const warning of warnings)
    damagedCount += Number(/^已跳过 (\d+) 条原始准度/.exec(warning)?.[1] ?? 0);
  const incomplete = (data.integrity !== undefined && data.integrity !== 'complete') ||
    data.stopOffset != null || damagedCount > 0;
  const integrity = !incomplete ? 'complete' : distinct.length && data.integrity !== 'failed' ? 'partial' : 'failed';
  return { kind: 'lazer', total, scores: distinct, warnings, integrity, damagedCount,
    stopOffset: data.stopOffset ?? null, completeCount: distinct.length };
}

export async function parseLocalDb(file, { loadRealmReader: load = loadRealmReader, now = Date.now() } = {}) {
  // W19 pages large client.realm files directly via File.slice. Only the
  // stable path needs a contiguous buffer. Inspect the header before import.
  const blob = file instanceof Blob;
  const input = blob ? await file.slice(0, 24).arrayBuffer() : file?.arrayBuffer ? await file.arrayBuffer() : file;
  const data = new Reader(input).data;
  const magic = data[16] === 84 && data[17] === 45 && data[18] === 68 && data[19] === 66;
  if (!magic) {
    if (/\.realm$/i.test(file?.name)) throw new LocalDbError('不是有效的 client.realm，缺少 T-DB 文件头。');
    const bytes = blob ? await file.arrayBuffer() : data;
    if (Number.isSafeInteger(file?.size) && file.size !== bytes.byteLength)
      throw new LocalDbError('scores.db 读取长度与文件大小不符，原档案没动。');
    return parseScoresDb(bytes, { now });
  }
  const { readLazerClientRealm, isRealmFileHeader } = await load();
  if (typeof readLazerClientRealm !== 'function' || typeof isRealmFileHeader !== 'function') {
    throw new LocalDbError('内置读取器缺少 isRealmFileHeader 或 readLazerClientRealm 接口。');
  }
  if (!isRealmFileHeader(data)) throw new LocalDbError('Realm 文件头不完整或版本不支持，请使用格式 22–24 的 client.realm。');
  let result;
  try { result = await readLazerClientRealm(blob ? file : data); }
  catch { throw new LocalDbError('无法读取 client.realm，请退出游戏后重新选择完整、未加密的成绩库。'); }
  return parseRealmScores(result, { now });
}

// V5L1 stores the complete original-rate vector, but only public stars at
// other speeds. Interpolate in public stars, then undo the s17 affine map.
// Keep v and s fixed. Never extrapolate beyond the measured rate grid.
export function lookupRating(chart, rates, rate) {
  if (!chart || chart.flags & 128 || !Number.isFinite(rate) || rate < rates[0] || rate > rates.at(-1)) return null;
  const { nm, stars } = chart;
  let star_hm = nm[1];
  if (rate !== 1) {
    const i = rates.findIndex(r => r >= rate);
    const pub = rates[i] === rate ? stars[i] :
      stars[i - 1] + (stars[i] - stars[i - 1]) * (rate - rates[i - 1]) / (rates[i] - rates[i - 1]);
    star_hm = (pub - DEFAULT_PARAMS.pub_scale_b) / DEFAULT_PARAMS.pub_scale_a;
  }
  return { star_hm, s: nm[9], v: nm.slice(5, 9) };
}

function requireComplete({ kind, integrity, stopOffset, completeCount, damagedCount }) {
  if (integrity !== 'complete' || stopOffset != null || damagedCount) {
    const detail = kind === 'stable' && stopOffset != null ? '末局可能保留了旧式短编号，也可能被截断。' : '';
    throw Object.assign(new LocalDbError('成绩库没读全，原档案没动。' + detail + '请退出游戏后重新复制文件，或选择完整备份。'),
      { integrity: integrity === 'partial' ? 'partial' : 'failed', stopOffset, completeCount, damagedCount });
  }
}

export function matchScores(parsed, lookup) {
  requireComplete(parsed);
  const { kind, total, scores, warnings, integrity, stopOffset, completeCount } = parsed;
  if (!DEFAULT_PARAMS) throw new LocalDbError('V5 个人预测参数不可用，请检查插件文件。');
  const groups = new Map(), accounts = [], pending = new Map();
  const excluded = new Set();
  for (const row of scores) if (row.hasExternalStoryboard) excluded.add(row.md5);
  let lastMd5, chart;
  for (const { player, md5, rate, at, acc, beatmapFileHash } of scores) {
    if (md5 !== lastMd5) {
      lastMd5 = md5;
      chart = lookup.get({ md5 });
    }
    const rating = lookupRating(chart, lookup.rates, rate);
    // Preserve all existing W8 matches. The extra screening applies only
    // to local computations (including exact replacements for interpolation).
    const local = !excluded.has(md5) && !(chart?.flags & 0x87);
    if (!rating && !local) continue;
    const key = account(player);
    if (!groups.has(key)) {
      groups.set(key, []);
      pending.set(key, []);
      accounts.push({ name: player, count: 0, missing: 0, custom: 0, unranked: 0, refined: 0 });
    }
    const row = { md5, rate, at, acc, ...rating };
    if (rating) groups.get(key).push(row);
    // An interpolated clock is already usable. If authorized, replace its
    // rating in place, so the exact clock never adds a second play.
    if (local && (!rating || !lookup.rates.includes(rate))) {
      pending.get(key).push({ row, hash: beatmapFileHash, key: ratingKey(md5, rate), replace: !!rating });
    }
  }
  for (const item of accounts) {
    const key = account(item.name);
    item.count = groups.get(key).length;
    for (const entry of pending.get(key)) item[entry.replace ? 'custom' : 'missing']++;
  }
  accounts.sort((a, b) => b.count - a.count || b.missing - a.missing || a.name.localeCompare(b.name));
  return { kind, total, accounts, groups, pending, excluded, warnings, integrity, stopOffset, completeCount };
}

// Only validated s17 vectors from the local scanner or its cache reach here.
// Consume every play for the same checksum and clock, including repeat plays.
export function applyRatings({ accounts, groups, pending }, ratings) {
  if (!ratings.size) return;
  for (const item of accounts) {
    const key = account(item.name);
    pending.set(key, pending.get(key).filter(({ row, key: id, replace }) => {
      const out = ratings.get(id);
      if (!out) return true;
      Object.assign(row, { star_hm: out[1], v: out.slice(5, 9), s: out[9] });
      if (replace) {
        item.custom--;
        item.refined++;
      } else {
        groups.get(key).push(row);
        item.missing--;
        item.unranked++;
        item.count++;
      }
      return false;
    }));
  }
}

// Resolve actual account labels (including Realm ID suffixes) exactly once
// per selection. Repeated names must never duplicate a player's history.
export function selectedAccounts({ accounts }, selected) {
  const names = Array.isArray(selected) ? selected : [selected];
  const keys = new Set(names.map(name => typeof name === 'string' ? account(name) : ''));
  const items = accounts.filter(item => keys.has(account(item.name)));
  if (!items.length || items.length !== keys.size) throw new LocalDbError('所选账号没有可用于估算的 4K 成绩。');
  return items;
}

export function accountSummary(items) {
  if (items.length < 2) return items[0];
  const name = displayName(items.map(item => ({ name: item.name, suffix: '' })));
  const total = { name, count: 0, missing: 0, custom: 0, unranked: 0, refined: 0 };
  for (const item of items) {
    total.count += item.count;
    total.missing += item.missing;
    total.custom += item.custom;
    total.unranked += item.unranked;
    total.refined += item.refined;
  }
  return total;
}

export function scanTargets(matched, selected) {
  const targets = new Map();
  for (const item of selectedAccounts(matched, selected)) {
    for (const { row, hash } of matched.pending.get(account(item.name))) {
      let target = targets.get(row.md5);
      if (!target) targets.set(row.md5, target = { rates: new Set() });
      target.hash ??= hash;
      target.rates.add(row.rate);
    }
  }
  return targets;
}

export function fitAccount(matched, selected) {
  requireComplete(matched);
  const { kind, total, groups, integrity, stopOffset } = matched;
  const items = selectedAccounts(matched, selected);
  const { name, unranked, refined, missing } = accountSummary(items);
  const plays = [];
  let lastPlayUtcMs = 0;
  for (const item of items) {
    for (const row of groups.get(account(item.name))) {
      plays.push({ ...row, acc: row.acc / 100 });
      lastPlayUtcMs = Math.max(lastPlayUtcMs, row.at);
    }
  }
  if (!plays.length) throw new LocalDbError('所选账号没有可用于估算的 4K 成绩。');
  const fit = fitProfile(plays, DEFAULT_PARAMS, { history: true });
  const { peakIndex, peakDate } = fit;
  const summary = { kind, total, matched: plays.length, lastPlayUtcMs, integrity, stopOffset,
    completeCount: plays.length + missing, fitCount: plays.length, pendingCount: missing,
    peakTheta: fit.history[peakIndex].level, peakIndex, peakDate };
  if (unranked) summary.unranked = unranked;
  if (refined) summary.refined = refined;
  return { name, profile: exportAnonymousProfile(fit), summary };
}
