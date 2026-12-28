// Loaded only when reading history, never by the landing page.
import {readLazerReplay, readLazerJSON, realmPlay, sniffLazerFile} from './v5-lazer.js';
import './collector-zip.js';

const api = globalThis.TZ;
const MB = 1024 * 1024;
const realmGuide = '请退出游戏后，重新选择一份完整、未加密的 client.realm。也可导入 osu-diff-collector 采集包 ZIP、.osr、scores.json 或含回放和原谱的文件夹。';
const database = name => /\.realm$/i.test(name) ||
  /^client(?:_\d+)?\.realm(?!\.(?:lock|note|management)\b)/i.test(name);
const hashName = /^[\da-f]{64}$/i;

function stableRecord(score) {
  const {allowed, rate} = api.modInfo(score.mods);
  if (!allowed || !score.total || !Number.isFinite(score.acc) ||
      !Number.isFinite(score.at) || score.at < Date.UTC(2007, 0, 1) || score.at > Date.now()) return null;
  const {md5, at, mods, total, acc} = score;
  // A stable replay and scores.db describe the very same play.
  const id = api.binary.md5Pattern.test(score.replayHash) && !/^0+$/.test(score.replayHash)
    ? 'replay:' + score.replayHash
    : 'score:' + [md5, at, mods, score.score, score.combo, total, acc].join(':');
  return {id, player: score.player.trim(), md5, rate, at, total, acc,
    source: 'stable', sourceKind: 'stable', splitJudgements: Boolean(mods & (1 << 29))};
}

async function replayRecord(file) {
  if (file.size > 64 * MB) throw Error('单个回放超过 64 MiB。');
  const bytes = await file.arrayBuffer();
  if (new DataView(bytes).getInt32(1,true) < 30000000) return stableRecord(api.parseReplay(bytes, {lazy:true}));
  const {score, payload} = readLazerReplay(bytes);
  if (payload.length) score.replayFile = file instanceof Blob ? file : new Blob([bytes]);
  return score;
}

// The file store is content-addressed. Verify both the bytes and the exact
// play before passing a separately selected recording to the rejudge worker.
async function readLinkedReplay(file, play, player) {
  const hash = play.replayFileHash;
  if (!hashName.test(hash) || file.name.toLowerCase() !== hash || !file.size || file.size > 64 * MB)
    throw Error('关联回放文件名或大小异常。');
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') !== hash)
    throw Error('关联回放的 SHA-256 校验失败。');
  const {score, payload} = readLazerReplay(bytes);
  if (!payload.length || score.md5 !== play.md5 || score.rate !== play.rate || score.at !== play.at ||
      score.player.toLowerCase() !== player?.trim().toLowerCase() ||
      (score.userId && play.userId && score.userId !== play.userId) ||
      score.total !== play.total || score.mirror !== play.mirror || !Number.isFinite(play.acc) ||
      Math.abs(score.acc - play.acc) > 1e-9) throw Error('回放与成绩不一致。');
  return {score, payload};
}

// The pinned W19 adapter resolves hashes immediately when files/ accompanies
// the database. For a separate grant, keep those hashes in the same pass over
// the paged snapshot, before the adapter would discard them.
async function readRealmScores(snapshot, progress, scores, excluded, warnings) {
  const {readLazerClientRealm} = await import('./realm-reader.mjs');
  let last = -Infinity;
  const {maniaScores, warnings: notes} = await readLazerClientRealm(snapshot, {
    onProgress({bytesRead}) {
      if (performance.now() - last < 120) return;
      last = performance.now();
      progress('正在读取本机 Realm，已读取 ' + (bytesRead / MB).toFixed(1) + ' MiB…');
    },
  });
  warnings.push(...notes);
  for (const row of maniaScores) {
    if (row.hasExternalStoryboard && row.beatmapMd5) excluded.add(row.beatmapMd5);
  }
  const owners = new Map();
  let skipped = 0;
  for (const row of maniaScores) {
    if (excluded.has(row.beatmapMd5)) continue;
    const play = realmPlay(row);
    if (!play) { skipped++; continue; }
    const key = play.player.toLowerCase();
    if (owners.has(key) && owners.get(key) !== play.userId)
      throw Error('同名成绩的账号 ID 不一致，不能合并到一个档案。');
    owners.set(key, play.userId);
    scores.push(play);
  }
  if (skipped) warnings.push('已跳过 ' + skipped + ' 条非四轨、未确认通过、已删除或无法按 V5 换算的成绩。');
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

export async function readHistory(files, progress = () => {}, {storyboards = storyboardIndices(files), pending = []} = {}) {
  const objects = [], maps = [], scores = [], warnings = [], excluded = new Set();
  const databases = files.filter(f => database(f.name));
  if (databases.length > 1) throw Error('发现多份 Realm 数据库。请一次只选择一份 client.realm，可同时拖入 files/ 文件夹。');
  const [db] = databases;
  const unreadableRealm = !!db && (!Number.isSafeInteger(db.size) || typeof db.slice !== 'function');
  // W19 needs random access. Keep the original File backing even for renamed
  // snapshots: copying a large database into an ArrayBuffer would defeat paging.
  if (db && !unreadableRealm) {
    const snapshot = {name: 'client.realm', size: db.size, slice: db.slice.bind(db)};
    try {
      const {readV5Realm} = await import('./realm-v5-adapter.mjs');
      if (files.some(f => hashName.test(f.name))) {
        return await readV5Realm(files.map(f => f === db ? snapshot : f),
          {readHistory, readLazerJSON, readLazerReplay, progress, storyboards, pending});
      }
      await readRealmScores(snapshot, progress, scores, excluded, warnings);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      const detail = /[\u3400-\u9fff]/u.test(error.message) ? error.message : '读取模块加载失败，请检查站点资源。';
      throw Error('Realm 导入已停止。' + detail + ' ' + realmGuide, {cause:error});
    }
  }
  if (unreadableRealm) warnings.push('无法分段读取所选数据库。' + realmGuide);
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
          for (const entry of entries) objects.push({file:entry, kind:entry.name.slice(-3)});
        } catch (error) {
          if (!scores.length || error.name === 'AbortError') throw error;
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
        const row = await replayRecord(file);
        if (row) scores.push(row);
        else skipped++;
      } else if (kind === 'json') {
        if (file.size > 64 * MB) throw Error('单份 JSON 成绩超过 64 MiB。');
        const result = readLazerJSON(await file.arrayBuffer());
        result.warnings.forEach(warn);
        skipped += result.skipped;
        for (const score of result.scores) scores.push(score);
      } else {
        const parsed = api.parseScores(await file.arrayBuffer());
        parsed.warnings.forEach(warn);
        for (const score of parsed.scores) {
          const row = stableRecord(score);
          if (row) scores.push(row);
          else skipped++;
        }
      }
    } catch (error) { warn(error.message); skipped++; }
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
        const pack = await api.parseArchive(bytes);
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
  if (!scores.length && !charts.size && !excluded.size && !unreadableRealm) {
    if (db) throw Error('未找到可用于 V5 的完整四轨成绩。' + realmGuide);
    throw Error(warnings[0] || '请选择 scores.db、scores.json、采集 ZIP、.osr 或含原谱的文件夹。');
  }
  // A large maps-first drop has no scores to select by. Retain screened File
  // handles on the page and load only the matching bytes on the next drop.
  const defer = !wanted.size && charts.size > 128;
  return {scores, chartFiles:defer ? [] : [...charts.values()], excluded, warnings, realm:unreadableRealm,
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
      return api.judgementSummary({ngeki, n300, nkatu, n100, n50, nmiss});
    } catch (error) { return {error:error.message}; }
  }));
}

// Reuse the synthetic replay timeline, with illustrative rates and accuracies
// (the original fixtures are all 100%). The remaining columns are real s17
// outputs for those rates, verified against the eight maps in v5-import.mjs.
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
  return api.demoReplayAssets.filter(([name]) => name.endsWith('-player-01.osr')).map(([name, encoded], i) => {
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const {player, md5, at} = api.parseReplay(bytes, {lazy: true});
    const [acc, rate, star_pub, star_hm, s, g, ...v] = samples[i];
    return {id: name, player, md5, rate, at, acc, title: '练习谱 ' + (i + 1), source: 'demo',
      rating: {star_pub, star_hm, s, g, v}};
  });
}
