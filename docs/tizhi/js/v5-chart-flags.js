import {catalogError, fetchCatalogBytes, withCatalogRetry} from '../../js/v5/catalog-retry.js?v=20261231j';

// The public catalog returns ratings without the per-chart warning byte.
// Pin the W8 light table from model/catalog/manifest.json and reuse the
// catalog worker's cache key. No path or query depends on a player's MD5.
export const lookupVersion = '17c90d0a0760ce241bf756b099e0034db74e8c5d4ca9f73844622fdc13179f61';
export const lookupSha256 = '8daeb5c3c22ea6d4b9c8fde4a25d55c66e6cd56b17951b4d42f5e3bbde11cbeb';
const url = new URL('../../js/v5/model/catalog/lookup.bin.gz', import.meta.url);
url.searchParams.set('r', lookupVersion);
const digits = Array.from({length:256}, (_,i) => i.toString(16).padStart(2, '0'));
function hex(bytes) {
  let result = '';
  for (const b of bytes) result += digits[b];
  return result;
}

async function readIndex(signal) {
  const options = {
    version:lookupVersion, bytes:1709443, sha256:lookupSha256,
    signal,
  };
  if (url.protocol === 'file:' && globalThis.process?.versions?.node) {
    const {readFile} = await import('node:fs/promises');
    options.fetch = async () => new Response(await readFile(url));
  }
  const [{gunzipSync}, packed] = await Promise.all([
    import('../../vendor/fflate/fflate.mjs'), fetchCatalogBytes(url, options),
  ]);
  const bytes = gunzipSync(packed);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const count = view.getUint32(4, true), rates = view.getUint32(8, true);
  const start = 44 + 8 * rates, stride = 22 + 44 + 2 * rates;
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'V5L1' ||
      hex(bytes.subarray(12, 44)) !== lookupVersion || count !== 22668 || rates !== 7 ||
      start + count * stride !== bytes.length) throw Error('V5 目录谱面标记校验失败。');

  const excluded = new Set(), official = new Set(), md5Index = new Map();
  const grid = new Set(Array.from({length:rates}, (_,i) => view.getFloat64(44 + 8*i, true)));
  for (let p = start; p < bytes.length; p += stride) {
    // Bits 0–2 are SV / embedded storyboard / external .osb. Bit 7 is
    // a V5 parse failure. Bit 3 only concerns the earlier V4 model.
    const md5 = hex(bytes.subarray(p + 4, p + 20));
    md5Index.set(md5, (p - start) / stride);
    official.add(md5);
    if (bytes[p + 21] & 0x87) excluded.add(md5);
  }
  return {excluded, official, grid, md5Index};
}

let cached;
export async function catalogIndex() {
  return cached ??= withCatalogRetry(readIndex).catch(error => {
    cached = undefined;
    throw catalogError(undefined, error);
  });
}

export async function catalogExclusions() {
  return (await catalogIndex()).excluded;
}

// Catalog geometry covers every speed, but a lost difficulty reading can
// only be restored without the original file at an exact grid speed.
export function needsDan5Scan({md5, rate, rating}, index) {
  if (!Number.isFinite(rating?.star_pub) || !(rate >= .5 && rate <= 2) || index.excluded.has(md5)) return false;
  const known = index.md5Index.has(md5);
  if (known && index.grid.has(rate)) return false;
  return (!known && !rating.dan5) || !Number.isFinite(rating.z_dan_pub) ||
    !Number.isFinite(rating.s) || rating.s <= 0 || rating.v?.length !== 4 || !rating.v.every(Number.isFinite);
}
