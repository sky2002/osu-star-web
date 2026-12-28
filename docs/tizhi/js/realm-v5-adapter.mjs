// Both standalone snapshots and snapshots accompanied by files/ use the
// same V5 eligibility checks. Only resolve content addresses on request.
import {groupPlayers} from './v5-accounts.js';
import {realmPlay, readLazerReplay} from './v5-lazer.js';

const client = /^client(?:_\d+)?\.realm$/i;
const sha256 = /^[a-f\d]{64}$/i;
const MiB = 1 << 20;
const fold = s => s.trim().toLowerCase();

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

export async function readV5Realm(files, {
  readHistory, progress = () => {},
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
  const warnings = [...notes], scores = [], wanted = new Set(pending);
  const excluded = new Set();
  for (const row of maniaScores) {
    if (row.hasExternalStoryboard && row.beatmapMd5) excluded.add(row.beatmapMd5);
  }
  let skipped = 0, unverified = 0;
  for (const row of maniaScores) {
    signal?.throwIfAborted();
    if (excluded.has(row.beatmapMd5)) continue;
    const play = realmPlay(row);
    if (!play) { skipped++; continue; }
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
            fold(s.player) !== fold(play.player) || s.at !== play.at || s.total !== play.total ||
            (s.userId && s.userId !== play.userId) ||
            s.mirror !== play.mirror || Math.abs(s.acc - play.acc) > 1e-9)
          throw Error('回放与成绩不一致。');
        play.replayFile = replay;
      } catch (error) {
        signal?.throwIfAborted();
        unverified++;
      }
    }
  }
  if (skipped) warnings.push('已跳过 ' + skipped + ' 条缺少玩家名、非四轨、未通过、已删除或无法按 V5 换算的成绩。');
  if (unverified) warnings.push(unverified + ' 个关联文件未通过校验，保留六档换算。');
  const result = {scores, chartFiles: [], deferred: [], warnings, excluded, realm: false};
  if (rest.length) {
    try {
      const other = await readHistory(rest, progress, {storyboards: marked, pending: [...wanted], deferAccounts: true});
      signal?.throwIfAborted();
      for (const score of other.scores) scores.push(score);
      result.chartFiles = other.chartFiles;
      result.deferred = other.deferred;
      for (const md5 of other.excluded ?? []) excluded.add(md5);
      warnings.push(...other.warnings);
    } catch (error) {
      signal?.throwIfAborted();
      if (!scores.length || error.name === 'AbortError') throw error;
      warnings.push('未导入附带文件。' + error.message);
    }
  }
  if (!scores.length && !result.chartFiles.length && !result.deferred?.length && !excluded.size)
    throw Error('未找到可用于 V5 的完整四轨成绩。');
  groupPlayers(scores, warnings);
  return result;
}
