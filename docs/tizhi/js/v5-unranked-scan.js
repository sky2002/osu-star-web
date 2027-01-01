// Runs in the scanner Worker. Only screened chart metadata and File references
// leave this module. In particular, never buffer the contents of an entire pack.
import {waitForCatalog} from '../../js/v5/catalog-retry.js?v=20270101b';

const digest = /^[a-f\d]{64}$/i;
const magic = /^\s*osu file format v\d+/i;
const MiB = 1 << 20, maxChart = 16 * MiB, windowSize = 24;
const directory = path => path.replace(/[^/\\]+$/, '');
const open = item => item.getFile ? item.getFile() : item;
const slice = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());

function textDecoder(bytes) {
  const encoding = bytes[0] === 255 ? 'utf-16le' : bytes[0] === 254 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding);
}

// Most maps declare both fields in the first KiB. Bound the lookahead even
// for malformed headers, never guessing at a number cut at a slice boundary.
async function nativeHeader(file, buffer) {
  let decoder, mode, keys, tail = '';
  for (let pos = 0; pos < file.size;) {
    const end = pos + (pos ? 65536 : 4096);
    const bytes = buffer ? new Uint8Array(buffer, pos, Math.min(end, file.size) - pos)
      : await slice(file, pos, end);
    decoder ??= textDecoder(bytes);
    const text = tail + decoder.decode(bytes, {stream:end < file.size});
    if (!pos && !magic.test(text)) return false;
    const cut = end >= file.size ? text.length : Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    const head = text.slice(0, cut);
    mode ??= /^[ \t]*Mode[ \t]*:(.*)$/m.exec(head)?.[1].trim();
    keys ??= /^[ \t]*CircleSize[ \t]*:(.*)$/m.exec(head)?.[1].trim();
    if ((mode != null && mode !== '3') || (keys != null && Number(keys) !== 4)) return false;
    if (mode && keys) return true;
    if (/^[ \t]*\[HitObjects\]/m.test(head)) return false;
    tail = text.length - cut > 4096 ? '//' : text.slice(cut);
    pos = end;
  }
  return false;
}

// Match the same leading whitespace as the parser, without decoding media.
const signature = 'osu file format v';
function hasMagic(b) {
  const le = b[0] === 255 && b[1] === 254, be = b[0] === 254 && b[1] === 255;
  const step = le || be ? 2 : 1;
  let i = step === 2 ? 2 : 0;
  for (; i < b.length; i += step) {
    let c = b[i];
    if (le) c |= b[i+1] << 8;
    else if (be) c = c << 8 | b[i+1];
    else if (c >= 128) {
      // The non-ASCII whitespace code points use two or three UTF-8 bytes.
      if (c === 194 && b[i+1] === 160) { i++; continue; }
      if (c < 225 || c > 239 || b[i+1] >> 6 !== 2 || b[i+2] >> 6 !== 2) return false;
      c = (c & 15) << 12 | (b[i+1] & 63) << 6 | (b[i+2] & 63);
      i += 2;
    }
    if (c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0xfeff || c === 0x1680 ||
        (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f ||
        c === 0x205f || c === 0x3000) continue;
    if ((c | 32) !== 111) return false;
    break;
  }
  if (i + (signature.length + 1) * step > b.length) return false;
  if (be) i++;
  for (let j = 0; j <= signature.length; j++, i += step) {
    if (step === 2 && b[i + (be ? -1 : 1)]) return false;
    const c = b[i];
    if (j === signature.length) return c >= 48 && c <= 57;
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== signature.charCodeAt(j)) return false;
  }
}

async function prepare({item, hash, storyboard = false}) {
  const file = await open(item);
  if (!file.size || file.size > maxChart) return hash ? null : false;
  if (hash && !hasMagic(await slice(file, 0, 64))) return null;
  const bytes = file.size <= MiB ? await file.arrayBuffer() : null;
  if (!await nativeHeader(file, bytes)) return false;
  return {file, hash, storyboard, bytes};
}

async function verifyHash(bytes, hash) {
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return actual.every((value, i) => value === parseInt(hash.slice(i * 2, i * 2 + 2), 16));
}

async function subdir(parent, name) {
  try { return await parent.getDirectoryHandle(name); }
  catch (error) {
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') throw error;
    return null;
  }
}

// Both xx/x and x/xx prefix layouts occur. Cache only the small directory
// fan-out, never the potentially huge set of media file handles.
function hashLookup(root) {
  const buckets = new Map();
  async function bucket(xx) {
    for (const [a,b] of [[xx,xx[0]], [xx[0],xx]]) {
      const first = await subdir(root, a);
      const second = first && await subdir(first, b);
      if (second) return second;
    }
  }
  return async hash => {
    const xx = hash.slice(0, 2);
    if (!buckets.has(xx)) buckets.set(xx, bucket(xx));
    const folder = await buckets.get(xx);
    if (!folder) return null;
    try { return await folder.getFileHandle(hash); }
    catch (error) {
      if (error.name === 'NotAllowedError' || error.name === 'AbortError') throw error;
      return null;
    }
  };
}

function addresses(targets) {
  const known = new Map(), replayNames = new Set();
  for (const [id, target] of targets ?? []) {
    if (digest.test(target?.beatmapFileHash)) known.set(target.beatmapFileHash.toLowerCase(), id);
    for (const hash of target?.replayFileHashes ?? []) if (digest.test(hash)) replayNames.add(hash.toLowerCase());
  }
  return {known, replayNames, precise:targets && known.size === targets.size};
}

const pathOf = value => value.path || (value.file ?? value).webkitRelativePath || '';
const inSongs = value => /(?:^|[/\\])songs[/\\]/i.test(pathOf(value));

// Also runs on the page. Join sibling .osb flags before cloning: no paths,
// storyboards or unrequested precise-mode assets need to cross the boundary.
// The consumer requests the next part only after draining the current one.
export async function* fileParts(source, targets, checkpoint) {
  const {known, replayNames, precise} = addresses(targets);
  const storyboards = new Set(), replays = new Map(), direct = [];
  let hasMaps = false, n = 0;
  for (const value of source) {
    if (++n % 4096 === 0) await checkpoint();
    const file = value.file ?? value, name = file.name;
    if (/\.osb$/i.test(name) && file.size) storyboards.add(directory(pathOf(value)));
    else if (/\.osu$/i.test(name)) hasMaps = true;
    else if (name.length === 64 && (known.size || replayNames.size)) {
      const key = name.toLowerCase();
      // Keep linked replays under their own 64 MiB verification policy.
      if (replayNames.has(key)) replays.set(key, file);
      else if (known.has(key) && file.size && file.size <= maxChart && !inSongs(value)) direct.push(file);
    }
  }
  let part = [];
  for (const file of replays.values()) {
    part.push(file);
    if (part.length === 256) { yield part; part = []; }
  }
  for (const file of direct) {
    part.push(file);
    if (part.length === 256) { yield part; part = []; }
  }
  if (part.length) { yield part; part = []; }
  replays.clear();
  direct.length = 0;
  // A Songs/ selection remains usable even for a history with Realm links.
  if (precise && !hasMaps) return;
  for (const value of source) {
    if (++n % 4096 === 0) await checkpoint();
    const file = value.file ?? value, name = file.name;
    if (/\.osu$/i.test(name)) {
      if (!file.size || file.size > maxChart) continue;
      const storyboard = storyboards.size > 0 && storyboards.has(directory(pathOf(value)));
      part.push({file, storyboard});
    } else if (!precise && digest.test(name) && file.size && file.size <= maxChart) {
      const key = name.toLowerCase();
      if (known.has(key) || replayNames.has(key) || inSongs(value)) continue;
      part.push(file);
    }
    if (part.length === 256) { yield part; part = []; }
  }
  if (part.length) yield part;
}

/** source is a directory handle, a picker list or a stream of filtered parts.
 * targets maps MD5 to optional beatmapFileHash and replayFileHashes. A null
 * target list means all native 4K charts. onBatch supplies backpressure. */
export async function scanDirectory(source, {
  targets = null, signal, checkpoint = () => {}, onProgress = () => {}, onBatch = () => {}, forModel = false,
} = {}) {
  const stats = {visited:0, found:0, invalid:0, sv:0, sb:0, missing:targets?.size ?? 0};
  const {known, replayNames, precise} = addresses(targets);
  const seen = new Map(), addressed = new Set();
  const complete = () => targets != null && stats.missing <= 0;
  // Filtering a picker on the page does not need the binary parsers.
  await import('./scores-db.js?v=20270101b');
  await import('./osr-parser.js?v=20270101b');
  const {md5, parseMap} = globalThis.TZ;
  signal?.throwIfAborted();
  const describe = await waitForCatalog(import('./v5-dan5-catalog.js?v=20270101b')
    .then(module => module.loadDan5Describer()).catch(() => null), signal);
  let last = -Infinity, lookup, batch = [], queue = [];
  async function tick() {
    signal?.throwIfAborted();
    await checkpoint();
    signal?.throwIfAborted();
    if (performance.now() - last >= 120) {
      last = performance.now();
      onProgress({...stats});
    }
  }

  async function read({file, hash, storyboard, bytes}) {
    bytes ??= await file.arrayBuffer();
    // Avoid parsing/sorting hit objects for unrelated Songs/ maps.
    if (targets && !known.has(hash)) {
      const id = md5(bytes);
      if (!targets.has(id)) return;
      if (hash && digest.test(targets.get(id)?.beatmapFileHash)) return;
    }
    if (known.has(hash) && !await verifyHash(bytes, hash)) throw Error('谱面 SHA-256 不匹配。');
    const map = parseMap(bytes);
    const id = map.md5;
    if (known.has(hash) && known.get(hash) !== id) throw Error('谱面 MD5 不匹配。');
    const is_sb = storyboard || map.is_sb;
    // A later copy can reveal a previously unknown external storyboard.
    if (seen.has(id) && (!is_sb || seen.get(id))) return;
    const retract = seen.has(id);
    const chart = {md5:id, file, is_sv:map.is_sv, is_sb, title:map.title.slice(0, 256),
      version:map.difficulty.slice(0, 256).trimEnd(),
      n_obj:map.notes.length, n_ln:map.notes.reduce((n, note) => n + (note.end > note.time), 0)};
    if (retract) chart.retract = true;
    // Give the model the screened small-file snapshot, not a second disk
    // read or the original name. Large charts retain only file backing.
    if (forModel) chart.file = map.is_sv || is_sb ? null
      : new File([file.size <= MiB ? bytes : file], id + '.osu');
    const dan5 = !map.is_sv && !is_sb && describe?.(bytes, id);
    if (dan5) chart.dan5 = dan5;
    if (lookup && !map.is_sv && !is_sb) {
      for (const name of targets?.get(id)?.replayFileHashes ?? []) {
        if (!digest.test(name)) continue;
        await tick();
        const hash = name.toLowerCase();
        try {
          const item = await lookup(hash);
          if (item) (chart.replays ??= new Map()).set(hash, await open(item));
        } catch (error) {
          if (error.name === 'AbortError') throw error;
          // A missing replay leaves the original six-grade conversion usable.
        }
      }
    }
    if (!retract) {
      if (targets) stats.missing--;
      if (map.is_sv) stats.sv++;
    }
    seen.set(id, is_sb);
    if (is_sb) stats.sb++;
    return chart;
  }

  async function flush() {
    if (!batch.length) return;
    onProgress({...stats});
    await onBatch(batch);
    batch = [];
    last = performance.now();
  }
  async function drain() {
    if (!queue.length || complete()) return;
    await tick();
    const files = await Promise.all(queue.map(async entry => {
      if (!entry.item) {
        entry.item = await lookup(entry.hash);
        if (!entry.item) return null;
        addressed.add(entry.hash);
        stats.visited++;
      }
      try { return await prepare(entry); }
      catch (error) {
        if (error.name === 'AbortError' || error.name === 'NotAllowedError') throw error;
        return false;
      }
    }));
    queue = [];
    for (let i = 0; i < files.length && !complete(); i++) {
      const entry = files[i];
      files[i] = null;
      if (entry === null) continue;
      if (!entry) { stats.invalid++; continue; }
      await tick();
      let chart;
      try { chart = await read(entry); }
      catch (error) {
        if (error.name === 'AbortError' || error.name === 'NotAllowedError') throw error;
        stats.invalid++;
        continue;
      }
      stats.found++;
      if (chart) batch.push(chart);
      if (batch.length >= 8) await flush();
    }
    // A sparse match should not wait behind thousands of media files.
    if (batch.length) await flush();
  }
  async function enqueue(entry) {
    queue.push(entry);
    if (queue.length >= windowSize) await drain();
  }

  // Directory readers produce bounded pages. Only the single consumer below
  // touches the read window, deduplication state or outbound chart queue.
  async function* pages(folder, songs) {
    const maps = [];
    let children = [], hashes = [], storyboard = false;
    const entries = folder.values ? folder.values() : folder.entries();
    for await (const value of entries) {
      if (complete()) return;
      const item = Array.isArray(value) ? value[1] : value;
      if (item.kind === 'directory') {
        if (item.name !== '__MACOSX') children.push(pages(item, songs || /^songs$/i.test(item.name)));
        if (children.length === 12) { yield {children}; children = []; }
        continue;
      }
      if (++stats.visited % 64 === 0) await tick();
      if (/\.osb$/i.test(item.name) && item.size !== 0) storyboard = true;
      else if (/\.osu$/i.test(item.name)) maps.push(item);
      else if (!songs && digest.test(item.name)) {
        const hash = item.name.toLowerCase();
        if (!replayNames.has(hash) && !addressed.has(hash) && (!precise || known.has(hash))) {
          hashes.push({item, hash});
          if (hashes.length === windowSize) { yield {hashes}; hashes = []; }
        }
      }
    }
    // All siblings have been checked. Never open a stable media or .osb file.
    yield {children, hashes, maps, storyboard};
  }
  async function walk(songs) {
    const waiting = [pages(source, songs)], active = [];
    try {
      while (!complete() && (waiting.length || active.length)) {
        while (waiting.length && active.length < 12) {
          const reader = waiting.pop();
          active.push({reader, next:reader.next().catch(error => ({error}))});
        }
        const {reader, next} = active.shift();
        const {value, done, error} = await next;
        if (error) throw error;
        if (done) continue;
        const {children, hashes, maps, storyboard} = value;
        if (!maps) waiting.push(reader);
        if (children) for (let i = children.length - 1; i >= 0; --i) waiting.push(children[i]);
        for (const entry of hashes ?? []) {
          await enqueue(entry);
          if (complete()) return;
        }
        for (const item of maps ?? []) {
          await enqueue({item, storyboard});
          if (complete()) return;
        }
      }
    } finally {
      for (const {reader} of active) reader.return().catch(() => {});
      for (const reader of waiting) reader.return().catch(() => {});
    }
  }

  async function handles() {
    const songs = /^songs$/i.test(source.name);
    if (!songs && (known.size || replayNames.size) && source.getDirectoryHandle) {
      const files = /^files$/i.test(source.name) ? source : await subdir(source, 'files');
      lookup = hashLookup(files || source);
      for (const hash of known.keys()) await enqueue({hash});
      await drain();
      // A missing or substituted precise link never authorizes a media scan.
      if (complete() || (precise && (files || stats.visited))) return;
    }
    await walk(songs);
  }

  async function list() {
    const replays = new Map();
    lookup = hash => replays.get(hash);
    const parts = source[Symbol.asyncIterator] ? source : fileParts(source, targets, tick);
    for await (const part of parts) {
      for (const value of part) {
        stats.visited++;
        if (value.file) await enqueue({item:value.file, storyboard:value.storyboard});
        else {
          const hash = value.name.toLowerCase();
          if (replayNames.has(hash)) replays.set(hash, value);
          else await enqueue({item:value, hash});
        }
        if (complete()) return;
      }
      await drain();
      if (complete()) return;
    }
  }

  await tick();
  if (!targets || targets.size) {
    if (source.kind === 'directory' || source.getDirectoryHandle) await handles();
    else await list();
    await drain();
    await tick();
  }
  onProgress({...stats});
  return stats;
}
