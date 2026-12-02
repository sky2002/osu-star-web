const score = /* wgsl */ `
@group(0) @binding(0) var<storage, read> pressA: array<f32>;
@group(0) @binding(1) var<storage, read> pressB: array<f32>;
@group(0) @binding(2) var<storage, read> releaseA: array<f32>;
@group(0) @binding(3) var<storage, read> releaseB: array<f32>;
@group(0) @binding(4) var<storage, read> shift: array<f32>;
@group(0) @binding(5) var<storage, read> rules: array<f32>;
@group(0) @binding(6) var<storage, read> plan: array<u32>;
@group(0) @binding(7) var<storage, read_write> result: array<f32>;

var<workgroup> press: array<f32, 402>;
var<workgroup> release: array<f32, 602>;
var<workgroup> sums: array<vec2f, 602>;
var<workgroup> scratch: array<vec2f, 64>;
var<workgroup> sharedWords: array<u32, 2>;

fn scanPoint(raw: f32, delta: f32) -> vec2f {
  let pos = clamp((raw - delta) + 301.0, 0.0, 601.0);
  let left = u32(pos);
  let frac = pos - f32(left);
  let mass = select(release[left], 0.0, left == 601u);
  let right = min(left + 1u, 601u);
  return vec2f(sums[left].x + frac * mass, sums[right].y + (1.0 - frac) * mass);
}
fn band(high: vec2f, low: vec2f) -> f32 {
  return max(0.0, select(low.y - high.y, high.x - low.x, high.x <= low.y));
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) id: vec3u, @builtin(num_workgroups) size: vec3u,
        @builtin(local_invocation_index) lane: u32) {
  let g = id.x + id.y * size.x;
  if (lane == 0u) { sharedWords[0] = plan[1]; }
  if (g >= workgroupUniformLoad(&sharedWords[0])) { return; }
  // Each workgroup owns one note at one requested level.
  var lo = 0u;
  var hi = plan[0];
  loop {
    if (lo >= hi) { break; }
    let mid = (lo + hi) / 2u;
    if (plan[4u + 3u * mid] <= g) { lo = mid + 1u; } else { hi = mid; }
  }
  let j = 4u + 3u * lo;
  let offset = select(0u, plan[max(j, 7u) - 3u], lo != 0u);
  let object = plan[j + 1u] + g - offset;
  let level = bitcast<f32>(plan[j + 2u]);
  let rec = plan[2] + 3u * object;
  let pi = plan[rec] * 402u;
  let ri = plan[rec + 1u];
  let first = plan[rec + 2u];
  if (lane == 0u) { sharedWords[1] = ri; }
  let held = workgroupUniformLoad(&sharedWords[1]) != 0xffffffffu;
  var peak = vec2f(-3.4e38);
  for (var k = lane; k < 402u; k += 64u) {
    let v = pressA[pi + k] + level * pressB[pi + k];
    press[k] = v;
    peak.x = max(peak.x, v);
  }
  if (held) {
    for (var k = lane; k < 602u; k += 64u) {
      let ix = ri * 602u + k;
      let v = releaseA[ix] + level * releaseB[ix];
      release[k] = v;
      peak.y = max(peak.y, v);
    }
  }
  scratch[lane] = peak;
  workgroupBarrier();
  for (var step = 32u; step > 0u; step /= 2u) {
    if (lane < step) { scratch[lane] = max(scratch[lane], scratch[lane + step]); }
    workgroupBarrier();
  }
  peak = scratch[0];
  workgroupBarrier();
  var totalP = 0.0;
  for (var k = lane; k < 402u; k += 64u) {
    let mass = exp(press[k] - peak.x);
    press[k] = mass;
    totalP += mass;
  }
  var totalQ = 1.0;
  if (held) {
    for (var k = lane; k < 602u; k += 64u) {
      release[k] = exp(release[k] - peak.y);
    }
    workgroupBarrier();
    let a = min(lane * 10u, 601u);
    let b = min(a + 10u, 601u);
    var sum = 0.0;
    for (var k = a; k < b; k++) { sum += release[k]; }
    scratch[lane] = vec2f(sum);
    workgroupBarrier();
    for (var step = 1u; step < 64u; step *= 2u) {
      var add = vec2f(0.0);
      if (lane >= step) { add.x = scratch[lane - step].x; }
      if (lane + step < 64u) { add.y = scratch[lane + step].y; }
      workgroupBarrier();
      scratch[lane] += add;
      workgroupBarrier();
    }
    var left = 0.0;
    var right = 0.0;
    if (lane > 0u) { left = scratch[lane - 1u].x; }
    if (lane < 63u) { right = scratch[lane + 1u].y; }
    for (var k = a; k < b; k++) {
      sums[k].x = left;
      left += release[k];
    }
    for (var k = b; k > a; k--) {
      right += release[k - 1u];
      sums[k - 1u].y = right;
    }
    let hitMass = scratch[63].x;
    if (lane == 0u) { sums[601] = vec2f(hitMass, 0.0); }
    totalQ = hitMass + release[601];
    workgroupBarrier();
  }
  var scoreSum = 0.0;
  for (var k = lane; k < 401u; k += 64u) {
    if (!held) {
      scoreSum += press[k] * rules[k];
      continue;
    }
    let base = first + 9u * k;
    let extra = rules[base + 2u];
    if (extra < 0.0) { continue; }
    let delta = shift[ri] * (f32(k) - 200.0);
    var q = scanPoint(rules[base], delta).y / 6.0;
    q += extra * scanPoint(rules[base + 1u], delta).y;
    for (var bandId = 0u; bandId < 3u; bandId++) {
      let ptrIndex = base + 3u + 2u * bandId;
      let a = scanPoint(rules[ptrIndex], delta);
      let b = scanPoint(rules[ptrIndex + 1u], delta);
      q += band(a, b) * select(1.0 / 3.0, 1.0 / 6.0, bandId == 2u);
    }
    scoreSum += press[k] * q;
  }
  scratch[lane] = vec2f(scoreSum, totalP);
  workgroupBarrier();
  for (var step = 32u; step > 0u; step /= 2u) {
    if (lane < step) { scratch[lane] += scratch[lane + step]; }
    workgroupBarrier();
  }
  if (lane == 0u) { result[g] = scratch[0].x / (scratch[0].y * totalQ); }
}
`;

const reduce = /* wgsl */ `
@group(0) @binding(0) var<storage, read> scores: array<f32>;
@group(0) @binding(1) var<storage, read> weights: array<f32>;
@group(0) @binding(2) var<storage, read> plan: array<u32>;
@group(0) @binding(3) var<storage, read_write> totals: array<f32>;
var<workgroup> subtotal: array<f32, 64>;
var<workgroup> groups: u32;

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) id: vec3u, @builtin(num_workgroups) size: vec3u,
        @builtin(local_invocation_index) lane: u32) {
  let g = id.x + id.y * size.x;
  if (lane == 0u) { groups = plan[0]; }
  if (g >= workgroupUniformLoad(&groups)) { return; }
  let p = 2u + g * 4u;
  let first = plan[p];
  let count = plan[p + 1u];
  let at = plan[p + 2u];
  let map = plan[p + 3u];
  var value = 0.0;
  for (var k = lane; k < count; k += 64u) {
    var x = scores[first + k] - 0.96;
    if (plan[1] != 0u) { x = 1.0 - scores[first + k]; }
    if (map != 0xffffffffu) { x *= weights[map + k]; }
    value += x;
  }
  subtotal[lane] = value;
  workgroupBarrier();
  for (var step = 32u; step > 0u; step /= 2u) {
    if (lane < step) { subtotal[lane] += subtotal[lane + step]; }
    workgroupBarrier();
  }
  if (lane == 0u) { totals[at] += subtotal[0]; }
}
`;

const stamina = /* wgsl */ `
@group(0) @binding(0) var<storage, read> prior: array<f32>;
@group(0) @binding(1) var<storage, read> rows: array<u32>;
@group(0) @binding(2) var<storage, read_write> values: array<f32>;

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) id: vec3u, @builtin(num_workgroups) size: vec3u,
        @builtin(local_invocation_index) lane: u32) {
  let i = (id.x + id.y * size.x) * 64u + lane;
  if (i >= arrayLength(&rows)) { return; }
  let start = rows[i] * 24u;
  var x = 0.0;
  var y = 0.0;
  var carry = vec2f(0.0);
  for (var k = 1u; k < 24u; k += 3u) {
    let v = vec2f(prior[start + k], prior[start + k + 1u]);
    let u = vec2f(1.0) + v;
    let term = select(v, log(u) * (v / max(u - vec2f(1.0), vec2f(1e-30))), u > vec2f(1.0)) - carry;
    let next = vec2f(x, y) + term;
    carry = (next - vec2f(x, y)) - term;
    x = next.x;
    y = next.y;
  }
  values[i] = (x / 8.0 + y / 8.0) * 0.5;
}
`;

const histogram = /* wgsl */ `
@group(0) @binding(0) var<storage, read> values: array<u32>;
@group(0) @binding(1) var<storage, read> rule: array<u32>;
@group(0) @binding(2) var<storage, read_write> counts: array<atomic<u32>, 257>;

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) id: vec3u, @builtin(num_workgroups) size: vec3u,
        @builtin(local_invocation_index) lane: u32) {
  let i = (id.x + id.y * size.x) * 64u + lane;
  if (i >= arrayLength(&values)) { return; }
  let value = values[i];
  if (value >= 0x7f800000u) { atomicAdd(&counts[256], 1u); return; }
  if ((value & rule[0]) == rule[1]) {
    atomicAdd(&counts[(value >> rule[2]) & 255u], 1u);
  }
}
`;

const mark = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> values: array<u32>;
@group(0) @binding(1) var<storage, read> rule: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) id: vec3u, @builtin(num_workgroups) size: vec3u,
        @builtin(local_invocation_index) lane: u32) {
  let i = (id.x + id.y * size.x) * 64u + lane;
  if (i >= arrayLength(&values)) { return; }
  values[i] = bitcast<u32>(select(0.0, 1.0, values[i] >= rule[0]));
}
`;

export const bPrograms = Object.freeze({ score, reduce, stamina, histogram, mark });

