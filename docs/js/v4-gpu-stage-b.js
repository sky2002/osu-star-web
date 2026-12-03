import { bPrograms } from './v4-gpu-stage-b-kernels.js';
import { ruleTable, holdTable, usefulLevels } from './v4-gpu-stage-b-math.js';
import { itemInputs, itemReadout, segmentReadout } from './v4-items.js';
import { ssLeft } from './pyutil.js';
import { checkpoint } from './task-control.js';
import { readMultidim } from './md-layer.js';
import { sampleTrace } from './md-samples.js';

const pipelineCache = new WeakMap();
const none = 0xffffffff;
const scoreCenter = Math.fround(0.96);
const wordBits = new Float32Array(1);
const wordView = new Uint32Array(wordBits.buffer);
function bits(value) { wordBits[0] = value; return wordView[0]; }

function getPipelines(device) {
  if (!pipelineCache.has(device)) {
    const pending = Promise.all(Object.entries(bPrograms).map(async ([name, code]) => {
      const module = device.createShaderModule({ code });
      const pipe = await device.createComputePipelineAsync({
        layout: 'auto', compute: { module, entryPoint: 'main' }
      });
      return [name, pipe];
    })).then(Object.fromEntries);
    pipelineCache.set(device, pending);
    pending.catch(() => pipelineCache.delete(device));
  }
  return pipelineCache.get(device);
}

function resources(device) {
  const buffers = new Set();
  const max = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize);
  const side = Math.min(65535, device.limits.maxComputeWorkgroupsPerDimension);
  const usage = GPUBufferUsage;
  function allocate(size, flags, data) {
    size = Math.max(4, size);
    if (size > max) throw new RangeError('Buffer capacity exceeded');
    const out = device.createBuffer({ size, usage: flags, mappedAtCreation: !!data });
    buffers.add(out);
    if (data) {
      new Uint8Array(out.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      out.unmap();
    }
    return out;
  }
  function release(buffer) {
    if (buffers.delete(buffer)) buffer.destroy();
  }
  function pass(command, pipe, args, groups) {
    const x = Math.min(side, groups), y = Math.ceil(groups / x);
    if (y > side) throw new RangeError('Dispatch capacity exceeded');
    const group = device.createBindGroup({ layout: pipe.getBindGroupLayout(0),
      entries: args.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const task = command.beginComputePass();
    task.setPipeline(pipe);
    task.setBindGroup(0, group);
    task.dispatchWorkgroups(x, y);
    task.end();
  }
  const upload = data => allocate(data.byteLength, usage.STORAGE, data);
  const writable = data => allocate(data.byteLength, usage.STORAGE | usage.COPY_DST, data);
  const output = size => allocate(size, usage.STORAGE | usage.COPY_SRC | usage.COPY_DST);
  function copyForRead(command, source, count) {
    const result = allocate(count * 4, usage.COPY_DST | usage.MAP_READ);
    command.copyBufferToBuffer(source, 0, result, 0, count * 4);
    return result;
  }
  async function mapped(result, Type = Float32Array) {
    try {
      await result.mapAsync(GPUMapMode.READ);
      const data = new Type(result.getMappedRange()).slice();
      result.unmap();
      return data;
    } finally { release(result); }
  }
  async function read(command, source, count, Type = Float32Array) {
    const result = copyForRead(command, source, count);
    device.queue.submit([command.finish()]);
    return mapped(result, Type);
  }
  return { max, side, upload, writable, output, read, copyForRead, mapped, release, pass, dispose() {
    for (const b of buffers) b.destroy();
    buffers.clear();
  } };
}

function partIndex(parts, row) {
  let lo = 0, hi = parts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (parts[mid].start + parts[mid].count <= row) lo = mid + 1; else hi = mid;
  }
  if (!parts[lo] || parts[lo].start > row) throw new RangeError('Missing data row');
  return lo;
}

async function staminaMask(device, r, pipes, actions, parts, cancel, weights) {
  const { times, heads } = actions;
  const eligible = ssLeft(heads, ssLeft(times, times[heads[0]] + 15000));
  const pieces = [], n = heads.length - eligible;
  if (!n) return { pieces, count: 0 };
  for (const part of parts.pre) {
    await checkpoint(cancel);
    const from = Math.max(eligible, ssLeft(heads, part.start));
    const to = ssLeft(heads, part.start + part.count);
    if (from >= to) continue;
    const rows = r.upload(Uint32Array.from(heads.subarray(from, to), x => x - part.start));
    const out = r.output(4 * (to - from));
    const command = device.createCommandEncoder();
    r.pass(command, pipes.stamina, [part.buffer, rows, out], Math.ceil((to - from) / 64));
    device.queue.submit([command.finish()]);
    pieces.push({ start: from, count: to - from, buffer: out });
    r.release(rows);
  }
  // On stored nonnegative floats, >= a linearly interpolated quantile
  // selects exactly the entries >= the upper order statistic (ties included).
  const rank = Math.ceil((n - 1) * 0.7);
  let below = 0, mask = 0, prefix = 0;
  for (const shift of [24, 16, 8, 0]) {
    await checkpoint(cancel);
    const cmd = device.createCommandEncoder();
    const spec = r.upload(Uint32Array.of(mask, prefix, shift));
    const counts = r.output(257 * 4);
    for (const piece of pieces) {
      r.pass(cmd, pipes.histogram, [piece.buffer, spec, counts], Math.ceil(piece.count / 64));
    }
    const bins = await r.read(cmd, counts, 257, Uint32Array);
    r.release(counts);
    r.release(spec);
    if (bins[256]) throw new Error('Invalid chart values');
    let digit = 0;
    while (digit < 256 && below + bins[digit] <= rank) below += bins[digit++];
    if (digit === 256) throw new Error('Invalid chart rank');
    mask = (mask | (255 << shift)) >>> 0;
    prefix = (prefix | (digit << shift)) >>> 0;
  }
  const cmd = device.createCommandEncoder();
  const threshold = r.upload(Uint32Array.of(prefix));
  for (const piece of pieces) {
    r.pass(cmd, pipes.mark, [piece.buffer, threshold], Math.ceil(piece.count / 64));
  }
  const copies = weights && pieces.map(piece => r.copyForRead(cmd, piece.buffer, piece.count));
  device.queue.submit([cmd.finish()]);
  r.release(threshold);
  if (copies) await Promise.all(copies.map(async (buf, j) => {
    weights.set(await r.mapped(buf), pieces[j].start);
  }));
  return { pieces, count: n - below };
}

function prepareShards(device, r, actions, parts, spec, weights, stamina, levelCount) {
  const { heads, lnH, D, nNotes } = actions;
  const actionToNote = new Int32Array(actions.nActions);
  for (let i = 0; i < nNotes; i++) actionToNote[heads[i]] = i;
  const longAt = new Int32Array(nNotes).fill(-1);
  for (let i = 0; i < lnH.length; i++) longAt[actionToNote[lnH[i]]] = i;
  const dummy = r.upload(new Float32Array(1));
  const chunks = [];
  const maxRows = Math.min(4096, Math.floor(r.max / (4 * Math.max(8, levelCount))));
  const maxTables = Math.floor((Math.min(r.max, 16 * 1024 * 1024) / 4 - 402) / (9 * 401));
  if (maxRows < 1 || maxTables < 1) throw new RangeError('Insufficient table capacity');
  // Beyond this duration the lower release bound is always open, and early
  // heads have exceeded every grade interval. Their table is identical.
  const cap = Math.ceil(Math.max(2 * spec.w[4] + 1, 200 * spec.rate + spec.w[4] + 2,
    200 * spec.rate - spec.w[3] + 1, ...spec.a)) + 2;
  for (let first = 0; first < nNotes;) {
    const p = partIndex(parts.Ap, first), head = parts.Ap[p];
    let q = -1;
    const tables = new Map(), entries = [];
    let to = first;
    for (; to < Math.min(nNotes, head.start + head.count, first + maxRows); to++) {
      const ln = longAt[to];
      let ri = none, table = 0;
      if (ln >= 0) {
        const section = partIndex(parts.Ar, ln);
        if (q >= 0 && q !== section) break;
        q = section;
        const d = Math.min(cap, D[ln]);
        if (!tables.has(d)) {
          if (tables.size >= maxTables) break;
          tables.set(d, tables.size);
        }
        table = 402 + 401 * 9 * tables.get(d);
        ri = ln - parts.Ar[q].start;
      }
      entries.push(to - head.start, ri, table);
    }
    const count = to - first, rules = new Float32Array(402 + tables.size * 401 * 9);
    rules.set(spec.tap);
    for (const [d, j] of tables) rules.set(holdTable(d, spec), 402 + 401 * 9 * j);
    const weightRows = new Float32Array(count * (weights?.length ?? 0));
    for (let j = 0; j < (weights?.length ?? 0) - 1; j++) {
      weightRows.set(weights[j].subarray(first, to), j * count);
    }
    const weightBuffer = weightRows.length ? r.writable(weightRows) : dummy;
    if (stamina?.pieces.length) {
      const command = device.createCommandEncoder();
      const rowStart = (weights.length - 1) * count;
      for (const piece of stamina.pieces) {
        const a = Math.max(first, piece.start), b = Math.min(to, piece.start + piece.count);
        if (b <= a) continue;
        command.copyBufferToBuffer(piece.buffer, 4 * (a - piece.start), weightBuffer,
          4 * (rowStart + a - first), 4 * (b - a));
      }
      device.queue.submit([command.finish()]);
    }
    chunks.push({ start: first, count, rows: Uint32Array.from(entries),
      weights: weightBuffer,
      inputs: [head.buffer, parts.Bp[p].buffer, parts.Ar[q]?.buffer ?? dummy,
        parts.Br[q]?.buffer ?? dummy, parts.rho[q]?.buffer ?? dummy, r.upload(rules)] });
    first = to;
  }
  return chunks;
}

function makeScopes(n, windows, weights, stamina) {
  const whole = { from: 0, to: n, weight: -1, total: n };
  const items = (weights ?? []).map((w, j) => ({ from: 0, to: n, weight: j,
    total: j === weights.length - 1 ? stamina.count : w.reduce((sum, x) => sum + x, 0) }));
  const ranges = windows.map(({ from, to }) => ({ from, to, weight: -1, total: to - from }));
  return { whole, items, ranges, all: [whole, ...items, ...ranges] };
}

// A common grid evaluates each note once per level and shares that row across
// overlapping windows. Refinement evaluates only the requested intersections.
async function measure(device, r, pipes, shards, queries, commonLevels, loss, fixed, cancel, capture) {
  const totals = r.output(4 * queries.length);
  const copies = [];
  try {
    for (const shard of shards) {
      await checkpoint(cancel);
      const stop = shard.start + shard.count;
      const jobs = [], reads = [];
      let next = 0;
      function scoreJob(from, to, level) {
        const base = next;
        next += to - from;
        jobs.push(next, from - shard.start, bits(level));
        return base;
      }
      if (commonLevels) for (const level of commonLevels) scoreJob(shard.start, stop, level);
      for (let i = 0; i < queries.length; i++) {
        const { scope, level, row } = queries[i];
        const from = Math.max(shard.start, scope.from), to = Math.min(stop, scope.to);
        if (from >= to || !scope.total) continue;
        const local = from - shard.start;
        const base = commonLevels ? row * shard.count + local : scoreJob(from, to, level);
        const weight = scope.weight < 0 ? none : scope.weight * shard.count + local;
        reads.push(base, to - from, i, weight);
      }
      if (!reads.length) continue;
      const plan = new Uint32Array(4 + jobs.length + shard.rows.length);
      plan.set([jobs.length / 3, next, 4 + jobs.length, 0]);
      plan.set(jobs, 4);
      plan.set(shard.rows, 4 + jobs.length);
      const scorePlan = r.upload(plan);
      const reducePlan = r.upload(Uint32Array.from([reads.length / 4, Number(loss), ...reads]));
      const scores = r.output(4 * next);
      const cmd = device.createCommandEncoder();
      r.pass(cmd, pipes.score, [...shard.inputs, scorePlan, scores], next);
      r.pass(cmd, pipes.reduce, [scores, shard.weights, reducePlan, totals], reads.length / 4);
      if (fixed) {
        const row = commonLevels.indexOf(0);
        if (row < 0) throw new Error('Missing fixed level');
        const buffer = r.output(4 * shard.count);
        cmd.copyBufferToBuffer(scores, row * shard.count * 4, buffer, 0, shard.count * 4);
        fixed.push({ start: shard.start, count: shard.count, buffer });
      }
      if (capture) copies.push({ buffer: r.copyForRead(cmd, scores, next), shard, reads });
      device.queue.submit([cmd.finish()]);
      for (const b of [scorePlan, reducePlan, scores]) r.release(b);
    }
    const values = await r.read(device.createCommandEncoder(), totals, queries.length);
    await Promise.all(copies.map(async ({buffer, shard, reads}) => {
      capture(await r.mapped(buffer), shard, reads, queries);
    }));
    if (!values.every(Number.isFinite)) throw new Error('Invalid chart values');
    return Float64Array.from(values, (x, i) => loss ? x :
      (queries[i].scope.total ? scoreCenter + x / queries[i].scope.total : 0));
  } finally { r.release(totals); }
}

function batched(evaluate) {
  let pending = [], queued = false;
  async function flush() {
    const requests = pending;
    pending = [];
    queued = false;
    try {
      const values = await evaluate(requests);
      requests.forEach((q, i) => q.resolve(values[i]));
    } catch (error) {
      requests.forEach(q => q.reject(error));
    }
  }
  return (scope, level) => new Promise((resolve, reject) => {
    pending.push({ scope, level, resolve, reject });
    if (!queued) { queued = true; queueMicrotask(flush); }
  });
}

export async function runStageB(device, actions, parts, config, session, options, solveGridRoot) {
  const { notes:inputNotes, totalOnly=false, od, rate = 1, hit = '', flags = {}, odOverride = null, isCancelled, onProgress } = options;
  const notes=totalOnly ? null : inputNotes;
  const started = performance.now();
  const r = resources(device);
  try {
    const pipes = await getPipelines(device);
    await checkpoint(isCancelled);
    const withItems = !totalOnly && !flags.sv;
    const n = actions.nNotes;
    const staminaWeights = withItems ? new Float64Array(n) : null;
    const stamina = withItems ? await staminaMask(device, r, pipes, actions, parts, isCancelled, notes && staminaWeights) : null;
    const { weights, windows } = totalOnly ? {weights:null,windows:[]} : itemInputs(actions, null, withItems, staminaWeights);
    const levels = usefulLevels(config.grid, config.top);
    const shards = prepareShards(device, r, actions, parts, ruleTable(od, rate, hit), weights, stamina, levels.length);
    const scopes = makeScopes(actions.nNotes, windows, weights, stamina);
    const grid = scopes.all.flatMap(scope => levels.map((level, row) => ({ scope, level, row })));
    const noteGrid = notes && new Float32Array(levels.length * n);
    const samples = notes && sampleTrace(levels, n);
    const captureGrid = notes && ((values, {start, count}) => {
      for (let j=0; j<levels.length; j++) {
        noteGrid.set(values.subarray(j*count, (j+1)*count), j*n + start);
      }
    });
    function record(values, base, first, count, scope, t) {
      const id = samples.level(Math.fround(t));
      if (id < 0) return;
      const w = weights?.[scope.weight];
      for (let k=0; k<count; k++) if (!w || w[first+k] > 0) {
        samples.push(first+k, id, values[base+k]);
      }
    }
    const captureSamples = notes && ((values, shard, reads, queries) => {
      for (let j=0; j<reads.length; j+=4) {
        const [base, count, i] = [reads[j], reads[j+1], reads[j+2]];
        const {scope, level} = queries[i];
        record(values, base, Math.max(shard.start, scope.from), count, scope, level);
      }
    });
    const fixed = [];
    const matrix = await measure(device, r, pipes, shards, grid, levels, false, fixed, isCancelled, captureGrid);
    const at = batched(queries => measure(device, r, pipes, shards, queries, null, false, null, isCancelled, captureSamples));
    const tail = levels.length-1;
    const tailSeen = notes && new Uint8Array(n);
    const wholeLevels = new Set();
    const solved = await Promise.allSettled(scopes.all.map((scope, i) => solveGridRoot(scope.total ? {
      atGrid: k => {
        if (scope===scopes.whole) wholeLevels.add(Math.fround(levels[k]));
        if (notes && k===tail) {
          const id=samples.level(Math.fround(levels[k]));
          const w=weights?.[scope.weight];
          for(let p=scope.from; p<scope.to; p++) if(!tailSeen[p] && (!w || w[p]>0)) {
            samples.push(p,id,noteGrid[k*n+p]);
            tailSeen[p]=1;
          }
        }
        return matrix[i * levels.length + k];
      }, excluded: () => false, at: t => {
        if (scope===scopes.whole) wholeLevels.add(Math.fround(t));
        return at(scope,t);
      }
    } : null, levels, config.top, scope.weight >= 0 ? config.u1 : config.u0, null, 'exact')));
    for (const result of solved) if (result.status === 'rejected') throw result.reason;
    const [{ theta, flag }, ...rest] = solved.map(s => s.value);
    const itemRoots = rest.slice(0, scopes.items.length).map(s => s.theta);
    const windowRoots = rest.slice(scopes.items.length).map(s => s.theta);
    let lossTotals = null;
    // On a variable-speed chart an extrapolated whole-chart level may have no
    // observed per-note row. Preserve the same missing-share boundary as WASM.
    const losses = notes && (withItems || wholeLevels.has(Math.fround(theta))) ? new Float32Array(n) : null;
    if (withItems || losses) {
      const queries = [scopes.whole, ...scopes.items].map(scope => ({ scope, level: theta, row: 0 }));
      const capture = losses && ((values, {start, count}) => {
        for (let i=0; i<count; i++) losses[start+i] = 1-values[i];
      });
      lossTotals = await measure(device, r, pipes, shards, queries, [theta], true, null, isCancelled, capture);
    }
    onProgress?.(90);
    const finish = performance.now();
    const calibrated = await session.calibrate(actions, parts.h, fixed, config, theta, isCancelled, !!notes);
    const H = notes ? calibrated.values : calibrated;
    const mean = H.reduce((a, b) => a + b, 0) / H.length;
    const star = config.sc[0] + config.sc[1] * mean;
    if (!Number.isFinite(theta) || !Number.isFinite(star)) throw new Error('读数异常');
    if (totalOnly) return {star,theta,flag,ms:{a:0,b:finish-started,c:performance.now()-finish}};
    const items = withItems ? itemReadout({ weights, roots: itemRoots, lossTotals,
      weightTotals: scopes.items.map(s => s.total), star, theta, config })
      : { items: null, stamina: null };
    const segments = segmentReadout({ windows, roots: windowRoots, star, theta, config });
    await checkpoint(isCancelled);
    onProgress?.(100);
    const result = { star, theta, flag, untested: (rate !== 1 && rate !== 1.5) || hit !== '' || odOverride !== null || od > 10,
      itemsUntested: rate !== 1 || hit !== '' || odOverride !== null || od > 10, ...items, ...segments,
      ms: { a: 0, b: finish - started, c: performance.now() - finish } };
    if (notes) {
      const start = performance.now();
      result.multidim = readMultidim({notes, actions, rate, grid:levels, scores:noteGrid, lazy:{samples},
        losses, star, theta, config, head:calibrated.head});
      result.ms.multidim = performance.now()-start;
    }
    return result;
  } finally { r.dispose(); }
}

