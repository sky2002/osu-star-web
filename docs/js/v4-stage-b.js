export function scratchBytes(n) {
  const base = n * 8 + 272 + 15002 * 4;
  const cache = 8*n + 1024 + 393216 + 256016;
  return base + Math.max(cache,12*n);
}
