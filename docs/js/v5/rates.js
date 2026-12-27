// Curve anchors can include eighths (e.g. 0.625). The native UI uses hundredths.
// Never round a catalog entry onto a speed where the model wasn't evaluated.
const ticks = Array.from({length:376}, (_,i) => i+25);
const anchors = ticks.filter(t => t%25 === 0);
const medium = ticks.filter(t => t%5 === 0 && t%25 !== 0);
const fine = ticks.filter(t => t%5 !== 0);
export function missingRates(points) {
  const missing = t => !points.has(t/100);
  const broad = [...anchors,...medium].filter(missing);
  return { fine: !broad.length, rates: (broad.length ? broad : fine.filter(missing)).map(t=>t/100) };
}

export function selectableRates(rows) {
  return rows.map(x=>x.rate).filter(r=>Math.abs(r*100-Math.round(r*100))<1e-8).sort((a,b)=>a-b);
}

export function rateBounds(grid) {
  if (!grid || grid.length < 2) return {min:.25, max:4, step:.01};
  const step = grid[1] - grid[0];
  const uniform = grid.every((r,i) => Math.abs(r-grid[0]-i*step) < 1e-8);
  return {min:grid[0], max:grid.at(-1), step:uniform ? Number(step.toFixed(2)) : .01};
}

export function selectRate(input, supported, direction = 0) {
  const speed = Math.min(4, Math.max(.25, Math.round(input*100)/100));
  if (!supported?.length) return speed;
  if (direction > 0) return supported.find(r=>r >= speed) ?? supported.at(-1);
  if (direction < 0) return [...supported].reverse().find(r=>r <= speed) ?? supported[0];
  return supported.reduce((a,b)=> Math.abs(speed-a)<=Math.abs(speed-b) ? a : b);
}
