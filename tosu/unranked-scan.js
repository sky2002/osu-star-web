import { md5Hex } from './md5.js';

const decode = new TextDecoder();
const magic = /^\s*osu file format v\d+/i;
const maxSize = 16 * 1024 * 1024;
const byTime = (a, b) => a[0] - b[0] || a[1] - b[1];
const numeric = (a, b) => a - b;

// Match the journal's SV test at note heads. Green lines can compensate
// for BPM changes, and a red line resets any earlier scroll multiplier.
function isSV(times, red, green) {
  if (!red.length || (red.length === 1 && !green.length)) return false;
  red.sort(byTime);
  green.sort(byTime);
  times.sort(numeric);
  let r = 0, g = -1;
  for (let i = 0; i < times.length; i++) {
    while (r + 1 < red.length && red[r + 1][0] <= times[i]) r++;
    while (g + 1 < green.length && green[g + 1][0] <= times[i]) g++;
    const scale = g >= 0 && green[g][0] >= red[r][0] ? green[g][1] : 1;
    times[i] = Math.log(Math.min(100, Math.max(.01, scale)) * 60000 / red[r][1]);
  }
  times.sort(numeric);
  const n = times.length, median = (times[(n - 1) >> 1] + times[n >> 1]) / 2;
  let outliers = 0;
  for (const speed of times) if (Math.abs(speed - median) > Math.log(1.1)) outliers++;
  return outliers > n * .1;
}

function regularChart(bytes) {
  const times = [], red = [], green = [];
  let section;
  for (const raw of decode.decode(bytes).split(/[\r\n]+/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('[')) section = line;
    else if (section === '[Events]' && !/^[ _]/.test(raw) && /^(Sprite|Animation|4|6)\s*,/i.test(line)) {
      return false;
    } else if (section === '[TimingPoints]') {
      const parts = line.split(','), time = Number(parts[0]), value = Number(parts[1]);
      if (!Number.isFinite(time) || !Number.isFinite(value)) continue;
      const type = Number(parts[6] ?? 1);
      if (type === 1 && value > 0) red.push([time, value]);
      if (type === 0 && value < 0) green.push([time, -100 / value]);
    } else if (section === '[HitObjects]') {
      const parts = line.split(',', 4);
      if (Number(parts[3]) & (1 | 128)) {
        if (!parts[2]?.trim() || !Number.isFinite(Number(parts[2]))) return false;
        times.push(Number(parts[2]));
      }
    }
  }
  return times.length && !isSV(times, red, green);
}

async function readChart(file, sniff, signal) {
  if (!file.size || file.size > maxSize) return;
  // Extensionless lazer assets include large media. Sniff only a few
  // bytes before asking the browser for even the first page.
  if (sniff && !magic.test(decode.decode(await file.slice(0, 64).arrayBuffer()))) return;
  for (let size = 4096; !signal?.aborted; size *= 4) {
    const prefix = await file.slice(0, size).arrayBuffer();
    const complete = size >= file.size;
    let text = decode.decode(prefix);
    if (!magic.test(text)) return;
    // Drop a partial last line. Long metadata can push Difficulty past 4 KiB.
    if (!complete) text = text.slice(0, Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1);
    const mode = /^[ \t]*Mode[ \t]*:[ \t]*([^\r\n]*)/m.exec(text)?.[1].trim();
    const keys = /^[ \t]*CircleSize[ \t]*:[ \t]*([^\r\n]*)/m.exec(text)?.[1].trim();
    if ((mode != null && mode !== '3') || (keys != null && Number(keys) !== 4)) return;
    if (mode && keys && !signal?.aborted) return complete ? prefix : file.arrayBuffer();
    if (complete || text.includes('[HitObjects]')) return;
  }
}

// Hold only this folder's chart handles until we know whether the pack
// contains an external storyboard. Media never needs a File or any bytes.
async function* walk(dir, lazer, signal, stats) {
  const charts = [];
  let storyboard = false;
  try {
    const entries = dir.values ? dir.values() : dir.entries();
    for await (const entry of entries) {
      if (signal?.aborted) return;
      const handle = Array.isArray(entry) ? entry[1] : entry;
      if (handle.kind === 'directory') yield* walk(handle, lazer, signal, stats);
      else if (lazer) yield handle;
      else if (/\.osu$/i.test(handle.name)) charts.push(handle);
      else if (!storyboard && /\.osb$/i.test(handle.name)) storyboard = (await handle.getFile()).size > 0;
    }
  } catch {
    stats.errors++;
    return;
  }
  if (storyboard) {
    stats.scanned += charts.length;
    stats.filtered += charts.length;
    stats.onScan?.();
  } else yield* charts;
}

function relativePath(source, i, file) {
  return (source.paths?.[i] || file.webkitRelativePath || '').replaceAll('\\', '/').toLowerCase();
}

// Chrome can drop webkitRelativePath on the way to a Worker. The picker
// sends a parallel array of paths. Neither files nor paths leave this run.
async function* listed(source, lazer, direct, signal, stats) {
  const files = source.files ?? source;
  const stories = new Set(), found = new Set();
  const folder = (i, file) => relativePath(source, i, file).replace(/[^/]+$/, '');
  if (!lazer) {
    for (let i = 0; i < files.length; i++) {
      if (signal?.aborted) return;
      if (i && i % 4096 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      if (/\.osb$/i.test(files[i].name) && files[i].size) stories.add(folder(i, files[i]));
    }
  }
  for (let i = 0; i < files.length; i++) {
    if (signal?.aborted) return;
    if (i && i % 4096 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    const file = files[i];
    if (direct) {
      const hash = file.name.toLowerCase();
      if (!direct.has(hash) || found.has(hash)) continue;
      const path = relativePath(source, i, file);
      const a = hash[0], b = hash.slice(0, 2);
      if (path.includes('/') && !('/' + path).endsWith('/' + b + '/' + a + '/' + hash) &&
          !('/' + path).endsWith('/' + a + '/' + b + '/' + hash)) continue;
      found.add(hash);
    } else if (!lazer) {
      if (!/\.osu$/i.test(file.name)) continue;
      if (stories.size && stories.has(folder(i, file))) {
        stats.scanned++;
        stats.filtered++;
        stats.onScan?.();
        continue;
      }
    }
    yield file;
    if (direct && found.size === direct.size) return;
  }
}

async function* locate(dir, direct, signal, stats) {
  // Only 16 + 256 prefixes per layout. Cache the handles (including
  // missing buckets) for this invocation so a large library opens each once.
  const buckets = new Map();
  function child(parent, name, path) {
    if (!buckets.has(path)) buckets.set(path, parent.getDirectoryHandle(name));
    return buckets.get(path);
  }
  for (const hash of direct.keys()) {
    const a = hash[0], b = hash.slice(0, 2);
    let handle;
    for (const [first, second] of [[b, a], [a, b]]) {
      if (signal?.aborted) return;
      try {
        const bucket = await child(dir, first, first);
        const nested = await child(bucket, second, first + '/' + second);
        if (signal?.aborted) return;
        handle = await nested.getFileHandle(hash);
        break;
      } catch { /* Also accept the alternate prefix order. */ }
    }
    if (handle) yield handle;
    else {
      stats.errors++;
      stats.onScan?.();
    }
  }
}

// The caller owns the directory authorization for this invocation only.
// targets contains one entry per cold MD5, regardless of play/rate count.
export async function* scanBeatmaps({ source, kind, targets, all = false, signal, stats, accept = () => true }) {
  const lazer = kind === 'lazer', directory = source.kind === 'directory';
  const direct = new Map(), pending = new Set(), seen = new Set();
  if (!all) for (const [md5, { hash }] of targets) {
    if (lazer && /^[a-f0-9]{64}$/.test(hash)) direct.set(hash, md5);
    else pending.add(md5);
  }
  for (const precise of [true, false]) {
    if (signal?.aborted || (precise ? !direct.size : !all && !pending.size)) continue;
    const stream = !directory ? listed(source, lazer, precise ? direct : null, signal, stats)
      : precise ? locate(source, direct, signal, stats) : walk(source, lazer, signal, stats);
    for await (const item of stream) {
      if (signal?.aborted) return;
      const hash = lazer && item.name.toLowerCase();
      if (lazer && !precise && (direct.has(hash) || hash.includes('.') && !hash.endsWith('.osu'))) continue;
      let match;
      try {
        stats.scanned++;
        const file = directory ? await item.getFile() : item;
        if (signal?.aborted) return;
        const bytes = await readChart(file, lazer && !precise, signal);
        if (signal?.aborted) return;
        if (!bytes) stats.filtered++;
        else {
          const md5 = md5Hex(new Uint8Array(bytes));
          if (precise && md5 !== direct.get(hash)) stats.errors++;
          else if (!seen.has(md5) && (all || precise || pending.delete(md5))) {
            seen.add(md5);
            if (accept(md5)) {
              if (regularChart(bytes)) match = { md5, bytes };
              else stats.filtered++;
            }
          }
        }
      } catch {
        stats.errors++;
      }
      stats.onScan?.();
      if (match && !signal?.aborted) yield match;
      if (signal?.aborted || (!all && !precise && !pending.size)) return;
    }
  }
}
