import {
  buildEarned, createPpLibrary, estimateTotalPp, neutralProfile, playedKeys, rankPp, RETRY_AGE_SEC,
} from './recommend.js?v=20261231j';
import {estimatePersonalDeltaU} from './ratio.js?v=20261231j';
import {normalizeParams} from '../js/v5/personal-predictor.js';
import {getLoadedPpIndex} from '../js/pp-math.js?v=20261231j';
import {loadRetryModel} from '../js/v5/retry-predictor.js?v=20261231j';

const library = createPpLibrary();
const indexes = new Map(), accounts = new Map(), estimates = new Map(), forecasts = new Map();
let latest, params, profile, liftStars, plays, played, history, scope = 'nm';
let cachedAt, expires;

function account(inventory, client) {
  const key = scope + '/' + client;
  if (!accounts.has(key)) {
    // The reliable charts are the same for both clients. The residuals aren't.
    if (!indexes.has(scope)) {
      const byKey = new Map();
      for (const map of inventory) byKey.set(map.playedKey, map);
      indexes.set(scope, byKey);
    }
    const ratio = estimatePersonalDeltaU(plays, indexes.get(scope), client);
    const earned = buildEarned(inventory, history, client);
    const {count, total, weighted, bonus} = earned;
    accounts.set(key, {ratio, earned, summary:{count, total, weighted, bonus}});
  }
  return accounts.get(key);
}

// A tab can remain open across the first second a run becomes stale.
function checkAge(nowSec) {
  if (nowSec >= cachedAt && nowSec < expires) return;
  estimates.clear();
  forecasts.clear();
  cachedAt = nowSec;
  expires = Infinity;
  for (const entry of history?.values() ?? []) {
    const change = entry.lastTs + RETRY_AGE_SEC + 1;
    if (change > nowSec) expires = Math.min(expires, change);
  }
}

self.onmessage = async ({data}) => {
  const {id, state, options} = data;
  const {client, estimateMode = 'typical'} = options;
  latest = id;
  try {
    if (state) {
      params = normalizeParams(state.params);
      profile = state.profile;
      liftStars = state.liftStars;
      plays = state.plays;
      history = profile && state.history?.size ? state.history : null;
      played = playedKeys(plays);
      accounts.clear();
      cachedAt = undefined;
    }
    // Once requested, the full estimate follows the player across list filters.
    if (options.mod !== 'nm' || options.loadRates) scope = 'all';
    const peakLevel = profile && Number.isFinite(options.peakLevel) ? options.peakLevel : null;
    const [maps, inventory, retryModel] = await Promise.all([
      library(options.mod), library(scope), history && peakLevel == null ? loadRetryModel() : null,
    ]);
    if (id !== latest) return;
    const {ratio, earned, summary} = account(inventory, client);
    const {deltaU} = ratio;
    const player = profile ?? neutralProfile(options.target, params);
    // Keep typical level available to the last-ACC lookup before raising it.
    const lift = estimateMode !== 'upper' ? 0 :
      params.star_field === 'star_pub' ? liftStars : liftStars / params.pub_scale_a;
    const nowMs = options.nowMs ?? Date.now();
    checkAge(Math.floor(nowMs / 1000));
    const key = [scope, client, player.level, peakLevel, lift, deltaU].join('/');
    // Keep one set of predictions per client. A dense slot per candidate
    // avoids hashing 55,988 objects on every filter, page or client switch.
    if (forecasts.get(client)?.key !== key) {
      const rows = [];
      forecasts.set(client, {key, get:map => rows[map.slot], set:(map, row) => { rows[map.slot] = row; }});
    }
    const forecastCache = forecasts.get(client);
    const scoring = {client, deltaU, history, retryModel, lift, peakLevel, nowMs, earned, forecastCache};
    let estimate = estimates.get(key), estimateMs = 0;
    if (!estimate) {
      const start = performance.now();
      estimate = estimateTotalPp(inventory, player, params, scoring);
      estimateMs = performance.now() - start;
      estimates.set(key, estimate);
    }
    const result = rankPp(maps, player, params, {
      ...options, ...scoring, played:options.excludePlayed ? played : null,
    });
    const {officialSrVersion, sourceCutoff} = getLoadedPpIndex();
    self.postMessage({id, ...result, scope, ratio, earned:summary, estimate, estimateMs, officialSrVersion, sourceCutoff});
  } catch (err) {
    if (id !== latest) return;
    scope = 'nm';
    self.postMessage({id, error:err.message});
  }
};
