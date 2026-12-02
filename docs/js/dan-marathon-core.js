import { danEstimate } from './dan-estimate.js';
import { fmtTime } from './ui-lib.js';
import { decodeOsu, loadChart } from './osu.js';

export const TARGETS = { v1: '96% ScoreV1', v2: '97% ScoreV2' };
export const LIMIT = 8;
export const FORMULA = '多曲联排参考估星，非实谱拼接模型直接读数。先按有效时长加权平均，再与难度最高四分之一时长的均值各取一半。';
const axes = {
  jack_chord_mid: '常规多押叠', jack_vibro_110: '振指', jack_anchor_long: '长轴叠',
  stream_total: '单押乱', chordstream_all: '多押切', ln_inverse_or_hold: '反面与全按长条',
  ln_release_open: '独立松手', ln_lock_shield: '锁指',
};
const fineNames = {
  jack_sparse_chord: '稀疏多押叠', jack_anchor_slow: '慢速轴叠', jack_anchor_long: '长轴叠',
  jack_chord_low: '低密度多押叠', jack_chord_mid: '常规多押叠', jack_chord_high: '高密度多押叠',
  jack_vibro_110: '振指', tech_minijack_flow: '小叠衔接', tech_roll_stair: '楼梯与轮指',
  ln_inverse_or_hold: '反面与全按长条', ln_lock_shield: '锁指盾', ln_release_open: '独立松手',
  stream_pure: '单押乱', chordstream_all: '多押切', ln_density_chord: '密集多押长条',
  timing_irregularity: '不规则节奏',
};
export const titleOf = track => track.header.title || track.name;
export const starText = value => Number.isFinite(value) ? value.toFixed(2) + '★' : '暂无';
export function moveTrack(tracks, from, to) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || !tracks[from] || !tracks[to]) return tracks;
  const next = tracks.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
export function removeTracks(tracks, ids) { return tracks.filter(track => !ids.has(track.id)); }

export function withDensity(track, result, rate) {
  if (Number.isFinite(result.features?.nps) && Number.isFinite(result.features?.nps_max_1000)) return result;
  const { notes } = loadChart(decodeOsu(track.bytes));
  let first = 0, peak = 0;
  for (let i = 0; i < notes.length; i++) {
    while (notes[i][0] - notes[first][0] >= 1000 * rate) first++;
    peak = Math.max(peak, i - first + 1);
  }
  return { ...result, features: { ...result.features, nps: notes.length / Math.max(0.001, result.durationS), nps_max_1000: peak } };
}

export async function runTracks(tracks, options, score, progress) {
  if (tracks.length < 2 || tracks.length > LIMIT) throw Error('请选择 2 至 8 首曲目。');
  const results = [];
  progress?.(0, tracks.length);
  for (const track of tracks) {
    options.signal?.throwIfAborted();
    const result = await score(track, options);
    options.signal?.throwIfAborted();
    if (!Number.isFinite(result?.star)) throw Error(titleOf(track) + '缺少总星数。');
    if (options.target === 'v2' && !Number.isFinite(result.v2?.star)) {
      throw Error(titleOf(track) + '缺少 97% ScoreV2 读数。');
    }
    results.push(result);
    progress?.(results.length, tracks.length);
  }
  return results;
}

function rowOf(track, result, target) {
  const weights = Object.keys(axes).map(key => {
    const value = result.multidim?.axes?.find(a => a.axis === key)?.n;
    return Number.isFinite(value) && value > 0 ? value : 0;
  });
  const sum = weights.reduce((a, b) => a + b, 0);
  const mix = sum > 0 ? weights.map(v => v / sum) : null;
  const main = mix ? Object.values(axes)[mix.indexOf(Math.max(...mix))] : '暂无';
  const features = result.multidim?.profile?.features || {};
  const fine = Object.keys(fineNames).filter(k => Number.isFinite(features[k]) && features[k] > 0)
    .sort((a, b) => features[b] - features[a]).slice(0, 2).map(k => fineNames[k]).join('、') || '暂无';
  const duration = result.durationS;
  if (!Number.isFinite(duration) || duration <= 0) throw Error(titleOf(track) + '缺少有效时长。');
  return { track, result, title: titleOf(track), main, fine, mix, duration,
    base: result.star, target: target === 'v2' ? result.v2?.star : result.star,
    averageNps: result.features?.nps, peakNps: result.features?.nps_max_1000,
    hardest: Number.isFinite(result.hardest?.star) ? result.hardest : null };
}

function weighted(rows, read) {
  if (!rows.every(row => Number.isFinite(read(row)))) return null;
  const duration = rows.reduce((sum, row) => sum + row.duration, 0);
  const average = rows.reduce((sum, row) => sum + row.duration * read(row), 0) / duration;
  let remaining = duration / 4, top = 0;
  for (const row of [...rows].sort((a, b) => read(b) - read(a))) {
    const time = Math.min(remaining, row.duration);
    top += time * read(row);
    remaining -= time;
    if (remaining <= 0) break;
  }
  return { average, estimate: (average + top / (duration / 4)) / 2 };
}

export function summarize(tracks, results, { target, rate }, references) {
  const rows = tracks.map((track, i) => rowOf(track, results[i], target));
  if (rows.length < 2) throw Error('联排至少需要两首曲目。');
  let time = 0, highest = rows[0], peak = null, change = null;
  for (const [index, row] of rows.entries()) {
    row.number = index + 1;
    row.start = time;
    time += row.duration;
    row.end = time;
    const segments = row.result.segments || [];
    row.points = segments.filter(s => Number.isFinite(s.startS) && Number.isFinite(s.endS))
      .map(s => ({ t: row.start + Math.min(row.duration, Math.max(0, (s.startS + s.endS) / 2)),
        star: s.star, sparse: s.sparse })).sort((a, b) => a.t - b.t);
    if (row.base > highest.base) highest = row;
    if (row.hardest && (!peak || row.hardest.star > peak.hardest.star)) peak = row;
    const prev = rows[index - 1];
    if (prev?.mix && row.mix && row.main !== prev.main) {
      const distance = row.mix.reduce((sum, x, i) => sum + Math.abs(x - prev.mix[i]), 0) / 2;
      if (!change || distance > change.distance) change = { prev, row, distance };
    }
  }
  const base = weighted(rows, r => r.base);
  const face = weighted(rows, r => r.result.v2?.star);
  const holdCount = rows.reduce((sum, r) => sum + (r.result.nLongNotes ?? r.track.header.nLongNotes ?? 0), 0);
  const count = rows.reduce((sum, r) => sum + (r.result.nNotes ?? r.track.header.nObjects ?? 0), 0);
  const refs = danEstimate({ ok: true, rate, star: base.estimate,
    reliable: rows.every(row => row.result.reliable !== false), v2: { star: face?.estimate },
    lnFrac: count > 0 ? holdCount / count : null }, references);
  return { rows, time, highest, peak, change, base, target, rate, line: target === 'v2' ? face : base, refs };
}

export function bottleneckLines(summary) {
  const { highest, peak, change, rows } = summary;
  const uncertainty = rows.some(r => !r.mix);
  const name = r => '第 ' + r.number + ' 首《' + r.title + '》';
  return [
    '总星最高的是' + name(highest) + '，为 ' + starText(highest.base) + '。',
    peak ? '最难 10 秒出现在' + name(peak) + '的 ' + fmtTime(peak.hardest.startS) + '–' +
      fmtTime(peak.hardest.endS) + '，达到 ' + starText(peak.hardest.star) + '。' : '本组曲目缺少分段读数。',
    change ? '键型切换最大的是' + name(change.prev) + '接' + name(change.row) +
      '，主导键型从' + change.prev.main + '换成' + change.row.main + '。' :
      uncertainty ? '已读出的相邻曲目中未找到主导键型变化，部分曲目缺少八类键型读数。' : '相邻曲目的主导键型一致。',
  ];
}
export function referenceLines({ refs, target }) {
  const lines = ['REFORM 整段 · ' + (refs?.rice?.text || '暂无'), 'REFORM 单曲 · ' + (refs?.single?.text || '暂无')];
  if (target === 'v2') lines.push('LN 整段 · ' + (refs?.face?.text || '暂无') + (refs?.face?.note ? '（' + refs.face.note + '）' : ''));
  return lines;
}
export function shareText(summary) {
  const { rows, time, rate, target, line } = summary;
  const lines = ['4K 段位联排 · ' + rows.length + ' 首 · ' + rate.toFixed(2) + '× · ' + TARGETS[target],
    '连打 ' + fmtTime(time) + '，目标参考估星 ' + starText(line?.estimate) + '。'];
  for (const [i, r] of rows.entries()) {
    const period = r.hardest ? fmtTime(r.hardest.startS) + '–' + fmtTime(r.hardest.endS) + ' ' + starText(r.hardest.star) : '暂无';
    lines.push((i + 1) + '. ' + r.title + (r.track.header.version ? ' [' + r.track.header.version + ']' : '') +
      ' · 总星 ' + starText(r.base) + (target === 'v2' ? ' · 目标 ' + starText(r.target) : '') +
      ' · ' + r.main + ' · 最难 10 秒 ' + period);
  }
  lines.push(...bottleneckLines(summary), ...referenceLines(summary), FORMULA);
  return lines.join('\n');
}
