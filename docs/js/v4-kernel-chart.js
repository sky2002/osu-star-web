import { chartLayout } from './v4-stage-layout.js';
const WIDTH = 64;
const INPUT = 196;
const STRIDES = [1, 2, 4, 8, 1];
const round = Math.fround;

export class ChartReader {
  static async create({ loadBytes }, mode = 'native') {
    const [weights, kernel] = await Promise.all([
      loadBytes('model/v4-stage-c.bin'), loadBytes('model/v4-stage-c.wasm')]);
    const { instance } = await WebAssembly.instantiate(kernel);
    return new ChartReader(weights, instance.exports, mode);
  }

  constructor(bytes, core, mode = 'native') {
    this.core = core;
    this.exactSums = mode !== 'native-fast';
    this.weightWords = bytes.byteLength / 4;
    this.reserve(this.weightWords);
    new Uint8Array(core.memory.buffer, 0, bytes.byteLength).set(bytes);
    if (this.weightWords !== 509013) throw Error('整谱计分权重大小异常');
    this.groups = chartLayout;
  }

  reserve(words) {
    const mem = this.core.memory;
    const need = Math.ceil((words * 4 - mem.buffer.byteLength) / 65536);
    if (need > 0) mem.grow(need);
  }

  runBins(x, mask, length, theta) {
    if (length < 1 || x.length !== INPUT * length || mask.length !== length) throw new Error('整谱计分输入形状异常');
    const rows = Math.ceil(length / 6) * 6;

    const input = Math.ceil(this.weightWords / 16) * 16;
    const h = input + rows * INPUT + 8 * WIDTH;
    const span = (rows + 16) * WIDTH;
    const u = h + span, v = u + span, r = v + span;
    this.reserve(r + span);
    const a = new Float32Array(this.core.memory.buffer);
    a.fill(0, input, r + span);
    for (let c = 0; c < INPUT; c++) {
      for (let t = 0; t < length; t++) a[input + t * INPUT + c] = x[c * length + t];
    }
    const n = length * WIDTH;
    let valid = 0;
    for (const value of mask) valid += value !== 0;
    const count = Math.max(1, valid);
    const alpha = new Float32Array(WIDTH), beta = new Float32Array(WIDTH);
    const hw = a.subarray(h, h + n), uw = a.subarray(u, u + n);
    const vw = a.subarray(v, v + n), rw = a.subarray(r, r + n);
    const lut = a.subarray(0, 8193);
    const exactSums = this.exactSums;
    function activate(buffer) {

      for (let i = 0; i < buffer.length; i++) {
        const x = buffer[i], z = Math.abs(x) * 1024;
        const j = z | 0;
        const tail = z < 8192 ? lut[j] + (z - j) * (lut[j + 1] - lut[j]) : 0;
        buffer[i] = Math.max(0, x) - tail;
      }
    }
    function applyMask(buffer) {
      for (let t = 0; t < length; t++) if (!mask[t]) buffer.fill(0, t * WIDTH, (t + 1) * WIDTH);
    }
    function adjust([lo,hi]) {
      let sum = 0, squares = 0;
      if (exactSums) {

        for (let c = 0; c < WIDTH; c++) {
          for (let i = c; i < n; i += WIDTH) {
            const x = hw[i];
            sum = round(sum + x);
            squares = round(squares + round(x * x));
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          const x = hw[i]; sum += x; squares += round(x * x);
        }
      }
      const mean = round(round(sum) / (count * WIDTH));
      const second = round(round(squares) / (count * WIDTH));
      const variance = Math.max(0, round(second - round(mean * mean)));
      const inv = round(1 / round(Math.sqrt(round(variance + round(1e-5)))));
      for (let c = 0; c < WIDTH; c++) {
        alpha[c] = round(inv * a[lo + c]);
        beta[c] = round(a[hi + c] - round(mean * alpha[c]));
      }
      for (let t = 0, i = 0; t < length; t++) {
        if (mask[t]) {
          for (let c = 0; c < WIDTH; c++, i++) uw[i] = round(hw[i] * alpha[c]) + beta[c];
        } else { uw.fill(0, i, i + WIDTH); i += WIDTH; }
      }
    }
    const applyBlock = ([width,size,w,b], source, dest, stride = 0) => {
      this.core.k1(4 * (source - stride * width), 4 * w, 4 * b, 4 * dest,
        width, rows, stride, size);
    };
    this.lastAffine=[];
    return Float32Array.from(this.groups, group => {
      const [scalars, blocks, shifts, outW, outB] = group;
      let k = 0;
      applyBlock(blocks[k++], input, h);
      activate(hw);
      applyMask(hw);
      for (let j = 0; j < STRIDES.length; j++) {
        adjust(shifts[j]);
        applyBlock(blocks[k++], u, v, STRIDES[j]);
        activate(vw);
        applyBlock(blocks[k++], v, r);
        for (let t = 0, i = 0; t < length; t++) {
          if (mask[t]) for (let c = 0; c < WIDTH; c++, i++) hw[i] += rw[i];
          else i += WIDTH;
        }
      }
      adjust(shifts[5]);
      applyBlock(blocks[k++], u, v);
      activate(vw);
      const tau = a[scalars + 2], logits = new Float32Array(length);
      let max = -1e9;
      for (let t = 0; t < length; t++) {
        let sum = 0;
        for (let c = 0; c < WIDTH; c++) sum = round(sum + round(vw[t * WIDTH + c] * a[outW + c]));
        logits[t] = mask[t] ? round(sum + a[outB]) / tau : -1e9;
        max = Math.max(max, logits[t]);
      }
      let sum = 0;
      if (exactSums) {
        for (const z of logits) sum = round(sum + round(Math.exp(round(z - max))));
      } else {
        for (const z of logits) sum += Math.exp(round(z - max));
      }
      const lse = round(max + round(Math.log(round(sum))));
      const meanOffset = round(tau * round(lse - round(Math.log(count))));
      const intercept=round(a[scalars] + meanOffset), slope=a[scalars+1];
      this.lastAffine.push([intercept,slope]);
      return round(intercept + round(slope * round(theta)));
    });
  }
}
