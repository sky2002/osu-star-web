// mechanics-engine.js limits its replay and timing analysis to 0.50–2.00×.
// Keep the same integer-clock ScoreV1 decisions at the outer V5 rates. Only
// the six totals are needed here. All times remain in the original map clock.
function decide(s, t, w) {
  const error = Math.abs(s.press - s.start);
  if (!s.hold) {
    const index = s.held ? w.findIndex(limit => error <= limit) : -1;
    return index < 0 ? 5 : index;
  }
  s.grey = !s.held && t > s.start + w[4];
  if (t < s.start + w[4] && s.press === 0) return;
  if (t < s.end - w[4]) {
    if (!s.held) s.broken = true;
    return;
  }
  if (s.held && t < s.end + w[4]) return;
  const head = s.press < s.start - w[4] ? Math.abs(s.end - 1 - s.start) : error;
  const tail = s.held ? t : s.end - Math.abs(s.release - s.end);
  if (tail < s.end - w[4]) return 5;
  const total = head + Math.abs(tail - s.end);
  if (!s.broken && head <= w[0] * 1.2 && total <= w[0] * 2.4) return 0;
  if (!s.broken && head <= w[1] * 1.1 && total <= w[1] * 2.2) return 1;
  if (head <= w[2] && total <= w[2] * 2) return 2;
  if (head <= w[3] && total <= w[3] * 2) return 3;
  return 4;
}

export function wideRateCounts({frames, rate, mirror}, {mode, keys, od, notes}) {
  if (mode !== 3 || keys !== 4 || !notes?.length || !frames?.length) throw Error('需要原生 4K 谱面和按键帧。');
  if (!Number.isFinite(rate) || rate < .25 || rate > 4 || !Number.isFinite(od) || od < 0 || od > 10)
    throw Error('回放倍速或谱面 OD 无效。');
  const f = Math.fround, d = f(3 * f(10 - f(od)));
  const w = [16, ...[34,67,97,121,158].map(v => f(v + d))].map(v => Math.trunc(v * rate));
  let min = Infinity, max = -Infinity, observed = false;
  for (const frame of frames) {
    if (!Number.isSafeInteger(frame.time) || !Number.isInteger(frame.keys) || frame.keys < 0 || frame.keys > 15)
      throw Error('按键帧无效。');
    min = Math.min(min, frame.time);
    max = Math.max(max, frame.time);
    if (frame.observable !== false) observed = true;
  }
  const states = notes.map(({time, end, lane, hold}, i) => {
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(end) || !Number.isInteger(lane) ||
        lane < 0 || lane > 3 || end < time || i && time < notes[i - 1].time) throw Error('谱面物件无效。');
    max = Math.max(max, end);
    return {start: time, end, bit: 1 << (mirror ? 3 - lane : lane), hold: end > time || hold === true,
      press: 0, release: 0, held: false, grey: false, broken: false, final: false};
  });
  const last = max + 1000;
  if (!observed || !Number.isSafeInteger(last + 1000) || last - min > 21600000) throw Error('回放时钟范围无效。');
  const active = [], counts = Array(6).fill(0);
  let cursor = 0, previous = 0, high = -Infinity;
  function judge(s, t) {
    const grade = decide(s, t, w);
    if (grade === undefined) return;
    s.final = true;
    counts[grade]++;
  }
  function update(t, mask) {
    while (cursor < states.length && states[cursor].start - w[5] <= t) active.push(states[cursor++]);
    let blocked = 0, keep = 0;
    for (const s of active) {
      const {bit} = s;
      if (s.final) {
        if (s.start > t) blocked |= bit;
      } else if (!(blocked & bit) && t >= s.start - w[5]) {
        if (t >= s.end + w[3]) judge(s, t);
        else if (mask & bit) {
          if (previous & bit) {
            if (s.hold && s.held) blocked |= bit;
          } else if (!s.hold || !s.held) {
            s.held = true;
            s.press = t;
            blocked |= bit;
            if (!s.hold) judge(s, t);
          }
        } else if (s.hold && (s.held || !s.grey)) {
          if (s.held) { s.held = false; s.release = t; }
          judge(s, t);
        }
      }
      if (!s.final || s.start > t) active[keep++] = s;
    }
    active.length = keep;
    previous = mask;
  }
  // Preserve file order for backward frames. Between key changes, only note
  // boundaries can change a verdict. Two all-up ticks settle outstanding LNs.
  for (let i = 0; i < frames.length + 2; i++) {
    const t = frames[i]?.time ?? last + (i - frames.length) * 1000;
    let u = high + 1;
    while (i && u < t) {
      if (!active.length) {
        if (cursor >= states.length) break;
        u = Math.max(u, states[cursor].start - w[5]);
        if (u >= t) break;
      }
      update(u, previous);
      let next = cursor < states.length ? Math.min(t, states[cursor].start - w[5]) : t;
      for (const {start, end} of active) {
        for (const boundary of [start - w[5], start, start + w[4], start + w[4] + 1,
          end - w[4], end + w[3], end + w[4]]) {
          if (boundary > u) next = Math.min(next, boundary);
        }
      }
      u = Math.max(u + 1, next);
    }
    update(t, frames[i]?.keys ?? 0);
    high = Math.max(high, t);
  }
  if (counts.reduce((sum, n) => sum + n, 0) !== notes.length) throw Error('逐物件重判未能完成。');
  return counts;
}
