// W8 v5-catalog-r1/1, full-22668-r7-0fb78d9b4c8a-1798403986585667800.
// Only the compact lookup is needed. No requests for per-score MD5 shards.
const file = 'lookup.bin.gz';
export const LOOKUP_MANIFEST = Object.freeze({
  version_key: '17c90d0a0760ce241bf756b099e0034db74e8c5d4ca9f73844622fdc13179f61',
  count: 22668,
  config: Object.freeze({
    grid: Object.freeze([.5, .75, 1, 1.25, 1.5, 1.75, 2]),
    weights_sha256: 'da70da5a76bb01d3ec0caa6c230723e55676fc82a4dd4348d6ba640fa9537591',
  }),
  files: Object.freeze({
    [file]: Object.freeze({
      bytes: 1709443, raw_bytes: 1813540,
      sha256: '8daeb5c3c22ea6d4b9c8fde4a25d55c66e6cd56b17951b4d42f5e3bbde11cbeb',
      raw_sha256: '77113bd46b5db742ebff0f97b5d59fbe6194614c02ec1a408d4281984004dbb3',
    }),
  }),
});

const digits = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
function hex(bytes, offset, length) {
  let value = '';
  for (let i = offset; i < offset + length; i++) value += digits[bytes[i]];
  return value;
}

async function check(bytes, size, hash) {
  if (bytes.byteLength !== size) throw Error('V5 查表包大小不符');
  // Match the s17 loader on non-secure LAN origins without WebCrypto.
  // The build always verifies SHA-256, and layout/version checks always run.
  if (globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (hex(digest, 0, 32) !== hash) throw Error('V5 查表包 SHA-256 校验失败');
  }
}

// W8 V5L1. A caller supplying both an ID and a checksum must match both.
export async function openLookup(manifest, gzipBytes) {
  const meta = manifest.files[file];
  await check(gzipBytes, meta.bytes, meta.sha256);
  if (!globalThis.DecompressionStream) throw Error('当前浏览器不支持 gzip 解压，请使用新版 Chrome 或 Edge。');
  const stream = new Blob([gzipBytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return decode(manifest, await new Response(stream).arrayBuffer());
}

function decode(manifest, buffer) {
  const bytes = new Uint8Array(buffer), view = new DataView(buffer);
  const count = view.getUint32(4, true), n = view.getUint32(8, true);
  const stride = 66 + n * 2, start = 44 + n * 8;
  const version = hex(bytes, 12, 32);
  if (view.getUint32(0) !== 0x56354c31 || version !== manifest.version_key ||
      count !== manifest.count || n !== manifest.config.grid.length ||
      start + count * stride !== buffer.byteLength) throw Error('V5L1 查表包格式或版本不符');
  const rates = Array.from({ length: n }, (_, i) => view.getFloat64(44 + i * 8, true));
  if (rates.some((rate, i) => rate !== manifest.config.grid[i])) throw Error('V5 查表包倍速无效');
  const byId = new Map(), byMD5 = new Map();
  for (let pos = start; pos < buffer.byteLength; pos += stride) {
    byId.set(view.getUint32(pos, true), pos);
    byMD5.set(hex(bytes, pos + 4, 16), pos);
  }
  if (byId.size !== count || byMD5.size !== count) throw Error('V5 查表包谱面重复');

  function get({ beatmap_id, md5 }) {
    const pos = md5 == null ? byId.get(beatmap_id) : byMD5.get(md5.toLowerCase());
    if (pos == null || (beatmap_id != null && byId.get(beatmap_id) !== pos)) return null;
    const flags = view.getUint8(pos + 21);
    if (flags & 128) return null;
    const nm = Array.from({ length: 11 }, (_, i) => view.getFloat32(pos + 22 + i * 4, true));
    return {
      beatmap_id: view.getUint32(pos, true), md5: hex(bytes, pos + 4, 16),
      approved: view.getUint8(pos + 20), flags, nm,
      stars: rates.map((rate, i) => rate === 1 ? nm[0] : view.getUint16(pos + 66 + i * 2, true) / 1000),
    };
  }
  return { count, rates: Object.freeze(rates), version, get };
}

export async function loadLookup(fetchFile = globalThis.fetch) {
  const res = await fetchFile(new URL('./lookup.bin.gz', import.meta.url),
    { mode: 'same-origin', redirect: 'error' });
  if (!res.ok) throw Error('无法读取本地 lookup.bin.gz，请检查插件文件。');
  const bytes = await res.arrayBuffer();
  const meta = LOOKUP_MANIFEST.files[file];
  // Hosts setting Content-Encoding: gzip deliver already-inflated bytes.
  if (bytes.byteLength === meta.raw_bytes) {
    await check(bytes, meta.raw_bytes, meta.raw_sha256);
    return decode(LOOKUP_MANIFEST, bytes);
  }
  return openLookup(LOOKUP_MANIFEST, bytes);
}
