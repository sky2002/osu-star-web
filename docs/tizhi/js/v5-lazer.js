// Normalise legacy headers, LegacyReplaySoloScoreInfo and API / collector JSON
// at the file boundary. Only the six mania judgements contribute to ScoreV1.
import './scores-db.js?v=20270101b';
import './lzma.js?v=20270101b';
import './osr-parser.js?v=20270101b';
import {onlineId} from './v5-accounts.js';

const api = globalThis.TZ;
const {Reader, readScoreHeader, md5Pattern} = api.binary;
const utf8 = new TextDecoder('utf-8', {fatal: true});
const MB = 1024 * 1024;
const grades = {
  ngeki: ['countgeki', 'ngeki', 'perfect'], // Top-level perfect can also be the legacy FC flag.
  n300: ['great', 'count300', 'n300'],
  nkatu: ['good', 'countkatu', 'nkatu'],
  n100: ['ok', 'count100', 'n100'],
  n50: ['meh', 'count50', 'n50'],
  nmiss: ['miss', 'countmiss', 'nmiss'],
};
const nativeGrades = ['perfect','great','good','ok','meh','miss'];
const speeds = {DT: 1.5, NC: 1.5, HT: .75, DC: .75};
const permitted = new Set(['NM','NF','HD','FI','FL','SD','PF','AC','MR','DA','CL','4K','SV2','V2', ...Object.keys(speeds)]);
const fail = message => { throw Error(message); };
// Collector imports must distinguish an intact, unsupported replay from
// a malformed object even when its bytes match the collector's digest.
const ineligible = message => { throw Object.assign(Error(message), {code:'V5_INELIGIBLE'}); };
const record = value => value && typeof value === 'object' && !Array.isArray(value);
// The .NET, API and collector writers use PascalCase, snake_case and camelCase.
function fields(value) {
  const result = Object.create(null);
  if (record(value)) for (const [key, v] of Object.entries(value)) result[key.replaceAll('_','').toLowerCase()] = v;
  return result;
}

// Stable headers contain six unsigned shorts. Lazer counts are validated by
// judgementSummary. MAX awards 305 for ScoreV2, including split releases.
// Only eligible native records also keep the two original ratio readings.
export function ratioFromCounts({ngeki, n300, nkatu, n100, n50, nmiss}, ratioClient) {
  const total = ngeki + n300 + nkatu + n100 + n50 + nmiss;
  const points = (ngeki + n300) * 300 + nkatu * 200 + n100 * 100 + n50 * 50;
  const accV2 = (points + ngeki * 5) / (total * 305);
  if (!ratioClient) return {accV2};
  return {accV2, ratioV1: points / (total * 300), ratioApp: (points + ngeki * 20) / (total * 320), ratioClient};
}

function summary(stats, sparse = false) {
  let found = 0;
  let native = sparse && typeof stats.perfect !== 'boolean';
  const counts = {};
  for (const [grade, names] of Object.entries(grades)) {
    const name = names.find(n => Object.hasOwn(stats, n) && !(n === 'perfect' && typeof stats[n] === 'boolean'));
    if (name) {
      found++;
      if (!nativeGrades.includes(name)) native = false;
    }
    const value = name ? stats[name] : 0;
    counts[grade] = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (counts[grade] > 0x7fffffff) fail('判定数超出范围。');
  }
  if (!found) return null;
  // Native statistics omit zero judgements. Other partial exports can still
  // feed the journal, but cannot establish a reliable MAX/300 split.
  return {...api.judgementSummary(counts), counts: native || found === 6 ? counts : null};
}

function modList(value) {
  if (typeof value === 'number') {
    // The legacy mask includes the DT bit for NC and the SD bit for PF.
    const extra = 1 | 1024 | 32768; // NF, FL, 4K on an already native 4K map.
    if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff || !api.modInfo(value & ~extra).allowed)
      ineligible('不支持改谱、改键或冲突的模组。');
    return api.modInfo(value).names;
  }
  if (typeof value === 'string') {
    const text = value.trim().toUpperCase().replace(/[\s,+|]/g,'');
    const names = text.match(/SV2|[A-Z\d]{2}/g) ?? [];
    if (names.join('') !== text) fail('模组列表格式无效。');
    return names;
  }
  if (!Array.isArray(value)) fail('lazer 成绩缺少模组设置。');
  return value;
}

function conditions(mods, speed, mask, outer, conflict) {
  const names = new Set();
  let defaultRate, od;
  for (const mod of modList(mods)) {
    const m = fields(mod);
    const name = String(typeof mod === 'string' ? mod : m.acronym ?? '').trim().toUpperCase();
    if (!permitted.has(name) || names.has(name)) ineligible('含改谱、改键或不支持的模组 ' + name.slice(0, 8) + '。');
    names.add(name);
    if (m.settings != null && !record(m.settings)) fail('模组设置格式无效。');
    const opts = fields(m.settings);
    if (['circlesize','keycount','keys','columns','columncount'].some(k => k in opts || k in m))
      ineligible('已跳过改变键数的模组。');
    if (name === 'MR' && String(opts.reflection ?? 'horizontal').toLowerCase() !== 'horizontal')
      ineligible('仅支持水平镜像。');
    if (name === 'DA') {
      if (Object.keys(opts).some(k => !['overalldifficulty','od','drainrate','extendedlimits'].includes(k)))
        ineligible('DA 含未支持的难度设置。');
      od = opts.overalldifficulty ?? opts.od;
      if (od != null && (!Number.isFinite(od) || od < -15 || od > 15)) fail('DA 的 OD 无效。');
    }
    if (Object.hasOwn(speeds, name)) {
      if (defaultRate) ineligible('含冲突的倍速模组。');
      defaultRate = speeds[name];
      for (const source of [opts,m]) if ('speedchange' in source) {
        if (speed !== undefined && Number(speed) !== Number(source.speedchange)) conflict('倍速设置不一致。');
        speed = source.speedchange;
      }
    }
  }
  const maskedRate = mask & 256 ? .75 : mask & (64|512) ? 1.5 : undefined;
  const priorRate = maskedRate ?? outer?.defaultRate;
  if ((priorRate && defaultRate && priorRate !== defaultRate) ||
      (maskedRate && !defaultRate && speed === undefined))
    conflict('回放头与扩展倍速信息不符。');
  defaultRate ??= outer?.defaultRate;
  const rate = speed === undefined ? defaultRate ?? 1 : typeof speed === 'string' ? Number(speed) : speed;
  const tick = Math.round(rate * 100);
  if (!Number.isFinite(rate) || tick < 25 || tick > 400 || Math.abs(rate * 100 - tick) > 1e-7)
    ineligible('倍速须为 0.25–4.00×，步长 0.01×。');
  return {rate: tick / 100, speed, defaultRate, speedMod:!!(defaultRate || maskedRate),
    mirror:names.has('MR') || !!(mask & (1 << 30)) || !!outer?.mirror,
    classic:names.has('CL') || !!outer?.classic, od:od ?? outer?.od,
    v2:names.has('V2') || names.has('SV2') || !!outer?.v2};
}

function time(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return NaN;
  if (typeof value === 'string' && !/^\d+$/.test(value)) return Date.parse(value);
  const n = Number(value);
  return Math.trunc(n < 1e11 ? n * 1000 : n);
}

const mania = value => ['3','mania','osu!mania'].includes(String(value).toLowerCase());
function lazerScore(row, info, jsonOwner) {
  const beatmap = fields(row.beatmap ?? row.beatmapinfo);
  const mode = row.rulesetid ?? row.modeint ?? row.mode ?? fields(row.ruleset).onlineid ?? row.ruleset ?? beatmap.mode;
  if (!mania(mode) || [row.mode, row.rulesetid, beatmap.mode, beatmap.modeint].some(v => v != null && !mania(v)) ||
      [row.keys, beatmap.cs, beatmap.circlesize, beatmap.keys].some(v => v != null && Number(v) !== 4) ||
      beatmap.convert || beatmap.issv || beatmap.issb || row.issv || row.issb) ineligible('仅支持原生 mania 四轨常规谱。');
  for (const o of [row,info]) {
    if ([false,0,'false','0'].includes(o.passed) || o.failed === true || o.completed === false ||
        String(o.rank).toUpperCase() === 'F') ineligible('已跳过未通过的成绩。');
  }
  // Check mod eligibility before requiring the payload of a supported score.
  const outerMods = row.mods ?? row.enabledmods;
  const mask = typeof outerMods === 'number' ? outerMods : 0;
  if (mask) modList(mask); // Check key mods in both representations.
  const mods = info.mods ?? outerMods ?? [];
  const speed = 'speedchange' in info ? info.speedchange : 'speedchange' in row ? row.speedchange : row.clockrate ?? row.rate;
  // JSON can split a mod list and its custom settings across the two levels.
  // Preserve both, allowing explicit settings to override a matching default.
  // Conflicting speed mods are unsupported in exports. A replay extension
  // contradicting its binary header remains a damaged collector object.
  const conflict = jsonOwner ? ineligible : fail;
  const outer = info.mods != null && outerMods != null && typeof outerMods !== 'number'
    ? conditions(outerMods, speed, 0, null, conflict) : null;
  const {rate, mirror, classic, v2, speedMod, od} = conditions(mods, outer?.speed ?? speed, mask, outer, conflict);
  const hash = row.beatmapmd5 ?? beatmap.checksum ?? beatmap.md5hash ?? row.md5 ?? row.checksum;
  if (typeof hash !== 'string' || !md5Pattern.test(hash)) fail('成绩缺少谱面 MD5，无法配对。');
  const md5 = hash.toLowerCase();
  const at = time(row.endedat ?? row.createdat ?? row.at ?? row.date ?? row.timestamp);
  if (!Number.isFinite(at) || at < Date.UTC(2007,0,1) || at > Date.now()) fail('成绩时间无效。');
  const statistics = info.statistics ?? row.statistics;
  const maximumStatistics = info.maximumstatistics ?? row.maximumstatistics;
  if ((statistics != null && !record(statistics)) || (maximumStatistics != null && !record(maximumStatistics)))
    fail('成绩判定统计格式无效。');
  const stats = fields(statistics), maximum = fields(maximumStatistics);
  const actual = summary(stats, true) ?? summary(fields(row.counts)) ?? summary(row);
  if (!actual?.total) fail('成绩缺少有效的六档判定。');
  const {total, acc, counts} = actual;
  const max = summary(maximum);
  if (max && max.total !== total) fail('判定数与整谱最大统计不符。');
  const user = fields(row.user ?? row.player);
  const uid = onlineId(row.userid ?? info.userid ?? user.id ?? jsonOwner?.userid);
  const name = [row.player, row.username, user.username, row.playername, row.user, jsonOwner?.username, jsonOwner?.player]
    .find(s => typeof s === 'string' && s.trim());
  const player = name?.trim() || (uid ? 'osu! #' + uid : '');
  if (!player && jsonOwner) ineligible('已跳过无法关联账号的导出成绩。');
  if (!player || player.length > 256) fail('成绩缺少有效的玩家名或账号 ID。');
  const legacy = [row, info].some(o => o.islegacy === true || o.islegacyscore === true ||
    o.legacyscoreid > 0 || o.source === 'stable');
  const native = [row, info].some(o => o.islegacy === false || o.islegacyscore === false);
  const scoreV2 = v2 || !!(mask & (1 << 29));
  const split = scoreV2 ||
    stats.ignorehit > 0 || stats.ignoremiss > 0 || maximum.ignorehit > 0;
  const splitJudgements = split || !legacy;
  const allowLegacy = classic && !split && !native;
  const replayHash = row.replayhash ?? row.replaymd5;
  const id = md5Pattern.test(replayHash) && !/^0+$/.test(replayHash)
    ? 'replay:' + replayHash.toLowerCase() : 'lazer:' + [md5, at, rate].join(':');
  return {id, player, md5, rate, at, total, acc, source: 'lazer', sourceKind: 'lazer-counts',
    classic, mirror, splitJudgements, allowLegacy,
    ...(rate === 1 && speedMod ? {speed_mod:true} : {}),
    ...(counts ? ratioFromCounts(counts, !legacy && !scoreV2 && !allowLegacy ? 'lazer' : null) : {}),
    ...(od != null ? {od} : {}), ...(uid ? {userId: uid} : {})};
}

// Match tosu/local-db.js, including offline Guest plays with no online ID.
export function realmPlayerName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length <= 64 && !/[\x00-\x1f\x7f]/.test(name) ? name : '';
}

// W19 projects both sets onto the same six grades. A completed play must
// account for every judgement, including misses, when a maximum is present.
const gradeTotal = stats => nativeGrades.reduce((n,key) => n + (stats?.[key] ?? 0), 0);
export function inconsistentRealmTotals(row) {
  return row.maximumStatistics != null && gradeTotal(row.stats) !== gradeTotal(row.maximumStatistics);
}

// Only W19's validated Realm records can supply content addresses. API JSON
// cannot direct a subsequent folder picker to arbitrary named files.
export function realmPlay(row) {
  const player = realmPlayerName(row?.playerName);
  if (!player ||
      row.keys !== 4 || row.passed !== true || row.deleted || !Number.isFinite(row.dateUtcMs) ||
      !Number.isFinite(row.accuracyV1) || !Number.isFinite(row.rate) || !Array.isArray(row.mods) ||
      !nativeGrades.every(k => Number.isSafeInteger(row.stats?.[k]) && row.stats[k] >= 0)) return null;
  // Older snapshots can identify migrated plays by LegacyOnlineID alone.
  const legacy = row.isLegacyScore ?? (row.legacyOnlineId > 0 ? true : undefined);
  let play;
  try {
    play = lazerScore({
      mode:3, keys:4, beatmapmd5:row.beatmapMd5, at:row.dateUtcMs,
      username:player, userid:row.playerOnlineId, mods:row.mods,
      statistics:row.stats, maximumstatistics:row.maximumStatistics, islegacy:legacy,
    }, {});
  } catch { return null; } // e.g. unsupported mods
  if (Math.abs(play.rate - row.rate) > 1e-9 || Math.abs(play.acc / 100 - row.accuracyV1) > 1e-10) return null;
  if (row.beatmapFileHash) play.beatmapFileHash = row.beatmapFileHash;
  if (!legacy && row.replayFileHash) play.replayFileHash = row.replayFileHash;
  return play;
}

export function readLazerJSON(bytes) {
  let data;
  try { data = JSON.parse(utf8.decode(bytes)); }
  catch { fail('无法读取 JSON，请选择 UTF-8 编码的成绩导出文件。'); }
  const root = fields(data);
  const rows = Array.isArray(data) ? data : root.scores ?? root.data ?? root.results ?? [root.score?.statistics ? root.score : data];
  if (!Array.isArray(rows)) fail('请选择成绩数组或含 scores 的 JSON 文件。');
  const owner = fields(root.user);
  const scores = [], warnings = new Set();
  let skipped = 0, damagedCount = 0;
  for (const entry of rows) {
    try {
      const row = fields(entry);
      scores.push(lazerScore(row, fields(row.scoreinfo), {
        username: owner.username ?? root.username, userid: owner.id ?? root.userid, player: root.player,
      }));
    } catch (error) {
      if (error.code !== 'V5_INELIGIBLE') damagedCount++;
      if (warnings.size < 3) warnings.add(error.message);
      skipped++;
    }
  }
  return {scores, skipped, damagedCount, warnings: [...warnings]};
}

// Keep frame decoding lazy. The original parser applies its old narrow mod
// allowlist before returning the extension, so read the same binary primitives
// here and validate V5 settings before passing the frames to the common engine.
export function readLazerReplay(input) {
  const r = new Reader(input);
  const header = readScoreHeader(r);
  if (header.version < 30000000 || header.version > 30000019 || header.mode !== 3)
    ineligible('回放版本或模式不支持。');
  const length = r.i32();
  if (length < 0 || length > 32 * MB) fail('回放帧长度无效。');
  const payload = r.slice(length);
  r.i64();
  const size = r.i32();
  if (size <= 0 || size > 4 * MB || size !== r.bytes.length - r.pos) fail('lazer 扩展长度无效。');
  const decoded = api.decodeLzma(r.slice(size));
  if (decoded.length > 4 * MB) fail('lazer 扩展过大。');
  const info = fields(JSON.parse(utf8.decode(decoded)));
  if (info.mods == null) fail('lazer 回放缺少模组设置。');
  return {score: lazerScore(fields(header), info), payload};
}

// Read only a prefix even when files/ contains many large audio/video blobs.
export async function sniffLazerFile(file) {
  if (!file.size || file.size > 64 * MB) return null;
  const bytes = new Uint8Array(await file.slice(0,128).arrayBuffer());
  if (bytes[0] === 3 && bytes.length >= 40) {
    const r = new Reader(bytes);
    r.u8();
    const version = r.i32();
    if (version >= 20070101 && version <= 30000019 && bytes[5] === 11 && bytes[6] === 32 &&
        md5Pattern.test(r.string()) && [0,11].includes(r.u8())) return 'osr';
    return null;
  }
  const enc = bytes[0] === 255 ? 'utf-16le' : bytes[0] === 254 ? 'utf-16be' : 'utf-8';
  return /^\s*osu file format v\d+/i.test(new TextDecoder(enc).decode(bytes)) ? 'osu' : null;
}
