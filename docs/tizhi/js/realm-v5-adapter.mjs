// Optional bridge to the journal's readHistory() worker. All matching and
// fitting stay in V5. No network, storage or transfer of the Realm itself.
const client = /^client(?:_\d+)?\.realm$/i;
const sha256 = /^[a-f\d]{64}$/i;
const encoder = new TextEncoder();
const MiB = 1 << 20;
const fold = s => s.trim().toLowerCase();

// Reuse V5's mod allowlist, slider settings and six-grade conversion one row
// at a time. Do not re-encode a whole database into one scores.json file.
function asPlay(row, readLazerJSON) {
  if (row.keys !== 4 || row.passed !== true || row.deleted === true ||
      !Array.isArray(row.mods) || !Number.isFinite(row.rate) ||
      !Number.isFinite(row.accuracyV1) || !Number.isFinite(row.dateUtcMs) ||
      !row.stats || !['perfect','great','good','ok','meh','miss'].every(k =>
        Number.isSafeInteger(row.stats[k]) && row.stats[k] >= 0)) return null;
  const json = {
    mode: 3, keys: 4, beatmap_md5: row.beatmapMd5, at: row.dateUtcMs,
    username: row.playerName, user_id: row.playerOnlineId, mods: row.mods,
    statistics: row.stats, maximum_statistics: row.maximumStatistics,
    is_legacy: row.isLegacyScore === true,
  };
  const {scores: [p]} = readLazerJSON(encoder.encode(JSON.stringify([json])));
  if (!p || Math.abs(p.rate - row.rate) > 1e-9 || Math.abs(p.acc / 100 - row.accuracyV1) > 1e-10)
    return null;
  // CL changes hit windows even on native lazer plays. Explicitly native
  // records still require the extra release judgement for every hold.
  if (row.isLegacyScore === false) p.allowLegacy = false;
  return p;
}

async function checkedBytes(file, limit, signal) {
  signal?.throwIfAborted();
  if (!file.size || file.size > limit * MiB) throw Error('关联文件大小异常。');
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  signal?.throwIfAborted();
  if (Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') !== fold(file.name))
    throw Error('关联文件的 SHA-256 与文件名不符。');
  return bytes;
}

/** Same return shape as V5's readHistory. Pass its existing parsers by
 * reference. No second copy of the rating model or of its scoring rules. */
export async function readV5Realm(files, {
  readHistory, readLazerJSON, readLazerReplay, progress = () => {},
  storyboards = new Set(), pending = [], signal,
} = {}) {
  const db = [], assets = new Map(), rest = [], marked = new Set();
  for (const [i, f] of Array.from(files).entries()) {
    if (client.test(f.name)) db.push(f);
    else if (sha256.test(f.name)) assets.set(f.name.toLowerCase(), f);
    else if (!/\.realm$/i.test(f.name)) {
      if (storyboards.has(i)) marked.add(rest.length);
      rest.push(f);
    }
  }
  if (db.length !== 1) throw Error('请只选择一个 client.realm 或带版本号的 client_数字.realm。');
  const {readLazerClientRealm} = await import('./realm-reader.mjs');
  let last = -Infinity;
  const {maniaScores, warnings: notes} = await readLazerClientRealm(db[0], {
    signal,
    onProgress({bytesRead}) {
      if (performance.now() - last < 120) return;
      last = performance.now();
      progress('正在读取本机 Realm，已读取 ' + (bytesRead / MiB).toFixed(1) + ' MiB…');
    },
  });
  const warnings = [...notes], scores = [], owners = new Map(), wanted = new Set(pending);
  const excluded = new Set();
  for (const row of maniaScores) {
    if (row.hasExternalStoryboard && row.beatmapMd5) excluded.add(row.beatmapMd5);
  }
  let skipped = 0, unverified = 0;
  for (const row of maniaScores) {
    signal?.throwIfAborted();
    if (excluded.has(row.beatmapMd5)) continue;
    const play = asPlay(row, readLazerJSON);
    if (!play) { skipped++; continue; }
    const name = fold(play.player), uid = play.userId ?? null;
    // V5 binds a local profile by name. Never mix conflicting accounts.
    if (owners.has(name) && owners.get(name) !== uid)
      throw Error('同名成绩的账号 ID 不一致，不能合并到一个档案。');
    owners.set(name, uid);
    scores.push(play);
    wanted.add(play.md5);
    if (!assets.size) continue;
    // Only user-selected files whose names match a referenced digest are
    // opened. Validate one at a time. Pass File handles, never decoded frames.
    const mapHash = row.beatmapFileHash?.toLowerCase();
    const map = assets.get(mapHash);
    if (map) {
      assets.delete(mapHash);
      try {
        await checkedBytes(map, 16, signal);
        rest.push(new File([map], mapHash + '.osu'));
      } catch (error) {
        signal?.throwIfAborted();
        unverified++;
      }
    }
    const replay = assets.get(row.replayFileHash?.toLowerCase());
    if (replay && row.isLegacyScore !== true) {
      try {
        const {score: s, payload} = readLazerReplay(await checkedBytes(replay, 64, signal));
        if (!payload.length || s.md5 !== play.md5 || s.rate !== play.rate ||
            fold(s.player) !== name || s.at !== play.at || s.total !== play.total ||
            s.mirror !== play.mirror || Math.abs(s.acc - play.acc) > 1e-9)
          throw Error('回放与成绩不一致。');
        play.replayFile = replay;
      } catch (error) {
        signal?.throwIfAborted();
        unverified++;
      }
    }
  }
  if (skipped) warnings.push('已跳过 ' + skipped + ' 条非四轨、未确认通过、已删除或无法按 V5 换算的成绩。');
  if (unverified) warnings.push(unverified + ' 个关联文件未通过校验，保留六档换算。');
  const result = {scores, chartFiles: [], warnings, excluded, realm: false};
  if (rest.length) {
    try {
      const other = await readHistory(rest, progress, {storyboards: marked, pending: [...wanted]});
      signal?.throwIfAborted();
      for (const score of other.scores) scores.push(score);
      result.chartFiles = other.chartFiles;
      for (const md5 of other.excluded ?? []) excluded.add(md5);
      warnings.push(...other.warnings);
    } catch (error) {
      signal?.throwIfAborted();
      if (!scores.length || error.name === 'AbortError') throw error;
      warnings.push('未导入附带文件。' + error.message);
    }
  }
  if (!scores.length && !result.chartFiles.length && !excluded.size)
    throw Error('未找到可用于 V5 的完整四轨成绩。');
  return result;
}
