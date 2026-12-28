// node tools/build-tosu.mjs [--dry-run] [--wasm-dir DIR] [--weights FILE] [--params FILE] [--dan FILE] [--lookup FILE]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, unzipSync, zipSync } from 'fflate';
import { buildDanScale } from '../tosu/card.js';
import { S17_BYTES, S17_SHA256 } from '../tosu/v5-adapter.js';
import { validateParams } from '../tosu/predictor.js';
import { LOOKUP_MANIFEST, openLookup } from '../tosu/lookup.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const src = path.join(root, 'tosu');
const modelDir = path.join(src, 'model');
const name = 'osu-star-tosu';
const params = 'frozen_v5_plugin_params.json';
const dan = 'dan-references-v5.json';
const lookup = 'lookup.bin.gz';
const realmReader = 'vendor/realm-reader.mjs';
const weights = 'weights_s17_g1_4ax_pub_fp32.bin';
const variants = ['ssm_v5_fp32_simd', 'ssm_v5_fp32_scalar'];
// Pin the web release's single-threaded glue/WASM pairs, including for
// explicit overrides. The text ABI also used by the plugin is unchanged.
const digests = {
  'ssm_v5_fp32_simd.mjs': '0b9249b743599eb132b90e7e17c5201442c8939129719497117599570d6f4efd',
  'ssm_v5_fp32_simd.wasm': 'da8c55e4393c606a0c89a39983352be9487d201fd4de4a63219c38214d5ed8cb',
  'ssm_v5_fp32_scalar.mjs': 'a619d43dd46cd4ff3389fa1ad0588dda4241fcc9476bed47bfd29e06e5cef82f',
  'ssm_v5_fp32_scalar.wasm': 'b21cd62dc64d757448a4c2ea393f900c24b4dd790f4acc4faa2ad7846a8f3d7e',
  [params]: 'e86e7802cd6ab1f8ab5c9a27a84062ccbd4bca3e47a98add928f80cc581980f2',
  [dan]: '24bdbb81f6ecd99598f4bf4abf3ead2ee03b02552e003e93e2784ecb31767fe6',
  [lookup]: LOOKUP_MANIFEST.files[lookup].sha256,
  // W19 lazer-realm-wasm-r1/dist/manifest.json, standalone JS reader.
  'realm-reader.mjs': '7209f7a6a053a2d8c3f80a189e9a1d3e9ee743d9e52ea8d3bc745adf84b533d2',
  [weights]: S17_SHA256,
};
const { values: args } = parseArgs({ options: {
  'dry-run': { type: 'boolean' }, 'wasm-dir': { type: 'string' },
  weights: { type: 'string' }, params: { type: 'string' }, dan: { type: 'string' }, lookup: { type: 'string' },
} });
const dry = args['dry-run'];
const wasmDir = args['wasm-dir'] ?? modelDir;
const files = new Map();
const referenced = new Set();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function addAsset(dest, source, label) {
  if (!fs.lstatSync(source).isFile()) throw Error(label + ' 必须为普通文件 ' + dest);
  const bytes = fs.readFileSync(source);
  if (sha256(bytes) !== digests[path.basename(dest)]) throw Error(label + ' SHA-256 与验收版不符 ' + dest);
  files.set(dest, bytes);
  return bytes;
}

// Check the Emscripten pair without executing code from the supplied directory.
function checkWasm(stem, glue, wasm) {
  const module = new WebAssembly.Module(wasm);
  const text = glue.toString('utf8');
  const exports = WebAssembly.Module.exports(module);
  for (const symbol of ['_ssm_create', '_ssm_destroy', '_ssm_infer', '_ssm_infer_detail',
    '_ssm_shrink', '_ssm_last_error', '_malloc', '_free']) {
    const binding = exports.some(x => x.kind === 'function' &&
      text.includes(`Module["${symbol}"]=wasmExports["${x.name}"]`));
    if (!binding) throw Error(stem + ' 缺少接口 ' + symbol);
  }
  for (const symbol of ['HEAPU8', 'HEAP32', 'HEAPF64', 'UTF8ToString']) {
    if (!text.includes(`Module["${symbol}"]`)) throw Error(stem + ' 缺少接口 ' + symbol);
  }
  if (/\b(?:PThread|pthread_create|SharedArrayBuffer)\b|new\s+Worker\s*\(/.test(text)) {
    throw Error(stem + ' 必须使用单线程版本');
  }
  if (WebAssembly.Module.imports(module).some(x => x.kind === 'memory') ||
      !exports.some(x => x.kind === 'memory')) {
    throw Error(stem + ' 必须导出自己的 WASM 内存');
  }
  // Section 5 of a validated module contains the memory vector. Bit 1 of
  // the limits flags marks shared memory, independent of symbol minification.
  let pos = 8;
  function u32() {
    let n = 0, shift = 0, byte;
    do {
      byte = wasm[pos++];
      n |= (byte & 127) << shift;
      shift += 7;
    } while (byte & 128);
    return n >>> 0;
  }
  while (pos < wasm.length) {
    const section = wasm[pos++];
    const size = u32();
    if (section === 5) {
      if (u32() !== 1 || (u32() & 2)) throw Error(stem + ' 必须使用一块非共享内存');
      break;
    }
    pos += size;
  }
}

async function loadAssets() {
  if (!fs.lstatSync(modelDir).isDirectory()) throw Error('model 必须为普通目录');
  const model = addAsset('model/' + weights, args.weights ?? path.join(modelDir, weights), 's17 权重');
  if (model.length !== S17_BYTES) throw Error('s17 权重大小与 V5 发布版不符');

  const config = addAsset(params, args.params ?? path.join(src, params), '预测参数');
  const text = config.toString('utf8').trimEnd();
  const raw = JSON.parse(text);
  validateParams(raw);
  // W4 hashes the exact UTF-8 object before the sha256 field is appended.
  const payload = text.replace(/,"sha256":"[a-f0-9]{64}"\}$/, '}');
  if (payload === text || raw.sha256 !== sha256(payload) || raw.weights_sha256 !== S17_SHA256) {
    throw Error('冻结预测参数校验失败，请核对 s17 权重版本与参数 SHA-256');
  }

  // Pin the web release's 95 ordered [id, z_dan_pub] pairs independently of
  // the full audited tier fits. A web build or checkout is never needed.
  const catalog = JSON.parse(addAsset(dan, args.dan ?? path.join(src, dan), '段位参照'));
  const anchors = [...catalog.groups.flatMap(group => group.entries), ...catalog.reformSingles.entries];
  const pairs = anchors.map(a => [a.id, a.z_dan_pub]);
  if (sha256(JSON.stringify(pairs)) !== '542a76d9342159aa08e2f8a0d5f061b83be1894e7b0d5a6bb0aa5619cdd5946d') {
    throw Error('段位参照与网页 s17 锚谱不一致');
  }
  const { audit } = catalog;
  if (catalog.provenance.weights_sha256.s17 !== S17_SHA256 || catalog.rate !== 1 || catalog.odSource !== 'file' ||
      audit.scored !== 95 || audit.expected !== 95 || Object.keys(audit.errors).length ||
      anchors.length !== 95 || new Set(anchors.map(a => a.md5)).size !== 95 ||
      anchors.some(a => !Number.isFinite(a.s17.z_dan_pub) || a.z_dan_pub !== a.s17.z_dan_pub)) {
    throw Error('段位参照必须包含 95 张独立的 s17 原速锚谱');
  }
  for (const group of ['reform', 'ln', 'reformSingles']) buildDanScale(catalog, group);

  for (const stem of variants) {
    const read = ext => addAsset('model/' + stem + ext, path.join(wasmDir, stem + ext), 'V5 WASM');
    checkWasm(stem, read('.mjs'), read('.wasm'));
  }
  const compressed = addAsset(lookup, args.lookup ?? path.join(src, lookup), 'V5 查表包');
  const rawLookup = gunzipSync(compressed), meta = LOOKUP_MANIFEST.files[lookup];
  if (rawLookup.length !== meta.raw_bytes || sha256(rawLookup) !== meta.raw_sha256) {
    throw Error('V5 查表包解压后 SHA-256 或大小不符');
  }
  const table = await openLookup(LOOKUP_MANIFEST, compressed);
  if (table.count !== 22668 || table.rates.length !== 7 || LOOKUP_MANIFEST.config.weights_sha256 !== S17_SHA256) {
    throw Error('V5 查表包必须为 s17 全量 22,668 谱、7 档倍速版本');
  }
}

// Check the signed-off module without executing it during a build.
function checkRealmReader(text) {
  const header = /\bexport\s+function\s+isRealmFileHeader\b/;
  const reader = /\bexport\s+async\s+function\s+readLazerClientRealm\b/;
  const imports = /\bimport\b\s*(?:[(*{'"]|[\w$]+\s*(?:,|\bfrom\b))|\bexport\s*(?:\{[^}]*\}|\*)\s*from\s*['"]/;
  const network = /\b(?:fetch|importScripts|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/;
  if (!header.test(text) || !reader.test(text) || imports.test(text) || network.test(text)) {
    throw Error('W19 需独立离线运行并导出 isRealmFileHeader 和 readLazerClientRealm');
  }
}

// Only the entry points and their local dependencies are eligible for release.
// Private profiles, development fixtures and unrelated files never enter the ZIP.
function collect(file) {
  referenced.add(file);
  if (files.has(file) || file === 'profile.json') return;
  if (file === realmReader || file === 'vendor/README.md') {
    // Only the pinned reader and its README belong in vendor/.
    const vendor = fs.lstatSync(path.join(src, 'vendor'), { throwIfNoEntry: false });
    if (vendor && !vendor.isDirectory()) throw Error('vendor 必须为普通目录');
  } else if (!/^(?:README\.md|metadata\.txt|[\w.-]+\.(?:html|css|js|svg))$/.test(file)) {
    throw Error('不支持的外部或非静态依赖 ' + file);
  }
  const source = path.join(src, file);
  if (file === realmReader) {
    const bytes = addAsset(file, source, 'W19');
    if (bytes.length !== 35284) throw Error('W19 读取器大小与发布版不符');
    checkRealmReader(bytes.toString('utf8'));
    return;
  }
  if (!fs.lstatSync(source).isFile()) throw Error('静态依赖必须为普通文件 ' + file);
  const bytes = fs.readFileSync(source);
  files.set(file, bytes);
  const text = bytes.toString('utf8');
  let refs;
  if (file.endsWith('.html')) refs = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  else if (file.endsWith('.css')) refs = /(?:url\(\s*|@import\s+)["']?([^"')\s]+)/gi;
  else if (file.endsWith('.js')) refs = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\b(?:fetch|new URL|new Worker)\s*\(\s*)['"]([^'"]+)['"]/g;
  else return;
  for (const [, ref] of text.matchAll(refs)) {
    if (ref.startsWith('#') || ref.startsWith('data:') || /^\/(?:files\/beatmap\/file|websocket\/v2)\b/.test(ref)) continue;
    collect(ref.split(/[?#]/)[0].replace(/^\.\//, ''));
  }
}

// W2's JSON includes inert beatmap citations. Check executable resources,
// including both Emscripten loaders, separately from documentation and data.
function checkOffline() {
  for (const [file, bytes] of files) {
    if (!referenced.has(file)) throw Error('入口未引用发布资源 ' + file);
    if (!/\.(?:m?js|html|css|svg)$/.test(file)) continue;
    const text = bytes.toString('utf8');
    if (/(?:https?|wss?):\/\/|["'`]\/\/[^\s"'`]/i.test(text)) throw Error('发现外部地址 ' + file);
    if (/\b(?:ort|onnx(?:runtime)?)\b/i.test(file + '\n' + text)) throw Error('发现旧版推理依赖 ' + file);
  }
}

function verifyEntry(file, bytes, label) {
  if (!bytes || bytes.length !== files.get(file).length || sha256(bytes) !== hashes.get(file)) {
    throw Error(label + ' SHA-256 或大小校验失败 ' + file);
  }
}

function writeRelease(zip) {
  const dist = path.join(root, 'dist');
  const out = path.join(dist, name);
  // Never remove stale output or package a player's hand-installed profile.
  for (const dest of [dist, out, out + '.zip']) {
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) throw Error('拒绝写入链接 ' + dest);
  }
  if (fs.existsSync(out)) {
    for (const entry of fs.readdirSync(out, { recursive: true })) {
      const stat = fs.lstatSync(path.join(out, entry));
      if ((entry === 'model' || entry === 'vendor') && stat.isDirectory()) continue;
      if (!files.has(entry.split(path.sep).join('/')) || !stat.isFile() || stat.nlink > 1) {
        throw Error('输出目录有额外文件，请先保留并移出 ' + entry);
      }
    }
  }
  fs.mkdirSync(path.join(out, 'model'), { recursive: true });
  fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });
  for (const [file, data] of files) fs.writeFileSync(path.join(out, file), data);
  fs.writeFileSync(out + '.zip', zip);
  for (const file of files.keys()) {
    verifyEntry(file, fs.readFileSync(path.join(out, file)), '目录写入');
  }
  if (sha256(fs.readFileSync(out + '.zip')) !== zipHash) throw Error('ZIP 写入 SHA-256 校验失败');
}

await loadAssets();
for (const entry of ['index.html', 'setup.html', 'README.md', 'metadata.txt', 'vendor/README.md']) collect(entry);
checkOffline();
for (const module of ['worker.js', 'v5-adapter.js', 'predictor.js', 'mods.js', 'db-worker.js', 'local-db.js',
  'lookup.js', 'unranked-panel.js', 'unranked-scan.js', 'unranked-cache.js', 'unranked-batch.js', realmReader]) {
  if (!files.has(module)) throw Error('入口未引用必需的模块 ' + module);
}
const entries = [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const hashes = new Map(entries.map(([file, data]) => [file, sha256(data)]));
const total = entries.reduce((n, [, data]) => n + data.length, 0);
const zip = zipSync(Object.fromEntries(entries.map(([file, data]) => [name + '/' + file, data])),
  { level: 9, mtime: new Date(2026, 11, 27) });
const zipHash = sha256(zip);
const restored = unzipSync(zip);
if (Object.keys(restored).length !== entries.length) throw Error('ZIP 文件数不符');
for (const [file] of entries) {
  verifyEntry(file, restored[name + '/' + file], 'ZIP 内容');
}
if (!dry) writeRelease(zip);
for (const [file, data] of entries) console.log(String(data.length).padStart(10), file);
console.log(dry ? 'DRY RUN' : 'dist/' + name + '.zip',
  files.size + ' files, ' + total + ' bytes, ZIP ' + zip.length + ' bytes (complete)');
console.log('ZIP SHA-256', zipHash);
