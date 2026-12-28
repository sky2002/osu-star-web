import {createPpLibrary, neutralProfile, playedKeys, rankPp} from './recommend.js';
import {normalizeParams} from '../js/v5/personal-predictor.js';
import {getLoadedPpIndex} from '../js/pp-math.js';

const library = createPpLibrary();
let latest, params, profile, played;
self.onmessage = async ({data}) => {
  const {id, state, options} = data;
  latest = id;
  try {
    if (state) {
      params = normalizeParams(state.params);
      profile = state.profile;
      played = playedKeys(state.plays);
    }
    const maps = await library(options.mod);
    if (id !== latest) return;
    const player = profile ?? neutralProfile(options.target, params);
    const result = rankPp(maps, player, params, {
      ...options, played:options.excludePlayed ? played : null,
    });
    const {officialSrVersion, sourceCutoff} = getLoadedPpIndex();
    self.postMessage({id, ...result, officialSrVersion, sourceCutoff});
  } catch (err) {
    if (id === latest) self.postMessage({id, error:err.message});
  }
};
