import {
  hitCountForClient, loadPpIndex, maniaPp, modReliableFromFlags, PP_MOD_RATE, PP_MODS,
  v1ToLazerDisplayAcc, v1ToPpAcc,
} from '../js/pp-math.js';
import {createV5Catalog} from '../js/v5/catalog.js';
import {createPriorScorer, normalizeParams, predictAccuracy} from '../js/v5/personal-predictor.js';

export const PAGE_SIZE = 30;
const MIN_V1 = .88;
const srField = {ht:'offHt', nm:'offNm', dt:'offDt'};
const rates = Object.values(PP_MOD_RATE);
const key = (md5, rate) => md5.toLowerCase() + '@' + Math.round(rate * 100);
export function playedKeys(plays) {
  const seen = new Set();
  for (const {md5, rate = 1} of plays) {
    if (/^[a-f0-9]{32}$/i.test(md5) && rates.includes(rate)) seen.add(key(md5, rate));
  }
  return seen;
}

// A hypothetical level has no plays and is never persisted.
export function neutralProfile(target, params) {
  const p = normalizeParams(params);
  const level = p.star_field === 'star_pub' ? target : (target - p.pub_scale_b) / p.pub_scale_a;
  return {paramsVersion:p.version, count:0, level, beta:0, u:[0,0,0,0]};
}

// The two numeric indexes suffice for scoring. Names/aliases are the existing
// V5 search table, independently checked against the W8 bid + MD5 pair.
export function createPpLibrary({fetchImpl = globalThis.fetch} = {}) {
  const catalog = createV5Catalog({fetchImpl, timeoutMs:20000});
  const cache = new Map();
  async function prepare(mod) {
    const rate = PP_MOD_RATE[mod];
    const [pp, maps, names] = await Promise.all([
      loadPpIndex({fetchImpl}), catalog.ranked(rate), catalog.metadataIndex(),
    ]);
    if (!pp.index) throw Error(pp.message);
    if (!names || pp.manifest.all_jsonl_gz?.sha256 !== maps.source) {
      throw Error('曲目信息缺失或目录版本不一致，请重新加载。');
    }
    const candidates = [];
    for (const {bid, rating} of maps.ratings) {
      const row = pp.index.byBid.get(bid);
      if (!row || !modReliableFromFlags(row.flags, mod) || !row.nObj) continue;
      const sr = row[srField[mod]];
      if (!(sr > 0)) continue;
      const {item, text} = names.get(rating.md5);
      if (item.beatmapId !== bid || item.n_obj !== row.nObj || item.n_ln !== row.nLn) {
        throw Error('曲目与 PP 索引不一致，请重新加载。');
      }
      candidates.push({bid, mod, rate, sr, rating, item, text:text + ' ' + bid,
        playedKey:key(rating.md5, rate), nObj:row.nObj, nLn:row.nLn, od:row.od});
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

// ScoreV1 is the fitted variable for both clients. Conversion to the PP
// accuracy and lazer's displayed 305 accuracy are two distinct operations.
function mapPp(map, v1, client) {
  const ppAcc = v1ToPpAcc(v1, {client, rate:map.rate});
  const hits = hitCountForClient(map.nObj, map.nLn, client);
  return maniaPp(map.sr, ppAcc, hits);
}

// Only one score per difficulty contributes, even when the list shows all rates.
export function estimateTotalPp(maps, profile, params, {client = 'stable'} = {}) {
  const score = createPriorScorer(profile, params);
  const best = new Map();
  for (const map of maps) {
    const v1 = score(map.rating);
    if (!(v1 >= MIN_V1)) continue;
    const pp = mapPp(map, v1, client);
    if (!(pp > 0)) continue;
    const previous = best.get(map.bid);
    const row = {map, pp, v1};
    if (!previous || compare(row, previous) < 0) best.set(map.bid, row);
  }
  const rows = [...best.values()].sort(compare);
  const count = rows.length, top = Math.min(count, 1000), rank = Math.min(count, 100);
  const modCounts = {ht:0, nm:0, dt:0};
  let weighted = 0;
  for (let k = 0; k < top; k++) {
    weighted += rows[k].pp * .95 ** k;
    if (k < rank) modCounts[rows[k].map.mod]++;
  }
  const bonus = 416.6667 * (1 - .995 ** top);
  const first = rows[0], last = rows[rank - 1];
  const top1 = first ? {
    pp:first.pp, mod:first.map.mod, bid:first.map.bid, title:first.map.item.title,
    acc:client === 'lazer' ? v1ToLazerDisplayAcc(first.v1) : first.v1,
  } : null;
  const top100 = last ? {rank, pp:last.pp, mod:last.map.mod} : null;
  return {total:weighted + bonus, weighted, bonus, count, top1, top100, modCounts};
}

export function rankPp(maps, profile, params, {
  client = 'stable', minAcc = 95, query = '', boost = false, played = null, page = 1,
} = {}) {
  const start = performance.now();
  const score = createPriorScorer(profile, params);
  const display = client === 'lazer' ? v1ToLazerDisplayAcc : a => a;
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
    const v1 = score(map.rating);
    if (!(v1 >= MIN_V1)) continue;
    const acc = display(v1);
    if (acc < threshold || (boost && !(acc > display(score(map.rating, true))))) continue;
    const pp = mapPp(map, v1, client);
    if (!(pp > 0)) continue;
    total++;
    if (pp < floor) continue;
    rows.push({map, pp, acc, v1});
    if (rows.length === 2 * limit) {
      rows.sort(compare);
      rows.length = limit;
      floor = rows[limit - 1].pp;
    }
  }
  rows.sort(compare);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  page = Math.max(1, Math.min(pages, page));
  const offset = (page - 1) * PAGE_SIZE;
  const results = rows.slice(offset, offset + PAGE_SIZE).map(({map, pp, acc, v1}, i) => {
    const {bid, mod, sr, rating, item, od} = map;
    let impact = null;
    if (profile.count) {
      const {impacts} = predictAccuracy(profile, rating, {params, method:'P1_prior'});
      for (const effect of impacts) {
        const delta = acc - display(v1 - effect.acc);
        if (Math.abs(delta) > Math.abs(impact?.delta ?? 0)) {
          impact = {label:effect.label, kind:effect.kind, delta};
        }
      }
    }
    return {rank:offset + i + 1, bid, mod, sr, od, star:rating.star_pub, pp, acc, impact,
      title:item.title, artist:item.artist, creator:item.creator, version:item.version};
  });
  return {results, total, pages, page, scanned:maps.length, ms:performance.now() - start};
}
