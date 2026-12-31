// Chart-only features at 1x, in the order of geom5.features. Keep the
// original presses here, before any repairs made for replay judgement.
const pop = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
const bounds = [-.75, -.375, -.125, .125, .375, .75];

function decode(input) {
  if (typeof input === 'string') return input.replace(/^\uFEFF/, '');
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  const encoding = (b[0] === 255 && b[1] === 254) || b[1] === 0 ? 'utf-16le'
    : (b[0] === 254 && b[1] === 255) || b[0] === 0 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding).decode(b);
}

// Match the catalog's normalized performer/title key, excluding pack names
// and stripping a rate suffix. A positive set ID can rescue missing tags.
function songKey({artist = '', title = '', beatmapsetid}) {
  const norm = s => s.normalize('NFKC').toLowerCase().replace(/ß/g, 'ss')
    .replace(/ς/g, 'σ').replace(/[^\p{L}\p{N}]/gu, '');
  const a = norm(artist);
  const t = norm(title.normalize('NFKC').replace(/×/g, 'x')
    .replace(/[\[(]?(?:x\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*x)[\])]?\s*$/i, ''));
  if (a && t && !/^(various|variousartists?|va|dan|unknown|none)$/.test(a) &&
      !/pack|course|collection|danreform|compilation|selection|practice|variousartists|unknown|untitled/.test(t))
    return a + ':' + t;
  const id = Number(beatmapsetid);
  return Number.isSafeInteger(id) && id > 0 ? '#' + id : '';
}

function metadata(head) {
  const tags = Object.create(null);
  let section = '', od = 5;
  for (const raw of head.split(/[\r\n]+/)) {
    const line = raw.trim();
    if (line.startsWith('[')) section = line.toLowerCase();
    const i = line.indexOf(':');
    if (i < 1) continue;
    const key = line.slice(0, i).trim().toLowerCase(), value = line.slice(i + 1).trim();
    if (section === '[difficulty]' && key === 'overalldifficulty' && value && Number.isFinite(Number(value)))
      od = Number(value);
    if (section === '[metadata]' && /^(artist|title|beatmapsetid)$/.test(key) && value.length <= 1024)
      tags[key] = value;
  }
  return {od, songKey:songKey(tags)};
}

function parse(src, pos) {
  const notes = [], values = new Float64Array(6);
  let sorted = true;
  while (pos < src.length) {
    while (src.charCodeAt(pos) <= 32) pos++;
    if (pos >= src.length || src[pos] === '[') break;
    let field = 0;
    while (field < 6 && pos < src.length) {
      while (src[pos] === ' ' || src[pos] === '\t') pos++;
      const sign = src[pos] === '-' ? -1 : 1;
      if (src[pos] === '+' || src[pos] === '-') pos++;
      let value = 0;
      const start = pos;
      while (src.charCodeAt(pos) >= 48 && src.charCodeAt(pos) <= 57)
        value = value * 10 + src.charCodeAt(pos++) - 48;
      // Truncating the head and tail separately can move a note across
      // the 94 ms hold threshold, or a chart across the two-minute cut.
      if (src[pos] === '.') {
        pos++;
        while (src.charCodeAt(pos) >= 48 && src.charCodeAt(pos) <= 57) pos++;
        value = Number(src.slice(start, pos));
      }
      if (pos === start || !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER) break;
      values[field++] = value * sign;
      if (field === 4 && !(values[3] & 128)) break;
      while (pos < src.length && !',\n\r:'.includes(src[pos])) pos++;
      if (src[pos] !== ',') break;
      pos++;
    }
    while (pos < src.length && src[pos] !== '\n' && src[pos] !== '\r') pos++;
    if (field < 4) continue;
    const time = values[2], lane = Math.min(3, Math.max(0, Math.floor(values[0] / 128)));
    if (notes.length && time < notes[notes.length - 1].time) sorted = false;
    notes.push({time, lane, end:field === 6 ? Math.max(time, values[5]) : time});
  }
  if (!sorted) notes.sort((a, b) => a.time - b.time);
  return notes;
}

function ramp(x, lo, hi) {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

function entropy(x) {
  const sum = Math.max(1, x.reduce((a, b) => a + b, 0));
  let h = 0;
  for (const v of x) if (v > 0) h -= v / sum * Math.log(v / sum);
  return h / Math.log(x.length);
}

function argmax(x) {
  let best = 0;
  for (let i = 1; i < x.length; i++) if (x[i] > x[best]) best = i;
  return best;
}

// Conditional probabilities for chord size and overlap in each of the four
// row patterns, indexed by previous chord size and observation symbol.
function emissions() {
  const sizes = [[.97, .025, .004, .001], [.51, .47, .018, .002],
    [.48, .16, .35, .01], [.34, .41, .20, .05]];
  const overlap = [.025, .055, .07, .76];
  return Array.from({length:5}, (_, prev) => {
    const p = Array.from({length:8}, () => Array(4));
    for (let k = 0; k < 4; k++) {
      let sum = 0;
      for (let size = 1; size <= 4; size++) {
        let w = sizes[k][size - 1];
        if (k === 1 || k === 2) {
          if (prev >= 2) w *= size === 1 ? 1.65 : .55;
          if (prev === 1 && size >= 2) w *= 1.35;
        }
        const both = !prev ? 0 : prev + size > 4 ? 1 : overlap[k];
        p[2 * size - 2][k] = w * (1 - both);
        p[2 * size - 1][k] = w * both;
      }
      for (const row of p) sum += row[k];
      for (const row of p) row[k] /= sum;
    }
    return p;
  });
}
const emission = emissions();

function lanePatterns(notes, lanes, unlocked, anchors, vibro) {
  for (const idx of lanes) {
    let e1 = 0, e2 = 0, v1 = 0, v2 = 0, v3 = 0;
    for (let j = 1; j < idx.length; j++) {
      const gap = notes[idx[j]].time - notes[idx[j - 1]].time;
      const active = unlocked[idx[j]] && unlocked[idx[j - 1]];
      e1 = e2;
      e2 = active * ramp(gap, 102, 118) * (1 - ramp(gap, 290, 350));
      v1 = v2;
      v2 = v3;
      v3 = active * (1 - ramp(gap, 102, 118));
      const e = Math.min(e1, e2), v = Math.min(v1, v2, v3);
      if (j >= 2 && e > 0)
        for (let b = j - 2; b <= j; b++) anchors[idx[b]] = Math.max(anchors[idx[b]], e);
      if (j >= 3 && v > 0)
        for (let b = j - 3; b <= j; b++) vibro[idx[b]] = Math.max(vibro[idx[b]], v);
    }
  }
}

function rowPatterns(a, times, mask) {
  const state = new Uint8Array(times.length), post = [.25, .25, .25, .25];
  const hist = Array(7).fill(0), gaps = new Float64Array(8), sorted = new Float64Array(8);
  let lastRatioOK = false, sum = 0, sum2 = 0, valid = 0;
  for (let j = 0; j < times.length; j++) {
    const gap = j ? times[j] - times[j - 1] : 0;
    if (j === 1) gaps.fill(gap);
    sorted.set(gaps);
    sorted.sort();
    const reset = !j || gap > 4 * (sorted[3] + sorted[4]) / 2;
    if (j) gaps[j % 8] = gap;
    const here = mask[j], prev = reset ? 0 : mask[j - 1];
    const size = pop[here], last = pop[prev], overlap = (here & prev) !== 0;
    const symbol = (size - 1) * 2 + Number(overlap);
    let sm = 0;
    for (let k = 0; k < 4; k++) {
      const prior = reset ? .25 : post[k] * (1 - 4 * .02 / 3) + .02 / 3;
      post[k] = prior * emission[last][symbol][k];
      sm += post[k];
    }
    for (let k = 0; k < 4; k++) post[k] /= sm;
    state[j] = argmax(post);
    a[12 + size]++;
    a[17] += size === 1 && !overlap && !reset && gap <= 95;
    a[18] += size >= 2 && !overlap && !reset && gap <= 115;
    a[19 + state[j]]++;
    if (!reset) {
      a[25] += size === 2 && last === 2 && (here ^ prev) === 15;
      a[26] += (size >= 2 && last === 1) || (size === 1 && last >= 2);
      a[27] += size !== last;
      a[28] += (pop[here & 3] - pop[here >> 2]) * (pop[prev & 3] - pop[prev >> 2]) < 0;
      a[29] += gap < 65;
      a[30] += gap < 100;
      a[31] += gap < 150;
      sum += gap;
      sum2 += gap * gap;
      valid++;
      if (lastRatioOK) {
        const prevGap = times[j - 1] - times[j - 2];
        const ratio = Math.abs(gap - prevGap) <= 5 ? 0 : Math.log2(gap / prevGap);
        let bin = 0;
        while (ratio > bounds[bin]) bin++;
        hist[bin]++;
        a[33] += .125 < Math.abs(ratio) && Math.abs(ratio) < .875;
        a[35] += Math.abs(ratio) > .125;
        const first = mask[j - 2];
        if (size === 1 && last === 1 && pop[first] === 1 && gap <= 175) {
          a[23] += (here === prev * 2 && prev === first * 2) || (here * 2 === prev && prev * 2 === first);
          a[24] += here === first && ((here | prev) === 3 || (here | prev) === 12);
        }
      }
    }
    lastRatioOK = !reset;
  }
  a[32] = Math.sqrt(Math.max(0, sum2 * valid / Math.max(1, sum * sum) - 1));
  a[34] = entropy(hist);
  return state;
}

function windowFeatures(a, atoms, n) {
  const total = Array(6).fill(0), prefix = new Float64Array(atoms.length + 1);
  let last = -1, active = 0, mixtures = 0;
  for (let i = 0; i < atoms.length; i++) {
    const x = atoms[i];
    const count = x.reduce((s, v) => s + v, 0);
    prefix[i + 1] = prefix[i] + count;
    for (let k = 0; k < 6; k++) total[k] += x[k];
    if (count) {
      const best = argmax(x);
      a[36] += last >= 0 && last !== best;
      last = best;
      active++;
    }
    if (i && prefix[i + 1] > prefix[i - 1]) {
      a[37] += entropy(x.map((v, k) => v + atoms[i - 1][k]));
      mixtures++;
    }
  }
  a[36] /= Math.max(1, active - 1);
  a[37] /= Math.max(1, mixtures);
  for (const count of total) a[38] += (count / n) ** 2;
  const w2 = Math.min(2, atoms.length), w30 = Math.min(30, atoms.length);
  const d2 = new Float64Array(prefix.length - w2);
  let mean = 0, peak2 = 0, peak30 = 0;
  for (let i = 0; i < d2.length; i++) {
    d2[i] = (prefix[i + w2] - prefix[i]) / w2;
    peak2 = Math.max(peak2, d2[i]);
    mean += d2[i];
  }
  for (let j = w30; j < prefix.length; j++)
    peak30 = Math.max(peak30, (prefix[j] - prefix[j - w30]) / w30);
  mean /= d2.length;
  a[39] = peak2 / (n / atoms.length);
  a[40] = peak30 / (n / atoms.length);
  for (const d of d2) {
    a[41] += d >= .75 * peak2;
    a[42] += (d - mean) ** 2;
  }
  a[41] /= d2.length;
  a[42] = Math.sqrt(a[42] / d2.length) / mean;
}

function features(notes) {
  const n = notes.length;
  if (!n) throw new RangeError('empty HitObjects');
  const start = notes[0].time;
  let span = 1;
  for (const note of notes) span = Math.max(span, note.end - start);
  if (span > 24 * 3600 * 1000) throw new RangeError('unusable chart duration');
  const dur = span / 1000, a = Array(43).fill(0);
  const times = [], mask = [], rows = new Uint32Array(n), lanes = [[], [], [], []];
  const tail = Array(4).fill(-100000000), heldBefore = new Float64Array(4);
  const unlocked = new Uint8Array(n), anchors = new Float64Array(n), vibro = new Float64Array(n);
  let r = -1;
  for (let i = 0; i < n; i++) {
    const {time, lane:c, end} = notes[i];
    if (!i || notes[i - 1].time !== time) {
      times[++r] = time;
      mask[r] = 0;
      heldBefore.set(tail); // Simultaneous heads cannot lock one another.
    }
    rows[i] = r;
    mask[r] |= 1 << c;
    const hold = end - time >= 94, lock = heldBefore[c ^ 1] > time;
    unlocked[i] = !(lock || hold);
    a[0] += hold;
    a[1] += end - time;
    a[2] += lock;
    a[3] += hold && time - heldBefore[c] < 150;
    a[6] += time - start >= .6 * span;
    if (hold) tail[c] = end;
    lanes[c].push(i);
  }
  a[1] /= 4 * span;
  a[4] = Math.log(dur);
  a[5] = Math.log1p(n / dur);
  lanePatterns(notes, lanes, unlocked, anchors, vibro);
  const state = rowPatterns(a, times, mask);
  const atoms = Array.from({length:Math.floor(dur) + 1}, () => Array(6).fill(0));
  for (let i = 0; i < n; i++) {
    const j = rows[i], c = notes[i].lane;
    const gap = j ? times[j] - times[j - 1] : 1000;
    const same = j > 0 && (mask[j - 1] & (1 << c)) !== 0;
    const wide = same * unlocked[i] * (1 - ramp(gap, 300, 360)) * (1 - vibro[i]);
    a[7] += wide;
    a[8] += wide * ramp(gap, 180, 230);
    a[9] += anchors[i] * (1 - vibro[i]);
    a[10] += vibro[i];
    a[11] += wide * (Math.max(pop[mask[j]], j ? pop[mask[j - 1]] : 0) >= 3);
    a[12] += same && gap < 145 && state[j] !== 3;
    const k = !unlocked[i] ? 5 : vibro[i] >= .5 ? 1 : wide >= .5 ? 0 :
      anchors[i] >= .5 ? 2 : state[j] === 0 ? 3 : 4;
    atoms[Math.floor((notes[i].time - start) / 1000)][k]++;
  }
  for (const i of [0, 2, 3, 6, 7, 8, 9, 10, 11, 12]) a[i] /= n;
  for (let i = 13; i < 36; i++) if (i !== 32 && i !== 34) a[i] /= times.length;
  windowFeatures(a, atoms, n);
  return {dur, features:a};
}

function probabilities(x, {mu, inv_sd, W, bias, temperature}) {
  const z = bias.slice();
  for (let i = 0; i < x.length; i++) {
    const a = (x[i] - mu[i]) * inv_sd[i];
    for (let k = 0; k < z.length; k++) z[k] += a * W[i][k];
  }
  const max = Math.max(...z);
  const e = z.map(v => Math.exp((v - max) / temperature));
  const sum = e.reduce((s, v) => s + v, 0);
  return e.map(v => v / sum);
}

export function analyzeDan5(input, geom5) {
  const src = decode(input);
  const section = /^[ \t]*\[HitObjects\]/im.exec(src);
  if (!section) throw new RangeError('missing HitObjects');
  const {dur, features:x} = features(parse(src, section.index + section[0].length));
  return {features:x, w:probabilities(x, geom5), ...metadata(src.slice(0, section.index)),
    dur, lnFrac:x[0], vibro:x[10]};
}

// Only this small description belongs in the chart cache.
export function describeDan5(input, geom5) {
  try {
    const {features, ...description} = analyzeDan5(input, geom5);
    return description;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
