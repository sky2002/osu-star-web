import { v1Windows } from './reader.js';

const outside = -1e20;
const tapValues = [0, 0, 1 / 6, 1 / 3, 2 / 3, 1, 1, 1, 2 / 3, 1 / 3, 1 / 6, 0];

export function ruleTable(od, rate, hit) {
  const w = v1Windows(od, rate, hit);
  const edges = w.slice().reverse().map(x => -(x + 0.5) / rate);
  edges.push(...w.slice(0, 3).map(x => (x + 0.5) / rate),
    (w[3] - 0.5) / rate, (w[3] - 0.5) / rate);
  const tap = Float32Array.from({ length: 402 }, (_, i) =>
    i === 401 ? 0 : tapValues[edges.filter(x => x < i - 200).length]);
  const roundEdge = x => Math.floor(x + 1e-6) + 0.5;
  const a = [1.2 * w[0], 1.1 * w[1], w[2], w[3]].map(roundEdge);
  const b = [2.4 * w[0], 2.2 * w[1], 2 * w[2], 2 * w[3]].map(roundEdge);
  return { w, a, b, rate, tap };
}

// All comparisons with integer judgement boundaries precede conversion to float32.
export function holdTable(duration, { w, a, b, rate }) {
  const start = Math.ceil(-w[4]), end = Math.ceil(w[3]) - 1;
  const values = new Float32Array(401 * 9).fill(outside);
  for (let k = 0; k < 401; k++) {
    const base = 9 * k, map = (k - 200) * rate;
    values[base + 2] = -1;
    if (map < -w[5] || map >= duration + w[3] ||
        (map > w[4] && duration <= 2 * w[4]) ||
        (map > w[4] + 1 && duration === 2 * w[4] + 1)) continue;
    const floor = map + 1 - duration;
    const pos = x => x >= floor ? x / rate : outside;
    const err = map < -w[4] ? Math.abs(duration - 1) : Math.abs(map);
    values[base] = pos(start - 1);
    values[base + 1] = pos(Math.max(end + 1, start) - 1);
    let limit = -1e4, late = 0;
    for (let g = 0; g < 4; g++) {
      if (err < a[g]) limit = Math.max(limit, b[g] - err);
      if (!g || (g === 1 && map > w[4] && duration > 2 * w[4])) continue;
      const lo = Math.max(start, Math.floor(-limit) + 1);
      const hi = Math.min(end, Math.ceil(limit) - 1);
      if (lo <= hi) {
        values[base + 2 * g + 1] = pos(hi);
        values[base + 2 * g + 2] = pos(lo - 1);
      }
      if (w[4] < limit) late += g === 3 ? 1 / 6 : 1 / 3;
    }
    values[base + 2] = late;
  }
  return values;
}

export function usefulLevels(grid, top) {
  const ordered = grid.slice(0, -1);
  if (grid.at(-1) !== top || !ordered.every((x, i) => i === 0 || x > ordered[i - 1])) {
    throw new Error('Unsupported grid');
  }
  const cross = ordered.findIndex(x => x >= top);
  return [...(cross > 0 ? ordered.slice(0, cross + 1) : ordered), top];
}

