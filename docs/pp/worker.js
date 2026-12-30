import {createPpLibrary, estimateTotalPp, neutralProfile, playedKeys, rankPp} from './recommend.js';
import {estimatePersonalDeltaU} from './ratio.js';
import {normalizeParams} from '../js/v5/personal-predictor.js';
import {buildRetryIndex, loadRetryModel} from '../js/v5/retry-predictor.js';
import {getLoadedPpIndex} from '../js/pp-math.js';

const library = createPpLibrary();
const indexes = new Map(), ratios = new Map(), estimates = new Map();
let latest, params, profile, plays, played, retryIndex, scope = 'nm';

// A cached total remains valid across list filters until a finish crosses
// one of the lookup's age cuts. Card ages are calculated on each list request.
function validUntil(retry) {
  if (!retry) return Infinity;
  let end = Infinity;
  for (const {lastTs} of retry.index.values()) {
    for (const cut of retry.model.ages) {
      if (lastTs + cut > retry.nowSec) {
        end = Math.min(end, lastTs + cut);
        break;
      }
    }
  }
  return end;
}

function personalRatio(inventory, client) {
  const key = scope + '/' + client;
  if (!ratios.has(key)) {
    // The reliable charts are the same for both clients. The residuals aren't.
    if (!indexes.has(scope)) {
      const byKey = new Map();
      for (const map of inventory) byKey.set(map.playedKey, map);
      indexes.set(scope, byKey);
    }
    ratios.set(key, estimatePersonalDeltaU(plays, indexes.get(scope), client));
  }
  return ratios.get(key);
}

self.onmessage = async ({data}) => {
  const {id, state, options} = data;
  const {client, estimateMode = 'typical', estimateOnly} = options;
  latest = id;
  try {
    if (state) {
      params = normalizeParams(state.params);
      profile = state.profile;
      plays = state.plays;
      played = playedKeys(plays);
      retryIndex = buildRetryIndex(state.retryPlays ?? plays);
      ratios.clear();
      estimates.clear();
    }
    // Once requested, the full estimate follows the player across list filters.
    if (options.mod !== 'nm' || options.loadRates) scope = 'all';
    const upper = estimateMode === 'upper';
    const useRetry = options.useRetry && profile?.count > 0 && !Number.isFinite(options.peakLevel) &&
      retryIndex.size && !(estimateOnly && upper);
    const [maps, inventory, model] = await Promise.all([
      estimateOnly ? null : library(options.mod), library(scope), useRetry ? loadRetryModel() : null,
    ]);
    if (id !== latest) return;
    const ratio = personalRatio(inventory, client);
    const {deltaU} = ratio;
    // Keep the cached current profile intact across repeated switches.
    let player = profile ?? neutralProfile(options.target, params);
    if (profile && Number.isFinite(options.peakLevel)) player = {...profile, level:options.peakLevel};
    const nowSec = Math.floor(Date.now() / 1000);
    const retry = model ? {model, index:retryIndex, nowSec} : null;
    const estimateRetry = upper ? null : retry;
    const key = [scope, client, player.level, estimateMode, deltaU, !!estimateRetry].join('/');
    let cached = estimates.get(key), estimateMs = 0;
    if (!cached || nowSec >= cached.until) {
      const start = performance.now();
      const estimate = estimateTotalPp(inventory, player, params, {client, deltaU, upper, retry:estimateRetry});
      estimateMs = performance.now() - start;
      cached = {estimate, until:validUntil(estimateRetry)};
      estimates.set(key, cached);
    }
    const result = estimateOnly ? {estimateOnly:true} : rankPp(maps, player, params, {
      ...options, deltaU, retry, played:options.excludePlayed ? played : null,
    });
    const {officialSrVersion, sourceCutoff} = getLoadedPpIndex();
    self.postMessage({id, ...result, scope, ratio, estimate:cached.estimate, estimateMs,
      estimateUsesRetry:!!estimateRetry, officialSrVersion, sourceCutoff});
  } catch (err) {
    if (id !== latest) return;
    scope = 'nm';
    self.postMessage({id, error:err.message});
  }
};
