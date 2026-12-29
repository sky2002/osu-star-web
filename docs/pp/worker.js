import {createPpLibrary, estimateTotalPp, neutralProfile, playedKeys, rankPp} from './recommend.js';
import {normalizeParams} from '../js/v5/personal-predictor.js';
import {getLoadedPpIndex} from '../js/pp-math.js';

const library = createPpLibrary();
const estimates = new Map();
let latest, params, profile, played, scope = 'nm';
self.onmessage = async ({data}) => {
  const {id, state, options} = data;
  latest = id;
  try {
    if (state) {
      params = normalizeParams(state.params);
      profile = state.profile;
      played = playedKeys(state.plays);
      estimates.clear();
    }
    // Once requested, the full estimate follows the player across list filters.
    if (options.mod !== 'nm' || options.loadRates) scope = 'all';
    const [maps, inventory] = await Promise.all([library(options.mod), library(scope)]);
    if (id !== latest) return;
    // Keep the cached current profile intact across repeated switches.
    let player = profile ?? neutralProfile(options.target, params);
    if (profile && Number.isFinite(options.peakLevel)) player = {...profile, level:options.peakLevel};
    // Current, peak and preview differ only by level within a profile snapshot.
    const key = [scope, options.client, player.level].join('/');
    let estimate = estimates.get(key), estimateMs = 0;
    if (!estimate) {
      const start = performance.now();
      estimate = estimateTotalPp(inventory, player, params, {client:options.client});
      estimateMs = performance.now() - start;
      estimates.set(key, estimate);
    }
    const result = rankPp(maps, player, params, {
      ...options, played:options.excludePlayed ? played : null,
    });
    const {officialSrVersion, sourceCutoff} = getLoadedPpIndex();
    self.postMessage({id, ...result, scope, estimate, estimateMs, officialSrVersion, sourceCutoff});
  } catch (err) {
    if (id !== latest) return;
    scope = 'nm';
    self.postMessage({id, error:err.message});
  }
};
