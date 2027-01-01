// M2_mini_ssm. The ten loss knots span nine interpolation intervals.
const grid = Float32Array.of(-1.6, -1.2, -.9, -.6, -.3, 0, .4, .9, 1.4, 1.903622577824008);
const BASE = 1.539439 * 5.2338 - 2.184606, UNIT = 1.539439 * 1.6089;
const f = Math.fround, sigmoid = x => 1 / (1 + Math.exp(-x));
const smooth = x => sigmoid(Math.max(-40, Math.min(40, x)));
const softplus = x => x > 20 ? x : Math.log1p(Math.exp(x));
const zeros = n => new Float32Array(n);
const SHA256 = '76cb0cf41edaa3234e5d2e08c687c1996fc45753e78014443d1588143145b189';

async function loadWeights() {
  const url = new URL('./model/weights_v5_spark_fp32.bin?v=20270101b', import.meta.url);
  let bytes;
  if (url.protocol === 'file:' && globalThis.process?.versions?.node) {
    bytes = await (await import('node:fs/promises')).readFile(url);
  } else {
    const response = await fetch(url, {cache:'no-cache'});
    if (!response.ok) throw Error('V5 Spark 权重下载失败，请重试。');
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  // V5SP, uint32 version, then contiguous row-major state_dict tensors (LE).
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.byteLength !== 8 + 3692 * 4 || data.getUint32(0) !== 0x56355350 || data.getUint32(4, true) !== 1)
    throw Error('V5 Spark 权重大小或版本不匹配。');
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    if (Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('') !== SHA256)
      throw Error('V5 Spark 权重校验失败。');
  }
  let offset = 8;
  function take(n) {
    const v = zeros(n);
    for (let i = 0; i < n; i++, offset += 4) v[i] = data.getFloat32(offset, true);
    if (!v.every(Number.isFinite)) throw Error('V5 Spark 权重损坏。');
    return v;
  }
  const affine = (n, m) => ({w:take(n*m), b:take(m)});
  const norm = () => affine(1, 18);
  const layer = () => ({norm:norm(), input:affine(18, 54), output:affine(18, 18)});
  return {context:take(18), embed:affine(38, 18), look:take(5*18),
    finger:layer(), chrono:layer(), norm:norm(), exit:affine(18, 2)};
}

let weights;
function model() {
  return weights ??= loadWeights().catch(error => {
    weights = null;
    throw Object.assign(Error('无法加载 V5 Spark 权重。' + error.message), {code:'V5_ASSET'});
  });
}

const number = s => s?.trim() && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(s.trim()) ? Number(s) : NaN;
function relative(ms) {
  // np.round(..., 6) rounds exact half ties to even.
  const x = ms * 1e6, lo = Math.floor(x);
  return (x - lo === .5 && lo % 2 === 0 ? lo : Math.round(x)) / 1e6;
}

function parse(bytes) {
  const text = typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  const fields = new Map(), notes = [];
  let objects = false, first = Infinity;
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('[')) {
      if (objects) break;
      objects = line === '[HitObjects]';
    } else if (!objects) {
      const i = line.indexOf(':');
      if (i > 0) fields.set(line.slice(0,i).trim(), number(line.slice(i+1)));
    } else {
      const parts = line.split(',', 6);
      const x = number(parts[0]), t = number(parts[2]), kind = number(parts[3]);
      const h = Number(!!(kind & 128)), e = h ? number(parts[5]?.split(':',1)[0]) : t;
      if (parts.length < 5 || !(x >= 0 && x <= 512) || !/^\+?\d+$/.test(parts[3].trim()) || kind > 255 ||
          !(kind & 129) || !Number.isFinite(t) || !Number.isFinite(e) || e < t)
        throw Error('第 ' + (notes.length + 1) + ' 个物件无效，请检查轨道、时间和长条尾。');
      first = Math.min(first, t);
      notes.push({t, e, c:Math.min(3, Math.floor(x/128)), h});
    }
  }
  if (fields.get('Mode') !== 3 || fields.get('CircleSize') !== 4)
    throw Error('V5 Spark 仅支持 osu!mania 4K 谱面。');
  const od = fields.get('OverallDifficulty');
  if (!Number.isFinite(od) || od < 0 || od > 12) throw Error('谱面缺少有效的 OD（OverallDifficulty）。');
  if (!notes.length) throw Error('谱面没有可计算的物件，请检查 [HitObjects]。');
  let span = 0;
  for (const n of notes) {
    n.t = relative(n.t-first);
    n.e = relative(n.e-first);
    span = Math.max(span,n.e);
  }
  if (span > 86400000) throw Error('谱面时间跨度异常，请检查物件时间。');
  notes.sort((a,b) => a.t-b.t || a.c-b.c || a.e-b.e || a.h-b.h);
  const lanes = [[],[],[],[]];
  for (const n of notes) lanes[n.c].push(n);
  return {lanes, od, span};
}

// Compare the two finger-major (lane, head, tail, hold) float64 byte strings
// lazily. A chord must enter the chronological scan in the same order reflected.
function reflected(lanes, rate) {
  const a = lanes.flat(), b = lanes.slice().reverse().flat();
  const buf = new DataView(new ArrayBuffer(16));
  function compare(l, r) {
    if (l === r) return 0;
    buf.setFloat64(0,l,true);
    buf.setFloat64(8,r,true);
    for (let i = 0; i < 8; i++) {
      const d = buf.getUint8(i) - buf.getUint8(i+8);
      if (d) return d;
    }
    return 0;
  }
  for (let i = 0; i < a.length; i++) {
    const l = a[i], r = b[i];
    const d = compare(l.c,3-r.c) || compare(l.t/rate,r.t/rate) || compare(l.e/rate,r.e/rate) || l.h-r.h;
    if (d) return d > 0;
  }
  return false;
}

const far = 1e6;
const kernel = d => Math.exp(-(Math.min(Math.abs(d)/18,5) ** 4));
const load = d => d >= 1000 ? 0 : Math.exp(-d/190) * Math.min(1,(1000-d)/80);
function recent(d, other) {
  const near = kernel(d);
  return (1-near)*load(d) + near*load(other);
}

// One set of views per prepared map, shared by all speeds. Every pass rewrites
// the features and both scans synchronously. No result exposes these buffers.
function workspace(chart) {
  const count = chart.lanes.reduce((n,lane) => n+lane.length,0);
  const features = zeros(count*38), states = zeros(count*18);
  return Array.from({length:count}, (_,i) => ({
    t:0, e:0, c:0, h:0, dur:0, head:0, tail:0, gate:0, pressure:0, dt:0, loss:0,
    x:features.subarray(i*38,i*38+38), hidden:states.subarray(i*18,i*18+18),
    q:states.subarray(i*18,i*18+10),
  }));
}

function design(chart, rate, od, fingers) {
  const lanes = reflected(chart.lanes,rate) ? chart.lanes.slice().reverse() : chart.lanes;
  let index = 0;
  for (const [c,lane] of lanes.entries()) {
    for (const raw of lane) {
      const t = raw.t/rate, e = raw.e/rate, dur = (e-t)*rate;
      const n = fingers[index++];
      n.t = t;
      n.e = e;
      n.c = c;
      n.h = raw.h;
      n.dur = dur;
      n.head = t*rate;
      n.tail = e*rate;
      n.gate = raw.h*smooth((dur-90)/11);
      n.pressure = raw.h*smooth((dur-90)/12);
    }
  }
  const chrono = fingers.slice().sort((a,b) => a.t-b.t || a.c-b.c);
  // Four monotone head/tail cursors. The relative column is self, mate,
  // across or diagonal. The near-chord mass is removed from the gap load.
  for (let k = 0; k < 4; k++) {
    const lane = fingers.filter(n => n.c === k);
    const tails = lane.filter(n => n.h).sort((a,b) => a.tail-b.tail);
    let j = 0, r = 0;
    for (const {head:t,c,x} of chrono) {
      while (j < lane.length && lane[j].head <= t) j++;
      while (r < tails.length && tails[r].tail < t) r++;
      const side = c ^ k, a = lane[j-1], b = lane[j], prev = lane[j-2], next = lane[j+1];
      const left = a ? t-a.head : far, right = b ? b.head-t : far;
      const before = tails[r-1], after = tails[r];
      x[side] = kernel(Math.min(left,right));
      x[4+side] = Math.max(before ? kernel(before.tail-t)*before.pressure : 0,
        after ? kernel(after.tail-t)*after.pressure : 0);
      x[8+side] = (a?.h ? smooth((left-15)/6)*smooth((a.tail-t)/9)*a.pressure : 0)
        + (prev?.h ? smooth((prev.tail-t)/9)*prev.pressure : 0);
      x[12+side] = recent(left,prev ? t-prev.head : far);
      x[16+side] = recent(right,next ? next.head-t : far);
    }
  }
  for (const [i,n] of fingers.entries()) {
    const {x,t,c,dur,gate} = n, prev = fingers[i-1], same = prev?.c === c;
    const dt = n.dt = same ? t-prev.t : far;
    const d2 = fingers[i-2]?.c === c ? t-fingers[i-2].t : far;
    const d3 = fingers[i-3]?.c === c ? t-fingers[i-3].t : far;
    const vib = d3 < far ? Math.max(dt,prev.dt,fingers[i-2].dt) : far;
    const rel = same && prev.h ? Math.max(0,t-prev.e) : far;
    const prevGate = same ? prev.gate : 0;
    let repeat = same ? 1 : 0;
    if (same) for (let k = 0; k < 4; k++) repeat -= Math.abs(x[k]-prev.x[k])/4;
    x.set([Math.log1p(dur/160)*gate, gate, n.h*smooth((94-dur)/11),
      Math.exp(-dt/120), Math.exp(-d2/220), Math.exp(-d3/310),
      smooth((95-vib)/9), Math.exp(-rel/105)*prevGate, od/10, +(c===1 || c===2),
      d2 < far ? Math.exp(-Math.abs(2*dt-d2)*rate/24) : 0,
      x[13]*x[18]+x[14]*x[17], x[13]*x[17], repeat, x[1]+x[2]+x[3],
      x[9], x[5]*(x[10]+x[11]), Math.exp(-rel/440)*prevGate],20);
  }
  return {fingers, chrono};
}

function linear(x, {w,b}, out) {
  let k = 0;
  for (let i = 0; i < b.length; i++) {
    let v = b[i];
    for (let j = 0; j < x.length; j++) v += w[k++]*x[j];
    out[i] = v;
  }
}

function normalize(h, {w,b}, out) {
  let mean = 0, variance = 0;
  for (let i = 0; i < 18; i++) mean += h[i];
  mean /= 18;
  for (let i = 0; i < 18; i++) variance += (h[i]-mean)**2;
  const scale = 1/Math.sqrt(variance/18 + 1e-5);
  for (let i = 0; i < 18; i++) out[i] = (h[i]-mean)*scale*w[i]+b[i];
}

function scan(notes, layer, perFinger) {
  const state = zeros(18), buf = zeros(18), input = zeros(54), residual = zeros(18);
  let prev;
  for (const n of notes) {
    const h = n.hidden;
    normalize(h,layer.norm,buf);
    linear(buf,layer.input,input);
    const reset = !prev || (perFinger && prev.c !== n.c);
    const delta = reset ? 0 : .05+(n.t-prev.t)/350;
    for (let k = 0; k < 18; k++) {
      const decay = reset ? 0 : Math.exp(-(.03+softplus(input[k]))*delta);
      state[k] = decay*state[k] + (1-decay)*Math.tanh(input[k+18]);
      buf[k] = state[k]*sigmoid(input[k+36]);
    }
    linear(buf,layer.output,residual);
    for (let k = 0; k < 18; k++) h[k] += residual[k];
    prev = n;
  }
}

function events({fingers, chrono}, w) {
  const cue = [20,21,23,24,29], preview = zeros(5);
  for (let i = 0; i < fingers.length; i++) {
    const {x,t,c,hidden} = fingers[i];
    linear(x,w.embed,hidden);
    // Only raw cues within the next eight same-lane heads and one second.
    preview.fill(0);
    let mass = 1;
    for (let j = i+1; j <= i+8 && j < fingers.length; j++) {
      const next = fingers[j];
      if (next.c !== c || next.t-t > 1000) break;
      const a = f(Math.exp(-(next.t-t)/330));
      mass += a;
      for (let k = 0; k < 5; k++) preview[k] += a*next.x[cue[k]];
    }
    for (let k = 0; k < 18; k++) {
      let v = 0;
      for (let j = 0; j < 5; j++) v += w.look[5*k+j]*preview[j];
      hidden[k] += v/mass;
    }
  }
  scan(fingers,w.finger,true);
  scan(chrono,w.chrono,false);
  const buf = zeros(18), exit = zeros(2);
  for (const n of fingers) {
    const {hidden,x,q} = n;
    normalize(hidden,w.norm,buf);
    linear(buf,w.exit,exit);
    const d = f(-4.9+1.6*x[23]+.75*x[24]+.45*x[34]+.42*x[20]+.38*x[26]+exit[0]);
    const slope = f(.25+softplus(1.8+exit[1]));
    let sum = 0;
    for (let k = 0; k < 10; k++) {
      q[k] = sigmoid(f(d-f(slope*grid[k])));
      sum += q[k];
    }
    n.loss = f(sum/10);
  }
}

// Decreasing isotonic projection of logit(q) + 0.05 * theta. Pool adjacent
// violators before subtracting the minimum slope, including at clipped knots.
function project(z) {
  const means = new Float64Array(10), counts = new Uint8Array(10);
  let size = 0;
  for (let k = 0; k < 10; k++) {
    means[size] = z[k]+.05*grid[k];
    counts[size++] = 1;
    while (size > 1 && means[size-1] > means[size-2]) {
      const i = --size, a = counts[i-1], b = counts[i];
      means[i-1] = (a*means[i-1]+b*means[i])/(a+b);
      counts[i-1] += b;
    }
  }
  let k = 0;
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < counts[i]; j++, k++) z[k] = means[i]-.05*grid[k];
  }
}

// Distribute each head across its neighbouring 320 ms bin centres. As in
// solver.py, keep the two FP32 index_add sums separate until division.
function knots(fingers) {
  const bins = new Map();
  function add(index, weight, q, right, coefficient) {
    if (!weight) return;
    let bin = bins.get(index);
    if (!bin) {
      bin = {center:(index+.5)*320, mass:0, z:zeros(10), right:zeros(10)};
      bins.set(index,bin);
    }
    bin.mass += weight;
    const sum = right ? bin.right : bin.z;
    for (let k = 0; k < 10; k++) sum[k] += f(q[k]*coefficient);
  }
  for (const {t,q} of fingers) {
    const x = Math.max(t/320-.5,0), left = Math.floor(x), frac = x-left;
    // Geometry computes mass in float64. solver.py subtracts the packed FP32 rho.
    add(left,1-frac,q,false,f(1-f(frac)));
    add(left+1,frac,q,true,f(frac));
  }
  for (const bin of bins.values()) {
    const {z,right} = bin;
    bin.mass = f(bin.mass);
    let bad = false;
    for (let k = 0; k < 10; k++) {
      const p = Math.min(f(1-1e-6), Math.max(1e-6, f(f(z[k]+right[k])/bin.mass)));
      z[k] = Math.log(p/(1-p));
      if (k && z[k]-z[k-1] > -.05*(grid[k]-grid[k-1])) bad = true;
    }
    if (bad) project(z);
  }
  return [...bins.values()].sort((a,b) => a.center-b.center);
}

function root(bins, count) {
  const target = f(.04*count), sums = zeros(10);
  for (const {mass,z} of bins) {
    for (let k = 0; k < 10; k++) sums[k] += f(mass*f(sigmoid(z[k])));
  }
  const j = sums.findIndex(s => s <= target);
  if (j < 0) return f(grid[9]+Math.log(sums[9]/target)/.9043297395155123);
  const k = Math.max(0,j-1), start = grid[k], width = grid[k+1]-start;
  let lo = j ? start : -256, hi = grid[j];
  for (const bin of bins) bin.slope = f((bin.z[k+1]-bin.z[k])/width);
  for (let i = 0; i < 31; i++) {
    const mid = f((lo+hi)/2);
    if (mid === lo || mid === hi) break;
    let sum = 0;
    for (const {mass,z,slope} of bins) {
      const prob = f(sigmoid(f(z[k]+f(slope*(mid-start)))));
      sum = f(sum+f(mass*prob));
    }
    if (sum > target) lo = mid;
    else hi = mid;
  }
  return f((lo+hi)/2);
}

function context(fingers, rate, span, theta, weights) {
  const z = zeros(18);
  let peak1, rms10;
  for (const [i,ms] of [1000,4000,10000].entries()) {
    const windows = new Map();
    for (const n of fingers) {
      const key = Math.floor(n.head/ms);
      if (!windows.has(key)) windows.set(key,{sum:0, count:0});
      const win = windows.get(key);
      win.sum = f(win.sum+n.loss);
      win.count++;
    }
    let peak = 0, sum = 0, square = 0;
    for (const key of [...windows.keys()].sort((a,b) => a-b)) {
      const win = windows.get(key), p = f(win.sum/win.count);
      peak = Math.max(peak,p);
      sum = f(sum+p);
      square = f(square+f(p*p));
    }
    const rms = Math.sqrt(square/windows.size + 1e-10);
    if (i === 0) peak1 = peak;
    rms10 = rms;
    z[i] = Math.log1p(10*peak);
    z[i+3] = Math.log1p(10*rms);
    z[i+6] = Math.log1p(10*sum/windows.size);
  }
  z[9] = Math.log((peak1+.03)/(rms10+.03));
  z[10] = Math.log1p(span/rate/90000);
  for (const {x,loss} of fingers) {
    z[11] += x[21]*(1+loss);
    z[12] += x[20];
    z[13] += x[34];
    z[14] += x[10]+x[11]+x[12];
    z[15] += x[26];
  }
  for (let i = 11; i <= 15; i++) z[i] /= fingers.length;
  z[16] = theta*UNIT;
  z[17] = 1;
  let sum = 0;
  for (let i = 0; i < 18; i++) sum += z[i]*weights[i];
  return Math.max(0,f(f(BASE)+f(sum)));
}

// Re-solve on the same bins in playback time. Keep the chart's context
// offset, converting the local theta difference back to public star units.
function segments(chrono, bins, span, theta, star) {
  const rows = [];
  let a = 0, b = 0, lo = 0, hi = 0, best;
  for (let start = 0; ; start += 5000) {
    const last = start+10000 >= span;
    if (last) start = Math.max(0,span-10000);
    const end = last ? Math.max(1,span) : start+10000;
    while (a < chrono.length && chrono[a].t < start) a++;
    while (b < chrono.length && (last || chrono[b].t < end)) b++;
    while (lo < bins.length && bins[lo].center < start) lo++;
    while (hi < bins.length && (last || bins[hi].center < end)) hi++;
    const nObj = b-a, local = bins.slice(lo,hi);
    const mass = local.reduce((s,bin) => s+bin.mass,0);
    const star_pub = nObj && mass ? Math.max(0,star+UNIT*(root(local,mass)-theta)) : null;
    const row = {start_ms:start,end_ms:end,star_pub,nObj,sparse:nObj<8,hardest:false};
    rows.push(row);
    if (star_pub != null && (!best || (best.sparse && !row.sparse) ||
        (best.sparse === row.sparse && star_pub > best.star_pub))) best = row;
    if (last) break;
  }
  if (best) best.hardest = true;
  return rows;
}

/** Parse once for a speed curve. Times are relative to the first head. */
export function prepareSpark(bytes) {
  const chart = parse(bytes);
  let fingers;
  return async function infer(rate = 1, {odOverride = null, detail = true} = {}) {
    if (!Number.isFinite(rate) || rate < .25 || rate > 4) throw RangeError('倍速应为 0.25–4.00×。');
    if (odOverride !== null && (!Number.isFinite(odOverride) || odOverride < 0 || odOverride > 10))
      throw RangeError('自定义 OD 须在 0–10 之间。');
    const w = await model();
    const notes = design(chart, rate, odOverride ?? chart.od, fingers ??= workspace(chart));
    events(notes,w);
    const bins = knots(notes.fingers);
    const theta = root(bins,notes.fingers.length);
    const star_pub = context(notes.fingers,rate,chart.span,theta,w.context);
    if (!Number.isFinite(star_pub)) throw Error('谱面数据异常，无法计算 V5 Spark 星数。');
    return {model:'v5-spark', mode:'spark', isSpark:true, star_pub,
      segments:detail ? segments(notes.chrono,bins,chart.span/rate,theta,star_pub) : [],
      v:null, s:null, g:null, z_dan_pub:null};
  };
}

export async function inferSpark(bytes, rate = 1, options) {
  return prepareSpark(bytes)(rate,options);
}
