import {catalogError, fetchCatalogBytes, withCatalogRetry} from '../../js/v5/catalog-retry.js?v=20270101b';
import {catalogIndex, lookupVersion, lookupSha256} from './v5-chart-flags.js?v=20270101b';

const release = '631439e90b61adbd3b8fe97c84360d7c4141fd0cee5785b166ed44827bb849b5';
const modelSha256 = '0c1166d61d886ed16be2cdaf6c6060d17ac9c313b60043dd985f52a9423a2c68';
const count = 22668, stride = 12, header = 44;
const json = bytes => JSON.parse(new TextDecoder().decode(bytes));

// Share in-flight reads, but allow a later visit to retry a failed download.
function lazy(load) {
  let pending;
  return () => pending ??= load().catch(error => { pending = undefined; throw error; });
}

async function read(filename, bytes, sha256) {
  const url = new URL('../data/' + filename, import.meta.url);
  url.searchParams.set('r', release);
  const options = {version:release, sha256, bytes};
  if (url.protocol === 'file:' && globalThis.process?.versions?.node) {
    const {readFile} = await import('node:fs/promises');
    options.fetch = async () => new Response(await readFile(url));
  }
  try {
    return await withCatalogRetry(signal => fetchCatalogBytes(url, {...options, signal}));
  } catch (error) {
    throw catalogError(undefined, error);
  }
}

const manifest = lazy(async () => {
  const m = json(await read('dan5-manifest.json', 1941, release));
  if (m.catalog_version_key !== lookupVersion || m.lookup_sha256 !== lookupSha256 ||
      m.count !== count || m.stride !== stride) throw Error('Incompatible dan catalog');
  return m;
});

export const loadDan5Model = lazy(async () => {
  const m = await manifest(), file = m.files['dan5-model.json'];
  if (file.raw_bytes !== 47445 || file.sha256 !== modelSha256) throw Error('Incompatible dan model release');
  const model = json(await read(file.filename, file.raw_bytes, file.sha256));
  if (model.catalog_version_key !== lookupVersion || model.schema !== m.schema)
    throw Error('Incompatible dan model');
  return model;
});

// A scan needs only the classifier. Reuse the catalog's precomputed geometry
// for known hashes, including plays at speeds absent from the rating grid.
export async function loadDan5Describer() {
  const [model, index, {describeDan5}] = await Promise.all([
    loadDan5Model(), catalogIndex().catch(() => null), import('./v5-dan5-geom.js?v=20270101b'),
  ]);
  return (bytes, md5) => {
    if (index?.official.has(md5)) return;
    try { return describeDan5(bytes, model.geom5); }
    catch { /* A bad description must not prevent the original chart import. */ }
  };
}

export const loadDan5Catalog = lazy(async () => {
  const m = await manifest(), file = m.files['catalog-dan5.bin.gz'];
  const [{gunzipSync}, packed, {md5Index, excluded, grid}] = await Promise.all([
    import('../../vendor/fflate/fflate.mjs'), read(file.filename, file.gzip_bytes, file.gzip_sha256),
    catalogIndex(),
  ]);
  const raw = gunzipSync(packed);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.length);
  const version = Array.from(raw.subarray(12, header), b => b.toString(16).padStart(2, '0')).join('');
  if (raw.length !== header + count * stride || md5Index.size !== count ||
      String.fromCharCode(...raw.subarray(0, 4)) !== 'DN51' || version !== lookupVersion ||
      view.getUint32(4, true) !== count || view.getUint32(8, true) !== stride)
    throw Error('Incompatible dan table');

  function get(md5) {
    const index = md5Index.get(md5?.toLowerCase());
    if (index == null) return;
    const p = header + stride * index;
    return {
      w: Array.from(raw.subarray(p, p + 5), n => n / 255),
      od: raw[p + 5] / 10, dur: view.getUint16(p + 6, true),
      lnFrac: raw[p + 8] / 255, vibro: raw[p + 9] / 255, songGroup: view.getUint16(p + 10, true),
    };
  }
  return {get, excluded, grid, md5Index};
});
