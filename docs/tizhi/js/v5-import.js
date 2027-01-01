// Shared by all three V5 pages. Journal ACC is a percentage (96.5) and times
// are UTC milliseconds. Native ratioV1/ratioApp are separate fractions.
import {accountCandidates, bindAccount, displayName, localAccounts, onlineId} from './v5-accounts.js';
import {offsetProfile} from './v5-calibration.js?v=20270101b';
import {fitProfile, needsSolverUpgrade, SOLVER_VERSION} from '../../js/v5/personal-predictor.js';
import {isSparkRating} from '../../js/v5/rating-kind.js?v=20270101b';

const noop = () => {};
const key = ({md5, rate}) => md5 + '@' + Math.round(rate * 100);
const complete = r => r?.v?.length === 4 && r.v.every(Number.isFinite) && Number.isFinite(r.s) && r.s > 0;
const usable = r => !isSparkRating(r) && Number.isFinite(r?.star_pub) && r.star_pub >= 0;
const matchedPlay = p => !p.incomplete && !p.excluded && !p.needsReplay && usable(p.rating);

function requireWritable({store, preview, fallback}) {
  if (preview || fallback || store.readOnly) throw Error('备用预览只读，刷新页面恢复正式参数后再试。');
}

function replacementCounts({oldCount, completeCount, fitCount, pendingCount}) {
  return `原档共 ${oldCount} 局，本次完整 ${completeCount} 局，可拟合 ${fitCount} 局，待匹配 ${pendingCount} 局。`;
}

const needsMap = (p, needsScan) => p.source !== 'manual' && !p.incomplete &&
  (!complete(p.rating) || p.sourceKind === 'lazer-counts' ||
    (needsScan ? needsScan(p) : p.ratingSource !== 'catalog' &&
      (!p.version || !p.rating.dan5 || !Number.isFinite(p.rating.z_dan_pub))));

function offload(data, progress = noop) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./v5-import-worker.js?v=20270101b', import.meta.url), {type: 'module'});
    function finish(error, result, details) {
      worker.terminate();
      if (error) reject(Object.assign(Error(error), details));
      else resolve(result);
    }
    worker.onerror = event => finish(event.message || '本地读取没启动起来，刷新页面再试试。');
    worker.onmessageerror = () => finish('无法读取导入结果。');
    worker.onmessage = ({data}) => {
      if (data.progress) progress(data.progress);
      else finish(data.error, data.result, data);
    };
    try { worker.postMessage(data); }
    catch (error) { finish(error.message); }
  });
}

function fitRow(p) {
  return {rating: p.rating, acc: p.acc / 100, timestamp: p.at, md5: p.md5, rate: p.rate};
}

function solve(plays, params, calibration, {sync = false} = {}) {
  const rows = plays.filter(matchedPlay).map(fitRow);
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

function summary(plays, player, profile, warnings, importedCharts = [],
    {demo = false, catalogFailed = false, workerFailed = false} = {}) {
  const matched = plays.filter(matchedPlay).length;
  const incomplete = plays.filter(p => p.incomplete).length;
  const pending = plays.length - matched - incomplete;
  if (workerFailed) {
    warnings.unshift('谱面匹配功能没能正常运行。成绩已读入，请刷新页面后重新匹配。');
  } else if (catalogFailed) {
    warnings.unshift('谱面目录没下载成功。' + (pending ? '成绩已读入，联网后点「重新匹配」就行，不用再导入。' : ''));
  } else if (pending) {
    const missing = plays.filter(p => !p.incomplete && !p.rating && (p.rate < .5 || p.rate > 2 || p.rate * 4 % 1));
    warnings.push(missing.length
      ? `有 ${missing.length} 局改速成绩待补原谱，拖入对应的 .osu / .osz 或在上方展开补算，会按实际倍速算星。`
      : `有 ${pending} 局还没找到对应 4K 原谱，可点「重新匹配」或在上方补算未收录谱。`);
  }
  const partial = plays.filter(p => usable(p.rating) && !complete(p.rating)).length;
  if (partial) warnings.push(`有 ${partial} 局只填了星数（缺少谱面特征），只用来估总水平，不参与四轴偏科估算。`);
  return {profile, player, total: plays.length, matched, pending, incomplete, warnings, plays,
    importedCharts, demo, catalogFailed:catalogFailed && !workerFailed, workerFailed};
}

async function selectPlayer(scores, owner, saved, previous, options, warnings) {
  let accounts = localAccounts(owner, saved, previous);
  const unchanged = {player:owner, accounts, selected:[]};
  if (!scores.length) return unchanged;

  const groups = accountCandidates(scores, accounts, warnings);
  const players = Array.from(groups.values(), g => {
    if (g.sources.has('stable') && g.rows.some(migrated)) {
      const unique = new Map();
      addScores(unique, g.rows.map(p => ({...p})));
      return {name:g.label, count:unique.size};
    }
    return {name:g.label, count:g.ids.size};
  })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const candidates = players.map(p => groups.get(p.name.toLowerCase()));
  const matches = candidates.filter(g => g.match);
  const split = candidates.some(g => g.suffix);
  const {choosePlayer} = options;
  let chosen = owner ? matches : [candidates[0]], replace = false, oldCount = previous.length;
  // A known multi-account profile still needs the dialog to replace it
  // with a subset of the same database.
  const needsChoice = owner ? matches.length !== players.length || (options.reviewIdConflicts && accounts.length > 1)
    : players.length > 1;
  // Legacy callers rely on repeat drops of a split name following only
  // the bound ID. The shared dialog can explicitly review those groups.
  const repeatSplit = accounts.length === 1 && (split || accounts[0].split || accounts[0].suffix) &&
    candidates.every(g => g.account.name.toLowerCase() === accounts[0].name.toLowerCase());
  if (choosePlayer && needsChoice && (!repeatSplit || options.reviewIdConflicts)) {
    // Keep the original two arguments (including the exact {name,count}
    // shape) for existing pickers. The shared dialog also consumes context.
    const details = new Map(candidates.map(g => [g.label, {
      source:g.source, userId:g.suffix ? null : g.userId,
    }]));
    const preselected = new Set(matches.length ? matches.map(g => g.label) : [players[0].name]);
    const conflict = accounts.find(a => a.userId && candidates.some(g => !g.match && g.userId &&
      g.account.name.toLowerCase() === a.name.toLowerCase()));
    const warning = split ? warnings[0] : conflict
      ? `本机存档里「${conflict.name}」的账号编号是 #${conflict.userId}。文件里有同名但不是同一个号的成绩，请核对编号再勾。` : undefined;
    // Replacement retires every model build sharing this account.
    if (owner && options.store.countPlays) oldCount = await options.store.countPlays();
    const choice = await choosePlayer(players, warning, {owner, count:oldCount, details, preselected});
    const names = typeof choice === 'string' ? [choice] : Array.isArray(choice) ? choice : choice?.players;
    if (!names?.length) throw new DOMException('已取消账号选择。', 'AbortError');
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string') ||
        (choice.mode != null && !['merge','replace'].includes(choice.mode))) throw Error('无效的账号选择。');
    chosen = [...new Set(names.map(name => groups.get(name.toLowerCase())))];
    if (chosen.includes(undefined)) throw Error('文件里没有选中的账号。');
    replace = !!owner && choice.mode === 'replace';
    if (replace) accounts = [];
  } else if (!chosen.length) {
    if (candidates.some(g => g.suffix && accounts.some(a => a.name.toLowerCase() === g.account.name.toLowerCase()))) {
      warnings.push('这批同名成绩没有能确认属于当前档案的记录，已保留原档案。');
      return unchanged;
    }
    throw Error('文件里没找到当前账号的成绩，或同名但账号编号对不上，请核对一下。');
  }

  const selected = chosen.flatMap(group => bindAccount(accounts, group, replace));
  if (chosen.length < players.length) warnings.push(`已跳过其余 ${players.length - chosen.length} 个账号。`);
  return {player:displayName(accounts), accounts, selected, replace, oldCount};
}

// File handles live only in this page, so adding a chart in a later drop can
// upgrade counts without storing raw replay data or names in IndexedDB.
const sessions = new WeakMap();
function sessionFor(store) {
  if (!sessions.has(store)) {
    const session = {files:new Map(), excluded:new Set(), epoch:0};
    store.subscribe(({type, replaced}) => {
      session.accounts = null;
      if (type === 'clear' || replaced) {
        session.epoch++;
        session.files.clear();
        session.excluded.clear();
      }
    });
    sessions.set(store, session);
  }
  return sessions.get(store);
}

// The PP ratios describe the original judgements. Only the replay worker
// can supply a V2 reading corresponding to the new V1 and object count.
function applyRejudge(row, {acc, total, accV2}) {
  Object.assign(row, {acc, total, splitJudgements:false, sourceKind:'lazer-rejudge', verifiedTotal:total});
  if (Number.isFinite(accV2) && accV2 >= 0 && accV2 <= 1) row.accV2 = accV2;
  else delete row.accV2;
  return row;
}

async function rejudge(rows, charts, {client, onProgress = noop, player, accounts, checkpoint}, warnings, files, retries) {
  const groups = new Map();
  const changed = new Set();
  let done = 0, failed = 0;
  for (const row of rows) {
    if (row.sourceKind !== 'lazer-counts' || row.incomplete) continue;
    const chart = charts.get(row.md5);
    const linked = chart?.replays?.get(row.replayFileHash);
    if (!chart || !client?.rejudgeLazer || !(linked || row.replayFile || files.has(row.id))) continue;
    // The engine synthesises timeouts through the last object. Never let it
    // turn a partial play into what looks like a full run.
    if (expected(chart, row) !== row.total) continue;
    row.replayFile ??= linked ?? files.get(row.id);
    // A commit conflict can retry this merge. Reuse only a judgement for the
    // same file and play, never keep the replay bytes from the worker batch.
    if (retries) {
      const identity = JSON.stringify([row.md5, row.at, row.rate, row.acc, row.total,
        row.replayFileHash, row.mirror, row.od, row.account, row.userId]);
      const prior = retries.get(row.id);
      if (prior?.file === row.replayFile && prior.identity === identity) {
        if (prior.result) {
          applyRejudge(row, prior.result);
          changed.add(row.id);
        } else failed++;
        continue;
      }
      retries.set(row.id, {file:row.replayFile, identity});
    }
    if (!groups.has(row.md5)) groups.set(row.md5, []);
    groups.get(row.md5).push(row);
  }
  // The directory pool can already have four charts in flight.
  const width = checkpoint ? 1 : 4;
  for (const [md5, group] of groups) {
    onProgress(`正在按回放重算准度 · 谱面 ${++done} / ${groups.size}…`);
    for (let i = 0; i < group.length; i += width) {
      await checkpoint?.();
      const batch = group.slice(i, i + width);
      try {
        const chart = charts.get(md5);
        const bytes = await Promise.all(batch.map(({replayFile, ...play}) => {
          if (!chart.replays?.has(play.replayFileHash)) return replayFile.arrayBuffer();
          // readLinkedReplay checks the original name (plus any split
          // suffix), never a combined display name.
          const account = accounts?.[play.account ?? 0];
          const name = account ? account.name + (play.accountSuffix || '') : play.player ?? player;
          return {linked:true, file:replayFile, play, player:name};
        }));
        const results = await client.rejudgeLazer(chart.chartId, bytes);
        for (const [j, row] of batch.entries()) {
          const result = results[j];
          if (!Number.isFinite(result?.acc) || result.acc < 0 || result.acc > 100 ||
              result.total !== chart.n_obj) { failed++; continue; }
          if (retries) retries.get(row.id).result = result;
          applyRejudge(row, result);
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
  const session = sessionFor(options.store);
  if (chart.replays?.size) session.accounts ??= options.store.getAccounts?.();
  const accounts = await session.accounts;
  const changed = await rejudge(rows, new Map([[chart.md5, chart]]), {...options, accounts},
    warnings, session.files);
  rows.forEach(({id, acc, accV2, total}, i) => {
    if (changed.has(id)) changes.set(id, {before:plays[i], acc, accV2, total});
  });
  return warnings.length > 0;
}

// Drop segment curves, timings and other per-request data before persistence.
function compact(rating) {
  const {star_pub, star_hm, s, v, g, z_dan_pub, dan5} = rating;
  const stars = Number.isFinite(star_hm) ? {star_pub, star_hm} : {star_pub};
  if (Number.isFinite(z_dan_pub)) stars.z_dan_pub = z_dan_pub;
  if (dan5 && rating.source !== 'catalog') {
    const {w, od, dur, lnFrac, vibro, songKey} = dan5;
    stars.dan5 = {w, od, dur, lnFrac, vibro, songKey};
  }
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

// The old manual picker persisted "title · version" as a single field.
function withName(play, chart) {
  if (!chart?.version || play.version) return play;
  const {version} = chart;
  let title = play.title || chart.title || '';
  const suffix = ' · ' + version;
  if (play.source === 'manual' && title.endsWith(suffix)) title = title.slice(0, -suffix.length);
  return {...play, title, version};
}

// A read-only view for both journal lists. Names belong to the MD5, but
// ratings must match the exact speed. Never wake the solver here.
export async function withDan5Ratings(plays, context, catalog, stale = () => false, incompleteCatalog = noop) {
  const needed = new Map(), needsAxes = new Set(), needsRating = new Set();
  const names = new Map(), needsName = new Set();
  function request(md5, rate) {
    const row = {md5, rate};
    needed.set(key(row), row);
  }
  for (const p of plays) {
    if (!p.version && /^[a-f\d]{32}$/i.test(p.md5)) {
      needsName.add(p.md5);
      request(p.md5, p.rate);
      // Prewarming a folder saves only 1×, even for custom-speed plays.
      if (p.rate !== 1 && !catalog?.md5Index.has(p.md5)) request(p.md5, 1);
    }
    if (!usable(p.rating) || p.incomplete || p.excluded || p.needsReplay ||
        !p.md5 || !catalog || catalog.excluded.has(p.md5) || !(p.rate >= .5 && p.rate <= 2) ||
        (p.source === 'manual' && !complete(p.rating))) continue;
    const local = !catalog.md5Index.has(p.md5);
    if (!complete(p.rating)) needsAxes.add(key(p));
    if (!Number.isFinite(p.rating.z_dan_pub) || !complete(p.rating) || (local && !p.rating.dan5)) {
      needsRating.add(key(p));
      request(p.md5, p.rate);
    }
  }
  if (!needed.size) return plays;
  const requests = [...needed.values()], missing = [], hits = new Map();
  function take(request, rating) {
    if (!rating || (rating.md5 != null && rating.md5 !== request.md5)) return;
    if (rating.version) names.set(request.md5, rating);
    const id = key(request);
    if (!needsRating.has(id) || special(rating) || rating.mode === 'dual' ||
        (rating.rate != null && rating.rate !== request.rate)) return;
    if (rating.dan5 || Number.isFinite(rating.z_dan_pub) || complete(rating)) hits.set(id, rating);
    if (Number.isFinite(rating.z_dan_pub) && (!needsAxes.has(id) || complete(rating))) needsRating.delete(id);
  }
  for (let i = 0; i < requests.length; i += 512) {
    const batch = requests.slice(i, i + 512);
    const cached = await context.store?.getRatings(batch).catch(() => []) ?? [];
    // An outdated read must not cancel the new player's lookup in the worker.
    if (stale()) return plays;
    batch.forEach((request, j) => {
      take(request, cached[j]);
      if (needsRating.has(key(request)) && catalog.md5Index.has(request.md5) &&
          catalog.grid.has(request.rate)) missing.push(request);
    });
  }
  // Prefer an already requested reading. The light 1× table also covers
  // metadata for custom speeds without downloading any detail shards.
  for (const {md5} of missing) needsName.delete(md5);
  for (const md5 of needsName) {
    if (!names.has(md5) && catalog?.md5Index.has(md5)) missing.push({md5, rate:1});
  }
  if (missing.length) {
    let ratings;
    let failed = false;
    try { ratings = await context.client?.lookupMany(missing, {scope:'dan5-lookup', throwOnFailure:true}); }
    catch (error) {
      failed = error.name !== 'AbortError';
      if (error.code === 'V5_CATALOG') ratings = error.rows;
    }
    if (stale()) return plays;
    if (ratings) missing.forEach((request, i) => take(request, ratings[i]));
    if (failed && missing.some(row => needsRating.has(key(row)))) incompleteCatalog();
  }
  if (!hits.size && !names.size) return plays;
  return plays.map(play => {
    const p = withName(play, names.get(play.md5));
    const hit = hits.get(key(p));
    if (!hit || !usable(p.rating) || (p.source === 'manual' && !complete(p.rating))) return p;
    const rating = {...p.rating};
    if (!Number.isFinite(rating.z_dan_pub)) rating.z_dan_pub = hit.z_dan_pub;
    if (!rating.dan5 && hit.dan5) rating.dan5 = hit.dan5;
    if (!complete(rating) && complete(hit)) Object.assign(rating, {s:hit.s, v:hit.v});
    return {...p, rating};
  });
}

async function ratingsFor(rows, charts, {store, client, onProgress = noop, dan5ByMd5, recoverSources},
    warnings, excluded, issues) {
  const result = new Map();
  const outstanding = new Map(), namesOnly = new Map();
  const split = new Set(), needsZ = new Set();
  for (const row of rows) {
    if (row.unchecked || row.needsReplay || row.incomplete || row.source === 'manual' || excluded.has(row.md5)) continue;
    const units = expected(charts.get(row.md5), row);
    if (units && units !== row.total) continue;
    const enrich = !row.rating?.dan5 && (charts.get(row.md5)?.dan5 || dan5ByMd5?.has(row.md5));
    const recoverZ = (recoverSources || charts.has(row.md5)) && usable(row.rating) &&
      !Number.isFinite(row.rating.z_dan_pub);
    if (recoverZ) needsZ.add(key(row));
    if (!enrich && !recoverZ && usable(row.rating) && row.verifiedTotal && row.verifiedTotal === row.total &&
        (complete(row.rating) || (!recoverSources && !charts.has(row.md5)))) {
      if (!row.version && (recoverSources || charts.get(row.md5)?.version))
        namesOnly.set(key(row), {md5:row.md5, rate:row.rate});
      continue;
    }
    outstanding.set(key(row), {md5: row.md5, rate: row.rate});
    if (row.splitJudgements) split.add(key(row));
  }
  // An already verified score needs only the name. A missing cache entry
  // here must never enqueue inference or change a judgement count.
  const save = [];
  for (const id of namesOnly.keys()) if (outstanding.has(id)) namesOnly.delete(id);
  if (namesOnly.size) {
    const requests = [...namesOnly.values()];
    const cached = await store.getRatings(requests);
    requests.forEach((request, i) => {
      const hit = cached[i], chart = charts.get(request.md5);
      if (!hit || (hit.md5 != null && hit.md5 !== request.md5)) return;
      if (hit.version) result.set(key(request), {title:hit.title, version:hit.version});
      else if (chart?.version) save.push({...request, rating:withName(hit, chart)});
    });
  }
  // A cached out11 from an earlier preview can lack object counts. Keep it
  // available for local charts, but let the catalog retry the metadata join.
  const required = Array.from(outstanding.values());
  const cached = required.length ? await store.getRatings(required) : [];
  const missing = [];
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
    if (fromCache && rating.screened && chart && !Number.isFinite(rating.z_dan_pub)) needsZ.add(id);
    const dan5 = chart?.dan5 ?? dan5ByMd5?.get(request.md5);
    if (dan5 && !rating.dan5 && rating.source !== 'catalog' && Number.isFinite(rating.z_dan_pub)) {
      rating = {...rating, dan5};
      fromCache = false;
    }
    const units = judgementCount(rating, split.has(id));
    const localUnits = judgementCount(chart, split.has(id));
    if (localUnits && (units !== localUnits || rating.n_obj !== chart.n_obj ||
        (Number.isSafeInteger(chart.n_ln) && rating.n_ln !== chart.n_ln))) {
      const {n_obj, n_ln} = chart;
      rating = {...rating, n_obj, n_ln};
      fromCache = false; // Persist recovered counts for subsequent offline imports.
    }
    if ((chart?.version && !rating.version) || (chart?.title && !rating.title)) {
      rating = {...rating, title:rating.title || chart.title, version:rating.version || chart.version};
      fromCache = false;
    }
    result.set(id, rating);
    if (!units && !localUnits) return false;
    if (complete(rating) && (!fromCache || (chart && (!rating.screened || !rating.source)))) {
      // Use the verified local key even if the original cache hit came from
      // the chart page. Subsequent detail reads must not erase the enrichment.
      const source = rating.source === 'catalog' ? 'catalog' : 'unranked';
      save.push({...request, rating:{...rating, source, screened:true}});
    }
    return true;
  }
  for (const [i, r] of cached.entries()) {
    if (!remember(required[i], r, true)) missing.push(required[i]);
  }
  if (missing.length && client?.lookupMany) {
    onProgress('正在本地目录中匹配谱面与倍速…');
    let ratings;
    try {
      ratings = await client.lookupMany(missing, {scope: 'history-lookup', throwOnFailure:true});
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      if (error.code === 'V5_CATALOG') {
        issues.catalogFailed = true;
        ratings = error.rows;
      } else {
        // Save the parsed plays even if the worker itself needs a reload.
        issues.workerFailed = true;
      }
    }
    // A missing speed table doesn't invalidate other speeds or local charts.
    for (const [i, rating] of (ratings ?? []).entries()) remember(missing[i], rating);
  }
  const local = required.filter(row => {
    if (!charts.has(row.md5) || excluded.has(row.md5)) return false;
    const id = key(row), rating = result.get(id);
    return !complete(rating) || (needsZ.has(id) && !Number.isFinite(rating.z_dan_pub));
  });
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
  // Stage cache entries with the snapshot. A cancelled replacement or a
  // failed commit must not leave even a partially populated rating cache.
  return {ratings:result, cache:save};
}

// Protect the read/fit/write cycle across tabs. saveSnapshot also checks the
// owner in its IndexedDB transaction on browsers without Web Locks.
export function withProfileLock(store, update) {
  return store.withProfileLock ? store.withProfileLock(update) : update();
}

// A stale slot can still report fewer than three plays after concurrent
// appends. Its history needs repair regardless of the solver threshold.
const needsRefit = profile => profile?.solverVersion === 'stale-plays' ||
  needsSolverUpgrade(profile, {isolated:true});

// Re-read under the same lock as imports and calibration. A solver change
// needs only the matched rows, never a catalog rescan or a write to plays.
export function upgradeProfile({store, params}) {
  if (store.solverIsolation !== SOLVER_VERSION) return false;
  return store.refitIfNeeded(needsRefit, (saved, plays, options) => {
    const matched = plays.filter(p =>
      !p.incomplete && !p.excluded && !p.needsReplay &&
      (p.source === 'manual' || p.verifiedTotal) &&
      Number.isFinite(p.at) && Number.isFinite(p.acc) && p.acc >= 0 && p.acc <= 100);
    return solve(matched, params, saved.solverVersion === 'stale-plays' ? null : saved.calibration, options);
  });
}

const migrated = p => p.sourceKind === 'lazer-counts' && p.splitJudgements === false;

function addScores(rows, selected) {
  if (!selected.length) return;
  // A JSON export can omit the replay hash. Join it to a replay only for
  // the same chart, millisecond and rate. Distinct hashes remain distinct.
  const byTime = new Map();
  const scope = p => p.account ? ':account:' + p.account : '';
  const identity = p => [p.md5, p.at, p.rate].join(':') + scope(p);
  // Realm migrations lack the stable replay hash. Only join accounts with
  // the same millisecond, chart, clock and both original judgement readings.
  const origins = new Map();
  const origin = p => [identity(p), p.total, p.acc, p.accV2].join(':');
  function remember(p) {
    if (p.source === 'lazer') byTime.set(identity(p), p.id);
    if (migrated(p) || p.source === 'stable' && !p.splitJudgements) origins.set(origin(p), p);
  }
  for (const p of rows.values()) remember(p);
  for (const score of selected) {
    // Keep legacy keys for the first account. Scope both replay hashes
    // and the hash-less time join for every additional account.
    score.id += scope(score);
    const prior = !score.splitJudgements && origins.get(origin(score));
    if (prior && (prior.source !== score.source || prior.id.startsWith('lazer:') && score.source === 'stable') &&
        !(prior.id.startsWith('replay:') && score.id.startsWith('replay:') && prior.id !== score.id)) {
      // Keep the persisted key even when the original arrives second.
      score.id = prior.id;
      if (migrated(prior)) rows.set(score.id, {...prior, ...score});
    } else if (score.source === 'lazer') {
      const k = identity(score), alias = byTime.get(k);
      if (alias && (alias.startsWith('lazer:') || score.id.startsWith('lazer:'))) score.id = alias;
      const duplicate = rows.get(score.id);
      if (duplicate && (duplicate.source !== score.source || identity(duplicate) !== k)) score.id = 'lazer:' + k;
    }
    let old = rows.get(score.id);
    // Re-import can supply the original pair even after replay judgement has
    // changed the journal's ACC and note count. Never mix the two readings.
    const rejudged = old?.source === 'lazer' && (old.sourceKind === 'lazer-rejudge' ||
      (!old.sourceKind && !old.needsReplay));
    if (old && old.source === score.source &&
        identity(old) === identity(score) && (rejudged ||
          (old.total === score.total && Math.abs(old.acc - score.acc) < 1e-9))) {
      const {ratioV1, ratioApp, ratioClient, accV2} = score;
      if (old.ratioApp == null && ratioClient) old = {...old, ratioV1, ratioApp, ratioClient};
      if (!rejudged && old.accV2 == null && Number.isFinite(accV2)) old = {...old, accV2};
      if (!old.speed_mod && score.speed_mod) old = {...old, speed_mod:true};
      rows.set(score.id, old);
    }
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
    remember(rows.get(score.id));
  }
}

async function screenCharts(rows, charts, client, excluded, issues) {
  const external = new Set();
  for (const p of rows.values()) if (p.source !== 'manual') external.add(p.md5);
  if (external.size) {
    try {
      const {catalogExclusions} = await import('./v5-chart-flags.js?v=20270101b');
      const flags = await catalogExclusions();
      for (const md5 of external) if (flags.has(md5)) excluded.add(md5);
    } catch {
      // Never accept new catalog-only reads if the warning flags are unavailable.
      issues.catalogFailed = true;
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

async function mergeHistory(parsed, options, startEpoch = sessionFor(options.store).epoch) {
  requireWritable(options);
  const session = sessionFor(options.store);
  const clearedError = new DOMException('档案已清除，导入已取消。', 'AbortError');
  const checkClear = () => { if (session.epoch !== startEpoch) throw clearedError; };
  // Keep parsed scores and registered charts across retries. Only the merge
  // against the current shared history and the fit need to run again.
  const batch = {checkClear, clearedError, files:new Set(), charts:[], skipped:0, replays:new Map()};
  return withProfileLock(options.store, async () => {
    for (let attempt = 0; ; attempt++) {
      checkClear();
      try { return await merge(parsed, options, batch); }
      catch (error) {
        checkClear();
        if (error.code !== 'V5_PLAYS_CONFLICT' || attempt >= 3) throw error;
      }
    }
  });
}

async function merge(parsed, options, batch) {
  const {store, client, onProgress = noop, params} = options;
  const {deferred = [], manual = []} = parsed;
  // Account selection, duplicate resolution and rejudging can mutate rows.
  const scores = (parsed.scores ?? []).map(p => ({...p}));
  const chartFiles = [...(parsed.chartFiles ?? [])], warnings = [...(parsed.warnings ?? [])];
  // Capture before the first archive read and both dialogs. A calibration
  // in another model can change without changing any visible row or count.
  const revision = await store.getRevision?.();
  const [current, owner, savedAccounts] = await Promise.all([store.listPlays(), store.getPlayer(), store.getAccounts?.()]);
  batch.checkClear();
  const expect = store.playsSummary && {revision, owner, accounts:savedAccounts, hadPlays:current.length > 0,
    rawCount:current.length, playsDigest:store.playsSummary(current).playsDigest, clearedError:batch.clearedError};
  const {player, selected, accounts, replace, oldCount = current.length} =
    await selectPlayer(scores, owner, savedAccounts, current, options, warnings);
  batch.checkClear();
  if ((replace || accounts.length > 1) && !store.getAccounts) throw Error('请刷新页面后再合并或替换账号。');
  const previous = replace ? [] : current;
  const charts = new Map(), importedCharts = [...deferred];
  const wanted = new Set(selected.map(p => p.md5));
  for (const p of previous) if (needsMap(p)) wanted.add(p.md5);
  for (const chart of options.charts ?? []) {
    if (!chart.historyFile) charts.set(chart.md5, chart);
    else if (wanted.has(chart.md5)) chartFiles.push(chart.historyFile);
  }
  const pendingFiles = chartFiles.filter(file => !batch.files.has(file));
  if (pendingFiles.length) {
    if (!client) throw Error('本地算星模块没启动，刷新页面再试试。');
    const result = await client.importFiles(pendingFiles, {replace: false, scope: 'history',
      onProgress: ({processed}) => onProgress(`已读取 ${processed} 张谱面…`)});
    for (const file of pendingFiles) batch.files.add(file);
    for (const chart of result.charts) batch.charts.push({...chart, screened:true});
    batch.skipped += result.skipped || 0;
  }
  for (const chart of batch.charts) {
    importedCharts.push(chart);
    charts.set(chart.md5, chart);
  }
  if (batch.skipped) warnings.push(`已跳过 ${batch.skipped} 张重复或不适用的谱面。`);
  const savedRows = new Map(previous.map(p => [p.id, p]));
  // Rejudging mutates ACC in place. Keep the original for fit comparisons.
  const rows = new Map();
  for (const [id, play] of savedRows)
    rows.set(id, play.sourceKind === 'lazer-counts' && charts.has(play.md5) ? {...play} : play);
  for (const play of manual) rows.set(play.id, play);
  addScores(rows, selected);
  const session = sessionFor(store);
  const files = replace ? new Map() : session.files;
  const excluded = new Set(replace ? [] : session.excluded);
  for (const md5 of parsed.excluded ?? []) excluded.add(md5);
  for (const play of previous) if (play.excluded) excluded.add(play.md5);
  const issues = {};
  await screenCharts(rows, charts, client, excluded, issues);
  const dirty = await rejudge(rows.values(), charts, {...options, player, accounts}, warnings, files, batch.replays);
  for (const [id, {before, acc, accV2, total}] of options.rejudged ?? []) {
    const p = rows.get(id);
    if (p?.sourceKind !== 'lazer-counts' || p.incomplete || excluded.has(p.md5) ||
        p.md5 !== before.md5 || p.at !== before.at || p.rate !== before.rate ||
        p.account !== before.account || p.userId !== before.userId ||
        p.total !== before.total || p.acc !== before.acc || p.replayFileHash !== before.replayFileHash) continue;
    rows.set(id, applyRejudge({...p}, {acc, total, accV2}));
    dirty.add(id);
  }
  const {ratings, cache} = await ratingsFor(rows.values(), charts, options, warnings, excluded, issues);
  const sources = options.recoverSources && await previousSources(previous, store);
  const plays = [], updates = [], enriched = new Set();
  let partial = 0, filtered = 0;
  for (const item of rows.values()) {
    const {player: ignored, replayFile, unchecked, ...row} = item;
    const chart = charts.get(row.md5), rating = ratings.get(key(row));
    const play = withName(row, chart?.version ? chart : rating);
    if (play.sourceKind === 'lazer-rejudge') delete play.replayFileHash;
    if (play.source !== 'manual') {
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
          play.title ||= chart?.title || rating.title || '';
        } else if (!play.ratingSource && sources && sources.has(key(play))) {
          play.ratingSource = sources.get(key(play));
        }
        // Screened geometry belongs to the MD5 even when an old custom-speed
        // cache is gone. Difficulty must come from this exact speed only.
        if (play.rating === item.rating && complete(play.rating)) {
          const dan5 = rating?.dan5 ?? options.dan5ByMd5?.get(play.md5) ?? chart?.dan5;
          const addDan = !play.rating.dan5 && dan5;
          const addZ = !Number.isFinite(play.rating.z_dan_pub) && Number.isFinite(rating?.z_dan_pub);
          if (addDan || addZ) {
            play.rating = {...play.rating};
            if (addDan) play.rating.dan5 = dan5;
            if (addZ) play.rating.z_dan_pub = rating.z_dan_pub;
            enriched.add(play.id);
          }
        }
      }
    }
    plays.push(play);
    const old = savedRows.get(play.id);
    if (item.player || dirty.has(play.id) || manual.includes(item) || item.rating !== play.rating ||
        item.userId !== old?.userId || play.ratioApp !== old?.ratioApp || play.accV2 !== old?.accV2 ||
        item.title !== play.title || item.version !== play.version ||
        item.ratingSource !== play.ratingSource || play.speed_mod !== old?.speed_mod ||
        item.beatmapFileHash !== old?.beatmapFileHash ||
        item.replayFileHash !== old?.replayFileHash ||
        item.verifiedTotal !== play.verifiedTotal || item.incomplete !== play.incomplete) updates.push(play);
  }
  if (filtered || parsed.excluded?.size) warnings.push(`已排除变速、故事板或非四轨谱面${filtered ? '的 ' + filtered + ' 局成绩' : ''}。`);
  if (partial) warnings.push(`${partial} 局判定数与整谱不符，已跳过。`);
  if (selected.some(p => p.od != null)) warnings.push('带 DA 的回放会按原谱 OD 重算；没带回放、只按六档判定数换算时，会保留自定义判定窗的影响。');
  // Count only the selected, deduplicated input. Old matches must never
  // make an all-pending file look like a successful replacement.
  let report;
  if (parsed.integrity && scores.length) {
    const ids = new Set(selected.map(p => p.id));
    let completeCount = 0, fitCount = 0;
    for (const play of plays) {
      if (play.incomplete || !ids.has(play.id)) continue;
      completeCount++;
      if (matchedPlay(play)) fitCount++;
    }
    report = {hasScoreDb:parsed.hasScoreDb, damagedCount:parsed.damagedCount,
      integrity:parsed.integrity, stopOffset:parsed.stopOffset, warnings, oldCount,
      parsedCount:parsed.completeCount, completeCount, fitCount, pendingCount:completeCount - fitCount};
    if (replace && !fitCount)
      throw Object.assign(Error(replacementCounts(report) + '没有可拟合的成绩，已保留原档案。'), report);
  }
  const saved = replace ? null : await store.getProfile();
  batch.checkClear();
  if (parsed.hasScoreDb && !report?.completeCount) {
    warnings.push('本次没有可用的完整成绩，已保留原档案。');
    return {...summary(current, owner, saved, warnings), ...report};
  }
  const upgrade = store.solverIsolation === SOLVER_VERSION && needsRefit(saved);
  const bindings = selected.length && store.getAccounts ? accounts : undefined;
  if (!updates.length && ((!upgrade && saved?.history) || !plays.some(matchedPlay))) {
    // An ID-only snapshot can acquire its name on an otherwise identical
    // import. Do not bind accounts whose entire batch was screened out.
    const matched = bindings && selected.some(row => savedRows.has(row.id));
    if (matched && JSON.stringify(accounts) !== JSON.stringify(savedAccounts))
      await store.saveSnapshot({player, accounts, expect, ratings:cache, ...report});
    else if (cache.length) await store.putRatings(cache);
    session.excluded = excluded;
    return {...summary(plays, matched ? player : owner, saved, warnings, importedCharts, issues), ...report};
  }
  // Importing an unrelated pending play or an identical score must not
  // discard calibration. A changed fit needs a new historical baseline.
  // The pre-upgrade check of old preview rows is part of the migration.
  const fitPlaysDigest = store.playsSummary?.(plays).playsDigest;
  const fitChanged = expect ? expect.playsDigest !== fitPlaysDigest : updates.some(play => {
    const old = savedRows.get(play.id);
    if (!usable(old?.rating)) return usable(play.rating);
    if ((old.rating === play.rating || enriched.has(play.id)) && old.acc === play.acc && old.at === play.at &&
        old.md5 === play.md5 && old.rate === play.rate) return false;
    return !usable(play.rating) || JSON.stringify(fitRow(old)) !== JSON.stringify(fitRow(play));
  });
  const keepCalibration = saved?.calibration && saved.solverVersion !== 'stale-plays' &&
    ((upgrade && options.verifyCounts) || !fitChanged);
  // Metadata-only changes, including ratio backfills, need a plays write
  // without running the solver or rewriting the saved profile.
  const reuse = saved && !upgrade && !fitChanged && (updates.length > 0 || !!saved.calibration);
  const profile = reuse ? saved
    : await solve(plays, params, keepCalibration && saved.calibration);
  if (replace) {
    const counts = replacementCounts(report);
    if (!profile || profile.count !== report.fitCount)
      throw Object.assign(Error(counts + '拟合未完成，已保留原档案。'), report);
    if (options.confirmReplace && !await options.confirmReplace({...report, owner, player, counts}))
      throw new DOMException('已取消替换。', 'AbortError');
  }
  if (saved?.calibration && !keepCalibration) warnings.push('有效成绩变了，已自动取消之前的水平校准，按最新成绩重新估算。');
  batch.checkClear();
  await store.saveSnapshot({player, accounts:bindings, replace, plays:updates, ratings:cache,
    profile: reuse ? undefined : profile, expect, fitPlaysDigest, ...report});
  Object.assign(session, {files, excluded});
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
  return {...summary(plays, player, profile, warnings, importedCharts, issues), ...report};
}

/** stable/lazer history, collector ZIPs, original charts and hashed files/. */
export async function importHistory(files, options) {
  requireWritable(options);
  const progress = options.onProgress ?? noop;
  progress('正在读取本地成绩…');
  const input = Array.from(files, file => /\.realm\.(bak|backup)$/i.test(file.name) && file instanceof Blob
    ? new File([file], 'client.realm') : file);
  const startEpoch = sessionFor(options.store).epoch;
  async function read() {
    // Capture directory provenance before Chrome clones the files into the worker.
    const readOptions = {folderDb:input.some(f => f.webkitRelativePath && /^scores\.db$/i.test(f.name))};
    if (input.some(f => /\.osb$/i.test(f.name))) {
      const {storyboardIndices} = await import('./v5-import-reader.js?v=20270101b');
      readOptions.storyboards = storyboardIndices(input);
    }
    if (input.length > 128) {
      const plays = await options.store.listPlays();
      // Older compact rows can lack provenance. Avoid loading thousands of
      // catalog maps when only local descriptions need to be recovered.
      let needsScan;
      if (plays.length) {
        try {
          const {catalogIndex, needsDan5Scan} = await import('./v5-chart-flags.js?v=20270101b');
          const index = await catalogIndex();
          needsScan = p => (!p.version && !index.official.has(p.md5)) || needsDan5Scan(p, index);
        } catch { /* Local imports can still use saved provenance offline. */ }
      }
      readOptions.pending = plays.filter(p => needsMap(p, needsScan)).map(p => p.md5);
    }
    return typeof Worker === 'undefined'
      ? (await import('./v5-import-reader.js?v=20270101b')).readHistory(input, progress, readOptions)
      : offload({job: 'read', files: input, options:readOptions}, progress);
  }
  let parsed;
  try { parsed = await read(); }
  catch (error) {
    if (error.name === 'AbortError') throw error;
    parsed = {integrity:'failed', hasScoreDb:error.hasScoreDb, damagedCount:error.damagedCount,
      stopOffset:error.stopOffset ?? null, completeCount:error.completeCount ?? 0,
      warnings:error.warnings ?? [error.message]};
  }
  const hasScoreDb = !!parsed?.hasScoreDb || input.some(f => /^scores\.(db|json)$/i.test(f.name) ||
    /\.realm$/i.test(f.name) || /^client(?:_\d+)?\.realm(?!\.(?:lock|note|management)\b)/i.test(f.name));
  // Fail closed even if an old cached Worker returned a prefix without
  // integrity metadata. Never pass it to the picker or mutate scan state.
  if (parsed?.integrity !== 'complete' || parsed.stopOffset !== null || parsed.damagedCount !== 0 ||
      typeof parsed.hasScoreDb !== 'boolean' ||
      !Array.isArray(parsed.scores) || parsed.completeCount !== parsed.scores.length) {
    const {store} = options;
    const oldCount = store.countPlays ? await store.countPlays() : (await store.listPlays()).length;
    const {stopOffset = null, warnings = [], completeCount = 0} = parsed ?? {};
    const message = `原档共 ${oldCount} 局，本次读完 ${completeCount} 局。成绩库未读完整，未匹配，已保留原档案。`;
    throw Object.assign(Error([message, ...warnings].join(' ')), {
      hasScoreDb, damagedCount:parsed?.damagedCount ?? 0,
      integrity:parsed?.integrity === 'partial' ? 'partial' : 'failed', stopOffset, warnings,
      oldCount, completeCount, fitCount:0, pendingCount:completeCount,
    });
  }
  // A database with no usable scores must not be reinterpreted as a
  // chart-only recheck, which can legitimately remove old matches.
  if (hasScoreDb && !parsed.completeCount) {
    const {store} = options;
    const oldCount = store.countPlays ? await store.countPlays() : (await store.listPlays()).length;
    const report = {hasScoreDb, integrity:'complete', stopOffset:null, warnings:parsed.warnings,
      oldCount, completeCount:0, fitCount:0, pendingCount:0};
    const detail = parsed.warnings?.join(' ') ?? '';
    throw Object.assign(Error(replacementCounts(report) + '成绩库没有可用成绩，已保留原档案。' + detail), report);
  }
  return mergeHistory({...parsed, hasScoreDb}, options, startEpoch);
}

/** Revisit pending plays whenever the user adds charts or a catalog appears. */
export function refreshHistory(options) {
  return mergeHistory({excluded:options.excluded}, options);
}

/** rows = [{rating, acc: 96.5, rate?, md5?, title?, version?, at?}], one to five. */
export async function addManualPlays(rows, options) {
  requireWritable(options);
  const {store, params} = options;
  if (!Array.isArray(rows) || !rows.length || rows.length > 5) throw Error('请填写 1–5 张谱面。');
  const now = Date.now();
  const added = rows.map(({rating, acc, rate = 1, md5, title, version, at = now}, i) => {
    if (!usable(rating) || !Number.isFinite(acc) || acc < 0 || acc > 100 ||
        !Number.isFinite(rate) || rate < .25 || rate > 4 || Math.abs(rate * 100 - Math.round(rate * 100)) > 1e-7 ||
        !Number.isFinite(at) || at < Date.UTC(2007, 0, 1) || at > now) {
      throw Error(`请检查第 ${i + 1} 张谱面的星数、倍速、时间和准度。`);
    }
    const id = `manual:${at}:${md5 ?? rating.star_pub}:${rate}:${i}`;
    return {id, md5: md5 || id, title, version,
      at, rate, acc, source: 'manual', rating: compact(rating)};
  });
  return mergeHistory({manual: added}, {store, params});
}

/** Explicit sample action only. Does not accept a store or touch resident maps. */
export async function previewDemo({params} = {}) {
  const {demoPlays} = await import('./v5-import-reader.js?v=20270101b');
  const plays = await demoPlays();
  return summary(plays, plays[0].player, await solve(plays, params),
    ['模拟谱面与成绩，仅供体验，不会写入个人档案。'], [], {demo:true});
}
