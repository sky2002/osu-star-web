import {estimateGapOffset} from '../js/v5/rates.js';
export {G2C_COEFFS, chartGapCorrection, expectedGapG2c, convertV1G2c} from '../js/v5/rates.js';

export const playedKey = (md5, rate) => md5.toLowerCase() + '@' + Math.round(rate * 100);

// PP only uses paired judgements on the exact ranked chart × rate in its loaded scope.
export function estimatePersonalDeltaU(plays, candidateByKey, client) {
  return estimateGapOffset(plays, client, ({md5, rate}) => {
    if (typeof md5 === 'string' && Number.isFinite(rate)) return candidateByKey.get(playedKey(md5, rate));
  });
}
