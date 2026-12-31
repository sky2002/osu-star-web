import {buildRetryIndex, retryKey} from '../js/v5/retry-predictor.js?v=20261231j';
import {PP_MOD_RATE} from '../js/pp-math.js?v=20261231j';
import {playedKey} from './ratio.js?v=20261231j';

const rates = Object.values(PP_MOD_RATE);
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;

export function verifiedImport(p) {
  return (p.source === 'stable' || p.source === 'lazer') && p.sourceKind !== 'manual' &&
    Number.isSafeInteger(p.total) && p.total > 0 && p.total === p.verifiedTotal &&
    !p.incomplete && !p.excluded && !p.needsReplay;
}

// Retain the latest second's V1 across clients and each client's best paired score.
// At fixed map, speed and client, PP is monotone in 320 accuracy (app).
export function buildPpHistory(plays, nowMs = Date.now()) {
  const finishes = [], history = new Map();
  const nowSec = Math.floor(nowMs / 1000);
  for (const p of plays) {
    const {md5, rate = 1, at, source, ratioV1, ratioApp} = p;
    if (!verifiedImport(p) || !rates.includes(rate) || !/^[a-f0-9]{32}$/i.test(md5) ||
        !Number.isFinite(at) || at < 1000 || Math.floor(at / 1000) >= nowSec ||
        (source === 'stable' && p.splitJudgements)) continue;
    // Rejudging lazer holds can change journal acc and total. The paired
    // native fractions survive, and are the ones used for ranking.
    const paired = p.ratioClient === source && fraction(ratioV1) &&
      fraction(ratioApp) && ratioApp <= ratioV1;
    const legacyV1 = source === 'stable' && p.ratioClient == null && p.ratioApp == null &&
      p.ratioV1 == null && Number.isFinite(p.acc) && fraction(p.acc / 100);
    if (!paired && !legacyV1) continue;
    finishes.push({md5, rate, at, acc:paired ? ratioV1 : p.acc / 100});
    const key = playedKey(md5, rate);
    if (!history.has(key)) history.set(key, {});
    const row = history.get(key);
    const best = row[source];
    if (paired && (!best || ratioApp > best.app || (ratioApp === best.app && ratioV1 > best.v1))) {
      row[source] = {v1:ratioV1, app:ratioApp};
    }
  }
  // Sum ties in a fixed order, even if the journal was imported in reverse.
  finishes.sort((a, b) => a.acc - b.acc);
  const index = buildRetryIndex(finishes, nowMs);
  for (const {md5, rate} of finishes) {
    const row = history.get(playedKey(md5, rate));
    if (row.lastTs != null) continue;
    const {lastAcc, lastTs} = index.get(retryKey(md5, rate));
    row.lastAcc = lastAcc;
    row.lastTs = lastTs;
  }
  return history;
}
