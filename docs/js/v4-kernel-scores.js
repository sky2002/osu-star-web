// Standalone WebAssembly binary for binary32 logits and binary64 normalization.
// Math.exp is imported so the scalar reference and Wasm share the same exponential.
const I = 0x7f, F = 0x7d, D = 0x7c;
function uint(n) {
  const bytes = [];
  do {
    const next = n & 127;
    n >>>= 7;
    bytes.push(next | (n ? 128 : 0));
  } while (n);
  return bytes;
}
function string(s) { return [...uint(s.length), ...Array.from(s, c => c.charCodeAt(0))]; }
function vector(xs) { return [...uint(xs.length), ...xs.flat()]; }
function section(id, payload) { return [id, ...uint(payload.length), ...payload]; }
function f64(x) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, x, true);
  return [0x44, ...bytes];
}
const get = n => [0x20, n], set = n => [0x21, n], ci = n => [0x41, n];
// score(a_ptr, b_ptr, n, t, scratch_ptr, output_ptr, mode) -> z
// mode 0 stores unnormalised head masses; 1 stores tail CDF; 2 sums tap scores.
// Keep the mode test outside the two inner loops by emitting three specializations.
function kernel(mode) {
  const a = 0, b = 1, n = 2, t = 3, scratch = 4, out = 5, weight = 6;
  const i = 7, max = 8, x = 9, z = 10, score = 11;
  const address = (base, shift) => [...get(base), ...get(i), ...ci(shift), 0x74, 0x6a];
  const f32load = base => [...address(base, 2), 0x2a, 2, 0];
  const f64load = base => [...address(base, 3), 0x2b, 3, 0];
  const store64 = (base, val) => [...address(base, 3), ...val, 0x39, 3, 0];
  const loop = body => [
    ...ci(0), ...set(i), 0x03, 0x40, ...body,
    ...get(i), ...ci(1), 0x6a, ...set(i), ...get(i), ...get(n), 0x49, 0x0d, 0, 0x0b,
  ];
  // The first probability before release is zero; write prefix[k] BEFORE adding k.
  let output;
  if (mode === 0) output = store64(out, get(x));
  if (mode === 1) output = store64(out, get(z));
  if (mode === 2) output = [
    ...get(i), ...get(n), ...ci(1), 0x6b, 0x49, 0x04, 0x40,
    ...get(score), ...get(x), ...f64load(weight), 0xa2, 0xa0, ...set(score), 0x0b,
  ];
  const body = [
    ...vector([[1, I], [4, D]]),
    ...f64(-Infinity), ...set(max),
    ...loop([
      ...f32load(a), ...get(t), ...f32load(b), 0x94, 0x92, 0xbb, ...set(x),
      ...store64(scratch, get(x)),
      ...get(x), ...get(max), 0x64, 0x04, 0x40, ...get(x), ...set(max), 0x0b,
    ]),
    ...loop([
      ...f64load(scratch), ...get(max), 0xa1, 0x10, 0, ...set(x),
      ...output, ...get(z), ...get(x), 0xa0, ...set(z),
    ]),
    ...(mode === 2 ? [...get(score), ...get(z), 0xa3] : get(z)), 0x0b,
  ];
  return [...uint(body.length), ...body];
}
let compiled;
function compile() {
  if (compiled) return compiled;
  const type = (inputs, returns) => [0x60, ...vector(inputs), ...vector(returns)];
  const types = [type([D], [D]), type([I, I, I, F, I, I, I], [D])];
  const imports = [
    [...string('m'), ...string('exp'), 0, 0],
    [...string('m'), ...string('memory'), 2, 0, 1],
  ];
  const exports = ['head', 'tail', 'tap'].map((name, i) => [...string(name), 0, i + 1]);
  compiled = new WebAssembly.Module(Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, vector(types)), ...section(2, vector(imports)),
    ...section(3, vector([1, 1, 1])), ...section(7, vector(exports)),
    ...section(10, vector([kernel(0), kernel(1), kernel(2)])),
  ]));
  return compiled;
}

export function wasmScoring(outputs, tap, P, Q) {
  const scratch = 0, head = Q * 8, tail = head + P * 8, weight = tail + (Q + 1) * 8;
  let bytes = weight + P * 8;
  const starts = {};
  for (const key of ['Ap', 'Bp', 'Ar', 'Br']) {
    starts[key] = bytes;
    bytes += outputs[key].length * 4;
  }
  if (bytes >= 2 ** 32) throw new RangeError('WASM score kernel exceeds its 32-bit address space');
  const memory = new WebAssembly.Memory({ initial: Math.ceil(bytes / 65536) });
  const { exports: fn } = new WebAssembly.Instance(compile(), { m: { memory, exp: Math.exp } });
  for (const key of Object.keys(starts)) {
    new Float32Array(memory.buffer, starts[key], outputs[key].length).set(outputs[key]);
  }
  new Float64Array(memory.buffer, weight, P).set(tap);
  const sum = new Float64Array(memory.buffer, tail, Q + 1);
  return {
    p: new Float64Array(memory.buffer, head, P), sum,
    tap(i, t) {
      const d = i * P * 4;
      return Math.fround(fn.tap(starts.Ap + d, starts.Bp + d, P, t, scratch, head, weight));
    },
    head(i, t) {
      const d = i * P * 4;
      return fn.head(starts.Ap + d, starts.Bp + d, P, t, scratch, head, weight);
    },
    tail(j, t) {
      const d = j * Q * 4;
      const z = fn.tail(starts.Ar + d, starts.Br + d, Q, t, scratch, tail, weight);
      sum[Q] = sum[Q - 1];
      return z;
    },
  };
}
