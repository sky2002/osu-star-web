const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b; };
const str = s => Buffer.concat([Buffer.of(11, Buffer.byteLength(s)), Buffer.from(s)]);
export const dbFile = bytes => new File([bytes], 'scores.db');
export const hashes = ['a'.repeat(32), 'b'.repeat(32)];
export const at = Date.UTC(2024, 0, 1);
// LZMA-alone with two on-time keypresses, shared by stable and lazer .osr fixtures.
export const replayFrames = Buffer.from('XQAAgAD//////////wAYHx8EWDEQ52a5oWsYeIAFZoDwNmL3sVCwyWDk4p7vPmHzq+P7JW8A', 'base64');
export function database({
  dbVersion = 20250101, firstVersion = 20201101, firstWidth = 8,
  version = 20201101, width = 8, player = '乙', id = 1,
} = {}) {
  const groups = hashes.map((hash, i) => Buffer.concat([
    str(hash), i32(1), Buffer.of(3), i32(i ? version : firstVersion), str(hash),
    str(player), str((i + id).toString(16).padStart(32, '0')),
    Buffer.of(9, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0),
    i32(910000), Buffer.of(10, 0, 0), i32(0), Buffer.of(0),
    i64(621355968000000000n + BigInt(at + i) * 10000n), i32(-1), Buffer.alloc(i ? width : firstWidth),
  ]));
  return Buffer.concat([i32(dbVersion), i32(groups.length), ...groups]);
}
export const full = database();
export const fields = [
  ['timestamp', full.length - 20, 8],
  ['replay length', full.length - 12, 4],
  ['online score ID', full.length - 8, 8],
];
