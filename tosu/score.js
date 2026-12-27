import { readMods } from './mods.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const code = value => value?.number ?? value;

export function playerName(frame) {
  return text(frame?.profile?.name);
}

export function isReplay(frame) {
  return [frame, frame?.state, frame?.play, frame?.resultsScreen].some(x =>
    x?.isReplay || x?.isWatchingReplay || x?.watchingReplay || x?.isSpectating || x?.spectating);
}

// A partial result may still fill in, but a contradiction invalidates even
// a complete candidate from an earlier frame of the same result screen.
export function hasResultConflict(frame, owner) {
  const rs = frame?.resultsScreen, play = frame?.play;
  const names = [playerName(frame), text(rs?.playerName), text(play?.playerName)];
  if (names.some(name => name && name !== owner) || isReplay(frame)) return true;
  return [frame, frame?.state, play, rs].some(x =>
    x?.failed || x?.isFailed || x?.passed === false || x?.rank === 'F' || x?.grade === 'F' ||
    x?.scoreV2 || x?.isScoreV2 || Number(x?.scoreVersion) === 2 ||
    (x?.mods && readMods(x.mods).acronyms?.some(ac => ac === 'V2' || ac === 'SV2')));
}

// osu!mania stable ScoreV1 gives MAX and 300 the same weight. Never fit the
// rounded accuracy field or combine incomplete counts with a previous frame.
function judgements(hits) {
  if (!hits || typeof hits !== 'object' || Array.isArray(hits)) return null;
  const values = ['geki', '300', 'katu', '100', '50', '0'].map(k => k in hits ? hits[k] : 0);
  if (!values.every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const total = values.reduce((a, b) => a + b, 0);
  if (!total || !Number.isSafeInteger(300 * total)) return null;
  const [max, great, good, ok, meh] = values;
  const acc = (300 * (max + great) + 200 * good + 100 * ok + 50 * meh) / (3 * total);
  return { acc, total, counts: values };
}

export function scoreV1Acc(hits) {
  return judgements(hits)?.acc ?? null;
}

function timestamp(raw, now) {
  const ms = typeof raw === 'number' ? raw * (raw < 1e11 ? 1000 : 1)
    : /^\d{4}-\d\d-\d\dT/.test(text(raw)) ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms <= now ? ms : null;
}

// Old bitmasks set DT alongside NC and SD alongside PF. Array order and
// those implied bits must not distinguish two observations of one score.
function fingerprintFor(checksum, mods, counts) {
  const names = new Set(mods.acronyms);
  if (names.has('NC')) names.delete('DT');
  if (names.has('PF')) names.delete('SD');
  return [checksum, mods.key, [...names].sort().join(','), counts.join(',')].join('#');
}

// The caller guards the 2 -> 7 transition and verifies that map, player and
// rate did not change. Pass the same arrival time for all frames of one result
// so a score without a server id or timestamp still has one identity.
export function readResult(frame, { objectCount, now = Date.now(), calibrating = false } = {}) {
  const client = text(frame?.client).toLowerCase();
  if (code(frame?.state) !== 7 || (client !== 'stable' && !(calibrating && client === 'lazer'))) return null;
  const owner = playerName(frame), bm = frame.beatmap, rs = frame.resultsScreen;
  if (!owner || !text(rs?.playerName) || hasResultConflict(frame, owner) || bm?.isConvert) return null;
  const checksum = text(bm?.checksum).toLowerCase();
  if (!/^[a-f\d]{32}$/.test(checksum)) return null;
  const modes = [code(bm.mode), code(rs.mode)].filter(m => m != null);
  if (!modes.length || modes.some(m => m !== 3)) return null;
  const keys = bm.stats?.cs?.original;
  if (keys != null && keys !== 4) return null;
  const mods = readMods(rs.mods ?? frame.play?.mods);
  if (!mods.ok || !mods.recordable) return null;
  const hits = rs.hits;
  const result = judgements(client === 'lazer' && hits && typeof hits === 'object' && ('perfect' in hits || 'great' in hits)
    ? { geki: hits.perfect ?? 0, 300: hits.great ?? 0, katu: hits.good ?? 0, 100: hits.ok ?? 0,
      50: hits.meh ?? 0, 0: hits.miss ?? 0 } : hits);
  if (!result) return null;
  const expected = objectCount ?? bm.stats?.objects?.total;
  if (expected != null && expected !== result.total) return null;
  const created = timestamp(rs.createdAt ?? rs.created_at ?? rs.timestamp, now);
  const at = created ?? now;
  const fingerprint = fingerprintFor(checksum, mods, result.counts);
  const scoreId = rs.scoreId ?? rs.score_id;
  const id = (Number.isSafeInteger(scoreId) && scoreId > 0) || /^[1-9]\d*$/.test(text(scoreId))
    ? `id:${String(scoreId).trim()}` : `${fingerprint}@${at}`;
  return { owner, checksum, rate: mods.rate, acc: result.acc, total: result.total,
    at, id, fingerprint, observedAt: created == null ? undefined : now };
}
