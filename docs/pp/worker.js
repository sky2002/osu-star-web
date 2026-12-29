import {createPpLibrary, estimateTotalPp, neutralProfile, playedKeys, rankPp} from './recommend.js';
import {estimatePersonalDeltaU} from './ratio.js';
import {normalizeParams} from '../js/v5/personal-predictor.js';
import {getLoadedPpIndex} from '../js/pp-math.js';

const library = createPpLibrary();
const indexes = new Map(), ratios = new Map(), estimates = new Map();
let latest, params, profile, plays, played, scope = 'nm';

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
      ratios.clear();
      estimates.clear();
    }
    // Once requested, the full estimate follows the player across list filters.
    if (options.mod !== 'nm' || options.loadRates) scope = 'all';
    const [maps, inventory] = await Promise.all([estimateOnly ? null : library(options.mod), library(scope)]);
    if (id !== latest) return;
    const ratio = personalRatio(inventory, client);
    const {deltaU} = ratio;
    // Keep the cached current profile intact across repeated switches.
    let player = profile ?? neutralProfile(options.target, params);
    if (profile && Number.isFinite(options.peakLevel)) player = {...profile, level:options.peakLevel};
    // Current, peak and preview differ only by level within a profile snapshot.
    const key = [scope, client, player.level, estimateMode, deltaU].join('/');
    let estimate = estimates.get(key), estimateMs = 0;
    if (!estimate) {
      const start = performance.now();
      estimate = estimateTotalPp(inventory, player, params, {client, deltaU, upper:estimateMode === 'upper'});
      estimateMs = performance.now() - start;
      estimates.set(key, estimate);
    }
    const result = estimateOnly ? {estimateOnly:true} : rankPp(maps, player, params, {
      ...options, deltaU, played:options.excludePlayed ? played : null,
    });
    const {officialSrVersion, sourceCutoff} = getLoadedPpIndex();
    self.postMessage({id, ...result, scope, ratio, estimate, estimateMs, officialSrVersion, sourceCutoff});
  } catch (err) {
    if (id !== latest) return;
    scope = 'nm';
    self.postMessage({id, error:err.message});
  }
};
