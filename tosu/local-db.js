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
    if (!this.data) throw new LocalDbError('请选择本地二进制成绩库。');
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    this.pos = 0;
  }
  take(n) {
    const start = this.pos;
    if (n < 0 || n > this.data.length - start) throw new LocalDbError('scores.db 不完整，请在游戏写入结束后重新读取。');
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
    if (tag !== 11) throw new LocalDbError('scores.db 字符串标记无效。');
    let length = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const part = this.byte();
      length += (part & 127) * 2 ** shift;
      if (length > 1024 * 1024) break;
      if (part & 128) continue;
      const start = this.take(length);
      if (skip) return '';
      try { return utf8.decode(this.data.subarray(start, this.pos)); }
      catch { throw new LocalDbError('scores.db 含无效的 UTF-8 字符。'); }
    }
    throw new LocalDbError('scores.db 字符串长度无效。');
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
    this.take(old < usual && !this.boundary(this.pos + usual, next) &&
      this.boundary(this.pos + old, next) ? old : usual);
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
  const version = reader.int(), maps = reader.int();
  if (!validVersion(version) || !validCount(maps)) throw new LocalDbError('文件头不符合 stable scores.db 格式。');
  const scores = [], seen = new Set();
  let total = 0;
  for (let i = 0; i < maps; i++) {
    const group = reader.string().toLowerCase(), count = reader.int();
    if (!validCount(count)) throw new LocalDbError('scores.db 的分谱成绩条数无效。');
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
      if (size < -1) throw new LocalDbError('scores.db 的回放长度无效。');
      if (size > 0) reader.take(size);
      reader.trailer(version, replayVersion, mods, j + 1 < count ? 'score' : i + 1 < maps ? 'map' : 'end');
      const rate = stableRate(mods);
      if (mode !== 3 || !player || !validVersion(replayVersion) || !rate || md5 !== group ||
          !MD5.test(md5) || !validDate(at, now)) continue;
      const acc = scoreV1Acc({ geki: perfect, 300: great, katu: good, 100: ok, 50: meh, 0: miss });
      if (acc == null) continue;
      const identity = MD5.test(hash) && !/^0+$/.test(hash) ? hash :
        [md5, at, mods, score, combo, great, ok, meh, perfect, good, miss].join('/');
      if (unique(seen, player, identity)) scores.push({ player, md5, at, acc, rate });
    }
  }
  if (reader.pos !== reader.data.length) throw new LocalDbError('scores.db 末尾含未识别的数据，请确认文件格式。');
  return { kind: 'stable', total, scores };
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

// Group eligible plays before deduplication. A later row can turn an
// apparently unambiguous name into two accounts plus an offline group.
export function groupPlayers(scores, warnings) {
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
    if (group.ids.size - Number(group.ids.has(null)) < 2) continue;
    conflicts++;
    offline ||= group.ids.has(null);
    group.labels = new Map();
    for (const id of group.ids) {
      let label = group.name + (id ? ' (#' + id + ')' : ' (离线/无ID)');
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
  if (conflicts) warnings.unshift('发现 ' + conflicts + ' 个同名玩家对应多个在线 ID，已按账号分开。' +
    (offline ? '这些玩家的无 ID 成绩单列为「离线/无ID」。' : '') + '请在玩家列表中选择自己的档案。');
}

// W19 already resolved the mania ruleset, pass state, six ScoreV1 judgements
// and custom clock. Never substitute accuracyRaw or turn a null rate into 1×.
export function parseRealmScores(data, { now = Date.now() } = {}) {
  const rows = data?.maniaScores, total = data?.totalScores;
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < rows.length) {
    throw new LocalDbError('lazer 读取器返回格式无效，请检查插件版本。');
  }
  const scores = [], seen = new Set(), warnings = [...(data.warnings ?? [])];
  let skipped = 0;
  for (const row of rows) {
    if (row?.passed !== true || row.deleted || row.keys !== 4) continue;
    const { beatmapMd5: hash, dateUtcMs: at, accuracyV1, rate } = row;
    const player = playerName(row.playerName);
    if (!player || typeof hash !== 'string' || !MD5.test(hash) || !validDate(at, now) ||
        (row.accuracyRaw != null && (!Number.isFinite(row.accuracyRaw) || row.accuracyRaw < 0 || row.accuracyRaw > 1)) ||
        !Number.isFinite(accuracyV1) || accuracyV1 < 0 || accuracyV1 > 1 ||
        !Number.isFinite(rate) || rate < .25 || rate > 4 || !eligibleMods(row.mods, rate)) {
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
  return { kind: 'lazer', total, scores: distinct, warnings };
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
    return parseScoresDb(blob ? await file.arrayBuffer() : data, { now });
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

export function matchScores({ kind, total, scores, warnings }, lookup) {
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
  return { kind, total, accounts, groups, pending, excluded, warnings };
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

export function scanTargets({ pending }, name) {
  const targets = new Map();
  for (const { row, hash } of pending.get(account(name)) ?? []) {
    let target = targets.get(row.md5);
    if (!target) targets.set(row.md5, target = { rates: new Set() });
    target.hash ??= hash;
    target.rates.add(row.rate);
  }
  return targets;
}

export function fitAccount({ kind, total, accounts, groups }, selected) {
  const key = account(selected), rows = groups.get(key);
  if (!rows?.length) throw new LocalDbError('此账号没有可用于拟合的 4K 成绩。');
  const { name, unranked, refined } = accounts.find(item => account(item.name) === key);
  const plays = rows.map(row => ({ ...row, acc: row.acc / 100 }));
  const fit = fitProfile(plays, DEFAULT_PARAMS, { history: true });
  const lastPlayUtcMs = rows.reduce((latest, row) => Math.max(latest, row.at), 0);
  const { peakIndex, peakDate } = fit;
  const summary = { kind, total, matched: rows.length, lastPlayUtcMs,
    peakTheta: fit.history[peakIndex].level, peakIndex, peakDate };
  if (unranked) summary.unranked = unranked;
  if (refined) summary.refined = refined;
  return { name, profile: exportAnonymousProfile(fit), summary };
}
