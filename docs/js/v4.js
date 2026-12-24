import {axisInputs, hasMatrixObserver, readMultidim} from './md-layer.js';
import { f16 } from './v3.js';
import { v4Actions, V4Actions } from './v4-encode.js';
import { itemInputs, itemReadout, segmentReadout } from './v4-items.js';
import { V4Score } from './v4-score.js';
import { singleCore } from './v4-runtime-config.js';
import { gridRootEngine, solveGridRoot } from './v4-kernel-grid.js';
import { solveFastRoots } from './v4-fast-root.js';
import { CancelledError, checkpoint, untilCancelled } from './task-control.js';

import { supportValues } from './v4-gpu-stage-b-support.js';
import { backendMode, DeviceRoute } from './v4-gpu-runtime.js';

const round = Math.fround;
const target = 0.96;
const epsilon = 1e-4;
const W = 192;
const C = W + 4;

export function v4HelperCount(available, nNotes, nLongNotes) {
  return Math.min(available, nNotes * 402 + nLongNotes * 602 > 12000000 ? 2 : 4);
}

function prefix(scores, n, levels) {
  const out = new Float64Array((n + 1) * levels);
  for (let k = 0; k < levels; k++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += scores[k * n + i];
      out[k * (n + 1) + i + 1] = sum;
    }
  }
  return out;
}

// The final entry is a separately evaluated tail splice, not a sorted grid node.
function retainedGrid(grid, top) {
  const last = grid.length - 1;
  if (grid[last] !== top || last < 2) return grid;
  for (let i = 1; i < last; i++) if (!(grid[i] > grid[i - 1])) return grid;
  const upper = grid.slice(0, last).findIndex(x => x >= top);
  if (upper < 1) return grid;
  return [...grid.slice(0, upper + 1), grid[last]];
}

// In particular, finite f32 values near FLT_MAX can overflow when multiplied by
// a finite level. Keep the original all-row finite check for abnormal logits.
function safeGridLogits(outputs, grid) {
  const scale = Math.max(1, ...grid.map(Math.abs));
  const bound = 1e38 / (scale + 1);
  for (const field of ['Ap', 'Bp', 'Ar', 'Br', 'rho']) {
    const values = outputs[field];
    for (let i = 0; i < values.length; i++) if (!(Math.abs(values[i]) < bound)) return false;
  }
  return true;
}

function repeatedScores(scorer, gridRows) {
  const recent = new Map();
  return { n: scorer.n, completeRow(t) {
    const row=gridRows.get(round(t))??recent.get(round(t));
    return row?.every(Number.isFinite)?row.slice():null;
  }, at(i, t) {
    const gridRow = gridRows.get(t);
    if (gridRow) return gridRow[i];
    let row = recent.get(t);
    if (!row) {
      if (recent.size === 6) {
        const oldest = recent.keys().next().value;
        row = recent.get(oldest);
        recent.delete(oldest);
      } else row = new Float32Array(scorer.n);
      row.fill(NaN);
      recent.set(t, row);
    }
    if (Number.isNaN(row[i])) row[i] = scorer.at(i, t);
    return row[i];
  } };
}

function averageRange(grid, values, scorer, from, to, isCancelled, lazy = null) {
  if (from === to) return null;
  const N = scorer.n + 1;
  const count = to - from;
  const fixed = lazy ? new Float64Array(grid.length).fill(NaN) :
    Float64Array.from(grid, (_, k) => (values[k * N + to] - values[k * N + from]) / count);
  const read = lazy && (async indices => {
    await lazy.fill(indices);
    for (const k of indices) {
      const row = lazy.rows[k].sums;
      fixed[k] = (row[to] - row[from]) / count;
    }
  });
  return { fixed, read, async at(t) {
    t = round(t);
    let sum = 0;
    for (let i = from; i < to; i++) {
      if (isCancelled && (i - from) % 256 === 0) await checkpoint(isCancelled);
      sum += scorer.at(i, t);
    }
    return sum / count;
  } };
}

function averageWeighted(grid, scores, scorer, weights, isCancelled, lazy = null) {
  const ids = [], w = [];
  let count = 0;
  for (let i = 0; i < weights.length; i++) {
    const a = weights[i];
    if (!(a > 0)) continue;
    ids.push(i);
    w.push(a);
    count += a;
  }
  if (!count) return null;
  function meanRow(row, offset) {
    let sum = 0;
    for (let i = 0; i < ids.length; i++) sum += w[i] * row[offset + ids[i]];
    return sum / count;
  }
  const fixed = lazy ? new Float64Array(grid.length).fill(NaN) :
    Float64Array.from(grid, (_, k) => meanRow(scores, k * scorer.n));
  const read = lazy && (async indices => {
    await lazy.fill(indices);
    for (const k of indices) fixed[k] = meanRow(lazy.rows[k].scores, 0);
  });
  return { fixed, read, async at(t) {
    t = round(t);
    let sum = 0;
    for (let i = 0; i < ids.length; i++) {
      if (isCancelled && i % 256 === 0) await checkpoint(isCancelled);
      sum += w[i] * scorer.at(ids[i], t);
    }
    return sum / count;
  } };
}

async function root(data, grid, top, u, hint = null) {
  if (!data) return { theta: null, flag: '' };
  const { fixed, at } = data;
  const end = grid.length - 1;
  if (!fixed.every(Number.isFinite)) throw new Error('读数异常');
  const high = () => ({
    theta: top + Math.max(Math.log(Math.max(1 - fixed[end], 1e-12)) - Math.log(1 - target), 0) / u,
    flag: 'extrap_high',
  });
  if (fixed[0] >= target) {
    const dx = 0.004;
    const slope = Math.max(((await at(grid[0] + dx)) - fixed[0]) / dx, 0.01);
    return { theta: grid[0] - (fixed[0] - target) / slope, flag: 'extrap_low' };
  }
  let stop = end;
  // A warm bracket is only an upper bound; earlier crossings retain priority.
  if (hint && hint.k > 0 && hint.k < stop && fixed[hint.k] >= target) stop = hint.k;
  let k = 1;
  while (k < stop && fixed[k] < target) k++;
  if (hint) hint.k = k;
  if (k === end || grid[k - 1] >= top) return high();
  let lo = grid[k - 1], hi = grid[k];
  let flo = fixed[k - 1] - target, fhi = fixed[k] - target;
  let theta = lo;
  for (let i = 0; i < 8; i++) {
    const dx = Math.max(hi - lo, 1e-16);
    const dy = Math.max(fhi - flo, 1e-16);
    theta = lo - flo * dx / dy;
    const f = (await at(theta)) - target;
    if (Math.abs(f) <= 2e-6 * dy / dx) break;
    if (f >= 0) { hi = theta; fhi = f; }
    else { lo = theta; flo = f; }
  }
  return theta > top ? high() : { theta, flag: '' };
}

export async function gridRootProbe(original, top, u, at) {
  if (at === null) return root(null, original, top, u);
  const grid = retainedGrid(original, top);
  if(singleCore.root==='exact'||singleCore.root==='coarse'){
    const atGrid=async j=>{
      const f=await at(grid[j]);
      if(!Number.isFinite(f)) throw Error('读数异常');
      return f;
    };
    // Arbitrary callbacks carry no derivative certificate. Full interval
    // verification remains mandatory in the exact setting.
    return solveGridRoot({atGrid,at,excluded:()=>false},grid,top,u,{},singleCore.root);
  }
  const fixed = new Float64Array(grid.length).fill(NaN);
  const read = async indices => {
    for (const k of indices) fixed[k] = await at(grid[k]);
  };
  await read(Array.from(grid.keys()));
  return root({ fixed, at, read: null }, grid, top, u, {});
}

export function binValues(actions, h, fixed, config) {
  const { times, comp, heads } = actions;
  const n = times.length;
  const lk = new Float32Array(n).fill(NaN);
  for (let i = 0; i < heads.length; i++) {
    const loss = Math.max(epsilon, Math.min(1 - epsilon, 1 - fixed[i]));
    lk[heads[i]] = Math.log(loss) - Math.log1p(-loss);
  }
  const t0 = times[0];
  const T = Math.floor((times[n - 1] - t0) / config.bms) + 1;
  const length = Math.min(T, config.nb);
  const F = new Float32Array(length * C);
  const judged = new Int32Array(length);
  const peak = new Float32Array(length).fill(-Infinity);
  for (let i = 0; i < n; i++) {
    const b = Math.floor((times[i] - t0) / config.bms);
    if (b >= length) break;
    const o = b * C;
    for (let c = 0; c < W; c++) F[o + c] += h[i * W + c];
    F[o + W]++;
    if (comp[i] === 0) F[o + W + 1]++;
    const value = lk[i];
    if (!Number.isNaN(value)) {
      judged[b]++;
      F[o + W + 2] += value;
      peak[b] = Math.max(peak[b], value);
    }
  }
  const L = Math.max(length, 8);
  const x = new Float32Array(C * L), m = new Uint8Array(L);
  const center = Float32Array.from(config.hs.m), scale = Float32Array.from(config.hs.s);
  for (let b = 0; b < length; b++) {
    const o = b * C;
    const count = F[o + W];
    if (!count) continue;
    m[b] = 1;
    for (let c = 0; c < W; c++) F[o + c] = round(F[o + c] / count);
    F[o + W + 2] = round(F[o + W + 2] / Math.max(1, judged[b]));
    F[o + W + 3] = judged[b] ? peak[b] : 0;
    for (let c = 0; c < C; c++) {
      F[o + c] = f16(F[o + c]);
      x[c * L + b] = round(round(F[o + c] - center[c]) / scale[c]);
    }
  }
  return { F, T, L, x, m, lk };
}

export class V4 {
  constructor(ort, config, actions, session) {
    Object.assign(this, { ort, config, actions, session });
    this.pools = new WeakMap();
    this.route = new DeviceRoute(async device => {
      const [{createStageA}, {runStageB}] = await Promise.all([
        import('./v4-gpu-stage-a.js'), import('./v4-gpu-stage-b.js'),
      ]);
      const {layout, weights: packed, tables: table} = this.actions;
      const readout = new Uint8Array(this.session.core.memory.buffer, 0, this.session.weightWords * 4).slice();
      const first = await createStageA(device, {layout, packed, table, readout});
      return {first, runStageB, dispose: () => first.dispose()};
    });
  }

  checkSupport(result, range, options, notes) {
    return supportValues(result, range, mode => this.run(notes, {...options,backend:'wasm'}, mode));
  }

  static async create(assets) {
    let ort=assets.ort;
    const head = async () => {
      if(singleCore.head==='native'||singleCore.head==='native-fast') {
        const {ChartReader}=await import('./v4-kernel-chart.js');
        return ChartReader.create(assets,singleCore.head);
      }
      ort ??= await assets.getOrt();
      const bytes=await assets.loadBytes('model/v4b.onnx');
      return ort.InferenceSession.create(bytes,{executionProviders:['wasm'],graphOptimizationLevel:'all'});
    };
    const [config,session,actions] = await Promise.all([
      assets.loadJson('model/v4.json'),head(),V4Actions.create(assets)
    ]);
    return new V4(ort, config, actions, session);
  }

  initPool(pool) {
    if (!pool?.size) return Promise.resolve(null);
    if (!this.pools.has(pool)) {
      this.pools.set(pool, pool.broadcast({ type: 'v4init' }).then(() => pool, () => null));
    }
    return this.pools.get(pool);
  }

  dispose() {
    return this.route.close();
  }

  async run(notes, { od, rate = 1, hit = '', odOverride = null, flags = {}, pool = null,
    onProgress = null, debug = false, tokens = null, isCancelled = null, backend = backendMode() } = {}, supportOnly = null) {
    const config = this.config;
    const t0 = performance.now();
    const actions = v4Actions(notes, rate, tokens);
    if (!actions.nNotes) throw new Error('谱面没有物件。');
    const { nActions, nNotes, lnH, heads, D } = actions;
    const totalOnly=supportOnly==='star';
    if ((!supportOnly || totalOnly) && !debug && this.actions.layout && this.session?.core) {
      const value = await this.route.attempt(backend, nActions, async (device, program) => {
        const parts = await program.first.run(actions, isCancelled);
        try {
          await device.queue.onSubmittedWorkDone();
          const elapsed = performance.now() - t0;
          onProgress?.(60);
          const options = {notes, od, rate, hit, flags, odOverride, onProgress, isCancelled, totalOnly};
          const result = await program.runStageB(device, actions, parts, config, program.first, options, solveGridRoot);
          if (!Number.isFinite(result.star) || !Number.isFinite(result.theta)) throw new Error('读数异常');
          return {...result, backend: 'webgpu', ms: {...result.ms, a: elapsed}};
        } finally {
          parts.dispose();
        }
      }, isCancelled, totalOnly);
      if (value) return value;
    }
    const { h, pre, blocks, ...outputs } = await this.actions.run(actions, p => onProgress?.(60 * p), debug, isCancelled);
    await checkpoint(isCancelled);
    const t1 = performance.now();
    const layout = { nActions, nNotes, lnH, heads, D };
    const scorer = new V4Score(outputs, layout, od, rate, hit);
    const canReduce = safeGridLogits(outputs, config.grid);
    const grid = canReduce ? retainedGrid(config.grid, config.top) : config.grid;
    const live = await untilCancelled(this.initPool(pool), isCancelled);
    async function readLevels(levels) {
      if (!live) {
        return scorer.readRows(levels, isCancelled);
      }
      try {
        if (live.v4Rows) return await live.v4Rows(outputs, layout, od, rate, hit, levels, isCancelled);
        const count = v4HelperCount(live.size, nNotes, lnH.length);
        const chunks = await Promise.all(Array.from({ length: count }, (_, j) => {
          const start = Math.floor(levels.length * j / count), end = Math.floor(levels.length * (j + 1) / count);
          return live.callOn(j, { type: 'v4run', outputs, layout, od, rate, hit, levels: levels.slice(start, end) }, isCancelled);
        }));
        const scores = new Float32Array(nNotes * levels.length);
        let offset = 0;
        for (const chunk of chunks) { scores.set(chunk, offset); offset += chunk.length; }
        return scores;
      } catch (e) {
        if (e instanceof CancelledError) throw e;
        return scorer.readRows(levels, isCancelled);
      }
    }
    async function physics() {
      const mode=singleCore.physics==='recurrence' && scorer.canProgress(grid)?'recurrence':singleCore.root;
      if(!live && canReduce && !debug && !supportOnly && !hasMatrixObserver() && singleCore.physics==='recurrence' &&
          grid.length>2 && grid[0]===-4 && config.top>1 && grid[grid.length-1]===config.top) {
        const withItems=!flags.sv, itemsUntested=rate!==1||hit!==''||odOverride!==null||od>10;
        const {weights,windows}=itemInputs(actions,pre,withItems);
        const axisData=axisInputs(notes,actions,rate);
        const solved=await solveFastRoots({
          grid, top:config.top, u0:config.u0, u1:config.u1, scorer, readLevels,
          weights, axisWeights:axisData.weights, windows, withItems, isCancelled,
        });
        const fastAxes={events:axisData.events, weights:axisData.weights, results:solved.axisResults,
          totalStatus:solved.totalStatus, totalResidual:solved.totalResidual};
        return {
          theta:solved.theta, flag:solved.flag, withItems, itemsUntested, weights, windows,
          itemRoots:solved.itemRoots, windowRoots:solved.windowRoots, scores:null, lazy:null,
          rootScores:solved.rootScores, fastAxes, fastRoot:true,
        };
      }
      if(!live && canReduce && (mode==='exact'||mode==='coarse'||mode==='recurrence') && grid.length>2 &&
          grid[grid.length-1]===config.top && grid.slice(0,-1).every((x,i)=>!i||x>grid[i-1])) {
        const lazy=gridRootEngine(grid,config.top,scorer,readLevels,isCancelled,mode,scorer.stats);
        await lazy.fill();
        const {theta,flag}=await lazy.solve(lazy.aggregate(0,nNotes,null),config.u0,null);
        if (supportOnly) return { theta, flag };
        const whole=lazy.dynamic(theta);
        const rootScores=whole.complete?whole.scores.slice():null;
        const withItems=!flags.sv,itemsUntested=rate!==1||hit!==''||odOverride!==null||od>10;
        const {weights,windows}=itemInputs(actions,pre,withItems);
        const itemRoots=weights?[]:null;
        for(const w of weights??[]) itemRoots.push((await lazy.solve(lazy.aggregate(0,nNotes,w),config.u1,null)).theta);
        const windowRoots=[],hint={k:0,theta};
        for(const {from,to} of windows) windowRoots.push((await lazy.solve(lazy.aggregate(from,to,null),config.u0,hint)).theta);
        return {theta,flag,withItems,itemsUntested,weights,windows,itemRoots,windowRoots,scores:null,lazy,rootScores};
      }
      const gridRows = new Map();
      const lazy = null;
      const scores = lazy ? null : await readLevels(grid);
      if(scorer.stats) scorer.stats.gridAt+=grid.length*nNotes;
      for (let k = 0; k < grid.length; k++) {
        gridRows.set(round(grid[k]), scores.subarray(k * nNotes, (k + 1) * nNotes));
      }
      const rootScorer = repeatedScores(scorer, gridRows);
      await checkpoint(isCancelled);
      const totals = lazy ? null : prefix(scores, nNotes, grid.length);
      const full = averageRange(grid, totals, rootScorer, 0, nNotes, isCancelled, lazy);
      const { theta, flag } = await root(full, grid, config.top, config.u0);
      if (supportOnly) return { theta, flag };
      const rootScores=singleCore.physics==='simd'?rootScorer.completeRow(theta):null;
      const withItems = !flags.sv;
      const itemsUntested = rate !== 1 || hit !== '' || odOverride !== null || od > 10;
      const { weights, windows } = itemInputs(actions, pre, withItems);
      const itemRoots = weights ? [] : null;
      for (const w of weights ?? []) {
        const weighted = averageWeighted(grid, scores, rootScorer, w, isCancelled, lazy);
        itemRoots.push((await root(weighted, grid, config.top, config.u1)).theta);
      }
      const windowRoots = [];
      const hint = { k: 0 };
      for (const { from, to } of windows) {
        const range = averageRange(grid, totals, rootScorer, from, to, isCancelled, lazy);
        windowRoots.push((await root(range, grid, config.top, config.u0, hint)).theta);
      }
      return { theta, flag, withItems, itemsUntested, weights, windows, itemRoots, windowRoots, scores, lazy,rootScores };
    }
    let value;
    let calculationFailed = false;
    try {
      value = await physics();
    } catch (error) {
      calculationFailed = true;
      throw error;
    } finally {
      try { await live?.releaseV4?.(outputs); }
      catch (cleanupError) { if (!calculationFailed) throw cleanupError; }
    }
    const { theta, flag, withItems, itemsUntested, weights, windows, itemRoots, windowRoots, scores, lazy } = value;
    if (supportOnly === 'theta') return { theta, flag };
    onProgress?.(90);
    const t2 = performance.now();
    const bins = binValues(actions, h, await scorer.readRows([0], isCancelled, true), config);
    const { x, m, L } = bins;
    let H;
    if (singleCore.head==='native'||singleCore.head==='native-fast') H=Array.from(this.session.runBins(x,m,L,theta));
    else {
      const Tensor=this.ort.Tensor;
      const res=await this.session.run({
        x:new Tensor('float32',x,[1,C,L]), m:new Tensor('bool',m,[1,L]),
        t:new Tensor('float32',Float32Array.of(theta),[1])});
      H=Array.from(res.o0.data);
    }
    const mean = H.reduce((a, b) => a + b, 0) / H.length;
    const star = config.sc[0] + config.sc[1] * mean;
    if (!Number.isFinite(star) || !Number.isFinite(theta)) throw new Error('读数异常');
    await checkpoint(isCancelled);
    if (supportOnly === 'star') return { star, theta, flag, backend: 'wasm' };
    const losses = withItems ? Float32Array.from(value.rootScores??await scorer.readRows([theta], isCancelled), value => 1 - value) : null;
    const items = withItems ? itemReadout({ weights, roots: itemRoots, losses, star, theta, config }) : { items: null, stamina: null };
    const segments = segmentReadout({ windows, roots: windowRoots, star, theta, config });
    const untested = (rate !== 1 && rate !== 1.5) || hit !== '' || odOverride !== null || od > 10;
    onProgress?.(100);
    const ms = { a: t1 - t0, b: t2 - t1, c: performance.now() - t2 };
    const result = { star, theta, flag, untested, itemsUntested, ...items, ...segments, ms, backend: 'wasm', fastRoot: Boolean(value.fastRoot) };
    const layerStart = performance.now();
    const layerLosses = losses ?? (value.rootScores && Float32Array.from(value.rootScores, p=>1-p));
    result.multidim = readMultidim({notes, actions, rate, grid, scores, lazy, losses:layerLosses, star, theta, config, head:this.session.lastAffine, fastAxes:value.fastAxes});
    result.ms.multidim = performance.now()-layerStart;
    if (debug) {
      result.debug = { actions, h, pre, blocks, ...outputs, ...bins, scores, H, losses, windows, weights, itemRoots, windowRoots };
      if (lazy || grid.length !== config.grid.length) {
        // Preserve the complete reference-grid debug API. The page never requests
        // this array; a diagnostic consumer pays for the omitted rows on access.
        let cachedScores;
        result.debug = { ...result.debug, get scores() {
          if (cachedScores) return cachedScores;
          const complete = new Float32Array(config.grid.length * nNotes);
          for (const [k, t] of config.grid.entries()) {
            const j = grid.indexOf(t);
            const known = j < 0 ? null : lazy ? (lazy.rows[j]?.complete?lazy.rows[j].scores:null) : scores.subarray(j * nNotes, (j + 1) * nNotes);
            complete.set(known || scorer.run([t]), k * nNotes);
          }
          cachedScores = complete;
          return complete;
        }, set scores(value) { cachedScores = value; } };
      }
    }
    return result;
  }
}
