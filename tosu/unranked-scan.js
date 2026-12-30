import { md5Hex } from './md5.js';

const utf8 = new TextDecoder();
const utf16le = new TextDecoder('utf-16le'), utf16be = new TextDecoder('utf-16be');
const signature = 'osu file format v';
export const smallSize = 1024 * 1024;
const maxSize = 16 * smallSize;
const readBudget = 8 * smallSize, fileLimit = 16, dirLimit = 10;
const validSize = file => file.size > 0 && file.size <= maxSize;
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

function regularChart(bytes, decoder) {
  const times = [], red = [], green = [];
  let section, hasNotes = false, checkSpeed = false;
  const text = decoder.decode(bytes);
  // Avoid retaining an array of every line in a large chart.
  const newline = /[\r\n]+/g;
  let start = 0;
  while (start < text.length) {
    const end = newline.test(text) ? newline.lastIndex : text.length;
    const raw = text.slice(start, end);
    start = end;
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('[')) {
      section = line;
      if (section === '[HitObjects]') {
        checkSpeed = red.length > 1 || green.length > 0 || text.includes('[TimingPoints]', end);
      }
    } else if (section === '[Events]' && !/^[ _]/.test(raw) && /^(Sprite|Animation|4|6)\s*,/i.test(line)) {
      return false;
    } else if (section === '[TimingPoints]') {
      const parts = line.split(','), time = Number(parts[0]), value = Number(parts[1]);
      if (!Number.isFinite(time) || !Number.isFinite(value)) continue;
      const type = Number(parts[6] ?? 1);
      if (type === 1 && value > 0) red.push([time, value]);
      if (type === 0 && value < 0) green.push([time, -100 / value]);
    } else if (section === '[HitObjects]') {
      // Most lines are notes. Read only the timestamp and type, without
      // allocating arrays of columns for every object in the library.
      const x = line.indexOf(','), y = line.indexOf(',', x + 1), time = line.indexOf(',', y + 1);
      if (x < 0 || y < 0 || time < 0) continue;
      const type = line.indexOf(',', time + 1);
      if (!(Number(line.slice(time + 1, type < 0 ? undefined : type)) & (1 | 128))) continue;
      const value = line.slice(y + 1, time).trim();
      const ms = Number(value);
      if (!value || !Number.isFinite(ms)) return false;
      hasNotes = true;
      if (checkSpeed) times.push(ms);
    }
  }
  return hasNotes && (!times.length || !isSV(times, red, green));
}

// Only ASCII code units are valid in the signature. In particular, never
// decode a media blob or allocate a string/regexp to inspect its contents.
function chartEncoding(data) {
  let i = 0, step = 1, high = 0, decoder = utf8;
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) i = 3;
  else if (data[0] === 0xff && data[1] === 0xfe) {
    i = 2; step = 2; high = 1; decoder = utf16le;
  } else if (data[0] === 0xfe && data[1] === 0xff) {
    i = 3; step = 2; high = -1; decoder = utf16be;
  }
  for (; i < data.length; i += step) {
    if (high && data[i + high] !== 0) return;
    if (data[i] !== 32 && (data[i] < 9 || data[i] > 13)) break;
  }
  for (let j = 0; j < signature.length; j++, i += step) {
    if (high && data[i + high] !== 0) return;
    const c = data[i];
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== signature.charCodeAt(j)) return;
  }
  return decoder;
}

async function readChart(file, signal) {
  let bytes;
  if (file.size <= smallSize) bytes = await file.arrayBuffer();
  for (let size = 4096; !signal.aborted; size *= 4) {
    const complete = size >= file.size;
    const prefix = bytes ? new Uint8Array(bytes, 0, Math.min(size, file.size)) :
      new Uint8Array(complete ? await file.arrayBuffer() : await file.slice(0, size).arrayBuffer());
    if (signal.aborted) return;
    const decoder = chartEncoding(prefix);
    if (!decoder) return;
    let text = decoder.decode(prefix);
    if (!/^\s*osu file format v\d+/i.test(text)) return;
    // Drop a partial last line. Long metadata can push Difficulty past 4 KiB.
    if (!complete) text = text.slice(0, Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1);
    const mode = /^[ \t]*Mode[ \t]*:[ \t]*([^\r\n]*)/m.exec(text)?.[1].trim();
    const keys = /^[ \t]*CircleSize[ \t]*:[ \t]*([^\r\n]*)/m.exec(text)?.[1].trim();
    if ((mode != null && mode !== '3') || (keys != null && Number(keys) !== 4)) return;
    if (mode && keys) {
      bytes ??= complete ? prefix.buffer : await file.arrayBuffer();
      if (!signal.aborted) return { bytes, decoder, md5: md5Hex(new Uint8Array(bytes)) };
      return;
    }
    if (complete || text.includes('[HitObjects]')) return;
  }
}

// Hold only this folder's chart handles until we know whether the pack
// contains an external storyboard. Media never needs a File or any bytes.
async function* folder(dir, lazer, signal, stats) {
  const charts = [], children = [];
  let storyboard = false;
  try {
    const entries = dir.values ? dir.values() : dir.entries();
    for await (const entry of entries) {
      if (signal?.aborted) return;
      const handle = Array.isArray(entry) ? entry[1] : entry;
      if (handle.kind === 'directory') {
        children.push(handle);
        if (children.length === dirLimit) yield children.splice(0);
      } else if (lazer) yield handle;
      else if (/\.osu$/i.test(handle.name)) charts.push(handle);
      else if (!storyboard && /\.osb$/i.test(handle.name)) storyboard = (await handle.getFile()).size > 0;
    }
  } catch {
    if (!signal.aborted) stats.errors++;
    return;
  }
  if (signal.aborted) return;
  if (children.length) yield children;
  if (signal.aborted) return;
  if (storyboard) {
    stats.scanned += charts.length;
    stats.filtered += charts.length;
    stats.onScan?.();
  } else for (const chart of charts) {
    if (signal.aborted) return;
    yield chart;
  }
}

// Advance at most ten folders at once. Suspend parents while processing a
// group of children so a wide Songs root never becomes a list of all sets.
async function* walk(root, lazer, signal, stats) {
  const stack = [folder(root, lazer, signal, stats)];
  try {
    while (stack.length && !signal.aborted) {
      const readers = stack.slice(-dirLimit);
      const entries = await Promise.all(readers.map(reader => reader.next()));
      stack.length -= readers.length;
      const children = [];
      for (let i = 0; i < entries.length; i++) {
        const { done, value } = entries[i];
        if (done) continue;
        stack.push(readers[i]);
        if (Array.isArray(value)) children.push(...value);
      }
      for (const dir of children) stack.push(folder(dir, lazer, signal, stats));
      for (const { done, value } of entries) {
        if (signal.aborted) return;
        if (!done && !Array.isArray(value)) yield value;
      }
    }
  } finally {
    for (const reader of stack) reader.return();
  }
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
  if (direct) {
    // One pass over names. Only exact, correctly bucketed matches ever
    // occupy a read slot. Stop enumerating as soon as every hash is present.
    for (let i = 0; i < files.length && !signal.aborted; i++) {
      if (i && i % 4096 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      if (signal.aborted) return;
      const file = files[i];
      const hash = file.name.toLowerCase();
      if (!direct.has(hash) || found.has(hash) || !validSize(file)) continue;
      const path = relativePath(source, i, file);
      const a = hash[0], b = hash.slice(0, 2);
      if (path.includes('/') && !('/' + path).endsWith('/' + b + '/' + a + '/' + hash) &&
          !('/' + path).endsWith('/' + a + '/' + b + '/' + hash)) continue;
      found.add(hash);
      yield file;
      if (found.size === direct.size) return;
    }
    return;
  }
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
    if (!validSize(file)) continue;
    if (!lazer) {
      if (!/\.osu$/i.test(file.name)) continue;
      if (stories.size && stories.has(folder(i, file))) {
        stats.scanned++;
        stats.filtered++;
        stats.onScan?.();
        continue;
      }
    }
    yield file;
  }
}

function locate(dir, signal) {
  // Only 16 + 256 prefixes per layout. Cache the handles (including
  // missing buckets) for this invocation so a large library opens each once.
  const buckets = new Map();
  function child(parent, name, path) {
    if (!buckets.has(path)) buckets.set(path, parent.getDirectoryHandle(name));
    return buckets.get(path);
  }
  return async hash => {
    const a = hash[0], b = hash.slice(0, 2);
    for (const [first, second] of [[b, a], [a, b]]) {
      if (signal.aborted) return;
      try {
        const bucket = await child(dir, first, first);
        if (signal.aborted) return;
        const nested = await child(bucket, second, first + '/' + second);
        if (signal.aborted) return;
        return await nested.getFileHandle(hash);
      } catch { /* Also accept the alternate prefix order. */ }
    }
    if (!signal.aborted) throw Error('Missing beatmap');
  };
}

// Opening a handle and sniffing media need a slot but no chart buffer.
// Reserve bytes before the full read, including while waiting for the
// consumer. A large chart takes the whole budget and runs alone.
async function* prefetch(stream, locateHash, direct, lazer, precise, signal, stats) {
  const waiting = [], ready = [];
  let opening = 0, reading = 0, used = 0, exhausted = false, wake;
  let initial = !precise, started = false;
  const notify = () => wake?.();
  signal.addEventListener('abort', notify);
  async function open() {
    try {
      // A media miss can reuse this slot immediately without waking the
      // chart consumer or allocating another task for the next blob.
      do {
        const { done, value } = await stream.next();
        if (done) exhausted = true;
        if (done || signal.aborted) return;
        const handle = locateHash ? await locateHash(value) : value;
        if (signal.aborted) return;
        const hash = lazer && (locateHash ? value : handle.name);
        const sniff = lazer && !precise && !hash.includes('.');
        if (lazer && !precise && ((direct.size && direct.has(hash.toLowerCase())) ||
            (!sniff && !hash.toLowerCase().endsWith('.osu')))) continue;
        const file = handle.getFile ? await handle.getFile() : handle;
        if (signal.aborted || !validSize(file)) continue;
        stats.scanned++;
        if (sniff) {
          const head = await file.slice(0, 64).arrayBuffer();
          if (signal.aborted) return;
          if (!chartEncoding(new Uint8Array(head))) {
            stats.filtered++;
            stats.onScan?.();
            continue;
          }
        }
        waiting.push({ file, hash: precise && hash.toLowerCase(), cost: file.size > smallSize ? readBudget : file.size });
        return;
      } while (!initial && !exhausted && !signal.aborted);
    } catch {
      if (!signal.aborted) stats.errors++;
    } finally {
      opening--;
      if (!signal.aborted) stats.onScan?.();
      notify();
    }
  }

  async function read({ file, hash, cost }) {
    let chart;
    try {
      chart = await readChart(file, signal);
      if (!signal.aborted && !chart) stats.filtered++;
    } catch {
      if (!signal.aborted) stats.errors++;
    } finally {
      reading--;
      if (chart && !signal.aborted) ready.push({ chart, hash, cost });
      else used -= cost;
      notify();
    }
  }

  // Start fallback scans with a short probe for nearby targets. Once
  // consumed, fill the normal window even when most files are media.
  try {
    while (!signal.aborted) {
      if (ready.length) {
        const result = ready.shift();
        used -= result.cost;
        yield result;
        continue;
      }
      if (!opening && !reading && !waiting.length && exhausted) return;
      const slots = fileLimit - opening - reading - waiting.length;
      if (started && slots === fileLimit) initial = false;
      if (!exhausted && (!initial || !started)) {
        const count = initial ? 2 : slots;
        started = true;
        for (let i = 0; i < count; i++) {
          opening++;
          open();
        }
      }
      while (waiting.length && used + waiting[0].cost <= readBudget) {
        const job = waiting.shift();
        used += job.cost;
        reading++;
        read(job);
      }
      if (!signal.aborted) await new Promise(resolve => { wake = resolve; });
    }
  } finally {
    signal.removeEventListener('abort', notify);
    waiting.length = ready.length = 0;
    stream.return?.();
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
  if (signal?.aborted) return;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const local = controller.signal;
  signal?.addEventListener('abort', stop);
  try {
    for (const precise of [true, false]) {
      if (local.aborted || (precise ? !direct.size : !all && !pending.size)) continue;
      const locateHash = directory && precise ? locate(source, local) : null;
      const stream = !directory ? listed(source, lazer, precise ? direct : null, local, stats)
        : precise ? direct.keys() : walk(source, lazer, local, stats);
      for await (const { chart, hash } of prefetch(stream, locateHash, direct, lazer, precise, local, stats)) {
        if (local.aborted) return;
        const { md5, bytes, decoder } = chart;
        let match;
        try {
          if (precise && md5 !== direct.get(hash)) stats.errors++;
          else if (!seen.has(md5) && (all || precise || pending.delete(md5))) {
            seen.add(md5);
            if (accept(md5)) {
              if (regularChart(bytes, decoder)) match = { md5, bytes };
              else stats.filtered++;
            }
          }
        } catch {
          stats.errors++;
        }
        stats.onScan?.();
        if (local.aborted) return;
        if (!all && !precise && !pending.size) stop();
        if (match) yield match;
        if (local.aborted) return;
      }
    }
  } finally {
    stop();
    signal?.removeEventListener('abort', stop);
  }
}
