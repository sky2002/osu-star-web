import { md5Hex } from './md5.js';

// Runs inside the inference worker. Hash the original bytes (including BOM
// and newlines) before decoding or allocating the model.
export function inspectBeatmap(input, checksum) {
  return prepareBeatmap(input, checksum).objectCount;
}

export function prepareBeatmap(input, checksum) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (md5Hex(bytes) !== checksum.toLowerCase()) {
    throw Object.assign(new Error('谱面尚未同步，请重新选歌'), { code: 'md5' });
  }
  let section, mode, keys, od, count = 0;
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
    bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  const text = new TextDecoder(utf16).decode(bytes);
  for (const raw of text.split(/[\r\n]+/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('[')) section = line;
    else if (section === '[HitObjects]') count++;
    else if (section === '[General]' || section === '[Difficulty]') {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const key = line.slice(0, i).trim(), value = line.slice(i + 1).trim();
      if (key === 'Mode') mode = value;
      if (key === 'CircleSize') keys = Number(value);
      if (key === 'OverallDifficulty') od = value ? Number(value) : NaN;
    }
  }
  if (mode !== '3' || keys !== 4) throw new Error('只支持原生 osu!mania 4K 谱面');
  if (!count || !Number.isFinite(od)) throw new Error('谱面缺少物件或 OD');
  // The model reads UTF-8. Keep the original checksum for cache/score joins.
  return { objectCount: count, bytes: utf16 ? new TextEncoder().encode(text) : input };
}
