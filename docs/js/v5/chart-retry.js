import {lazerAccuracy} from './rates.js?v=20270101b';
import {predictRetry, retryKey} from './retry-predictor.js?v=20270101b';

// The card and original-speed pack rows share this lookup. Only an actual
// match needs the model, which can still be loading on the first render.
export function createChartRetry({player, method, usePeak, index, getModel}) {
  if (!(player?.count > 0) || !index.size || usePeak || method !== 'P1_prior') return null;
  return (mu, md5, rate, nowSec = Math.floor(Date.now() / 1000)) => {
    if (!md5) return null;
    const history = index.get(retryKey(md5, rate));
    if (!history?.n || history.lastTs >= nowSec) return null;
    return predictRetry(getModel(), {mu, history, nowSec});
  };
}

// Convert each endpoint independently. The last observed score stays in V1.
export function retryDisplay(retry, map, useLazer, deltaU) {
  const display = v1 => useLazer ? lazerAccuracy(v1, map, deltaU).acc : v1;
  return {acc:display(retry.acc), baseAcc:display(retry.baseAcc),
    lo:display(retry.lo), hi:display(retry.hi)};
}
