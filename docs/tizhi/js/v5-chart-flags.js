import {fetchCachedBytes} from '../../js/v5/wasm-loader.js';

// The public catalog returns ratings without the per-chart warning byte.
// Pin the W8 light table from model/catalog/manifest.json and reuse the
// catalog worker's cache key. No path or query depends on a player's MD5.
const version = '17c90d0a0760ce241bf756b099e0034db74e8c5d4ca9f73844622fdc13179f61';
const url = new URL('../../js/v5/model/catalog/lookup.bin.gz', import.meta.url);
url.searchParams.set('r', version);
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

async function readExclusions() {
  const options = {
    version, bytes: 1709443,
    sha256: '8daeb5c3c22ea6d4b9c8fde4a25d55c66e6cd56b17951b4d42f5e3bbde11cbeb',
    signal: AbortSignal.timeout(8000),
  };
  if (url.protocol === 'file:' && globalThis.process?.versions?.node) {
    const {readFile} = await import('node:fs/promises');
    options.fetch = async () => new Response(await readFile(url));
  }
  const [{gunzipSync}, packed] = await Promise.all([
    import('../../vendor/fflate/fflate.mjs'), fetchCachedBytes(url, options),
  ]);
  const bytes = gunzipSync(packed);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const count = view.getUint32(4, true), rates = view.getUint32(8, true);
  const start = 44 + 8 * rates, stride = 22 + 44 + 2 * rates;
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'V5L1' ||
      hex(bytes.subarray(12, 44)) !== version || count !== 22668 || rates !== 7 ||
      start + count * stride !== bytes.length) throw Error('V5 目录谱面标记校验失败。');

  const excluded = new Set();
  for (let p = start; p < bytes.length; p += stride) {
    // Bits 0–2 are SV / embedded storyboard / external .osb. Bit 7 is
    // a V5 parse failure. Bit 3 only concerns the earlier V4 model.
    if (bytes[p + 21] & 0x87) excluded.add(hex(bytes.subarray(p + 4, p + 20)));
  }
  return excluded;
}

let cached;
export async function catalogExclusions() {
  return cached ??= readExclusions().catch(error => {
    cached = undefined;
    throw error;
  });
}
