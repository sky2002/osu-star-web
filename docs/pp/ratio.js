import {estimateGapOffset} from '../js/v5/rates.js';
export {G2C_COEFFS, chartGapCorrection, expectedGapG2c, convertV1G2c} from '../js/v5/rates.js';

// B1 shifts the player's level in star_hm units.
export const UPPER_LIFT = 0.3756876729703927;
export function liftForParams(params) {
  return params.star_field === 'star_pub' ? UPPER_LIFT * params.pub_scale_a : UPPER_LIFT;
}

export const playedKey = (md5, rate) => md5.toLowerCase() + '@' + Math.round(rate * 100);

// PP only uses paired judgements on the exact ranked chart × rate in its loaded scope.
export function estimatePersonalDeltaU(plays, candidateByKey, client) {
  return estimateGapOffset(plays, client, ({md5, rate}) => {
    if (typeof md5 === 'string' && Number.isFinite(rate)) return candidateByKey.get(playedKey(md5, rate));
  });
}
