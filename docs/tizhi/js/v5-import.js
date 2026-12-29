// Shared by both V5 previews. UI and persisted rows use UTC milliseconds and
// percent (96.5). Only the solver boundary converts accuracy to a fraction.
import {onlineId} from './v5-accounts.js';
import {offsetProfile} from './v5-calibration.js';
import {fitProfile, needsSolverUpgrade, SOLVER_VERSION} from '../../js/v5/personal-predictor.js';

const noop = () => {};
const key = ({md5, rate}) => md5 + '@' + Math.round(rate * 100);
const complete = r => r?.v?.length === 4 && r.v.every(Number.isFinite) && Number.isFinite(r.s) && r.s > 0;
const usable = r => Number.isFinite(r?.star_pub) && r.star_pub >= 0;
const needsMap = p => p.source !== 'manual' && !p.incomplete && (!complete(p.rating) || p.sourceKind === 'lazer-counts');

function offload(data, progress = noop) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./v5-import-worker.js', import.meta.url), {type: 'module'});
    function finish(error, result) {
      worker.terminate();
      if (error) reject(Error(error));
      else resolve(result);
    }
    worker.onerror = event => finish(event.message || '导入线程启动失败。');
    worker.onmessageerror = () => finish('无法读取导入结果。');
    worker.onmessage = ({data}) => {
      if (data.progress) progress(data.progress);
      else finish(data.error, data.result);
    };
    try { worker.postMessage(data); }
    catch (error) { finish(error.message); }
  });
}

function fitRow(p) {
  return {rating: p.rating, acc: p.acc / 100, timestamp: p.at, md5: p.md5, rate: p.rate};
}

function solve(plays, params, calibration, {sync = false} = {}) {
  const rows = plays.filter(p => usable(p.rating)).map(fitRow);
  if (!rows.length) return null;
  function finish(workerFit) {
    // A worker may still be serving the previous release during an upgrade.
    const profile = workerFit?.solverVersion === SOLVER_VERSION
      ? workerFit : fitProfile(rows, params, {history: true});
    if (!Number.isFinite(calibration?.delta)) return profile;
    const shifted = offsetProfile(profile, calibration.delta, params);
    shifted.calibration = {...calibration, ...shifted.calibration};
    return shifted;
  }
  if (!sync && rows.length > 100 && typeof Worker !== 'undefined')
    return offload({job: 'fit', rows, params}).then(finish);
  return finish();
}

function summary(plays, player, profile, warnings, importedCharts = [], demo = false) {
  const matched = plays.filter(p => usable(p.rating)).length;
  const incomplete = plays.filter(p => p.incomplete).length;
  const pending = plays.length - matched - incomplete;
  if (pending) {
    const missing = plays.filter(p => !p.incomplete && !p.rating && (p.rate < .5 || p.rate > 2 || p.rate * 4 % 1));
    warnings.push(missing.length
      ? `有 ${missing.length} 局改速成绩待补原谱，拖入对应的 .osu / .osz 或在上方展开补算，会按实际倍速算星。`
      : `有 ${pending} 局还没找到对应 4K 原谱，可点「重新匹配」或在上方补算未收录谱。`);
  }
  const partial = plays.filter(p => usable(p.rating) && !complete(p.rating)).length;
  if (partial) warnings.push(`有 ${partial} 局只填了星数（缺少谱面特征），只用来估总水平，不参与四轴偏科估算。`);
  return {profile, player, total: plays.length, matched, pending, incomplete, warnings, plays, importedCharts, demo};
}

async function selectPlayer(scores, owner, previous, choosePlayer, warnings) {
  if (!scores.length) return {player:owner, selected:[]};
  const ownerId = onlineId(previous.find(p => onlineId(p.userId))?.userId);
  const suffix = previous.find(p => p.accountSuffix)?.accountSuffix ?? '';
  // Only alias synthetic API names. Renaming every score by ID here could
  // undo the split or leave a named player's offline plays behind.
  const names = new Map();
  for (const {player, userId} of scores) {
    if (userId && player !== 'osu! #' + userId && (!names.has(userId) || player < names.get(userId)))
      names.set(userId, player);
  }
  const byName = new Map();
  for (const score of scores) {
    if (score.player === 'osu! #' + score.userId && names.has(score.userId)) score.player = names.get(score.userId);
    const key = score.player.toLowerCase();
    if (!byName.has(key)) byName.set(key, {name: score.player, ids: new Set(), rows: []});
    const group = byName.get(key);
    group.ids.add(score.id);
    group.rows.push(score);
    group.userId ??= onlineId(score.userId);
    group.suffix ??= score.accountSuffix;
  }
  const players = Array.from(byName.values(), ({name, ids}) => ({name, count: ids.size}))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  let player = owner;
  if (!player && players.length > 1 && choosePlayer) {
    player = await choosePlayer(players, scores.some(p => p.accountSuffix) ? warnings[0] : undefined);
    if (!player) throw new DOMException('已取消账号选择。', 'AbortError');
  }
  player ||= players[0].name;
  let group = byName.get(player.toLowerCase());
  if (owner) {
    // The stored name is immutable. A later import may add or lose the
    // disambiguating suffix. Follow the bound ID, never a different account.
    const candidates = [...byName.values()];
    if (ownerId && group?.userId !== ownerId)
      group = candidates.find(g => g.userId === ownerId) ?? group;
    const original = owner.slice(0, owner.length - suffix.length).toLowerCase();
    const siblings = candidates.filter(g => g.suffix && g.name.slice(0, -g.suffix.length).toLowerCase() === original);
    if (!group && !ownerId) {
      group = siblings.find(g => !g.userId);
      if (!group && suffix && !byName.get(original)?.userId) group = byName.get(original);
    }
    if (suffix && !ownerId && group?.userId) group = null;
    if (!group && siblings.length) {
      warnings.push('这批同名成绩没有能确认属于当前档案的记录，已保留原档案。切换账号前请先导出并清除本机档案。');
      return {player:owner, selected:[]};
    }
  }
  if (!group) {
    throw Error('文件里没有当前账号的成绩。切换账号请先导出并清除本机档案。');
  }
  if (group.rows.some(p => onlineId(p.userId) && p.userId !== (ownerId ?? group.userId)))
    throw Error('成绩的在线 ID 与本机绑定账号不符，请核对账号。');
  if (owner) for (const score of group.rows) {
    if (suffix) score.accountSuffix = suffix;
    else delete score.accountSuffix;
  }
  if (players.length > 1) warnings.push(`仅导入了「${player}」的记录，其他账号已跳过。`);
  return {player, selected:group.rows};
}

// File handles live only in this page, so adding a chart in a later drop can
// upgrade counts without storing raw replay data or names in IndexedDB.
const sessions = new WeakMap();
function sessionFor(store) {
  if (!sessions.has(store)) {
    const files = new Map(), excluded = new Set();
    store.subscribe(({type}) => {
      if (type === 'clear') { files.clear(); excluded.clear(); }
    });
    sessions.set(store, {files, excluded});
  }
  return sessions.get(store);
}

async function rejudge(rows, charts, {client, onProgress = noop, player, checkpoint}, warnings, files) {
  const groups = new Map();
  const changed = new Set();
  for (const row of rows) {
    if (row.sourceKind !== 'lazer-counts' || row.incomplete) continue;
    const chart = charts.get(row.md5);
    const linked = chart?.replays?.get(row.replayFileHash);
    if (!chart || !client?.rejudgeLazer || !(linked || row.replayFile || files.has(row.id))) continue;
    // The engine synthesises timeouts through the last object. Never let it
    // turn a partial play into what looks like a full run.
    if (expected(chart, row) !== row.total) continue;
    row.replayFile ??= linked ?? files.get(row.id);
    if (!groups.has(row.md5)) groups.set(row.md5, []);
    groups.get(row.md5).push(row);
  }
  let done = 0, failed = 0;
  // The directory pool can already have four charts in flight.
  const width = checkpoint ? 1 : 4;
  for (const [md5, group] of groups) {
    onProgress(`正在按回放重算准度 · 谱面 ${++done} / ${groups.size}…`);
    for (let i = 0; i < group.length; i += width) {
      await checkpoint?.();
      const batch = group.slice(i, i + width);
      try {
        const chart = charts.get(md5);
        const bytes = await Promise.all(batch.map(({replayFile, ...play}) =>
          chart.replays?.has(play.replayFileHash)
            ? {linked:true, file:replayFile, play, player}
            : replayFile.arrayBuffer()));
        const results = await client.rejudgeLazer(chart.chartId, bytes);
        for (const [j, row] of batch.entries()) {
          const result = results[j];
          if (!Number.isFinite(result?.acc) || result.acc < 0 || result.acc > 100 ||
              result.total !== chart.n_obj) { failed++; continue; }
          Object.assign(row, {acc: result.acc, total: result.total, splitJudgements: false,
            sourceKind:'lazer-rejudge', verifiedTotal:result.total});
          changed.add(row.id);
        }
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        failed += batch.length;
      }
    }
  }
  if (failed) warnings.push(`有 ${failed} 局回放读不到有效按键，已保留按判定计数折算的准度。`);
  return changed;
}

// Calculate against the already registered chart in its private worker. Only
// small identity-checked updates survive until the final locked history merge.
export async function rejudgeScanned(chart, plays, options, changes) {
  const rows = plays.map(p => ({...p})), warnings = [];
  const changed = await rejudge(rows, new Map([[chart.md5, chart]]), options, warnings, sessionFor(options.store).files);
  rows.forEach(({id, acc, total}, i) => {
    if (changed.has(id)) changes.set(id, {before:plays[i], acc, total});
  });
  return warnings.length > 0;
}

// Drop segment curves, timings and other per-request data before persistence.
function compact(rating) {
  const {star_pub, star_hm, s, v, g} = rating;
  const stars = Number.isFinite(star_hm) ? {star_pub, star_hm} : {star_pub};
  return complete(rating) ? {...stars, s, v: Array.from(v), g} : stars;
}

// Native lazer and stable ScoreV2 judge long-note releases separately.
// A missing n_ln is unknown, never a zero-length chart.
function judgementCount(chart, split) {
  const {n_obj, n_ln} = chart ?? {};
  if (!Number.isSafeInteger(n_obj) || n_obj <= 0) return null;
  if (!split) return n_obj;
  if (!Number.isSafeInteger(n_ln) || n_ln < 0 || n_ln > n_obj) return null;
  return Number.isSafeInteger(n_obj + n_ln) ? n_obj + n_ln : null;
}

function expected(chart, play) {
  // CL can describe a migrated V1 score or a native play with classic windows.
  const legacy = play.allowLegacy && play.total === chart?.n_obj;
  return judgementCount(chart, play.splitJudgements && !legacy);
}

const special = chart => chart && (chart.is_sv || chart.is_sb || chart.has_sv || chart.has_sb ||
  chart.has_osb || (chart.flags & 0x87) || (chart.keys != null && chart.keys !== 4) ||
  (chart.circleSize != null && chart.circleSize !== 4));

async function ratingsFor(rows, charts, {store, client, onProgress = noop}, warnings, excluded) {
  const result = new Map();
  const outstanding = new Map();
  const split = new Set();
  for (const row of rows) {
    if (row.unchecked || row.needsReplay || row.incomplete || row.source === 'manual' || excluded.has(row.md5)) continue;
    const units = expected(charts.get(row.md5), row);
    if (units && units !== row.total) continue;
    if (usable(row.rating) && row.verifiedTotal && row.verifiedTotal === row.total &&
        (complete(row.rating) || !charts.has(row.md5))) continue;
    outstanding.set(key(row), {md5: row.md5, rate: row.rate});
    if (row.splitJudgements) split.add(key(row));
  }
  if (!outstanding.size) return result;
  // A cached out11 from an earlier preview can lack object counts. Keep it
  // available for local charts, but let the catalog retry the metadata join.
  const required = Array.from(outstanding.values());
  const cached = await store.getRatings(required);
  const missing = [], save = [];
  function remember(request, rating, fromCache = false) {
    if (special(rating)) excluded.add(request.md5);
    if (excluded.has(request.md5)) return false;
    if (!usable(rating) || rating.mode === 'dual') return false;
    if ((rating.rate != null && rating.rate !== request.rate) ||
        (rating.md5 != null && rating.md5 !== request.md5)) return false;
    const id = key(request), chart = charts.get(request.md5);
    // The main view caches arbitrary WASM results, including SV charts. Only
    // reuse them after screening the original or matching a trusted catalog.
    if (fromCache && !chart && !rating.screened && rating.source !== 'catalog') return false;
    const units = judgementCount(rating, split.has(id));
    const localUnits = judgementCount(chart, split.has(id));
    if (localUnits && units !== localUnits) {
      const {n_obj, n_ln, title} = chart;
      rating = {...rating, n_obj, n_ln, title};
      fromCache = false; // Persist recovered counts for subsequent offline imports.
    }
    result.set(id, rating);
    if (!units && !localUnits) return false;
    if (complete(rating) && (!fromCache || (chart && !rating.screened))) {
      save.push({...request, rating:{...rating, screened:true}});
    }
    return true;
  }
  for (const [i, r] of cached.entries()) {
    if (!remember(required[i], r, true)) missing.push(required[i]);
  }
  if (missing.length && client?.lookupMany) {
    onProgress('正在本地目录中匹配谱面与倍速…');
    try {
      const ratings = await client.lookupMany(missing, {scope: 'history-lookup'});
      for (const [i, rating] of ratings.entries()) remember(missing[i], rating);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      warnings.push('离线目录暂不可用，将使用已导入的谱面。');
    }
  }
  const local = required.filter(row => charts.has(row.md5) && !excluded.has(row.md5) && !complete(result.get(key(row))));
  for (const [i, row] of local.entries()) {
    if (!client) break;
    onProgress(`正在计算本地谱面 ${i + 1} / ${local.length}…`);
    try {
      const {chartId} = charts.get(row.md5);
      const rating = await client.infer(chartId, row.rate, {scope: 'history'});
      remember(row, {...rating, source:'unranked'});
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      if (warnings.length < 8) warnings.push(error.message);
      // Never re-fetch a missing runtime for each chart of a large archive.
      if (error.code === 'V5_ASSET' || /wasm|\.mjs|s17|fetch|404|权重|引擎未/i.test(error.message)) break;
    }
  }
  if (save.length) await store.putRatings(save);
  return result;
}

// Protect the read/fit/write cycle across tabs. saveSnapshot also checks the
// owner in its IndexedDB transaction on browsers without Web Locks.
export function withProfileLock(store, update) {
  return store.withProfileLock ? store.withProfileLock(update) : update();
}

// Re-read under the same lock as imports and calibration. A solver change
// needs only the matched rows, never a catalog rescan or a write to plays.
export function upgradeProfile({store, params}) {
  return store.refitIfNeeded(needsSolverUpgrade, (saved, plays, options) => {
    const matched = plays.filter(p =>
      !p.incomplete && !p.excluded && !p.needsReplay &&
      (p.source === 'manual' || p.verifiedTotal) &&
      Number.isFinite(p.at) && Number.isFinite(p.acc) && p.acc >= 0 && p.acc <= 100);
    return solve(matched, params, saved.calibration, options);
  });
}

function addScores(rows, selected) {
  // A JSON export can omit the replay hash. Join it to a replay only for
  // the same chart, millisecond and rate. Distinct hashes remain distinct.
  const byTime = new Map();
  const identity = p => [p.md5, p.at, p.rate].join(':');
  for (const p of rows.values()) if (p.source === 'lazer') byTime.set(identity(p), p.id);
  for (const score of selected) {
    if (score.source === 'lazer') {
      const k = identity(score), alias = byTime.get(k);
      if (alias && (alias.startsWith('lazer:') || score.id.startsWith('lazer:'))) score.id = alias;
      const duplicate = rows.get(score.id);
      if (duplicate && (duplicate.source !== score.source || identity(duplicate) !== k)) score.id = 'lazer:' + k;
      byTime.set(k, score.id);
    }
    const old = rows.get(score.id);
    // A replay and a legacy row can describe the same play. Deduplication
    // must not drop the only real ID binding this local history.
    const userId = onlineId(old?.userId) ?? onlineId(score.userId);
    if (userId) score.userId = userId;
    if (!old || old.needsReplay) rows.set(score.id, score);
    else if (score.replayFile && old.sourceKind === 'lazer-counts' && !old.incomplete) {
      rows.set(score.id, {...old, ...score});
    } else if (old.sourceKind === 'lazer-counts' && !old.incomplete &&
        identity(old) === identity(score) && old.total === score.total && old.mirror === score.mirror &&
        Math.abs(old.acc - score.acc) < 1e-9 && (score.beatmapFileHash || score.replayFileHash)) {
      // A scores.json import can precede the Realm that supplies file links.
      rows.set(score.id, {...old, beatmapFileHash:score.beatmapFileHash ?? old.beatmapFileHash,
        replayFileHash:score.replayFileHash ?? old.replayFileHash});
    }
    if (userId && rows.get(score.id).userId !== userId)
      rows.set(score.id, {...rows.get(score.id), userId});
  }
}

async function screenCharts(rows, charts, client, excluded, warnings) {
  const external = new Set();
  for (const p of rows.values()) if (p.source !== 'manual') external.add(p.md5);
  if (external.size) {
    try {
      const {catalogExclusions} = await import('./v5-chart-flags.js');
      const flags = await catalogExclusions();
      for (const md5 of external) if (flags.has(md5)) excluded.add(md5);
    } catch {
      // Never accept new catalog-only reads if the warning flags are unavailable.
      warnings.push('目录特殊谱标记暂不可用，仅匹配已检查的本地谱面。');
      for (const p of rows.values()) if (!charts.has(p.md5) && !p.verifiedTotal) p.unchecked = true;
    }
  }
  for (const [md5, chart] of charts) {
    if (special(chart)) excluded.add(md5);
    else if (external.has(md5) && !chart.screened && chart.nObjects && client?.rejudgeLazer) {
      const flags = await client.rejudgeLazer(chart.chartId, []);
      if (special(flags)) excluded.add(md5);
    }
    if (excluded.has(md5)) charts.delete(md5);
  }
}

// Older compact plays omitted provenance. Label only exact matches against
// their verified cache entries; never infer the source from playback speed.
async function previousSources(plays, store) {
  const missing = new Map();
  for (const p of plays) {
    if (p.source !== 'manual' && !p.ratingSource && usable(p.rating) && p.verifiedTotal)
      missing.set(key(p), p);
  }
  const previous = [...missing.values()], sources = new Map();
  for (let i = 0; i < previous.length; i += 512) {
    const chunk = previous.slice(i, i + 512);
    const cached = await store.getRatings(chunk);
    chunk.forEach((p,j) => {
      const r = cached[j];
      if (r?.star_pub !== p.rating.star_pub || special(r) || expected(r,p) !== p.total) return;
      if (r.source === 'catalog') sources.set(key(p), 'catalog');
      else if (r.screened) sources.set(key(p), 'unranked');
    });
  }
  return sources;
}

async function merge(parsed, options) {
  const {store, client, choosePlayer, onProgress = noop, params} = options;
  const {scores = [], chartFiles = [], deferred = [], warnings = [], manual = []} = parsed;
  const previous = await store.listPlays();
  const owner = await store.getPlayer();
  if (parsed.realm && !scores.length && !chartFiles.length && !deferred.length) {
    return summary(previous, owner, await store.getProfile(), warnings);
  }
  const {player, selected} = await selectPlayer(scores, owner, previous, choosePlayer, warnings);
  const charts = new Map(), importedCharts = [...deferred];
  const wanted = new Set(selected.map(p => p.md5));
  for (const p of previous) if (needsMap(p)) wanted.add(p.md5);
  for (const chart of options.charts ?? []) {
    if (!chart.historyFile) charts.set(chart.md5, chart);
    else if (wanted.has(chart.md5)) chartFiles.push(chart.historyFile);
  }
  if (chartFiles.length) {
    if (!client) throw Error('导入谱面需要本地计算线程。');
    const result = await client.importFiles(chartFiles, {replace: false, scope: 'history',
      onProgress: ({processed}) => onProgress(`已读取 ${processed} 张谱面…`)});
    for (const chart of result.charts) {
      const entry = {...chart, screened:true};
      importedCharts.push(entry);
      charts.set(chart.md5, entry);
    }
    if (result.skipped) warnings.push(`已跳过 ${result.skipped} 张重复或不适用的谱面。`);
  }
  const savedRows = new Map(previous.map(p => [p.id, p]));
  const rows = new Map(savedRows);
  for (const play of manual) rows.set(play.id, play);
  addScores(rows, selected);
  const {files, excluded} = sessionFor(store);
  for (const md5 of parsed.excluded ?? []) excluded.add(md5);
  for (const play of previous) if (play.excluded) excluded.add(play.md5);
  await screenCharts(rows, charts, client, excluded, warnings);
  const dirty = await rejudge(rows.values(), charts, options, warnings, files);
  for (const [id, {before, acc, total}] of options.rejudged ?? []) {
    const p = rows.get(id);
    if (p?.sourceKind !== 'lazer-counts' || p.incomplete || excluded.has(p.md5) ||
        p.md5 !== before.md5 || p.at !== before.at || p.rate !== before.rate ||
        p.total !== before.total || p.acc !== before.acc || p.replayFileHash !== before.replayFileHash) continue;
    rows.set(id, {...p, acc, total, splitJudgements:false, sourceKind:'lazer-rejudge', verifiedTotal:total});
    dirty.add(id);
  }
  const ratings = await ratingsFor(rows.values(), charts, options, warnings, excluded);
  const sources = options.recoverSources && await previousSources(previous, store);
  const plays = [], updates = [];
  let partial = 0, filtered = 0;
  for (const item of rows.values()) {
    const {player: ignored, replayFile, unchecked, ...play} = item;
    if (play.sourceKind === 'lazer-rejudge') delete play.replayFileHash;
    if (play.source !== 'manual') {
      const chart = charts.get(play.md5), rating = ratings.get(key(play));
      const units = expected(chart, play) ?? expected(rating, play) ?? play.verifiedTotal;
      if (excluded.has(play.md5)) {
        if (!play.excluded) filtered++;
        if (!savedRows.has(item.id)) continue;
        play.excluded = play.incomplete = true;
        play.rating = null;
      } else if (unchecked || play.needsReplay || play.incomplete || !units) {
        play.rating = null;
      } else if (play.total !== units) {
        partial++;
        if (!savedRows.has(item.id)) continue;
        play.incomplete = true;
        play.rating = null;
      } else {
        // Compact ratings omit counts. Retain the verified total so a later
        // offline refit can distinguish these rows from unverified old plays.
        play.verifiedTotal = units;
        if (usable(rating) && (!usable(play.rating) || (!complete(play.rating) && complete(rating)))) {
          play.rating = compact(rating);
          play.ratingSource = rating.source === 'catalog' ? 'catalog' : 'unranked';
          play.title = chart?.title ?? rating.title ?? '';
        } else if (!play.ratingSource && sources && sources.has(key(play))) {
          play.ratingSource = sources.get(key(play));
        }
      }
    }
    plays.push(play);
    if (item.player || dirty.has(play.id) || manual.includes(item) || item.rating !== play.rating ||
        item.userId !== savedRows.get(play.id)?.userId ||
        item.ratingSource !== play.ratingSource ||
        item.beatmapFileHash !== savedRows.get(play.id)?.beatmapFileHash ||
        item.replayFileHash !== savedRows.get(play.id)?.replayFileHash ||
        item.verifiedTotal !== play.verifiedTotal || item.incomplete !== play.incomplete) updates.push(play);
  }
  if (filtered || parsed.excluded?.size) warnings.push(`已排除变速、故事板或非四轨谱面${filtered ? '的 ' + filtered + ' 局成绩' : ''}。`);
  if (partial) warnings.push(`${partial} 局判定数与整谱不符，已跳过。`);
  if (selected.some(p => p.od != null)) warnings.push('DA 回放按原谱 OD 重判。仅换算六档时，仍会保留自定义判定窗的影响。');
  const saved = await store.getProfile();
  const upgrade = needsSolverUpgrade(saved);
  if (!updates.length && ((!upgrade && saved?.history) || !plays.some(p => usable(p.rating)))) {
    return summary(plays, player, saved, warnings, importedCharts);
  }
  // Importing an unrelated pending play or an identical score must not
  // discard calibration. A changed fit needs a new historical baseline.
  // The pre-upgrade check of old preview rows is part of the migration.
  const keepCalibration = saved?.calibration && ((upgrade && options.verifyCounts) || !updates.some(play => {
    const old = savedRows.get(play.id);
    if (!usable(old?.rating)) return usable(play.rating);
    return dirty.has(play.id) || !usable(play.rating) ||
      JSON.stringify(fitRow(old)) !== JSON.stringify(fitRow(play));
  }));
  const profile = keepCalibration && !upgrade ? saved
    : await solve(plays, params, keepCalibration && saved.calibration);
  if (saved?.calibration && !keepCalibration) warnings.push('有效成绩已变化，已退出水平校准并按历史成绩重新拟合。');
  await store.saveSnapshot({player, plays: updates, profile});
  // Keep a bounded working set for subsequent drops. Never retain rejected,
  // rejudged or cross-account replays, even for the current tab.
  let retained = 0;
  for (const play of plays) {
    const file = rows.get(play.id).replayFile ?? files.get(play.id);
    if (!file || play.incomplete || play.sourceKind !== 'lazer-counts' || retained + file.size > 128 * 1024 * 1024) {
      files.delete(play.id);
    } else {
      files.set(play.id, file);
      retained += file.size;
    }
  }
  return summary(plays, player, profile, warnings, importedCharts);
}

/** stable/lazer history, collector ZIPs, original charts and hashed files/. */
export async function importHistory(files, options) {
  const progress = options.onProgress ?? noop;
  progress('正在读取本地成绩…');
  const input = Array.from(files);
  let cleared = false;
  const unsubscribe = options.store.subscribe(({type}) => { if (type === 'clear') cleared = true; });
  try {
    const readOptions = {};
    if (input.some(f => /\.osb$/i.test(f.name))) {
      const {storyboardIndices} = await import('./v5-import-reader.js');
      readOptions.storyboards = storyboardIndices(input);
    }
    if (input.length > 128) {
      readOptions.pending = (await options.store.listPlays()).filter(needsMap).map(p => p.md5);
    }
    const parsed = typeof Worker === 'undefined'
      ? await (await import('./v5-import-reader.js')).readHistory(input, progress, readOptions)
      : await offload({job: 'read', files: input, options:readOptions}, progress);
    return await withProfileLock(options.store, () => {
      if (cleared) throw new DOMException('档案已清除，导入已取消。', 'AbortError');
      return merge(parsed, options);
    });
  } finally { unsubscribe(); }
}

/** Revisit pending plays whenever the user adds charts or a catalog appears. */
export function refreshHistory(options) {
  return withProfileLock(options.store, () => merge({excluded:options.excluded}, options));
}

/** rows = [{rating, acc: 96.5, rate?, md5?, title?, at?}], one to five. */
export async function addManualPlays(rows, {store, params}) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 5) throw Error('请填写 1–5 张谱面。');
  const now = Date.now();
  const added = rows.map(({rating, acc, rate = 1, md5, title, at = now}, i) => {
    if (!usable(rating) || !Number.isFinite(acc) || acc < 0 || acc > 100 ||
        !Number.isFinite(rate) || rate < .25 || rate > 4 || Math.abs(rate * 100 - Math.round(rate * 100)) > 1e-7 ||
        !Number.isFinite(at) || at < Date.UTC(2007, 0, 1) || at > now) {
      throw Error(`请检查第 ${i + 1} 张谱面的星数、倍速、时间和准度。`);
    }
    const id = `manual:${at}:${md5 ?? rating.star_pub}:${rate}:${i}`;
    return {id, md5: md5 || id, title: title || '手填谱面', at, rate, acc, source: 'manual', rating: compact(rating)};
  });
  return withProfileLock(store, () => merge({manual: added}, {store, params}));
}

/** Explicit sample action only. Does not accept a store or touch resident maps. */
export async function previewDemo({params} = {}) {
  const {demoPlays} = await import('./v5-import-reader.js');
  const plays = await demoPlays();
  return summary(plays, plays[0].player, await solve(plays, params),
    ['模拟谱面与成绩，仅供体验，不会写入个人档案。'], [], true);
}
