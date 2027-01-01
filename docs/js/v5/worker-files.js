import { unzipSync } from '../../vendor/fflate/fflate.mjs';
import { md5Hex } from '../md5.js';
import { decodeText, isMania4K, parseOsuHeader } from '../ui-lib.js';

const MiB = 1024 * 1024;
const MAX_CHART = 32 * MiB;
const MAX_PACK = 256 * MiB;
const isChart = name => /\.osu$/i.test(name);
const ignore = name => /(?:^|[\\/])(?:__MACOSX[\\/]|\._)/.test(name);
const directoryOf = name => (name || '').split(/[\\/]/).slice(0, -1).join('/');
const joinPath = (...parts) => parts.join('/').split(/[\\/]/).filter(p => p && p !== '.').join('/');

export function chartRecord(bytes, id) {
  const data = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  if (!data.length || data.length > MAX_CHART) throw new Error('单谱为空或超过 32 MB');
  const h = parseOsuHeader(decodeText(data).replace(/\r(?!\n)/g, '\n'));
  if (!isMania4K(h) || !h.nObjects) throw new Error('请选择有物件的 osu!mania 4K 谱面');
  const md5 = md5Hex(data);
  const chart = {
    ...h, md5, chartId: id ?? md5, notes: h.nObjects, duration: h.durationS,
    n_obj: h.nObjects, n_ln: h.nLongNotes,
  };
  const index = [h.title, h.artist, h.creator, h.version, h.beatmapId, h.beatmapSetId, md5].join(' ').toLowerCase();
  return { chart, bytes: data, index, cache: new Map(), groups: new Set() };
}

// File picker, DataTransfer files, and transferable FileSystemHandles share one path.
async function* walk(entries, checkpoint, parent = '') {
  for await (const entry of entries) {
    // Yield even for a whole directory of unrelated assets.
    await checkpoint();
    const item = entry.kind ? entry : entry.file ?? entry;
    if (item.kind === 'directory') {
      if (!ignore(item.name + '/')) yield* walk(item.values(), checkpoint, joinPath(parent, item.name));
    } else if (/\.(osu|osz)$/i.test(item.name)) {
      const directory = parent || entry.directory || directoryOf(item.webkitRelativePath);
      if (!ignore(joinPath(directory, item.name))) yield { file: item, directory };
    }
  }
}

async function unpack(item, checkpoint) {
  const file = item.kind === 'file' ? await item.getFile() : item;
  await checkpoint();
  const single = isChart(file.name);
  if (file.size > (single ? MAX_CHART : MAX_PACK)) throw new Error('文件太大，请选择单张谱面或解压后的目录');
  const data = new Uint8Array(file.arrayBuffer ? await file.arrayBuffer() : file.bytes);
  await checkpoint();
  if (single) return [[file.name, data]];
  let total = 0;
  // Filter before inflate. Never allocate space for the audio, video or storyboard.
  return Object.entries(unzipSync(data, {
    filter({ name, originalSize, size, compression }) {
      if (!isChart(name) || ignore(name)) return false;
      const length = compression ? originalSize : size;
      total += length;
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_CHART || total > MAX_PACK) {
        throw new Error('曲包中谱面的解压体积超限');
      }
      return true;
    },
  }));
}

// Stage all valid entries before installing them so an interrupted import cannot
// leave a half-replaced collection or dispose charts still used by the page.
export async function collectCharts(files, { check, checkpoint, progress }, scope) {
  const records = new Map(), issues = [];
  // The journal alone needs the optional classifier. Directory scans already
  // describe their maps before handing them to the inference workers.
  const describe = scope === 'history' && await import('../../tizhi/js/v5-dan5-catalog.js?v=20270101b')
    .then(module => module.loadDan5Describer()).catch(() => null);
  let processed = 0, skipped = 0;
  function issue(name, error) {
    skipped++;
    if (issues.length < 5) issues.push(name + ' · ' + error.message);
  }
  for await (const { file, directory } of walk(files, checkpoint)) {
    let entries;
    try {
      entries = await unpack(file, checkpoint);
      if (!entries.length) issue(file.name, new Error('曲包内没有 .osu 文件'));
    } catch (error) {
      check();
      issue(file.name, error);
      continue;
    }
    const base = isChart(file.name) ? directory : joinPath(directory, file.name);
    for (const [name, data] of entries) {
      await checkpoint();
      try {
        const record = chartRecord(data);
        record.chart.packPath = joinPath(base, directoryOf(name));
        if (records.has(record.chart.md5)) skipped++;
        else {
          const dan5 = describe && describe(data, record.chart.md5);
          if (dan5) record.chart.dan5 = dan5;
          records.set(record.chart.md5, record);
        }
      } catch (error) {
        issue(name, error);
      }
      processed++;
      if (processed === 1 || processed % 32 === 0) progress({ processed, accepted: records.size, skipped });
    }
  }
  check();
  // Installation can reuse an existing chart by MD5. Report the current import's
  // paths in the same deduplicated order, independently of that resident cache.
  const packPaths = Array.from(records.values(), record => record.chart.packPath);
  progress({ processed, accepted: records.size, skipped, packPaths });
  return { records, skipped, issues };
}
