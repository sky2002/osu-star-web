import {
  hitCountForClient, loadPpIndex, maniaPp, modReliableFromFlags, PP_MOD_RATE, PP_MODS,
} from '../js/pp-math.js?v=20270101b';
import {createV5Catalog} from '../js/v5/catalog.js?v=20270101b';
import {catalogError, withCatalogRetry} from '../js/v5/catalog-retry.js?v=20270101b';
import {createPriorScorer, evaluateM1, normalizeParams, predictAccuracy} from '../js/v5/personal-predictor.js';
import {predictFromLastAcc} from '../js/v5/retry-predictor.js?v=20270101b';
import {invertM1} from '../tizhi/js/v5-dan5-engine.js';
import {convertV1, loadRatioS1, playedKey} from './ratio.js?v=20270101b';

export const PAGE_SIZE = 30;
const MIN_V1 = .88;
const srField = {ht:'offHt', nm:'offNm', dt:'offDt'};
const rates = Object.values(PP_MOD_RATE);
export function playedKeys(plays) {
  const seen = new Set();
  for (const {md5, rate = 1} of plays) {
    if (/^[a-f0-9]{32}$/i.test(md5) && rates.includes(rate)) seen.add(playedKey(md5, rate));
  }
  return seen;
}

// A hypothetical level has no plays and is never persisted.
export function neutralProfile(target, params) {
  const p = normalizeParams(params);
  const level = p.star_field === 'star_pub' ? target : (target - p.pub_scale_b) / p.pub_scale_a;
  return {paramsVersion:p.version, count:0, level, beta:0, u:[0,0,0,0]};
}

// Join the PP and ratio indexes to the measured V5 ratings. Names/aliases
// are independently checked against the W8 bid + MD5 pair.
export function createPpLibrary({fetchImpl = globalThis.fetch} = {}) {
  const catalog = createV5Catalog({fetchImpl});
  // As with the V5 catalog, revalidate the pair after a partial deployment.
  // A fresh worker alone cannot evict a stale response from the HTTP cache.
  const fetchIndex = (url, init) => fetchImpl(url, {...init, cache:'no-cache'});
  const cache = new Map();
  let ratio, nextSlot = 0;
  async function prepare(mod) {
    const rate = PP_MOD_RATE[mod];
    // All three speeds share one download. A failed read must remain retryable.
    ratio ??= loadRatioS1({fetchImpl}).catch(error => { ratio = undefined; throw error; });
    const [pp, maps, names, ratioTable] = await Promise.all([
      loadPpIndex({fetchImpl:fetchIndex, timeoutMs:30000, retry:withCatalogRetry}),
      catalog.ranked(rate), catalog.metadataIndex({throwOnFailure:true}), ratio,
    ]);
    if (pp.status === 'error' && !pp.mismatch) throw catalogError(undefined, pp.cause);
    if (!pp.index) throw Error(pp.message);
    if (pp.manifest.all_jsonl_gz?.sha256 !== maps.source || ratioTable.versionKey !== maps.versionKey) {
      throw Error('PP 索引、控彩表与谱面目录版本不一致，请稍后重试。');
    }
    const candidates = [];
    for (const {bid, rating} of maps.ratings) {
      const row = pp.index.byBid.get(bid);
      if (!row || !modReliableFromFlags(row.flags, mod) || !row.nObj) continue;
      const sr = row[srField[mod]];
      if (!(sr > 0)) continue;
      const {item, text} = names.get(rating.md5) ?? {};
      const ratioS1 = ratioTable.get(bid, mod);
      if (!ratioS1 || !item || item.beatmapId !== bid || item.n_obj !== row.nObj || item.n_ln !== row.nLn) {
        throw Error('曲目与 PP 索引不一致，请稍后重试。');
      }
      // The same candidate can appear in a single-speed list and in 'all'.
      candidates.push({slot:nextSlot++, bid, mod, rate, sr, rating, ratioS1, item, text:text + ' ' + bid,
        playedKey:playedKey(rating.md5, rate), nObj:row.nObj, nLn:row.nLn, od:row.od});
    }
    return candidates;
  }
  function get(mod) {
    if (!cache.has(mod)) {
      const pending = mod === 'all' ? Promise.all(PP_MODS.map(get)).then(groups => groups.flat())
        : prepare(mod);
      cache.set(mod, pending.catch(error => { cache.delete(mod); throw error; }));
    }
    return cache.get(mod);
  }
  return get;
}

const compare = (a, b) => b.pp - a.pp || a.map.bid - b.map.bid || a.map.rate - b.map.rate;
const compareGain = (a, b) => b.netGain - a.netGain || compare(a, b);
const LIMIT = 1000;
const weights = Float64Array.from({length:LIMIT}, (_, k) => .95 ** k);
const bonusFor = n => 416.6667 * (1 - .995 ** Math.min(n, LIMIT));
export const RETRY_AGE_SEC = 90 * 86400;

function mapPp(map, app, client) {
  return maniaPp(map.sr, app, hitCountForClient(map.nObj, map.nLn, client));
}

function keepBest(byBid, row) {
  if (!row) return;
  const old = byBid.get(row.map.bid);
  if (!old || compare(row, old) < 0) byBid.set(row.map.bid, row);
}

// Count every positive PB, but only the first 1,000 scores earn weight.
// Keep ties at the cutoff until the bid/rate comparison has resolved them.
function rankedScores(byBid) {
  const rows = [];
  let count = 0, floor = 0;
  for (const row of byBid.values()) {
    if (!(row.pp > 0)) continue;
    count++;
    if (row.pp < floor) continue;
    rows.push(row);
    if (rows.length === 2 * LIMIT) {
      rows.sort(compare);
      rows.length = LIMIT;
      floor = rows[LIMIT - 1].pp;
    }
  }
  rows.sort(compare);
  rows.length = Math.min(rows.length, LIMIT);
  const bonus = bonusFor(count);
  // Match the reference summation order, with the site's 1,000-score limit.
  let total = bonus, weighted = 0;
  for (let k = 0; k < rows.length; k++) {
    const value = rows[k].pp * weights[k];
    total += value;
    weighted += value;
  }
  return {rows, summary:{total, weighted, bonus, count}};
}

// Scope is the loaded inventory, independent of every list filter.
export function buildEarned(inventory, history, client = 'stable') {
  const byKey = new Map(), byBid = new Map();
  if (history?.size) for (const map of inventory) {
    const pb = history.get(map.playedKey)?.[client];
    if (!pb) continue;
    const {v1, app} = pb;
    const acc = client === 'lazer' ? v1 - (v1 - app) * 16 / 61 : v1;
    const pp = mapPp(map, app, client);
    byKey.set(map.playedKey, {pp, acc});
    keepBest(byBid, {map, pp, acc});
  }
  const {rows, summary} = rankedScores(byBid);
  const bonusGain = bonusFor(summary.count + 1) - summary.bonus;
  // Reverse prefix of weighted adjacent gaps. A one-place shift gains
  // (pp[k-1] - pp[k]) * weight[k] at k. Starting from the tail avoids
  // subtracting two near-identical full totals deep in the ranking.
  const prefix = new Float64Array(rows.length + 1);
  for (let k = rows.length - 1; k >= 0; k--) {
    rows[k].index = k;
    if (k + 1 < LIMIT) {
      prefix[k] = prefix[k + 1] + (rows[k].pp - (rows[k + 1]?.pp ?? 0)) * weights[k + 1];
    }
  }
  return {...summary, rows, prefix, byKey, byBid, bonusGain};
}

export function netGain(earned, map, pp) {
  const {rows, byBid, prefix, bonusGain} = earned;
  const old = byBid.get(map.bid);
  if (!(pp > (old?.pp ?? 0))) return 0;
  // Insert after equal scores. Stop at the old bid, the first vacant
  // position, or the displaced 1,000th score, whichever comes first.
  let i = 0, hi = rows.length;
  while (i < hi) {
    const mid = (i + hi) >>> 1;
    if (rows[mid].pp >= pp) i = mid + 1;
    else hi = mid;
  }
  const end = old?.index ?? Math.min(rows.length, LIMIT - 1);
  if (i > end) return 0;
  const extra = old?.pp > 0 ? 0 : bonusGain;
  return (pp - (rows[i]?.pp ?? 0)) * weights[i] + (prefix[i] - prefix[end]) + extra;
}

// Apply retry correction before lifting the level. For both boost and axis
// effects, compare pure V5 predictions at the selected level in display ACC.
function createPpScorer(profile, params, {
  client = 'stable', deltaU = 0, lift = 0, history, retryModel, peakLevel, nowMs = Date.now(), forecastCache,
}) {
  const peak = Number.isFinite(peakLevel);
  const raised = peak || lift ? {...profile, level:(peak ? peakLevel : profile.level) + lift} : profile;
  const prior = createPriorScorer(raised, params);
  const baseline = !peak && retryModel && history && (lift ? createPriorScorer(profile, params) : prior);
  const nowSec = Math.floor(nowMs / 1000);
  const shift = lift * Math.exp(profile.beta);
  const display = (map, v1) => convertV1(v1, map, client, deltaU).display;
  function forecast(map) {
    const entry = baseline && history.get(map.playedKey);
    let v1;
    if (entry) {
      const mu = baseline(map.rating);
      const correction = predictFromLastAcc(retryModel, mu, entry.lastAcc);
      const staleLow = nowSec - entry.lastTs > RETRY_AGE_SEC && entry.lastAcc < mu;
      if (correction != null && !(staleLow && correction <= mu)) {
        v1 = lift ? evaluateM1(invertM1(correction, params) + map.rating.s * shift, params) : correction;
      }
    }
    v1 ??= prior(map.rating);
    if (!(v1 >= MIN_V1)) return null;
    const {app, display:acc} = convertV1(v1, map, client, deltaU);
    return {map, pp:mapPp(map, app, client), acc, v1};
  }
  function boosted(map) {
    return display(map, prior(map.rating)) > display(map, prior(map.rating, true));
  }
  function mainImpact(map) {
    if (!raised.count) return null;
    const {acc:v1, impacts} = predictAccuracy(raised, map.rating, {params, method:'P1_prior'});
    const acc = display(map, v1);
    let impact = null;
    for (const effect of impacts) {
      const delta = acc - display(map, v1 - effect.acc);
      if (Math.abs(delta) > Math.abs(impact?.delta ?? 0)) {
        impact = {label:effect.label, kind:effect.kind, delta};
      }
    }
    return impact;
  }
  function cached(map) {
    const row = forecastCache.get(map);
    if (row !== undefined) return row;
    const result = forecast(map);
    forecastCache.set(map, result);
    return result;
  }
  return {forecast:forecastCache ? cached : forecast, boosted, mainImpact};
}

// Merge forecasts with verified PBs, including those below the forecast gate.
export function estimateTotalPp(maps, profile, params, options = {}) {
  const {earned = buildEarned(maps, options.history, options.client)} = options;
  const {forecast} = createPpScorer(profile, params, options);
  const best = new Map(earned.byBid);
  for (const map of maps) keepBest(best, forecast(map));
  const {rows, summary} = rankedScores(best);
  const rank = Math.min(rows.length, 100);
  const modCounts = {ht:0, nm:0, dt:0};
  for (let k = 0; k < rank; k++) modCounts[rows[k].map.mod]++;
  const first = rows[0], last = rows[rank - 1];
  const top1 = first ? {
    pp:first.pp, mod:first.map.mod, bid:first.map.bid, title:first.map.item.title,
    acc:first.acc,
  } : null;
  const top100 = last ? {rank, pp:last.pp, mod:last.map.mod} : null;
  return {...summary, top1, top100, modCounts};
}

export function rankPp(maps, profile, params, options = {}) {
  const start = performance.now();
  const {minAcc = 95, query = '', boost, played,
    earned = buildEarned(maps, options.history, options.client)} = options;
  let {page = 1} = options;
  const byGain = options.sort === 'gain' && earned.count > 0;
  const order = byGain ? compareGain : compare;
  const {forecast, boosted, mainImpact} = createPpScorer(profile, params, options);
  const words = query.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const threshold = minAcc / 100;
  // Keep only the requested prefix, with a second page-sized buffer.
  // Count every match and retain ties for the bid/rate tie break.
  const limit = Math.max(1, page) * PAGE_SIZE;
  const rows = [];
  let total = 0, floor = 0;
  for (const map of maps) {
    if (played?.has(map.playedKey)) continue;
    if (words.length && !words.every(word => map.text.includes(word))) continue;
    const row = forecast(map);
    if (!row || row.acc < threshold || !(row.pp > 0)) continue;
    if (boost && !boosted(map)) continue;
    if (byGain) {
      row.netGain ??= netGain(earned, map, row.pp);
      if (!(row.netGain > 0)) continue;
    }
    total++;
    if ((byGain ? row.netGain : row.pp) < floor) continue;
    rows.push(row);
    if (rows.length === 2 * limit) {
      rows.sort(order);
      rows.length = limit;
      floor = byGain ? rows[limit - 1].netGain : rows[limit - 1].pp;
    }
  }
  rows.sort(order);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.max(1, Math.min(pages, page));
  const offset = (page - 1) * PAGE_SIZE;
  const results = rows.slice(offset, offset + PAGE_SIZE).map(({map, pp, acc, v1, netGain:gain}, i) => {
    const {bid, mod, sr, rating, item, od} = map;
    const old = earned.byBid.get(bid);
    return {rank:offset + i + 1, bid, mod, sr, od, star:rating.star_pub, pp, acc, impact:mainImpact(map),
      v1, ratioS1:map.ratioS1 ?? null,
      pb:earned.byKey.get(map.playedKey) ?? null, bidPb:old ? {pp:old.pp, mod:old.map.mod} : null,
      netGain:earned.count ? gain ?? netGain(earned, map, pp) : null,
      title:item.title, artist:item.artist, creator:item.creator, version:item.version};
  });
  return {results, total, pages, page, sort:byGain ? 'gain' : 'pp', scanned:maps.length, ms:performance.now() - start};
}
