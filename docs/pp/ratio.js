import {catalogError, fetchCatalogBytes, withCatalogRetry} from '../js/v5/catalog-retry.js?v=20270101b';
import {estimateGapOffset} from '../js/v5/rates.js?v=20270101b';
export {
  G2C_COEFFS, chartGapCorrection, expectedGapG2c, convertV1G2c, expectedGap, convertV1,
} from '../js/v5/rates.js?v=20270101b';

const release = 'cbb5faad3a04617c0fb8fdd45db1fbb72d88ab595f080450fadd90f594cb26b4';
const versionKey = '17c90d0a0760ce241bf756b099e0034db74e8c5d4ca9f73844622fdc13179f61';
const count = 22668, stride = 40, header = 92;
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

// RS11 stores HT, NM and DT consecutively. Keep the packed rows in memory
// and decode only the requested speeds, even on hosts with unaligned views.
export function decodeRatioS1(raw, scales) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.length !== header + count * stride || String.fromCharCode(...raw.subarray(0, 4)) !== 'RS11' ||
      view.getUint32(4, true) !== count || view.getUint32(8, true) !== stride ||
      hex(raw.subarray(12, 44)) !== versionKey) throw Error('控彩表与 V5 目录版本不一致。');
  const scale = new Float64Array(6);
  for (let j = 0; j < 6; j++) {
    const value = view.getFloat64(44 + j * 8, true);
    if (!Number.isFinite(value) || value <= 0 || value !== scales[j]) throw Error('控彩表量化参数无效。');
    scale[j] = value;
  }
  const offsets = new Map();
  let last = 0;
  for (let at = header; at < raw.length; at += stride) {
    const bid = view.getUint32(at, true);
    if (bid <= last) throw Error('控彩表谱面编号无效。');
    offsets.set(bid, at + 4);
    last = bid;
  }
  function get(bid, modOrRate) {
    const offset = offsets.get(bid);
    if (offset == null) return null;
    const mod = typeof modOrRate === 'string' ? modOrRate.toLowerCase() : modOrRate;
    const index = mod === 'ht' || mod === .75 ? 0 : mod === 'nm' || mod === 1 ? 1 :
      mod === 'dt' || mod === 1.5 ? 2 : -1;
    if (index < 0) return null;
    const at = offset + index * 12;
    const six = new Float64Array(6);
    for (let j = 0; j < 6; j++) six[j] = view.getInt16(at + j * 2, true) * scale[j];
    return six;
  }
  return {versionKey, count, get};
}

export async function loadRatioS1({fetchImpl, timeoutMs, retries, retryDelayMs} = {}) {
  async function read(filename, bytes, sha256) {
    const url = new URL('./data/' + filename, import.meta.url);
    url.searchParams.set('r', release);
    const options = {version:release, bytes, sha256, fetch:fetchImpl};
    if (!fetchImpl && url.protocol === 'file:' && globalThis.process?.versions?.node) {
      const {readFile} = await import('node:fs/promises');
      options.fetch = async () => new Response(await readFile(url));
    }
    // Retry each pinned asset independently. A bad download must never turn
    // into a prediction without S1, even when the exact byte length matches.
    try {
      return await withCatalogRetry(signal => fetchCatalogBytes(url, {...options, signal}),
        {timeoutMs, retries, retryDelayMs});
    } catch (cause) {
      throw catalogError(undefined, cause);
    }
  }
  const bytes = await read('ratio-s1-manifest.json', 2354, release);
  const m = JSON.parse(new TextDecoder().decode(bytes));
  const filename = 'ratio-s1-int16.bin.gz', file = m.files[filename];
  if (m.schema !== 'ratio-s1/1' || m.catalog_version_key !== versionKey || m.count !== count ||
      m.stride !== stride || m.header_bytes !== header || m.scales.length !== 6 ||
      file.filename !== filename || file.raw_bytes !== header + count * stride) {
    throw Error('控彩表版本不一致，请重新加载。');
  }
  const [{gunzipSync}, packed] = await Promise.all([
    import('../vendor/fflate/fflate.mjs'), read(filename, file.gzip_bytes, file.gzip_sha256),
  ]);
  const raw = gunzipSync(packed);
  if (hex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))) !== file.raw_sha256) {
    throw Error('控彩表解压后 SHA-256 校验失败。');
  }
  return decodeRatioS1(raw, m.scales);
}

export const playedKey = (md5, rate) => md5.toLowerCase() + '@' + Math.round(rate * 100);

// PP only uses paired judgements on the exact ranked chart × rate in its loaded scope.
export function estimatePersonalDeltaU(plays, candidateByKey, client) {
  return estimateGapOffset(plays, client, ({md5, rate}) => {
    if (typeof md5 === 'string' && Number.isFinite(rate)) return candidateByKey.get(playedKey(md5, rate));
  });
}
