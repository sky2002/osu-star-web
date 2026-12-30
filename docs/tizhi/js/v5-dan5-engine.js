import {DEFAULT_PARAMS, evaluateM1, historicalPeak, normalizeParams} from '../../js/v5/personal-predictor.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const fraction = x => Number.isFinite(x) && x >= 0 && x <= 1;
const EPS = 1e-12;
// r11 applies only to rice. LN keeps the frozen model's slope and top_k.
const RICE_MIN_SLOPE = 0.87;
const RICE_TOP_K = 100;
const RICE_DECAY = 0.95;

// Right-sided interval search shared by the increasing link and the rulers.
function interval(knots, z) {
  let lo = 0, hi = knots.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (knots[mid] <= z) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function invertM1(acc, params = DEFAULT_PARAMS) {
  if (!Number.isFinite(acc)) return NaN;
  const {x, y, coef, tail} = params.m1 ?? params;
  const p = clamp(acc, 1e-15, 1 - 1e-15), last = x.length - 1;
  if (p < y[0]) return x[0] + Math.log(p / y[0]) / tail[0];
  if (p > y[last]) return x[last] - Math.log((1 - p) / (1 - y[last])) / tail[1];
  const j = interval(y, p);
  const a = coef[0][j], b = coef[1][j], c = coef[2][j], d = coef[3][j];
  let lo = x[j], hi = x[j + 1];
  for (let i = 0; i < 35; i++) {
    const mid = (lo + hi) / 2, t = mid - x[j];
    if (((a * t + b) * t + c) * t + d < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// Journal acc is always V1 in percent. A split total in a saved play tells
// us how to count releases, not how many MAX judgements the player earned.
function readV2({accV2, ratioV1, ratioApp, splitJudgements, acc, source, sourceKind, needsReplay}) {
  if (fraction(accV2)) return {accV2, source:'accV2'};
  // The PP pair describes the original run, never the replay rejudgement.
  const rejudged = sourceKind === 'lazer-rejudge' || (source === 'lazer' && !sourceKind && !needsReplay);
  if (!rejudged && fraction(ratioV1) && fraction(ratioApp))
    return {accV2:(225 * ratioV1 + 80 * ratioApp) / 305, source:'ratio'};
  const split = splitJudgements && !source && !sourceKind;
  return {accV2:acc / 100, source:split ? 'split' : 'legacy'};
}

export function scoreV2(play) {
  const {accV2, source} = readV2(play);
  return {accV2, usedV1Fallback:source === 'legacy'};
}

function grade({x, y, cap}, z) {
  const v = clamp(z, x[0], x[x.length - 1]), i = interval(x, v);
  // Some of the original fitted knots exceed the cap. Clip only the result.
  return clamp(y[i] + (y[i + 1] - y[i]) / (x[i + 1] - x[i]) * (v - x[i]), 1, cap);
}

// A temporary calibration can lift today's level above every observed peak.
export function peakProfile(profile, params = DEFAULT_PARAMS) {
  if (!profile) return profile;
  const baseLevel = Number.isFinite(profile.calibration?.baseLevel)
    ? profile.calibration.baseLevel : profile.level;
  const p = normalizeParams(params);
  const peak = historicalPeak(profile.history, p);
  let best = baseLevel;
  if (peak) {
    best = Math.max(baseLevel, profile.history[peak.peakIndex].level);
  } else if (Number.isFinite(profile.peakLevelPub)) {
    const level = p.star_field === 'star_pub' ? profile.peakLevelPub
      : (profile.peakLevelPub - p.pub_scale_b) / p.pub_scale_a;
    best = Math.max(baseLevel, level);
  }
  return best === profile.level ? profile : {...profile, level:best};
}

// The reference projection uses a neutral slope correction and 96% for all
// six rulers. Find the median in difficulty units before reading the grade.
function project(profile, probes, model, params) {
  if (!Number.isFinite(profile?.level) || profile.u?.length !== 4 || !profile.u.every(Number.isFinite))
    return null;
  const bar = invertM1(model.params.rice_bar, params);
  const points = probes.map(({star_hm, v, s, z_dan_pub}) => {
    let margin = profile.level - star_hm;
    for (let i = 0; i < 4; i++) margin += v[i] * profile.u[i];
    const eta = invertM1(evaluateM1(s * margin, params), params);
    return z_dan_pub + model.pub_scale_a * (eta - bar) / s;
  }).sort((a, b) => a - b);
  const mid = points.length >> 1;
  return points.length % 2 ? points[mid] : (points[mid - 1] + points[mid]) / 2;
}

function flagged(p) {
  return p && (p.is_sv || p.is_sb || p.has_sv || p.has_sb || p.has_osb || (p.flags & 0x87));
}

function eligible(p, rules, catalog, md5) {
  return Number.isFinite(p.acc) && p.acc >= 0 && p.acc <= 100 &&
    Number.isFinite(p.rate) && p.rate >= rules.rate_min && p.rate <= rules.rate_max &&
    !p.variable && !(p.rate === 1 && p.speed_mod) && !p.ez && !p.failed && p.passed !== false &&
    p.completed !== false && !p.incomplete && !p.unchecked && !p.needsReplay &&
    !(p.verifiedTotal != null && p.total != null && p.verifiedTotal !== p.total) &&
    !p.excluded && !flagged(p) && !flagged(p.rating) && !catalog?.excluded?.has(md5);
}

function subjects({w, lnFrac}, rules) {
  const first = lnFrac >= rules.ln_force ? 4 : w.indexOf(Math.max(...w));
  if (first === 4) return [4];
  let other = first === 0 ? 1 : 0;
  for (let i = 0; i < 4; i++) if (i !== first && w[i] > w[other]) other = i;
  return w[other] >= rules.sec_min ? [first, other] : [first];
}

// REFORM INTRO courses are outside the official 1st–Eta progression.
const reformIntro = new Set([
  '42549601029cfa933678d2f3e99eb772',
  '574c25b8ce4cace4eb18f0003d4f8466',
  'ad443dee0e185b1d473dedb546d37ebe',
]);
const courseTerms = /\b(?:dan|courses?)\b|\d+(?:st|nd|rd|th)?\s*dan\b|段位|整段|考段/i;

/** Qualifying readings before song deduplication, ranking and outlier removal. */
export function creditPlay(play, model, catalog, params = DEFAULT_PARAMS) {
  const md5 = play.md5?.toLowerCase(), r = model.params;
  if (!eligible(play, r, catalog, md5) || Object.hasOwn(model.official, md5) || reformIntro.has(md5)) return [];
  const {z_dan_pub:z, s, v, dan5} = play.rating ?? {};
  if (!Number.isFinite(z) || !Number.isFinite(s) || s <= 0 || v?.length !== 4 ||
      !v.every(Number.isFinite) || v[2] >= r.v2_max) return [];
  const chart = catalog?.get(md5) ?? dan5;
  if (chart?.w?.length !== 5 || !chart.w.every(fraction) || !chart.w.some(x => x > 0) ||
      !fraction(chart.lnFrac) || !fraction(chart.vibro) || chart.vibro >= r.vibro_max ||
      !Number.isFinite(chart.od) || !Number.isFinite(chart.dur) || chart.dur <= 0) return [];
  // Only long, uncatalogued charts at native speed. Singles can say "Marathon" or "Dans".
  if (chart.dur >= 360 && !catalog?.md5Index?.has(md5) &&
      (courseTerms.test(play.title) || courseTerms.test(play.version))) return [];
  const keys = subjects(chart, r), ln = keys[0] === 4;
  if (chart.od < (ln ? r.od_ln : r.od_rice)) return [];
  const reading = ln ? readV2(play) : null;
  const acc = reading?.accV2 ?? play.acc / 100, source = reading?.source ?? 'accV1';
  const usedV1Fallback = source === 'legacy';
  const bar = !ln ? r.rice_bar : usedV1Fallback ? r.ln_bar_v1_fallback : r.ln_bar_v2;
  const cut = !ln ? r.rice_cut : usedV1Fallback ? r.ln_cut_v1_fallback : r.ln_cut_v2;
  if (acc + EPS < cut) return [];
  const h = model.pub_scale_a * (invertM1(acc, params) - invertM1(bar, params));
  const inc = h / (!ln && h > 0 ? Math.max(s, RICE_MIN_SLOPE) : s);
  // Catalog groups are integers (including zero), local identities strings.
  const song = chart.songGroup ?? (chart.songKey || md5);
  const readings = [];
  for (const k of keys) {
    if (k === 3 && chart.dur / play.rate < r.stamina_dur_s) continue;
    const ruler = model.rulers[k], base = grade(ruler, z);
    const raw = grade(ruler, z + inc) - base;
    const delta = ln ? clamp(raw, -r.delta_cap, r.delta_cap)
      : h > 0 ? r.delta_cap * Math.tanh(raw / r.delta_cap) : Math.max(raw, -r.delta_cap);
    const credited = clamp(base + delta, 1, ruler.cap);
    readings.push({k, song, play, base, delta, credited, acc, source, usedV1Fallback});
  }
  return readings;
}

function officialClear(play, item, rules) {
  if (play.rate !== 1 || play.source === 'manual') return null;
  // Imported scores can still be waiting for the matching local chart.
  if (play.total != null && play.verifiedTotal !== play.total) return null;
  let acc = play.acc / 100;
  if (item.k === 4) {
    const reading = scoreV2(play);
    if (reading.usedV1Fallback || reading.accV2 + EPS < rules.official_clear_ln_v2) return null;
    acc = reading.accV2;
  } else if (acc < rules.official_clear_rice) return null;
  return {...item, md5:play.md5.toLowerCase(), grade:item.dan, acc, at:play.at};
}

const mean = rows => rows.reduce((sum, row) => sum + row.credited, 0) / rows.length;
const descending = (a, b) => b.credited - a.credited;

function keepBest(bucket, key, row) {
  const old = bucket.get(key);
  if (!old || row.credited > old.credited) bucket.set(key, row);
}

function displayRow(row, reason, weight = 0) {
  return {...row, counted:reason === 'counted', reason, weight, contribution:weight * row.credited};
}

function riceScore(ranked, {have, status, fallbackGrade}, cap) {
  const tailWeight = RICE_DECAY ** have, songWeight = 1 - tailWeight;
  const tailContribution = tailWeight * (fallbackGrade ?? 0);
  let sum = 0;
  const eligibleRows = ranked.map((row, i) => {
    if (i >= have) return displayRow(row, i < RICE_TOP_K ? 'stray' : 'overflow');
    const entry = displayRow(row, 'counted', (1 - RICE_DECAY) * RICE_DECAY ** i);
    sum += entry.contribution;
    return entry;
  });
  const grade = fallbackGrade == null ? (status === 'sparse' ? null : sum / songWeight)
    : have === 0 ? fallbackGrade : clamp(sum + tailContribution, 1, cap);
  return {mode:'pp95_tail', grade, songWeight, tailWeight, tailContribution,
    eligibleRows, eligibleCount:eligibleRows.length};
}

function lnDisplay(rates, winners, ranked, {rows, have, status}, limit) {
  // Match the actual winning objects, even when rates tie or displace a song
  // beyond the first 20 display positions. Leave the scoring rows untouched.
  const counted = new Set(rows), top = new Set(ranked.slice(0, limit));
  return [...rates.values()].sort(descending).map(row => {
    if (status === 'sparse') return displayRow(row, 'sparse');
    if (counted.has(row)) return displayRow(row, 'counted', 1 / have);
    if (winners.get(row.song) !== row) return displayRow(row, 'same_song_rate');
    return displayRow(row, top.has(row) ? 'stray' : 'outside_top20');
  });
}

// Some grades have two different official songs for the same subject.
function better(clear, old) {
  if (!old || clear.grade !== old.grade) return !old || clear.grade > old.grade;
  return clear.acc > old.acc || (clear.acc === old.acc && clear.at > old.at);
}

export function calculateDan5(plays, profile, model, catalog, params = DEFAULT_PARAMS) {
  const peak = peakProfile(profile, params);
  const r = model.params, buckets = Array.from({length:5}, () => new Map());
  const lnRates = new Map();
  const passed = new Map(), highest = Array(6).fill(null);
  for (const play of plays) {
    const md5 = play.md5?.toLowerCase();
    // Official clears are separate evidence and never enter the estimate.
    if (Object.hasOwn(model.official, md5)) {
      if (!eligible(play, r, catalog, md5)) continue;
      const clear = officialClear(play, model.official[md5], r);
      if (!clear || !better(clear, passed.get(md5))) continue;
      passed.set(md5, clear);
      if (better(clear, highest[clear.k])) highest[clear.k] = clear;
      continue;
    }
    for (const row of creditPlay(play, model, catalog, params)) {
      keepBest(buckets[row.k], row.song, row);
      if (row.k === 4) {
        const key = `${typeof row.song}:${row.song}@${Math.round(play.rate * 10000)}`;
        keepBest(lnRates, key, row);
      }
    }
  }
  const skills = buckets.map((bucket, k) => {
    const ranked = [...bucket.values()].sort(descending);
    const rows = ranked.slice(0, k === 4 ? r.top_k : RICE_TOP_K);
    if (rows.length > r.quorum) {
      const floor = mean(rows.slice(0, 5)) - r.stray_gap + EPS;
      while (rows.length > r.quorum && rows.at(-1).credited <= floor) rows.pop();
    }
    const have = rows.length;
    const status = have < r.quorum ? 'sparse' : have < r.rough_threshold ? 'rough' : 'reference';
    const fallbackZ = project(peak, model.probes.skills[k], model, params);
    const fallbackGrade = fallbackZ == null ? null : grade(model.rulers[k], fallbackZ);
    const sample = {have, status, rows, fallbackZ, fallbackGrade, official:highest[k]};
    if (k < 4) return {...sample, ...riceScore(ranked, sample, model.rulers[k].cap)};
    const eligibleRows = lnDisplay(lnRates, bucket, ranked, sample, r.top_k);
    return {...sample, grade:status === 'sparse' ? fallbackGrade : mean(rows),
      mode:'top20_equal', eligibleRows, eligibleCount:eligibleRows.length};
  });
  const z = project(peak, model.probes.course, model, params);
  const course = {z_dan_pub:z, grade:z == null ? null : grade(model.rulers[5], z), official:highest[5]};
  return {skills, course, official:[...passed.keys()].sort().map(md5 => passed.get(md5))};
}

const greek = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta'];
export function formatDan(value, ln = false) {
  if (!Number.isFinite(value)) return '—';
  const position = clamp(value, 1, ln ? 15 : 17), n = Math.round(position);
  const ordinal = ['1st', '2nd', '3rd'][n - 1] ?? n + 'th';
  const label = ln ? 'LN ' + ordinal : n <= 10 ? ordinal : greek[n - 11];
  if (Math.abs(position - n) <= .15 + EPS) return '≈ ' + label;
  return label + (position > n ? ' 高' : ' 低');
}
