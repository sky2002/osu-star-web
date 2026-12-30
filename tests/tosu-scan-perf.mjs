// Run each case in a fresh process, before and after changing the scanner:
// node --expose-gc tests/tosu-scan-perf.mjs lazer
// node --expose-gc tests/tosu-scan-perf.mjs stable
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { scanBeatmaps } from '../tosu/unranked-scan.js';

const kind = process.argv[2];
assert.ok(['lazer', 'stable'].includes(kind) && global.gc, 'Use --expose-gc and specify lazer or stable');
const lazer = kind === 'lazer';
const chart = Buffer.from('osu file format v14\n[General]\nMode: 3\n[Difficulty]\nCircleSize:4\n' +
  'OverallDifficulty:8\n[HitObjects]\n' +
  Array.from({ length: 512 }, (_, i) => '64,192,' + (1000 + 123 * i) + ',1,0').join('\n') + '\n//00000000');
const media = Buffer.alloc(64, 0xff);
const name = i => lazer ? i.toString(16).padStart(64, '0') : i + '.osu';
let reads = 0, bytes = 0;
// Share the template only. Each simulated IPC returns fresh bytes, and
// stable charts have distinct checksums. No OS disk cache or WASM involved.
function file(i, isMedia) {
  const size = isMedia ? 2 ** 19 : chart.length;
  async function read(end) {
    reads++;
    bytes += end;
    await delay(1);
    const copy = new Uint8Array(end);
    copy.set((isMedia ? media : chart).subarray(0, end));
    if (!isMedia && i && end === size) new DataView(copy.buffer).setUint32(end - 4, i);
    return copy.buffer;
  }
  return { name: name(i), size, arrayBuffer: () => read(size),
    slice(start, end) {
      assert.equal(start, 0);
      return { arrayBuffer: () => read(Math.min(size, end)) };
    } };
}
const source = Array.from({ length: lazer ? 10000 : 5000 }, (_, i) => file(i + 1, lazer));
if (lazer) source.push(file(0, false));
const targets = new Map([[createHash('md5').update(chart).digest('hex'), {}]]);
const stats = { errors: 0, scanned: 0, filtered: 0 };
global.gc();
const rss = process.memoryUsage.rss();
const start = performance.now();
let found = 0;
for await (const chart of scanBeatmaps({ source, kind, targets, all: !lazer, stats })) found++;
const ms = Math.round(performance.now() - start);
const peakMiB = (process.resourceUsage().maxRSS * 1024 - rss) / 2 ** 20;
assert.equal(stats.errors, 0);
assert.equal(found, lazer ? 1 : 5000);
console.log({ node: process.version, kind, ms, peakMiB: +peakMiB.toFixed(2), reads, bytes, found });
