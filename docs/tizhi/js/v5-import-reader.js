// Loaded only when reading history, never by the landing page.
import {ratioFromCounts, readLazerReplay, readLazerJSON, realmPlayerName, realmPlay, inconsistentRealmTotals,
  sniffLazerFile} from './v5-lazer.js?v=20270101b';
import {groupPlayers, onlineId} from './v5-accounts.js';
import './collector-zip.js?v=20270101b';

const api = globalThis.TZ;
// Other views may also install their parser on the shared TZ object.
const {parseScores} = api;
const MB = 1024 * 1024;
const realmGuide = '请先退出游戏（osu!lazer），再重新选一份完整、未加密的 client.realm；也可以改用 osu-diff-collector 采集包 ZIP、.osr 回放、scores.json，或含回放和原谱的文件夹。';
const database = name => /\.realm$/i.test(name) ||
  /^client(?:_\d+)?\.realm(?!\.(?:lock|note|management)\b)/i.test(name);
const hashName = /^[\da-f]{64}$/i;

function stableRecord(score) {
  const {allowed, rate} = api.modInfo(score.mods);
  if (!allowed || !score.total || !Number.isFinite(score.acc) ||
      !Number.isFinite(score.at) || score.at < Date.UTC(2007, 0, 1) || score.at > Date.now()) return null;
  const {md5, at, mods, total, acc} = score;
  const splitJudgements = Boolean(mods & (1 << 29));
  // A stable replay and scores.db describe the very same play.
  const id = api.binary.md5Pattern.test(score.replayHash) && !/^0+$/.test(score.replayHash)
    ? 'replay:' + score.replayHash
    : 'score:' + [md5, at, mods, score.score, score.combo, total, acc].join(':');
  return {id, player: score.player.trim(), md5, rate, at, total, acc,
    source: 'stable', sourceKind: 'stable', splitJudgements,
    ...ratioFromCounts(score.counts, splitJudgements ? null : 'stable')};
}

async function replayRecord(file, collector) {
  if (file.size > 64 * MB) throw Error('单个回放超过 64 MiB。');
  const bytes = await file.arrayBuffer();
  const stable = new DataView(bytes).getInt32(1,true) < 30000000;
  if (collector) {
    // Verify the stream before mod filters can skip it. Only mania uses key masks.
    const reader = new api.binary.Reader(bytes);
    const header = api.binary.readScoreHeader(reader);
    const length = reader.i32();
    if (length <= 0 || length > 32 * MB) throw Error('回放帧长度无效。');
    const payload = reader.slice(length);
    if (header.mode < 3) {
      api.decodeLzma(payload);
      return null;
    }
    if (header.mode !== 3) throw Error('回放模式无效。');
    if (!api.checkReplay4K(payload) || (stable && !api.modInfo(header.mods).allowed)) return null;
  }
  if (stable) {
    const row = stableRecord(api.parseReplay(bytes, {lazy:true}));
    if (collector && !row) throw Error('回放判定或时间无效。');
    return row;
  }
  const {score, payload} = readLazerReplay(bytes);
  if (payload.length) score.replayFile = file instanceof Blob ? file : new Blob([bytes]);
  return score;
}

async function checkedBytes(file, hash, limit) {
  if (!hashName.test(hash) || file.name.toLowerCase() !== hash || !file.size || file.size > limit * MB)
    throw Error('关联文件名或大小异常。');
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') !== hash)
    throw Error('关联文件的 SHA-256 校验失败。');
  return bytes;
}

// Verify both the bytes and the exact play for a combined drop or a later scan.
async function readLinkedReplay(file, play, player, hash = play.replayFileHash) {
  const {score, payload} = readLazerReplay(await checkedBytes(file, hash, 64));
  if (!payload.length || score.md5 !== play.md5 || score.rate !== play.rate || score.at !== play.at ||
      (score.player + (play.accountSuffix ?? '')).toLowerCase() !== player?.trim().toLowerCase() ||
      (score.userId && score.userId !== onlineId(play.userId)) ||
      score.total !== play.total || score.mirror !== play.mirror || !Number.isFinite(play.acc) ||
      Math.abs(score.acc - play.acc) > 1e-9) throw Error('回放与成绩不一致。');
  return {score, payload};
}

// Inspect W19 records before realmPlay filters them, with or without files/.
// The pinned adapter only returns eligible plays and loses this distinction.
async function readRealm(db, files, progress, storyboards, pending, readAttached, incomplete) {
  const {readLazerClientRealm} = await import('./realm-reader.mjs');
  let last = -Infinity;
  const {maniaScores, warnings} = await readLazerClientRealm(db, {
    onProgress({bytesRead}) {
      if (performance.now() - last < 120) return;
      last = performance.now();
      progress('正在读取本机 Realm，已读取 ' + (bytesRead / MB).toFixed(1) + ' MiB…');
    },
  });
  const excluded = new Set(), links = new Set(), scores = [], wanted = new Set(pending);
  let damaged = 0;
  for (const row of maniaScores) {
    if (row.keys === 4 && row.passed === true && !row.deleted &&
        (!realmPlayerName(row.playerName) || !Number.isFinite(row.accuracyV1) || !Number.isFinite(row.dateUtcMs) ||
         row.dateUtcMs < Date.UTC(2007,0,1) || row.dateUtcMs > Date.now() ||
         !api.binary.md5Pattern.test(row.beatmapMd5) || inconsistentRealmTotals(row))) damaged++;
    if (row.hasExternalStoryboard && row.beatmapMd5) excluded.add(row.beatmapMd5);
    if (row.beatmapFileHash) links.add(row.beatmapFileHash);
    if (row.replayFileHash) links.add(row.replayFileHash);
  }
  if (damaged) incomplete(`Realm 有 ${damaged} 局缺少有效的玩家名、判定、时间或谱面信息。`, null, damaged);
  for (const warning of warnings) {
    const missing = /^已跳过 (\d+) 条原始准度、模组或判定统计异常/.exec(warning);
    if (missing) incomplete(warning, null, Number(missing[1]));
  }
  const assets = new Map(), rest = [], marked = new Set();
  for (const [i, file] of files.entries()) {
    if (file === db) continue;
    if (hashName.test(file.name)) {
      const hash = file.name.toLowerCase();
      if (links.has(hash)) assets.set(hash, file);
    } else {
      if (storyboards.has(i)) marked.add(rest.length);
      rest.push(file);
    }
  }
  let skipped = 0, unverified = 0, batch = [];
  async function flush() {
    const results = await Promise.all(batch.map(async ({file, hash, play}) => {
      try {
        if (play) {
          await readLinkedReplay(file, play, play.player, hash);
          play.replayFile = file;
        } else {
          await checkedBytes(file, hash, 16);
          return new File([file], hash + '.osu');
        }
      } catch { unverified++; }
    }));
    for (const map of results) if (map) rest.push(map);
    batch = [];
  }
  // Preserve chart order and per-play failure counts. Large files run alone.
  async function enqueue(file, hash, play) {
    if (file.size > MB && batch.length) await flush();
    batch.push({file, hash, play});
    if (file.size > MB || batch.length === 8) await flush();
  }
  for (const row of maniaScores) {
    if (excluded.has(row.beatmapMd5)) continue;
    const play = realmPlay(row);
    if (!play) { skipped++; continue; }
    scores.push(play);
    wanted.add(play.md5);
    const map = assets.get(row.beatmapFileHash);
    if (map) {
      assets.delete(row.beatmapFileHash);
      await enqueue(map, row.beatmapFileHash);
    }
    const replay = assets.get(row.replayFileHash);
    if (replay && row.isLegacyScore !== true) await enqueue(replay, row.replayFileHash, play);
  }
  if (batch.length) await flush();
  if (skipped) warnings.push('已跳过 ' + skipped + ' 条缺少玩家名、非四轨、未通过、已删除或无法按 V5 换算的成绩。');
  if (unverified) warnings.push(unverified + ' 个关联文件未通过校验，保留六档换算。');
  const result = {scores, chartFiles:[], deferred:[], warnings, excluded, realm:false};
  if (rest.length) {
    try {
      const other = await readAttached(rest, progress, {storyboards:marked, pending:[...wanted], deferAccounts:true});
      for (const score of other.scores) scores.push(score);
      result.chartFiles = other.chartFiles;
      result.deferred = other.deferred;
      for (const id of other.excluded) excluded.add(id);
      warnings.push(...other.warnings);
    } catch (error) {
      if (!scores.length || error.name === 'AbortError') throw error;
      warnings.push('未导入附带文件。' + error.message);
    }
  }
  groupPlayers(scores, warnings);
  return result;
}

// Directory paths are not reliably preserved by structured cloning File objects.
export function storyboardIndices(files) {
  const folder = f => (f.webkitRelativePath || f.name).replace(/[^/\\]+$/, '');
  const dirs = new Set(files.filter(f => /\.osb$/i.test(f.name) && f.size).map(folder));
  const indices = new Set();
  if (dirs.size) files.forEach((f,i) => {
    if (/\.osu$/i.test(f.name) && dirs.has(folder(f))) indices.add(i);
  });
  return indices;
}

// One integrity decision covers the whole drop, including databases read as
// attachments by either Realm path. It must survive the warning display cap.
export async function readHistory(files, progress, options) {
  let stopOffset = null, issue = null, damagedCount = 0;
  let hasScoreDb = files.some(f => /^scores\.(db|json)$/i.test(f.name) || database(f.name));
  function incomplete(message, offset = null, damaged = 0) {
    damagedCount += damaged;
    if (!issue || (stopOffset === null && offset !== null))
      issue = message || '成绩库读取不完整，请重新选择。';
    stopOffset ??= offset;
  }
  try {
    const result = await readFiles(files, progress, options, incomplete);
    hasScoreDb ||= result.hasCollectorScores === true;
    if (issue && !result.warnings.includes(issue)) result.warnings.push(issue);
    const completeCount = result.scores.length;
    // A fully parsed, empty database is different from an unreadable one.
    if (!completeCount && !result.chartFiles.length && !result.deferred.length && !result.excluded.size &&
        !result.realm && !options?.deferAccounts && (issue || !hasScoreDb))
      throw Error(issue || result.warnings[0] || '请选择 scores.db、scores.json、采集 ZIP、.osr 或含原谱的文件夹。');
    const integrity = !issue ? 'complete' : completeCount ? 'partial' : 'failed';
    return {...result, hasScoreDb, integrity, stopOffset, completeCount, damagedCount};
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw Object.assign(error, {hasScoreDb, integrity:'failed', stopOffset, completeCount:0, damagedCount,
      warnings:[...new Set([issue, error.message].filter(Boolean))]});
  }
}

async function readFiles(files, progress = () => {}, {
  storyboards = storyboardIndices(files), pending = [], deferAccounts = false, folderDb = false,
} = {}, incomplete) {
  const objects = [], maps = [], scores = [], warnings = [], excluded = new Set();
  const databases = files.filter(f => database(f.name));
  if (databases.length > 1) throw Error('发现多份 Realm 数据库。请一次只选择一份 client.realm，可同时拖入 files/ 文件夹。');
  const [db] = databases;
  const unreadableRealm = !!db && (!Number.isSafeInteger(db.size) || typeof db.slice !== 'function');
  // W19 needs random access. Keep the original File backing even for renamed
  // snapshots: copying a large database into an ArrayBuffer would defeat paging.
  if (db && !unreadableRealm) {
    // W19 can keep the main database when a companion fails to load.
    async function readAttached(rest, report, options) {
      try { return await readFiles(rest, report, options, incomplete); }
      catch (error) { incomplete(error.message); throw error; }
    }
    try {
      return await readRealm(db, files, progress, storyboards, pending, readAttached, incomplete);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      const detail = /[\u3400-\u9fff]/u.test(error.message) ? error.message : '读取模块加载失败，请检查站点资源。';
      throw Error('Realm 导入已停止。' + detail + ' ' + realmGuide, {cause:error});
    }
  }
  if (unreadableRealm) incomplete('无法分段读取所选数据库。' + realmGuide);
  let skipped = 0, last = performance.now();
  const warn = message => { if (warnings.length < 8 && !warnings.includes(message)) warnings.push(message); };
  function report(text) {
    if (performance.now() - last > 100) { progress(text); last = performance.now(); }
  }
  // Limit concurrent prefix reads and never load unrelated media in full.
  for (let i = 0; i < files.length; i += 32) {
    const batch = files.slice(i,i+32);
    const kinds = await Promise.all(batch.map(async file => {
      if (file === db) return;
      if (/^scores\.db$/i.test(file.name)) return 'db';
      if (file.name.includes('.')) return /\.(osr|osu|osz|json|zip)$/i.exec(file.name)?.[1].toLowerCase();
      try { return await sniffLazerFile(file); }
      catch { skipped++; return null; }
    }));
    for (const [j,kind] of kinds.entries()) {
      const file = batch[j];
      if (kind === 'zip') {
        // No collector objects are exposed until the entire manifest and all digests pass.
        try {
          const entries = await api.openCollectorZip(file, progress);
          for (const entry of entries) objects.push({file:entry, kind:entry.name.slice(-3), collector:true});
        } catch (error) {
          if (error.name === 'AbortError') throw error;
          if (error.code !== 'NOT_COLLECTOR_ZIP') incomplete(error.message);
          if (!folderDb && !deferAccounts && files.length === 1) throw error;
          warn('未导入附带文件。' + error.message);
        }
      } else if (kind) objects.push({file, kind, storyboard:storyboards.has(i+j)});
    }
    report(`正在识别本地文件 ${Math.min(i+32,files.length)} / ${files.length}…`);
  }
  for (const [index, item] of objects.entries()) {
    const {file, kind} = item;
    try {
      if (kind === 'osu' || kind === 'osz') maps.push(item);
      else if (kind === 'osr') {
        const row = await replayRecord(file, item.collector);
        if (row) scores.push(row);
        else skipped++;
      } else if (kind === 'json') {
        if (file.size > 64 * MB) throw Error('单份 JSON 成绩超过 64 MiB。');
        const result = readLazerJSON(await file.arrayBuffer());
        if (result.damagedCount)
          incomplete(`JSON 有 ${result.damagedCount} 局成绩的时间、谱面或判定等信息无效。`, null, result.damagedCount);
        result.warnings.forEach(warn);
        skipped += result.skipped;
        for (const score of result.scores) scores.push(score);
      } else {
        const bytes = await file.arrayBuffer();
        const parsed = parseScores(bytes);
        if (parsed.integrity !== 'complete' || parsed.stopOffset !== null || parsed.completeCount !== parsed.scores.length)
          incomplete(parsed.integrityWarning || parsed.warnings[0] || '无法确认 scores.db 完整性，请刷新重试。',
            parsed.stopOffset, parsed.damagedCount);
        else if (Number.isSafeInteger(file.size) && file.size !== bytes.byteLength)
          incomplete('scores.db 读取长度与所选文件不符，请退出游戏后重试。', bytes.byteLength);
        parsed.warnings.forEach(warn);
        for (let i = 0; i < parsed.completeCount; i++) {
          const row = stableRecord(parsed.scores[i]);
          if (row) scores.push(row);
          else skipped++;
        }
      }
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      if (kind === 'db' || /^scores\.json$/i.test(file.name)) incomplete(error.message);
      if (item.collector && kind === 'osr' && error.code !== 'V5_INELIGIBLE')
        incomplete('采集对象中的回放损坏，请重新采集。', null, 1);
      warn(error.message);
      skipped++;
    }
    report(`正在本地读取 ${index+1} / ${objects.length} 个文件…`);
  }

  // Avoid installing an entire lazer library into the resident model Worker.
  // When adding just charts, include prior pending/convertible plays as well.
  const wanted = new Set([...pending, ...scores.map(s => s.md5)]);
  const selective = maps.length > 128 && wanted.size;
  const charts = new Map();
  function add(map, file, storyboard = false) {
    if (map.is_sv || map.is_sb || storyboard) { excluded.add(map.md5); return; }
    if (selective && !wanted.has(map.md5)) return;
    if (charts.has(map.md5)) return;
    // Renaming a hash file via its Blob keeps the original backing file,
    // rather than making a second in-memory copy of every matched chart.
    const original = file instanceof Blob;
    charts.set(map.md5, original && /\.osu$/i.test(file.name)
      ? file : new File([original ? file : map.bytes], map.md5 + '.osu'));
  }
  for (const [index, {file,kind,storyboard}] of maps.entries()) {
    try {
      if (file.size > (kind === 'osu' ? 16 : 256) * MB) throw Error('单谱或曲包文件太大。');
      const bytes = await file.arrayBuffer();
      if (kind === 'osz') {
        // A bad difficulty must not discard the other maps in a valid pack.
        // Archive structure, decompression and CRC failures still reject it.
        const pack = await api.parseArchive(bytes, {
          onInvalidMap(error) { warn(error.message); skipped++; },
        });
        pack.warnings.forEach(warn);
        for (const map of pack) add(map);
      } else {
        if (selective && !wanted.has(api.md5(bytes))) continue;
        try { add(api.parseMap(bytes), file, storyboard); }
        catch (err) { excluded.add(api.md5(bytes)); throw err; }
      }
    } catch (error) { warn(error.message); skipped++; }
    finally { report(`正在检查四轨谱面 ${index+1} / ${maps.length}…`); }
  }
  for (const md5 of excluded) charts.delete(md5);
  if (skipped) warnings.push(`已跳过 ${skipped} 条无效成绩、未完局或不适用的文件与模组。`);
  // A large maps-first drop has no scores to select by. Retain screened File
  // handles on the page and load only the matching bytes on the next drop.
  const defer = !wanted.size && charts.size > 128;
  if (!deferAccounts) groupPlayers(scores, warnings);
  return {scores, chartFiles:defer ? [] : [...charts.values()], excluded, warnings, realm:unreadableRealm,
    hasCollectorScores:objects.some(item => item.collector && item.kind === 'osr'),
    deferred:defer ? Array.from(charts, ([md5, historyFile]) => ({md5, historyFile})) : []};
}

// Runs next to the original chart bytes in the resident V5 Worker.
export async function rejudgeLazer(bytes, replays) {
  const map = api.parseMap(bytes);
  // A chart already resident in the main view hasn't passed the journal's
  // local map filters. An empty batch checks it without moving chart bytes.
  if (!replays.length) return {is_sv:map.is_sv, is_sb:map.is_sb};
  if (map.is_sv || map.is_sb) throw Error('已排除变速谱或含故事板的谱面。');
  await import('./mechanics-engine.js');
  const n = map.notes.length, split = n + map.notes.filter(note => note.end > note.time).length;
  return Promise.all(replays.map(async input => {
    try {
      const {score, payload} = input?.linked
        ? await readLinkedReplay(input.file, input.play, input.player)
        : readLazerReplay(input);
      if (score.md5 !== map.md5) throw Error('回放与谱面不匹配。');
      if (score.total !== (score.splitJudgements ? split : n) && !(score.allowLegacy && score.total === n))
        throw Error('原始判定数与整谱不符。');
      const {rate, mirror} = score;
      const frames = api.decodeReplayFrames(payload);
      if (!frames.some(f => f.keys)) throw Error('回放没有按键。');
      // Map time is already in the .osu clock. Rejudge at original OD even
      // for DA. Only actual clock rate and horizontal mirror affect this pass.
      const mods = [{acronym:rate < 1 ? 'HT' : 'DT', settings:{speed_change:rate}}];
      if (mirror) mods.push({acronym:'MR'});
      const counts = rate >= .5 && rate <= 2
        ? api.rejudge({source:'lazer', frames, scoreInfo:{mods}}, map).counts
        : (await import('./v5-wide-rate.js')).wideRateCounts({frames,rate,mirror},map);
      const [ngeki, n300, nkatu, n100, n50, nmiss] = counts;
      const judged = {ngeki, n300, nkatu, n100, n50, nmiss};
      return {...api.judgementSummary(judged), ...ratioFromCounts(judged)};
    } catch (error) { return {error:error.message}; }
  }));
}

// Reuse the synthetic replay timeline, with illustrative rates and accuracies
// (the original fixtures are all 100%). The other values come from the
// bundled charts, using the indicated rates for difficulty and 1x for layout.
// This also enables a completely offline preview without fetching any model.
export async function demoPlays() {
  await import('./demo-assets.js');
  const samples = [
    [98.3, .64, 6.10168922, 5.38267201, .58423928, .10434388, -.74271038, .27544148, .57420885, -.10603218],
    [97.2, .68, 6.04043081, 5.34287933, .53672625, .11057926, -.84623981, .32538656, .98626000, -.16439975],
    [94.1, .77, 7.00725621, 5.97091682, .47393543, .11663887, -.79350814, .40382562, 1.26613451, -.20268341],
    [96.2, .72, 6.35097210, 5.54460300, .48269940, .11451694, -.86900235, .37191884, 1.24181561, -.19617762],
    [91.1, .83, 7.26127327, 6.13592306, .45363347, .11996093, -.79327119, .42476194, 1.36596312, -.22155115],
    [95.1, .79, 6.85744669, 5.87360246, .39964116, .12072570, -.87523118, .42258742, 1.53966902, -.23389335],
    [95.7, .82, 7.25880392, 6.13431901, .44834606, .11988602, -.79614634, .42380638, 1.37472400, -.22074024],
    [96.5, .76, 6.54810055, 5.67265514, .45279303, .11693421, -.87659920, .39694159, 1.36875487, -.21130905],
  ];
  // V5 runtime z_dan_pub, then describeDan5 duration, vibro and five weights.
  // All eight charts have the same OD and long-note fraction.
  const danSamples = [
    [6.2217498775, 321.371, .3446601942, .0003464201, .9995517974, .0000095410, .0000513519, .0000408895],
    [6.2205376950, 322.451, .3381529379, .0002315955, .9997151099, .0000049155, .0000246232, .0000237560],
    [7.2360162700, 320.291, .3511674504, .0005311306, .9992618906, .0000201962, .0001143939, .0000723888],
    [6.5710695534, 321.371, .3446601942, .0003497032, .9995493489, .0000095238, .0000506125, .0000408116],
    [7.5061426566, 322.451, .3381529379, .0002298061, .9997165136, .0000049326, .0000249273, .0000238203],
    [7.1235234969, 320.291, .3511674504, .0005329148, .9992604318, .0000202638, .0001138856, .0000725040],
    [7.5045934261, 321.371, .3446601942, .0003479483, .9995509096, .0000094762, .0000509517, .0000407142],
    [6.7883995380, 322.451, .3381529379, .0002319842, .9997147488, .0000049237, .0000245684, .0000237749],
  ];
  return api.demoReplayAssets.filter(([name]) => name.endsWith('-player-01.osr')).map(([name, encoded], i) => {
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const {player, md5, at} = api.parseReplay(bytes, {lazy: true});
    const [acc, rate, star_pub, star_hm, s, g, ...v] = samples[i];
    const [z_dan_pub, dur, vibro, ...w] = danSamples[i];
    const dan5 = {w, od:8, dur, lnFrac:.10922330097087378, vibro, songKey:'#' + (910000001 + i)};
    return {id: name, player, md5, rate, at, acc, title: '练习谱 ' + (i + 1),
      version: 'Step Pattern ' + String(i + 1).padStart(2, '0'), source: 'demo',
      rating: {star_pub, star_hm, s, g, v, z_dan_pub, dan5}};
  });
}
