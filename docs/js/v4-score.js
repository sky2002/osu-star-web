import { v1Windows } from './reader.js';
import { checkpoint } from './task-control.js';
import { wasmScoring } from './v4-kernel-scores.js';
import { singleCore } from './v4-runtime-config.js';
import { simdScoring } from './v4-kernel-levels.js';

const round = Math.fround;
const P = 402;
const Q = 602;
const weights = [0, 0, 1 / 6, 1 / 3, 2 / 3, 1, 1, 1, 2 / 3, 1 / 3, 1 / 6, 0];

function limits(od, rate, hit) {
  const w = v1Windows(od, rate, hit);
  const e = w.slice().reverse().map(v => -(v + 0.5) / rate);
  e.push(...w.slice(0, 3).map(v => (v + 0.5) / rate), (w[3] - 0.5) / rate, (w[3] - 0.5) / rate);
  const a = [1.2 * w[0], 1.1 * w[1], w[2], w[3]].map(v => Math.floor(v + 1e-6) + 0.5);
  const b = [2.4 * w[0], 2.2 * w[1], 2 * w[2], 2 * w[3]].map(v => Math.floor(v + 1e-6) + 0.5);
  const tap = Float64Array.from({ length: P }, (_, i) => i === P - 1 ? 0 : weights[e.filter(v => v < i - 200).length]);
  return { w, a, b, tap };
}

function masses(a, b, start, t, out) {
  let max = -Infinity;
  for (let i = 0; i < out.length; i++) {
    const v = round(a[start + i] + round(t * b[start + i]));
    out[i] = v;
    if (v > max) max = v;
  }
  let z = 0;
  for (let i = 0; i < out.length; i++) {
    const v = Math.exp(out[i] - max);
    out[i] = v;
    z += v;
  }
  return z;
}

function logits(a, b, start, t, out) {
  let max = -Infinity;
  for (let i = 0; i < out.length; i++) {
    const v = round(a[start + i] + round(t * b[start + i]));
    out[i] = v;
    if (v > max) max = v;
  }
  return max;
}

function tapMasses(a, b, start, t, p, w) {
  const max = logits(a, b, start, t, p);
  let score = 0, z = 0;
  for (let i = 0; i < P - 1; i++) {
    const v = Math.exp(p[i] - max);
    score += v * w[i];
    z += v;
  }
  z += Math.exp(p[P - 1] - max);
  return round(score / z);
}

function cumulativeMasses(a, b, start, t, q, sum) {
  const max = logits(a, b, start, t, q);
  let z = 0;
  for (let i = 0; i < Q - 1; i++) {
    z += Math.exp(q[i] - max);
    sum[i + 1] = z;
  }
  sum[Q] = z;
  return z + Math.exp(q[Q - 1] - max);
}

function fixedMasses(a, start, out, lanes, single) {
  let max = -Infinity;
  for (let i = 0; i < out.length; i++) max = Math.max(max, a[start + i]);
  lanes.fill(0);
  for (let i = 0; i < out.length; i++) {
    const x = round(a[start + i] - max);
    out[i] = x;
    lanes[i % lanes.length] += round(Math.exp(x));
  }
  const sum = lanes.reduce((a, b) => round(a + b), 0);
  const scale = round(Math.log(sum));
  for (let i = 0; i < out.length; i++) {
    const x = Math.exp(round(out[i] - scale));
    out[i] = single ? round(x) : x;
  }
}

function lookup(sum, p) {
  const i = p | 0;
  return sum[i] + (p - i) * (sum[i + 1] - sum[i]);
}

function headRange(d,q,w) {
  const lastHead=d<=2*w[4]?w[4]:d===2*w[4]+1?w[4]+1:Infinity;
  return { first:Math.max(0,Math.floor(-w[5]/q)+200),
    last:Math.min(P-2,Math.ceil(Math.min(d+w[3],lastHead)/q)+200) };
}

function bounds(d, r, rate, { w, a, b }, precise = false, template = false) {
  const w3 = w[3], w4 = w[4], w5 = w[5];
  const releaseMin = Math.ceil(-w4);
  const earlyEnd = Math.ceil(w3) - 1;
  const lateEnd = Math.max(Math.ceil(w3), releaseMin) - 1;
  const cast = precise ? Number : round;
  const q = cast(rate);
  const {first,last}=headRange(d,q,w);
  const Endpoints = precise ? Float64Array : Float32Array;
  const endpoints = new Endpoints(Math.max(0, last - first + 1) * 9);
  const active = template ? new Uint8Array(endpoints.length / 9) : null;
  if (template) endpoints.fill(-Infinity);
  for (let i = first; i <= last; i++) {
    const at = (i - first) * 9;
    const h = i - 200, map = cast(h * q);
    if (map < -w5 || map >= cast(d + w3) ||
        (map > w4 && d <= 2 * w4) || (map > w4 + 1 && d === 2 * w4 + 1)) continue;
    const floor = cast(cast(map + 1) - d);
    const err = map < -w4 ? Math.abs(cast(d - 1)) : Math.abs(map);
    const shifted = cast(r * h);
    function pos(x) {
      if (template) return x >= floor ? cast(x / q) : -Infinity;
      return x >= floor ? Math.max(0, Math.min(Q - 1, cast(cast(cast(x / q) - shifted) + 301))) : 0;
    }
    if (template) active[i - first] = 1;
    endpoints[at] = pos(releaseMin - 1) + (template ? 0 : 1);
    endpoints[at + 1] = pos(lateEnd);
    let limit = -1e4;
    let extra = 0;
    for (let g = 0; g < 4; g++) {
      if (err < a[g]) limit = Math.max(limit, cast(b[g] - err));
      if (g === 0 || (g === 1 && map > w4 && d > 2 * w4)) continue;
      const lo = Math.max(releaseMin, Math.floor(-limit) + 1);
      const hi = Math.min(earlyEnd, Math.ceil(limit) - 1);
      if (hi >= lo) {
        endpoints[at + 2 * g + 1] = pos(hi);
        endpoints[at + 2 * g + 2] = pos(lo - 1);
      }
      if (w4 < limit) extra += g === 3 ? 1 / 6 : 1 / 3;
    }
    endpoints[at + 2] = extra;
  }
  return { first, last, endpoints, active };
}

function sharedBounds(d, rho, rate, spec, cache) {
  if (!Number.isFinite(round(rho * 201))) return bounds(d, rho, rate, spec);
  let geometry = cache.get(d);
  if (!geometry) {
    if (cache.size === 64) cache.delete(cache.keys().next().value);
    geometry = bounds(d, 0, rate, spec, false, true);
    cache.set(d, geometry);
  }
  const { first, last, active, endpoints: source } = geometry;
  const endpoints = new Float32Array(source.length);
  for (let i = first, at = 0; i <= last; i++, at += 9) {
    if (!active[i - first]) continue;
    const shifted = round(rho * (i - 200));
    for (let g = 0; g < 9; g++) {
      endpoints[at + g] = g === 2 ? source[at + g] :
        Math.max(0, Math.min(Q - 1, round(round(source[at + g] - shifted) + 301)));
    }
    endpoints[at]++;
  }
  return { first, last, endpoints };
}

export class V4Score {
  constructor(outputs, layout, od, rate, hit) {
    this.outputs = outputs;
    this.n = layout.nNotes;
    this.D = layout.D;
    this.rate = rate;
    this.spec = limits(od, rate, hit);
    this.fused = true;
    const simd = singleCore.physics === 'simd'||singleCore.physics==='recurrence';
    this.stats = globalThis.V4_LEVEL_STATS;
    if (this.stats) Object.assign(this.stats,{objectAt:0,preciseAt:0,gridAt:0,refineAt:0,
      coarseNodes:0,checkedNodes:0,excludedNodes:0,roots:0,hotStarts:0,simdBytes:0,recurrenceAt:0});
    this.which = new Int32Array(this.n).fill(-1);
    this.spans = [];
    const objectAt = new Int32Array(layout.nActions);
    for (let i = 0; i < layout.heads.length; i++) objectAt[layout.heads[i]] = i;
    const geometry = new Map();
    for (let j = 0; j < layout.lnH.length; j++) {
      this.which[objectAt[layout.lnH[j]]] = j;
      const d = round(layout.D[j]);
      this.spans.push(simd && Number.isFinite(round(outputs.rho[j]*201)) ?
        headRange(d,round(rate),this.spec.w) : sharedBounds(d,outputs.rho[j],rate,this.spec,geometry));
    }
    const geometryAt = j => {
      const d=round(this.D[j]);
      if (!geometry.has(d)) {
        if(geometry.size===64) geometry.delete(geometry.keys().next().value);
        geometry.set(d,bounds(d,0,rate,this.spec,false,true));
      }
      return geometry.get(d);
    };
    const preciseTemplates=new Map();
    const preciseGeometry=j=>{
      const d=this.D[j];
      if(!preciseTemplates.has(d)) {
        if(preciseTemplates.size===64) preciseTemplates.delete(preciseTemplates.keys().next().value);
        preciseTemplates.set(d,bounds(d,0,rate,this.spec,true,true));
      }
      return preciseTemplates.get(d);
    };
    this.wasm=simd ? simdScoring(outputs,this.spec.tap,P,Q,this.spans,geometryAt,preciseGeometry) :
      wasmScoring(outputs,this.spec.tap,P,Q);
    if(this.stats) this.stats.simdBytes=this.wasm.bytes??0;
    this.p = new Float64Array(P);
    this.q = new Float64Array(Q);
    this.sum = new Float64Array(Q + 1);
    this.lanes = new Float32Array(8);
  }

  at(i, t, precise = false) {
    const { Ap, Bp, Ar, Br, rho } = this.outputs;
    const wasm = !precise && t === round(t) ? this.wasm : null;
    const fused = !precise && this.fused;
    const p = wasm ? wasm.p : this.p;
    const j = this.which[i];
    if(this.stats) { this.stats.objectAt++; if(precise) this.stats.preciseAt++; }
    if(precise && this.wasm?.fixed && Number.isFinite(this.outputs.rho[j]??0)) return this.wasm.fixed(i,j);
    if(wasm?.long && j>=0) return wasm.long(i,j,t);
    let zp = 1;
    if (wasm && j < 0) return wasm.tap(i, t);
    if (fused && j < 0) return tapMasses(Ap, Bp, i * P, t, p, this.spec.tap);
    if (wasm) zp = wasm.head(i, t);
    else if (precise) fixedMasses(Ap, i * P, p, this.lanes, j < 0);
    else zp = masses(Ap, Bp, i * P, t, p);
    if (j < 0) {
      const w = this.spec.tap;
      let score = 0;
      if (precise) {
        for (let k = 0; k < P - 1; k++) score += round(p[k] * round(w[k]));
      } else {
        for (let k = 0; k < P - 1; k++) score += p[k] * w[k];
      }
      return round(score / zp);
    }
    const q = this.q, sum = wasm ? wasm.sum : this.sum;
    let zq = 1;
    if (wasm) zq = wasm.tail(j, t);
    else if (fused) zq = cumulativeMasses(Ar, Br, j * Q, t, q, sum);
    else {
      if (precise) fixedMasses(Ar, j * Q, q, this.lanes, false);
      else zq = masses(Ar, Br, j * Q, t, q);
      for (let k = 0; k < Q - 1; k++) sum[k + 1] = sum[k] + q[k];
    }
    const hit = sum[Q - 1];
    sum[Q] = hit;
    const { first, last, endpoints: d } = precise ? bounds(this.D[j], rho[j], this.rate, this.spec, true) : this.spans[j];
    let score = 0;
    for (let k = first, a = 0; k <= last; k++, a += 9) {
      if (d[a] === 0) continue;
      let v = (hit - lookup(sum, d[a] - 1)) / 6;
      if (d[a + 2] !== 0) v += d[a + 2] * (hit - lookup(sum, d[a + 1]));
      if (d[a + 3] !== d[a + 4]) v += (lookup(sum, d[a + 3]) - lookup(sum, d[a + 4])) / 3;
      if (d[a + 5] !== d[a + 6]) v += (lookup(sum, d[a + 5]) - lookup(sum, d[a + 6])) / 3;
      if (d[a + 7] !== d[a + 8]) v += (lookup(sum, d[a + 7]) - lookup(sum, d[a + 8])) / 6;
      score += p[k] * v;
    }
    const value = score / (zp * zq);
    return precise ? value : round(value);
  }

  fixed() {
    return Float64Array.from({ length: this.n }, (_, i) => this.at(i, 0, true));
  }

  canProgress(grid) {
    const count=grid.length-1, step=grid[1]-grid[0];
    if(count<2||count>40||!(step>0)) return false;
    for(let k=0;k<count;k++) if(grid[k]!==round(grid[0]+k*step)) return false;
    const extent=Math.max(1,...grid.map(Math.abs));
    for(const [a,b] of [[this.outputs.Ap,this.outputs.Bp],[this.outputs.Ar,this.outputs.Br]])
      for(let i=0;i<a.length;i++)
        if(!(Math.abs(a[i])+extent*Math.abs(b[i])<=64)) return false;
    return true;
  }

  async progression(grid,cancel) {
    const count=grid.length-1, result=new Float32Array(count*this.n);
    for(let i=0;i<this.n;i++){
      if(cancel && i%16===0) await checkpoint(cancel);
      this.wasm.progression(i,this.which[i],grid[0],grid[1]-grid[0],count,result,this.n);
    }
    if(this.stats) this.stats.recurrenceAt+=count*this.n;
    return result;
  }

  run(levels) {
    const scores = new Float32Array(this.n * levels.length);
    for (let j = 0; j < levels.length; j++) {
      const t = round(levels[j]);
      const offset = j * this.n;
      for (let i = 0; i < this.n; i++) scores[offset + i] = this.at(i, t);
    }
    return scores;
  }

  async readRows(levels, isCancelled, precise = false) {
    if(this.wasm?.long && !precise && levels.length>1){
      const rounded=levels.map(round);
      const scores=new Float32Array(this.n*levels.length);
      for(let i=0;i<this.n;i++){
        if(isCancelled && i%16===0) await checkpoint(isCancelled);
        for(let k=0;k<rounded.length;k++) scores[k*this.n+i]=this.at(i,rounded[k]);
      }
      return scores;
    }
    if (!isCancelled) return precise ? this.fixed() : this.run(levels);
    const scores = precise ? new Float64Array(this.n) : new Float32Array(this.n * levels.length);
    for (let j = 0; j < levels.length; j++) {
      const t = round(levels[j]);
      for (let i = 0; i < this.n; i++) {
        if (i % 256 === 0) await checkpoint(isCancelled);
        scores[j * this.n + i] = this.at(i, t, precise);
      }
    }
    return scores;
  }
}
