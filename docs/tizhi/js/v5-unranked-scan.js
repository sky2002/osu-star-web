// Runs in the scanner Worker. Only screened chart metadata and File references
// leave this module. In particular, never buffer the contents of an entire pack.
import './scores-db.js';
import './osr-parser.js';

const {md5, parseMap} = globalThis.TZ;
const digest = /^[a-f\d]{64}$/i;
const magic = /^\s*osu file format v\d+/i;
const maxChart = 16 * 1024 * 1024; // Same admission limit as parseMap.
const directory = path => path.replace(/[^/\\]+$/, '');
const open = item => item.getFile ? item.getFile() : item;
const slice = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());

function textDecoder(bytes) {
  const encoding = bytes[0] === 255 ? 'utf-16le' : bytes[0] === 254 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding);
}

// Most maps declare both fields in the first KiB. Bound the lookahead even
// for malformed headers, never guessing at a number cut at a slice boundary.
async function nativeHeader(file) {
  let decoder, mode, keys, tail = '';
  for (let pos = 0; pos < file.size;) {
    const end = pos + (pos ? 65536 : 4096);
    const bytes = await slice(file, pos, end);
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

async function prepare({item, hash, storyboard = false}) {
  const file = await open(item);
  if (!file.size || file.size > maxChart) return hash ? null : false;
  if (hash) {
    const header = await slice(file, 0, 64);
    if (!magic.test(textDecoder(header).decode(header))) return null;
  }
  if (!await nativeHeader(file)) return false;
  // Parallelize small file reads only. Larger maps run one at a time.
  const bytes = file.size <= 1024 * 1024 ? await file.arrayBuffer() : null;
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

/** source is a directory handle or an input's File[] / {file,path}[].
 * targets maps MD5 to optional beatmapFileHash and replayFileHashes. A null
 * target list means all native 4K charts. onBatch supplies backpressure. */
export async function scanDirectory(source, {
  targets = null, signal, checkpoint = () => {}, onProgress = () => {}, onBatch = () => {},
} = {}) {
  const stats = {visited:0, found:0, invalid:0, sv:0, sb:0, missing:targets?.size ?? 0};
  const known = new Map(), replayNames = new Set(), seen = new Map();
  for (const [id, target] of targets ?? []) {
    if (digest.test(target?.beatmapFileHash)) known.set(target.beatmapFileHash.toLowerCase(), id);
    for (const hash of target?.replayFileHashes ?? []) if (digest.test(hash)) replayNames.add(hash.toLowerCase());
  }
  const precise = targets && known.size === targets.size;
  const describe = await import('./v5-dan5-catalog.js')
    .then(module => module.loadDan5Describer()).catch(() => null);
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
    if (!seen.has(id)) {
      if (targets) stats.missing--;
      if (map.is_sv) stats.sv++;
    }
    seen.set(id, is_sb);
    if (is_sb) stats.sb++;
    const chart = {md5:id, file, is_sv:map.is_sv, is_sb, title:map.title.slice(0, 256),
      version:map.difficulty.slice(0, 256).trimEnd(),
      n_obj:map.notes.length, n_ln:map.notes.reduce((n, note) => n + (note.end > note.time), 0)};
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
    return chart;
  }

  async function drain() {
    if (!queue.length) return;
    await tick();
    const files = await Promise.all(queue.map(async entry => {
      if (!entry.item) {
        entry.item = await lookup(entry.hash);
        if (!entry.item) return null;
        stats.visited++;
      }
      try { return await prepare(entry); }
      catch (error) {
        if (error.name === 'AbortError' || error.name === 'NotAllowedError') throw error;
        return false;
      }
    }));
    queue = [];
    for (const entry of files) {
      if (entry === null) continue; // Non-chart hash blob.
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
      if (batch.length >= 24) { await onBatch(batch); batch = []; }
    }
  }
  async function enqueue(entry) {
    queue.push(entry);
    if (queue.length >= 8) await drain();
  }
  function enqueueHash(item) {
    const hash = item.name.toLowerCase();
    if ((!precise || known.has(hash)) && !replayNames.has(hash)) return enqueue({item, hash});
  }

  async function walk(folder, songs = false) {
    // Keep only this set's .osu handles until we know whether a sibling .osb
    // exists. No getFile() or read of any stable media or storyboard.
    const maps = [];
    let storyboard = false;
    const entries = folder.values ? folder.values() : folder.entries();
    for await (const value of entries) {
      const item = Array.isArray(value) ? value[1] : value;
      if (item.kind === 'directory') {
        if (item.name !== '__MACOSX') await walk(item, songs || /^songs$/i.test(item.name));
        continue;
      }
      if (++stats.visited % 64 === 0) await tick();
      if (/\.osb$/i.test(item.name) && item.size !== 0) storyboard = true;
      else if (/\.osu$/i.test(item.name)) maps.push(item);
      else if (!songs && digest.test(item.name)) await enqueueHash(item);
    }
    for (const item of maps) await enqueue({item, storyboard});
  }

  async function handles() {
    const songs = /^songs$/i.test(source.name);
    if (!songs && (known.size || replayNames.size) && source.getDirectoryHandle) {
      const files = /^files$/i.test(source.name) ? source : await subdir(source, 'files');
      lookup = hashLookup(files || source);
      if (precise) {
        for (const hash of known.keys()) await enqueue({hash});
        await drain();
        // An explicit files/ root (or a renamed one with a hit) never needs
        // enumeration, including when some linked charts have been deleted.
        if (files || stats.visited) return;
      }
    }
    await walk(source, songs);
  }

  async function list() {
    const storyboards = new Set(), replays = new Map();
    const path = value => value.path || (value.file ?? value).webkitRelativePath || '';
    let n = 0;
    for (const value of source) {
      const file = value.file ?? value;
      if (/\.osb$/i.test(file.name) && file.size) storyboards.add(directory(path(value)));
      if (replayNames.size && replayNames.has(file.name.toLowerCase())) replays.set(file.name.toLowerCase(), file);
      if (++n % 512 === 0) await tick();
    }
    lookup = hash => replays.get(hash);
    for (const value of source) {
      if (++stats.visited % 128 === 0) await tick();
      const item = value.file ?? value;
      if (/\.osu$/i.test(item.name)) {
        await enqueue({item, storyboard:storyboards.has(directory(path(value)))});
      } else if (digest.test(item.name) && !/(?:^|[/\\])songs[/\\]/i.test(path(value))) {
        await enqueueHash(item);
      }
    }
  }

  await tick();
  if (!targets || targets.size) {
    if (source.kind === 'directory' || source.getDirectoryHandle) await handles();
    else await list();
    await drain();
    await tick();
    if (batch.length) await onBatch(batch);
  }
  onProgress({...stats});
  return stats;
}
