// Pure osu!mania 4K PP math, empirical gap_sqrt ScoreV1 <-> 320-acc conversion,
// offline calibration, pp-index.json.gz validation/loading, and fast local filter/sort engine (DOM-free).
import { ladderLabel, ladderStar, logSlope, reverseNote, yOf } from './acc-ladder.js';
import { GAP_SQRT_COEFFS, gapCoeffsFor, gapSqrtRaw } from './v5/rates.js?v=20270101b';
import { fetchCatalogBytes } from './v5/catalog-retry.js?v=20270101b';
import {
  ALLOWED_MODEL_VERSIONS,
  catalogBase,
  fetchJsonWithTimeout,
  getCatalogManifest,
  parseJsonBytes,
} from './v4-catalog.js';

export { GAP_SQRT_COEFFS, gapCoeffsFor, gapSqrtRaw };
export const PP_INDEX_TIMEOUT_MS = 15000;
export const PP_INDEX_SCALE = 100000;
export const PP_INDEX_COLS = Object.freeze([
  'bid', 'off_ht', 'off_nm', 'off_dt', 'v4_ht', 'v4_nm', 'v4_dt',
  'n_obj', 'n_ln', 'od_10', 'dur_s', 'flags',
]);

export const PP_FLAG_RELIABLE = 1 << 0; // 1: chart has no SV/SB and is not excluded
export const PP_FLAG_SV = 1 << 1;       // 2: SV fraction > 10%
export const PP_FLAG_SB = 1 << 2;       // 4: storyboard / .osb present
export const PP_FLAG_OOR_HT = 1 << 3;   // 8: HT out of support range
export const PP_FLAG_OOR_NM = 1 << 4;   // 16: NM out of support range
export const PP_FLAG_OOR_DT = 1 << 5;   // 32: DT out of support range

export const PP_MODS = Object.freeze(['ht', 'nm', 'dt']);
export const PP_MOD_RATE = Object.freeze({ ht: 0.75, nm: 1, dt: 1.5 });
export const PP_MOD_LABEL = Object.freeze({ ht: 'HT', nm: 'NM', dt: 'DT' });
export const PP_MOD_BIT = Object.freeze({ ht: 1, nm: 2, dt: 4 });

export const PP_SUBTABS = Object.freeze(['target', 'skill', 'diff']);
export const PP_DIFF_VIEWS = Object.freeze([
  'off_higher', 'v4_higher', 'abs_diff', 'ratio_high', 'band_residual',
]);
export const PP_CLIENTS = Object.freeze(['stable', 'lazer']);
export const PP_TARGET_PRESETS = Object.freeze([200, 300, 400, 500]);

// Aligned with dan-estimate.js DAN_LN_FEW = 0.15 and 3:00 short-chart p75 cutoff.
export const RICE_LN_MAX_FRAC = 0.15;
export const SHORT_CHART_MAX_S = 180;
export const DURATION_SLIDER_MAX_S = 600;
export const DURATION_SLIDER_STEP_S = 15;
export const RATIO_DIFF_MIN_V4_STAR = 2.0;
export const PP_SKILL_MIN = 0.5;
export const PP_SKILL_MAX = 11.0;

// Empirical Bayes shrinkage strength & clamp for personal accuracy-gap offset delta_{g,u}.
// Negative deltaU => higher rainbow ratio => smaller V1-to-PP gap => higher A_pp.
export const PERSONAL_RATIO_K0 = 3.0;
export const PERSONAL_RATIO_CLAMP = 0.012;

const SAFE_INDEX_PATH_RE = /^[a-z0-9._-]+\.json(?:\.gz)?$/i;
const MAX_STAR_UNITS = 1000;

const isNum = x => typeof x === 'number' && Number.isFinite(x);
const isInt = x => typeof x === 'number' && Number.isInteger(x);
const isPlainObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
export function clampSkillStar(v) {
  if (!isNum(v)) return PP_SKILL_MIN;
  return Math.round(clamp(v, PP_SKILL_MIN, PP_SKILL_MAX) * 100) / 100;
}
export function snapDurationSec(sec) {
  if (!isNum(sec)) return 0;
  return clamp(Math.round(sec / DURATION_SLIDER_STEP_S) * DURATION_SLIDER_STEP_S, 0, DURATION_SLIDER_MAX_S);
}

let ppIndexPromise = null;
let loadedPpIndex = null;

export function resetPpIndexCache() {
  ppIndexPromise = null;
  loadedPpIndex = null;
}

export function getLoadedPpIndex() {
  return loadedPpIndex;
}

// ---------------------------------------------------------------- Official osu!mania PP formulas

export function hitCountForClient(nObj, nLn = 0, client = 'stable') {
  const base = Math.max(0, Number(nObj) || 0);
  const holds = Math.max(0, Number(nLn) || 0);
  return client === 'lazer' ? base + holds : base;
}

export function lengthBonus(totalHits) {
  const hits = Math.max(0, Number(totalHits) || 0);
  return 1 + 0.1 * Math.min(1, hits / 1500);
}

export function maniaCustomAccFromCounts(counts) {
  if (!counts) return 0;
  const total = counts.cMax + counts.c300 + counts.c200 + counts.c100 + counts.c50 + counts.cMiss;
  if (!(total > 0)) return 0;
  const num = counts.cMax * 320 + counts.c300 * 300 + counts.c200 * 200 + counts.c100 * 100 + counts.c50 * 50;
  return clamp(num / (total * 320), 0, 1);
}

export function scoreV1AccFromCounts(counts) {
  if (!counts) return 0;
  const total = counts.cMax + counts.c300 + counts.c200 + counts.c100 + counts.c50 + counts.cMiss;
  if (!(total > 0)) return 0;
  const num = (counts.cMax + counts.c300) * 300 + counts.c200 * 200 + counts.c100 * 100 + counts.c50 * 50;
  return clamp(num / (total * 300), 0, 1);
}

export function lazerDisplayAccFromCounts(counts) {
  if (!counts) return 0;
  const total = counts.cMax + counts.c300 + counts.c200 + counts.c100 + counts.c50 + counts.cMiss;
  if (!(total > 0)) return 0;
  const num = counts.cMax * 305 + counts.c300 * 300 + counts.c200 * 200 + counts.c100 * 100 + counts.c50 * 50;
  return clamp(num / (total * 305), 0, 1);
}

/** Exact match to osu.Game.Rulesets.Mania.Difficulty.ManiaPerformanceCalculator. */
export function maniaPp(starRating, scoreAccuracy, totalHits, { modMultiplier = 1 } = {}) {
  if (!isNum(starRating) || !isNum(scoreAccuracy) || !isNum(totalHits) || !isNum(modMultiplier)) return 0;
  const acc = clamp(scoreAccuracy, 0, 1);
  const srTerm = Math.pow(Math.max(starRating - 0.15, 0.05), 2.2);
  const accTerm = Math.max(0, 5 * acc - 4);
  const lenTerm = 1 + 0.1 * Math.min(1, Math.max(0, totalHits) / 1500);
  return 8.0 * srTerm * accTerm * lenTerm * Math.max(0, modMultiplier);
}

export function maniaPpFromCounts(starRating, counts, { modMultiplier = 1 } = {}) {
  if (!counts) return 0;
  const total = counts.cMax + counts.c300 + counts.c200 + counts.c100 + counts.c50 + counts.cMiss;
  const acc = maniaCustomAccFromCounts(counts);
  return maniaPp(starRating, acc, total, { modMultiplier });
}

export function maniaMaxPp(starRating, totalHits, { modMultiplier = 1 } = {}) {
  return maniaPp(starRating, 1, totalHits, { modMultiplier });
}

export function requiredPpAccForTargetPp(targetPp, starRating, totalHits, { modMultiplier = 1 } = {}) {
  if (!isNum(targetPp) || targetPp < 0) return null;
  const maxPp = maniaMaxPp(starRating, totalHits, { modMultiplier });
  if (!(maxPp > 0)) return null;
  if (targetPp === 0) return 0.8;
  if (targetPp > maxPp + 1e-12) return null;
  return clamp(0.8 + 0.2 * (targetPp / maxPp), 0.8, 1);
}

// ---------------------------------------------------------------- gap_sqrt ScoreV1 <-> PP 320-acc & Lazer 305-acc

function forwardGapSqrt(acc, coeffs, deltaU = 0) {
  const a = clamp(isNum(acc) ? acc : 0, 0, 1);
  const du = clamp(isNum(deltaU) ? deltaU : 0, -PERSONAL_RATIO_CLAMP, PERSONAL_RATIO_CLAMP);
  const loss = 1 - a;
  const rawGap = coeffs[0] + coeffs[1] * Math.sqrt(loss) + coeffs[2] * loss + du;
  // Physical invariant: A_pp <= A_V1 (effective gap >= 0), which also keeps the mapping strictly increasing on [0, 1].
  const effGap = rawGap > 0 ? rawGap : 0;
  const out = a - effGap;
  return out <= 0 ? 0 : out >= 1 ? 1 : out;
}

function invertGapSqrt(targetAccPp, coeffs, deltaU = 0) {
  if (!isNum(targetAccPp) || targetAccPp < 0 || targetAccPp > 1) {
    return { accV1: NaN, reachable: false };
  }
  const du = clamp(isNum(deltaU) ? deltaU : 0, -PERSONAL_RATIO_CLAMP, PERSONAL_RATIO_CLAMP);
  const c0 = coeffs[0];
  const c1 = coeffs[1];
  const c2 = coeffs[2];
  const topGap = c0 + du > 0 ? c0 + du : 0;
  const maxReachable = clamp(1 - topGap, 0, 1);
  if (targetAccPp > maxReachable + 1e-12) {
    return { accV1: 1, reachable: false, maxAccPp: maxReachable };
  }
  if (targetAccPp <= 0) {
    const lowGap = c0 + c1 + c2 + du;
    if (lowGap <= 0) return { accV1: 0, reachable: true };
  }

  // Solve g(s) = (1 - c0 - du) - c1*s - (1 + c2)*s^2 = targetAccPp for s = sqrt(1 - a) in [0, 1].
  // Because f(a) = min(a, g(a)) with both branches strictly increasing, f^{-1}(y) = max(y, g^{-1}(y)).
  const qa = 1 + c2;
  const qc = targetAccPp - (1 - c0 - du);
  let aQuad;
  if (qc >= 0) {
    aQuad = 1;
  } else {
    const disc = c1 * c1 - 4 * qa * qc;
    const s = (-2 * qc) / (c1 + Math.sqrt(disc > 0 ? disc : 0));
    aQuad = s >= 1 ? 0 : 1 - s * s;
  }
  const accV1 = clamp(targetAccPp > aQuad ? targetAccPp : aQuad, 0, 1);
  return { accV1, reachable: true };
}

export function expectedAccGap(accV1, opts = {}) {
  const coeffs = gapCoeffsFor(opts);
  const du = clamp(isNum(opts.deltaU) ? opts.deltaU : 0, -PERSONAL_RATIO_CLAMP, PERSONAL_RATIO_CLAMP);
  const raw = gapSqrtRaw(accV1, coeffs) + du;
  return raw > 0 ? raw : 0;
}

export function v1ToPpAcc(accV1, opts = {}) {
  const coeffs = gapCoeffsFor(opts);
  return forwardGapSqrt(accV1, coeffs, opts.deltaU ?? 0);
}

export function ppToV1Acc(targetAccPp, opts = {}) {
  const coeffs = gapCoeffsFor(opts);
  return invertGapSqrt(targetAccPp, coeffs, opts.deltaU ?? 0);
}

export const ppAccToV1Acc = ppToV1Acc;

export function lazer305ToPpAcc(acc305, { deltaU = 0 } = {}) {
  return forwardGapSqrt(acc305, GAP_SQRT_COEFFS.lazer305, deltaU);
}

export function ppAccToLazer305(targetAccPp, { deltaU = 0 } = {}) {
  return invertGapSqrt(targetAccPp, GAP_SQRT_COEFFS.lazer305, deltaU);
}

export function v1ToLazerDisplayAcc(accV1, { deltaU = 0 } = {}) {
  const app = forwardGapSqrt(accV1, GAP_SQRT_COEFFS.lazerV1, deltaU);
  const inv = invertGapSqrt(app, GAP_SQRT_COEFFS.lazer305, deltaU);
  return inv.reachable ? inv.accV1 : 1;
}

export function lazerDisplayToV1Acc(acc305, { deltaU = 0 } = {}) {
  const app = forwardGapSqrt(acc305, GAP_SQRT_COEFFS.lazer305, deltaU);
  const inv = invertGapSqrt(app, GAP_SQRT_COEFFS.lazerV1, deltaU);
  return inv.reachable ? inv.accV1 : 1;
}

// ---------------------------------------------------------------- Offline personal calibration

export function parseSixJudgements(raw) {
  if (raw === null || raw === undefined) return null;
  let parts;
  if (Array.isArray(raw)) {
    parts = raw.map(x => String(x ?? '').trim());
  } else {
    const text = String(raw).trim();
    if (!text) return null;
    parts = text.split(/[\s/／,，|;:]+/).filter(Boolean);
  }
  if (parts.length !== 6) return null;
  const nums = [];
  for (let i = 0; i < 6; i++) {
    if (!/^\d+$/.test(parts[i])) return null;
    const val = Number(parts[i]);
    if (!Number.isSafeInteger(val) || val < 0 || val > 10000000) return null;
    nums.push(val);
  }
  const [cMax, c300, c200, c100, c50, cMiss] = nums;
  const total = cMax + c300 + c200 + c100 + c50 + cMiss;
  if (!(total > 0)) return null;
  return { cMax, c300, c200, c100, c50, cMiss, total };
}

/**
 * Soft judgement-count verification (never hard-blocks valid 6 counts).
 * Returns null on exact match, or { level: 'switch'|'info'|'warn', suggestedClient, delta, expected, text }.
 */
export function checkJudgementTotal(total, nObj, nLn = 0, client = 'stable') {
  if (!isInt(total) || total <= 0 || !isInt(nObj) || nObj <= 0) return null;
  const holds = isInt(nLn) && nLn > 0 ? nLn : 0;
  const expected = hitCountForClient(nObj, holds, client);
  const delta = total - expected;
  const absDelta = Math.abs(delta);
  if (absDelta === 0) return null;

  const minorTol = Math.max(2, Math.ceil(0.005 * expected));
  const largeTol = Math.max(5, Math.ceil(0.02 * expected));

  // Smart client-mismatch detection when chart has meaningful long notes (n_ln >= 5).
  // Only propose switching when the other client is strictly closer than the current client (prevents ping-pong).
  if (holds >= 5) {
    if (client === 'stable') {
      const lazerExp = nObj + holds;
      const lazerTol = Math.max(2, Math.ceil(0.005 * lazerExp));
      const lazerDelta = Math.abs(total - lazerExp);
      if (lazerDelta <= lazerTol && lazerDelta < absDelta) {
        return {
          level: 'switch',
          suggestedClient: 'lazer',
          delta,
          expected,
          text: `判定总数 ${total} 更接近 Lazer 含长条尾判（${lazerExp}），点此切换 Lazer。`,
        };
      }
    } else {
      const stableTol = Math.max(2, Math.ceil(0.005 * nObj));
      const stableDelta = Math.abs(total - nObj);
      if (stableDelta <= stableTol && stableDelta < absDelta) {
        return {
          level: 'switch',
          suggestedClient: 'stable',
          delta,
          expected,
          text: `判定总数 ${total} 更接近 Stable（${nObj}，或 Lazer HO 无长条），点此切换 Stable。`,
        };
      }
    }
  }

  const signDelta = delta > 0 ? `+${delta}` : String(delta);
  if (absDelta <= minorTol) {
    return {
      level: 'info',
      suggestedClient: null,
      delta,
      expected,
      text: `总判定数 ${total} 与预期 ${expected} 相差 ${signDelta}（常见于零长度长条修补或重音合并，已按所填判定计算）。`,
    };
  }
  if (absDelta > largeTol) {
    return {
      level: 'warn',
      suggestedClient: null,
      delta,
      expected,
      text: `总判定数 ${total} 与预期 ${expected} 偏差较大（${signDelta}），仍已按所填判定计算；请核对是否选错难度、未打完/NF，或开了改物件数 mod（IN/HO/DS/CO）。`,
    };
  }
  return {
    level: 'info',
    suggestedClient: null,
    delta,
    expected,
    text: `总判定数 ${total} 与预期 ${expected} 略有偏差（${signDelta}），已按所填判定计算。`,
  };
}

export function evaluateCalibrationPlay(play, ladderParams) {
  if (!play || !ladderParams || !isNum(play.v4Star)) {
    return { ok: false, error: '缺少谱面星数或参数' };
  }
  const mod = PP_MODS.includes(play.mod) ? play.mod : null;
  const rate = mod ? PP_MOD_RATE[mod] : (isNum(play.rate) ? play.rate : 1);
  const nObj = isInt(play.nObj) ? play.nObj : 0;
  const nLn = isInt(play.nLn) ? play.nLn : 0;
  const client = play.client === 'lazer' ? 'lazer' : 'stable';
  const coeffs = gapCoeffsFor({ client, rate, mod });

  let accV1 = NaN;
  let accPp = null;
  let gapResidual = null;
  let maRatio = null;
  let hitCheck = null;
  let parsedCounts = null;

  if (play.inputMode === 'counts') {
    parsedCounts = isPlainObj(play.counts) && isInt(play.counts.total)
      ? play.counts
      : parseSixJudgements(play.countsRaw ?? play.counts);
    if (!parsedCounts) return { ok: false, error: '请输入六个非负整数（MAX / 300 / 200 / 100 / 50 / Miss）' };
    accV1 = scoreV1AccFromCounts(parsedCounts);
    accPp = maniaCustomAccFromCounts(parsedCounts);
    hitCheck = checkJudgementTotal(parsedCounts.total, nObj, nLn, client);
    maRatio = parsedCounts.c300 > 0 ? parsedCounts.cMax / parsedCounts.c300 : (parsedCounts.cMax > 0 ? Infinity : 0);
    if (accV1 >= 0.5) {
      const obsGap = accV1 - accPp;
      const predGap = Math.max(0, gapSqrtRaw(accV1, coeffs));
      gapResidual = obsGap - predGap;
    }
  } else {
    const rawPct = Number(String(play.accPct ?? '').trim().replace('%', ''));
    if (!isNum(rawPct) || rawPct < 50 || rawPct > 100) {
      return { ok: false, error: '请输入 50%–100% 之间的准度' };
    }
    const rawFrac = rawPct / 100;
    if (client === 'lazer') {
      accPp = lazer305ToPpAcc(rawFrac);
      accV1 = lazerDisplayToV1Acc(rawFrac);
    } else {
      accV1 = rawFrac;
      accPp = forwardGapSqrt(accV1, coeffs, 0);
    }
  }

  const accPctV1 = accV1 * 100;
  const clampedPct = clamp(accPctV1, 50, 99.95);
  const skillStar = ladderStar(ladderParams, play.v4Star, clampedPct, rate);
  const belowBound = isNum(ladderParams.below) ? ladderParams.below : PP_SKILL_MIN;
  const belowScale = skillStar < belowBound;
  const revWarn = reverseNote(ladderParams, accPctV1);
  const label = (accPctV1 < 85 || accPctV1 > 99.5) ? 'extrap' : ladderLabel(ladderParams, play.v4Star, accPctV1, rate);

  return {
    ok: true,
    accV1,
    accPctV1,
    accPp,
    maRatio,
    skillStar,
    belowScale,
    label,
    gapResidual,
    hitCheck,
    hitWarning: hitCheck?.text || null,
    reverseWarning: revWarn?.text || null,
    counts: parsedCounts,
  };
}

export function medianOf(values) {
  if (!values.length) return NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return (sorted.length & 1) ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

export function aggregateCalibration(plays, ladderParams) {
  const playResults = (plays || []).map(p => evaluateCalibrationPlay(p, ladderParams));
  const validSkills = [];
  const residuals = [];
  for (const res of playResults) {
    if (!res.ok) continue;
    if (isNum(res.skillStar)) validSkills.push(res.skillStar);
    if (isNum(res.gapResidual)) residuals.push(res.gapResidual);
  }
  if (!validSkills.length) {
    return { ok: false, skillStar: null, clampedSkillStar: null, belowScale: false, aboveScale: false, deltaU: 0, nValid: 0, nWithCounts: 0, playResults };
  }
  const skillStar = medianOf(validSkills);
  const belowBound = isNum(ladderParams?.below) ? ladderParams.below : PP_SKILL_MIN;
  const belowScale = skillStar < belowBound;
  const aboveScale = skillStar > PP_SKILL_MAX;
  const clampedSkillStar = clampSkillStar(skillStar);
  let deltaU = 0;
  const kCount = residuals.length;
  if (kCount > 0) {
    const medRes = medianOf(residuals);
    deltaU = clamp((kCount / (kCount + PERSONAL_RATIO_K0)) * medRes, -PERSONAL_RATIO_CLAMP, PERSONAL_RATIO_CLAMP);
  }
  return {
    ok: true,
    skillStar,
    clampedSkillStar,
    belowScale,
    aboveScale,
    deltaU,
    nValid: validSkills.length,
    nWithCounts: kCount,
    playResults,
  };
}

// ---------------------------------------------------------------- pp-index.json.gz validation & loading

export function modReliableFromFlags(flags, mod) {
  if (!(flags & PP_FLAG_RELIABLE)) return false;
  if (flags & (PP_FLAG_SV | PP_FLAG_SB)) return false;
  if (mod === 'ht' && (flags & PP_FLAG_OOR_HT)) return false;
  if (mod === 'nm' && (flags & PP_FLAG_OOR_NM)) return false;
  if (mod === 'dt' && (flags & PP_FLAG_OOR_DT)) return false;
  return true;
}

export function modOorFromFlags(flags, mod) {
  if (mod === 'ht') return Boolean(flags & PP_FLAG_OOR_HT);
  if (mod === 'dt') return Boolean(flags & PP_FLAG_OOR_DT);
  return Boolean(flags & PP_FLAG_OOR_NM);
}

function parseScaledStar(val, scale) {
  if (val === null) return null;
  if (!isInt(val) || val < 0 || val > scale * MAX_STAR_UNITS) return undefined;
  return val / scale;
}

export function validatePpIndexDoc(doc, { expectedRev = null, expectedCount = null } = {}) {
  if (!isPlainObj(doc)) return null;
  if (doc.schema_version !== 1) return null;
  if (typeof doc.model_version !== 'string' || !ALLOWED_MODEL_VERSIONS.has(doc.model_version)) return null;
  if (expectedRev && doc.rev !== undefined && String(doc.rev) !== String(expectedRev)) return null;
  const scale = doc.scale === undefined ? PP_INDEX_SCALE : doc.scale;
  if (!isInt(scale) || scale <= 0) return null;
  if (doc.cols !== undefined) {
    if (!Array.isArray(doc.cols) || doc.cols.length !== PP_INDEX_COLS.length) return null;
    for (let i = 0; i < PP_INDEX_COLS.length; i++) {
      if (doc.cols[i] !== PP_INDEX_COLS[i]) return null;
    }
  }
  if (!Array.isArray(doc.rows) || doc.rows.length === 0) return null;
  if (expectedCount !== null && doc.rows.length !== expectedCount) return null;

  const byBid = new Map();
  const rows = new Array(doc.rows.length);

  for (let i = 0; i < doc.rows.length; i++) {
    const raw = doc.rows[i];
    if (!Array.isArray(raw) || raw.length !== 12) return null;
    const bid = raw[0];
    if (!isInt(bid) || bid <= 0 || byBid.has(bid)) return null;

    const offHt = parseScaledStar(raw[1], scale);
    const offNm = parseScaledStar(raw[2], scale);
    const offDt = parseScaledStar(raw[3], scale);
    const v4Ht = parseScaledStar(raw[4], scale);
    const v4Nm = parseScaledStar(raw[5], scale);
    const v4Dt = parseScaledStar(raw[6], scale);
    if (offHt === undefined || offNm === undefined || offDt === undefined ||
        v4Ht === undefined || v4Nm === undefined || v4Dt === undefined) {
      return null;
    }

    const nObj = raw[7];
    const nLn = raw[8];
    const od10 = raw[9];
    const durS = raw[10];
    const flags = raw[11];
    if (!isInt(nObj) || nObj < 0) return null;
    if (!isInt(nLn) || nLn < 0 || nLn > nObj) return null;
    if (!isInt(od10) || od10 < 0 || od10 > 150) return null;
    if (!isNum(durS) || durS < 0 || durS > 86400) return null;
    if (!isInt(flags) || flags < 0 || flags > 0xffff) return null;

    const rec = {
      bid,
      offHt,
      offNm,
      offDt,
      v4Ht,
      v4Nm,
      v4Dt,
      nObj,
      nLn,
      lnFrac: nObj > 0 ? nLn / nObj : 0,
      od: od10 / 10,
      durS,
      flags,
    };
    rows[i] = rec;
    byBid.set(bid, rec);
  }

  return {
    schemaVersion: doc.schema_version,
    modelVersion: doc.model_version,
    rev: typeof doc.rev === 'string' ? doc.rev : (expectedRev || ''),
    sourceCutoff: typeof doc.source_cutoff === 'string' ? doc.source_cutoff : '2026-12-01',
    officialSrVersion: typeof doc.official_sr_version === 'string' ? doc.official_sr_version : '20241007',
    scale,
    count: rows.length,
    rows,
    byBid,
  };
}

export async function loadPpIndex({
  fetchImpl = globalThis.fetch,
  baseUrl = null,
  timeoutMs = PP_INDEX_TIMEOUT_MS,
  retry = null,
  useCache = true,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    return { status: 'error', manifest: null, index: null, message: '浏览器环境不支持网络加载。' };
  }
  if (useCache && !baseUrl && ppIndexPromise) return ppIndexPromise;

  async function readIndex(signal) {
    const fetchIndex = signal ? (url, init) => fetchImpl(url, { ...init, signal }) : fetchImpl;
    const manifest = await getCatalogManifest({
      fetchImpl: fetchIndex,
      baseUrl,
      timeoutMs: retry ? timeoutMs : Math.min(timeoutMs, 8000),
      // Each retry needs a fresh pair if a deployment changed the revision.
      useCache: useCache && !retry,
    });
    if (!manifest) {
      return { status: 'error', manifest: null, index: null, message: '静态目录清单加载失败，请检查网络后重试。' };
    }
    if (!manifest.enabled) {
      return { status: 'unavailable', manifest, index: null, message: '静态目录暂未启用。' };
    }
    if (!manifest.pp_index) {
      return {
        status: 'unavailable',
        manifest,
        index: null,
        message: '全站 PP 索引（pp-index.json.gz）尚未发布，数据生成合入后自动启用。',
      };
    }
    const rawPath = manifest.pp_index.path;
    const pathRel = typeof rawPath === 'string' && SAFE_INDEX_PATH_RE.test(rawPath)
      ? rawPath
      : 'pp-index.json.gz';
    const url = new URL(`${pathRel}?r=${encodeURIComponent(manifest.rev)}`, catalogBase(baseUrl));
    const expectedSha256 = manifest.pp_index.sha256 || null;
    // A V5 retry refreshes the manifest, but can reuse bytes verified against
    // this exact revision and digest. Legacy callers retain the V4 reader.
    let doc;
    if (signal && expectedSha256) {
      const bytes = await fetchCatalogBytes(url, {
        version: manifest.rev, sha256: expectedSha256, bytes: manifest.pp_index.size_bytes,
        signal, fetch: (href, init) => fetchImpl(new URL(href), init),
      });
      signal.throwIfAborted();
      doc = await parseJsonBytes(bytes, { timeoutMs });
    } else {
      doc = await fetchJsonWithTimeout(url, fetchIndex, timeoutMs, { expectedSha256 });
    }
    const expectedCount = isInt(manifest.pp_index.count) && manifest.pp_index.count > 0
      ? manifest.pp_index.count
      : (isInt(manifest.count) && manifest.count > 0 ? manifest.count : null);
    const index = validatePpIndexDoc(doc, { expectedRev: manifest.rev, expectedCount });
    if (!index) {
      return {
        status: 'error',
        ...(retry && doc ? { mismatch: true } : {}),
        manifest,
        index: null,
        message: 'PP 索引校验未通过（版本、条数或完整性校验失败），请稍后重试。',
      };
    }
    return { status: 'ok', manifest, index, message: '' };
  }

  // All mods share one retry sequence. Only the winning attempt can publish
  // an index, even if an earlier fetch ignores abort and resolves late.
  const request = retry ? retry(async signal => {
    const out = await readIndex(signal);
    if (out.status === 'error') throw Object.assign(Error(out.message), { outcome: out });
    return out;
  }, { timeoutMs }) : readIndex();
  const task = request.then(out => {
    if (useCache && !baseUrl && ppIndexPromise === task) {
      if (out.status !== 'ok') ppIndexPromise = null;
      loadedPpIndex = out.index;
    }
    return out;
  }, error => {
    if (useCache && !baseUrl && ppIndexPromise === task) {
      ppIndexPromise = null;
      loadedPpIndex = null;
    }
    return error?.outcome ?? { status: 'error', manifest: null, index: null,
      message: 'PP 索引加载异常，请稍后重试。', ...(retry ? { cause: error } : {}) };
  });

  if (useCache && !baseUrl) ppIndexPromise = task;
  return task;
}

// ---------------------------------------------------------------- Candidate join & fast filter/sort engine

function computeBandMedians(candidates, rankedOnly) {
  const buckets = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (rankedOnly && !c.isRanked) continue;
    if (!c.reliable) continue;
    const band = Math.floor(c.v4Star * 2);
    let arr = buckets.get(band);
    if (!arr) {
      arr = [];
      buckets.set(band, arr);
    }
    arr.push(c.diffOffMinusV4);
  }
  const medians = new Map();
  for (const [band, arr] of buckets) {
    medians.set(band, medianOf(arr));
  }
  return medians;
}

export function buildPpCandidates(ppIndex, searchIndex) {
  if (!ppIndex || !searchIndex) return null;
  const list = [];
  for (let i = 0; i < ppIndex.rows.length; i++) {
    const row = ppIndex.rows[i];
    const meta = searchIndex.byBid.get(row.bid);
    if (!meta) continue;
    if (meta.statusCode === 2) continue;
    const isRanked = meta.approved === 1 || meta.approved === 2;
    const isLoved = meta.approved === 4;
    if (!isRanked && !isLoved) continue;

    const specs = [
      ['ht', 0.75, PP_MOD_BIT.ht, row.offHt, row.v4Ht],
      ['nm', 1, PP_MOD_BIT.nm, row.offNm, row.v4Nm],
      ['dt', 1.5, PP_MOD_BIT.dt, row.offDt, row.v4Dt],
    ];
    for (let m = 0; m < 3; m++) {
      const [mod, rate, modBit, offStar, v4Star] = specs[m];
      if (!isNum(offStar) || !isNum(v4Star)) continue;
      const playDurS = row.durS / rate;
      const reliable = modReliableFromFlags(row.flags, mod);
      const oor = modOorFromFlags(row.flags, mod);
      const diffOffMinusV4 = offStar - v4Star;
      list.push({
        key: `${row.bid}:${mod}`,
        bid: row.bid,
        bsid: meta.bsid,
        md5: meta.md5,
        mod,
        modBit,
        rate,
        approved: meta.approved,
        isRanked,
        isLoved,
        artist: meta.artist,
        title: meta.title,
        displayArtist: meta.displayArtist,
        displayTitle: meta.displayTitle,
        version: meta.version,
        creator: meta.creator,
        _hay: meta._hay,
        bidStr: String(row.bid),
        bsidStr: String(meta.bsid),
        offStar,
        v4Star,
        diffOffMinusV4,
        band: Math.floor(v4Star * 2),
        nObj: row.nObj,
        nLn: row.nLn,
        lnFrac: row.lnFrac,
        od: row.od,
        durNmS: row.durS,
        durS: playDurS,
        flags: row.flags,
        reliable,
        oor,
        sv: Boolean(row.flags & PP_FLAG_SV),
        sb: Boolean(row.flags & PP_FLAG_SB),
        srBase: 8.0 * Math.pow(Math.max(offStar - 0.15, 0.05), 2.2),
        lenBonusStable: lengthBonus(row.nObj),
        lenBonusLazer: lengthBonus(row.nObj + row.nLn),
        bandDevRanked: 0,
        bandDevAll: 0,
        bandMedRanked: 0,
        bandMedAll: 0,
      });
    }
  }

  const medRanked = computeBandMedians(list, true);
  const medAll = computeBandMedians(list, false);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const mr = medRanked.get(c.band) ?? 0;
    const ma = medAll.get(c.band) ?? 0;
    c.bandMedRanked = mr;
    c.bandMedAll = ma;
    c.bandDevRanked = c.diffOffMinusV4 - mr;
    c.bandDevAll = c.diffOffMinusV4 - ma;
  }

  return {
    candidates: list,
    count: list.length,
    chartCount: ppIndex.count,
    bandMediansRanked: medRanked,
    bandMediansAll: medAll,
  };
}

export function defaultPpState() {
  return {
    subtab: 'target',
    targetPp: 300,
    mySkill: 4.5,
    client: 'stable',
    stressMinusOne: false,
    deltaU: 0,
    mods: ['ht', 'nm', 'dt'],
    durMin: 0,
    durMax: DURATION_SLIDER_MAX_S,
    riceOnly: false,
    shortOnly: false,
    diffView: 'off_higher',
    includeLoved: false,
    includeUnreliable: false,
    offMin: null,
    offMax: null,
    v4Min: null,
    v4Max: null,
    odMin: null,
    odMax: null,
    query: '',
    hideDone: false,
    markFilter: 'all', // 'all' | 'todo' | 'done' | 'fav' | 'hidden'
    page: 1,
    pageSize: 50,
  };
}

function parseQueryTokens(raw) {
  const clean = String(raw || '').trim().toLowerCase().slice(0, 120);
  if (!clean) return null;
  return clean.split(/\s+/).filter(Boolean).slice(0, 8);
}

function isBetterRank(keyA, candA, keyB, candB, ascending) {
  if (keyA !== keyB) return ascending ? keyA < keyB : keyA > keyB;
  if (candA.bid !== candB.bid) return candA.bid < candB.bid;
  return candA.rate < candB.rate;
}

export function queryPpCandidates(dataset, rawState, ladderParams, { marks = null } = {}) {
  const t0 = performance.now();
  if (!dataset || !Array.isArray(dataset.candidates)) {
    return { total: 0, rows: [], page: 1, pageCount: 1, elapsedMs: 0 };
  }
  const st = { ...defaultPpState(), ...rawState };
  const subtab = PP_SUBTABS.includes(st.subtab) ? st.subtab : 'target';
  const client = st.client === 'lazer' ? 'lazer' : 'stable';
  const isLazer = client === 'lazer';
  const stressDrop = st.stressMinusOne ? 0.01 : 0;
  const deltaU = clamp(isNum(st.deltaU) ? st.deltaU : 0, -PERSONAL_RATIO_CLAMP, PERSONAL_RATIO_CLAMP);

  let modMask = 0;
  const modsArr = Array.isArray(st.mods) && st.mods.length ? st.mods : PP_MODS;
  for (let i = 0; i < modsArr.length; i++) {
    modMask |= PP_MOD_BIT[modsArr[i]] || 0;
  }
  if (modMask === 0) modMask = 7;

  // Loved maps are strictly forbidden on target/skill PP tabs; optional on diff tab.
  const allowLoved = subtab === 'diff' && Boolean(st.includeLoved);
  const allowUnreliable = Boolean(st.includeUnreliable);
  const durMin = Math.max(0, isNum(st.durMin) ? st.durMin : 0);
  const rawDurMax = isNum(st.durMax) ? st.durMax : DURATION_SLIDER_MAX_S;
  const effDurMax = st.shortOnly ? Math.min(rawDurMax, SHORT_CHART_MAX_S) : rawDurMax;
  const hasDurMax = effDurMax < DURATION_SLIDER_MAX_S;
  const riceOnly = Boolean(st.riceOnly);

  const hasOffMin = isNum(st.offMin);
  const hasOffMax = isNum(st.offMax);
  const hasV4Min = isNum(st.v4Min);
  const hasV4Max = isNum(st.v4Max);
  const hasOdMin = isNum(st.odMin);
  const hasOdMax = isNum(st.odMax);
  const tokens = parseQueryTokens(st.query);

  const markMap = marks && typeof marks === 'object' ? marks : null;
  const markFilter = st.markFilter || 'all';
  const hideDone = Boolean(st.hideDone);

  const targetPp = Math.max(1, isNum(st.targetPp) ? st.targetPp : 300);
  const mySkill = clamp(isNum(st.mySkill) ? st.mySkill : 4.5, PP_SKILL_MIN, PP_SKILL_MAX);
  const diffView = PP_DIFF_VIEWS.includes(st.diffView) ? st.diffView : 'off_higher';
  const ratioMinV4 = subtab === 'diff' && diffView === 'ratio_high';

  const candidates = dataset.candidates;
  const needLadder = subtab !== 'diff';
  if (needLadder && !ladderParams) {
    return { total: 0, rows: [], page: 1, pageCount: 1, elapsedMs: performance.now() - t0 };
  }

  const maxPageSize = Math.max(1000, candidates.length);
  const pageSize = Math.max(1, Math.min(maxPageSize, isInt(st.pageSize) ? st.pageSize : 50));
  const reqPage = isInt(st.page) && st.page >= 1 ? st.page : 1;
  const reqStart = isInt(st.startOffset) && st.startOffset >= 0 ? st.startOffset : (reqPage - 1) * pageSize;
  const needK = reqStart + pageSize;
  const useHeap = needK <= 512;
  const ascending = subtab === 'target';

  const heapIdx = useHeap ? new Int32Array(needK) : null;
  const heapKey = useHeap ? new Float64Array(needK) : null;
  let heapLen = 0;

  const fullIdx = useHeap ? null : [];
  const fullKey = useHeap ? null : [];
  let total = 0;

  const y96 = needLadder ? yOf(ladderParams, 96) : 0;
  const starB = needLadder ? ladderParams.star_b : 1.6089;
  const ladderEps = needLadder ? ladderParams.eps : 0.005;
  const coeffsNm = isLazer ? GAP_SQRT_COEFFS.lazerV1 : GAP_SQRT_COEFFS.stableNm;
  const coeffsDt = isLazer ? GAP_SQRT_COEFFS.lazerV1 : GAP_SQRT_COEFFS.stableDt;

  const pushCandidate = (candIdx, keyVal) => {
    total++;
    if (!useHeap) {
      fullIdx.push(candIdx);
      fullKey.push(keyVal);
      return;
    }
    const cand = candidates[candIdx];
    if (heapLen < needK) {
      let pos = heapLen++;
      heapIdx[pos] = candIdx;
      heapKey[pos] = keyVal;
      while (pos > 0) {
        const parent = (pos - 1) >> 1;
        if (isBetterRank(heapKey[parent], candidates[heapIdx[parent]], heapKey[pos], candidates[heapIdx[pos]], ascending)) {
          const tmpI = heapIdx[parent], tmpK = heapKey[parent];
          heapIdx[parent] = heapIdx[pos]; heapKey[parent] = heapKey[pos];
          heapIdx[pos] = tmpI; heapKey[pos] = tmpK;
          pos = parent;
        } else {
          break;
        }
      }
      return;
    }
    if (!isBetterRank(keyVal, cand, heapKey[0], candidates[heapIdx[0]], ascending)) return;
    heapIdx[0] = candIdx;
    heapKey[0] = keyVal;
    let pos = 0;
    for (;;) {
      const left = (pos << 1) + 1;
      if (left >= heapLen) break;
      const right = left + 1;
      let worst = left;
      if (right < heapLen &&
          isBetterRank(heapKey[left], candidates[heapIdx[left]], heapKey[right], candidates[heapIdx[right]], ascending)) {
        worst = right;
      }
      if (isBetterRank(heapKey[pos], candidates[heapIdx[pos]], heapKey[worst], candidates[heapIdx[worst]], ascending)) {
        const tmpI = heapIdx[pos], tmpK = heapKey[pos];
        heapIdx[pos] = heapIdx[worst]; heapKey[pos] = heapKey[worst];
        heapIdx[worst] = tmpI; heapKey[worst] = tmpK;
        pos = worst;
      } else {
        break;
      }
    }
  };

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!(c.modBit & modMask)) continue;
    if (!allowLoved && !c.isRanked) continue;
    if (!allowUnreliable && !c.reliable) continue;
    if (c.durS < durMin) continue;
    if (hasDurMax && c.durS > effDurMax) continue;
    if (riceOnly && c.lnFrac > RICE_LN_MAX_FRAC) continue;
    if (ratioMinV4 && c.v4Star < RATIO_DIFF_MIN_V4_STAR) continue;
    if (hasOffMin && c.offStar < st.offMin) continue;
    if (hasOffMax && c.offStar > st.offMax) continue;
    if (hasV4Min && c.v4Star < st.v4Min) continue;
    if (hasV4Max && c.v4Star > st.v4Max) continue;
    if (hasOdMin && c.od < st.odMin) continue;
    if (hasOdMax && c.od > st.odMax) continue;

    if (markMap) {
      const m = Object.hasOwn(markMap, c.key) ? markMap[c.key] : null;
      const isHidden = Boolean(m?.hidden);
      const isDone = Boolean(m?.done);
      const isFav = Boolean(m?.fav);
      if (markFilter === 'hidden') {
        if (!isHidden) continue;
      } else {
        if (isHidden) continue;
        if (hideDone && isDone) continue;
        if (markFilter === 'todo' && isDone) continue;
        if (markFilter === 'done' && !isDone) continue;
        if (markFilter === 'fav' && !isFav) continue;
      }
    } else if (markFilter === 'done' || markFilter === 'fav' || markFilter === 'hidden') {
      continue;
    }

    if (tokens) {
      let ok = true;
      for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        if (!c._hay.includes(tok) && !c.bidStr.includes(tok) && !c.bsidStr.includes(tok)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    const lenBonus = isLazer ? c.lenBonusLazer : c.lenBonusStable;
    const maxPp = c.srBase * lenBonus;

    if (subtab === 'target') {
      if (targetPp > maxPp) continue;
      const reqAccPp = 0.8 + 0.2 * (targetPp / maxPp);
      const coeffs = c.rate > 1.25 ? coeffsDt : coeffsNm;
      const solved = invertGapSqrt(reqAccPp, coeffs, deltaU);
      if (!solved.reachable) continue;
      const effAccV1 = solved.accV1 + stressDrop;
      if (effAccV1 > 0.999) continue;
      const effPct = effAccV1 * 100;
      const isExtrap = effPct < 85 || effPct > 99.5
        || ladderLabel(ladderParams, c.v4Star, effPct, c.rate) === 'extrap';
      if (!allowUnreliable && isExtrap) continue;

      const s = Math.exp(logSlope(ladderParams, c.v4Star, c.rate));
      const reqSkill = c.v4Star + starB * (y96 - Math.log(1 - effAccV1 + ladderEps)) / s;
      pushCandidate(i, reqSkill);
    } else if (subtab === 'skill') {
      const s = Math.exp(logSlope(ladderParams, c.v4Star, c.rate));
      const yPred = y96 - (s * (mySkill - c.v4Star)) / starB;
      const expAccV1 = clamp(1 + ladderEps - Math.exp(yPred), 0, 1);
      const effAccV1 = Math.max(0, expAccV1 - stressDrop);
      const effPct = effAccV1 * 100;
      const isExtrap = effPct < 85 || effPct > 99.5
        || ladderLabel(ladderParams, c.v4Star, effPct, c.rate) === 'extrap';
      if (!allowUnreliable && isExtrap) continue;

      const coeffs = c.rate > 1.25 ? coeffsDt : coeffsNm;
      const expAccPp = forwardGapSqrt(effAccV1, coeffs, deltaU);
      const expPp = maxPp * Math.max(0, 5 * expAccPp - 4);
      if (!(expPp > 0)) continue;
      pushCandidate(i, expPp);
    } else {
      let metric = 0;
      if (diffView === 'off_higher') metric = c.offStar - c.v4Star;
      else if (diffView === 'v4_higher') metric = c.v4Star - c.offStar;
      else if (diffView === 'abs_diff') metric = Math.abs(c.offStar - c.v4Star);
      else if (diffView === 'ratio_high') metric = c.v4Star > 0 ? c.offStar / c.v4Star : 0;
      else metric = allowLoved ? c.bandDevAll : c.bandDevRanked;
      pushCandidate(i, metric);
    }
  }

  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = clamp(reqPage, 1, pageCount);
  const start = isInt(st.startOffset) && st.startOffset >= 0 ? Math.min(total, st.startOffset) : (page - 1) * pageSize;

  let ordered;
  if (useHeap) {
    ordered = new Array(heapLen);
    for (let j = 0; j < heapLen; j++) ordered[j] = { idx: heapIdx[j], key: heapKey[j] };
  } else {
    ordered = new Array(fullIdx.length);
    for (let j = 0; j < fullIdx.length; j++) ordered[j] = { idx: fullIdx[j], key: fullKey[j] };
  }
  ordered.sort((a, b) => {
    if (a.key !== b.key) return ascending ? a.key - b.key : b.key - a.key;
    const ca = candidates[a.idx], cb = candidates[b.idx];
    return (ca.bid - cb.bid) || (ca.rate - cb.rate);
  });

  const slice = ordered.slice(start, start + pageSize);
  const rows = new Array(slice.length);
  const belowBound = isNum(ladderParams?.below) ? ladderParams.below : PP_SKILL_MIN;
  for (let j = 0; j < slice.length; j++) {
    const c = candidates[slice[j].idx];
    const sortKey = slice[j].key;
    const lenBonus = isLazer ? c.lenBonusLazer : c.lenBonusStable;
    const maxPp = c.srBase * lenBonus;
    const coeffs = c.rate > 1.25 ? coeffsDt : coeffsNm;

    if (subtab === 'target') {
      const reqAccPp = 0.8 + 0.2 * (targetPp / maxPp);
      const reqAccV1 = invertGapSqrt(reqAccPp, coeffs, deltaU).accV1;
      const effAccV1 = reqAccV1 + stressDrop;
      const effPct = effAccV1 * 100;
      const extrap = effPct < 85 || effPct > 99.5
        || ladderLabel(ladderParams, c.v4Star, effPct, c.rate) === 'extrap';
      const accMinus1Pp = forwardGapSqrt(Math.max(0, reqAccV1 - 0.01), coeffs, deltaU);
      const ppMinus1 = maxPp * Math.max(0, 5 * accMinus1Pp - 4);
      const reqDispInv = isLazer ? invertGapSqrt(reqAccPp, GAP_SQRT_COEFFS.lazer305, deltaU) : null;
      const reqDisplayAcc = isLazer ? (reqDispInv.reachable ? reqDispInv.accV1 : 1) : reqAccV1;
      const effDisplayAcc = isLazer
        ? v1ToLazerDisplayAcc(effAccV1, { deltaU })
        : effAccV1;
      rows[j] = {
        c, sortKey, primaryValue: sortKey, belowScale: sortKey < belowBound,
        reqAccV1, effAccV1, reqDisplayAcc, effDisplayAcc, reqAccPp, ppMinus1, maxPp, extrap,
      };
    } else if (subtab === 'skill') {
      const s = Math.exp(logSlope(ladderParams, c.v4Star, c.rate));
      const yPred = y96 - (s * (mySkill - c.v4Star)) / starB;
      const expAccV1 = clamp(1 + ladderEps - Math.exp(yPred), 0, 1);
      const effAccV1 = Math.max(0, expAccV1 - stressDrop);
      const effPct = effAccV1 * 100;
      const extrap = effPct < 85 || effPct > 99.5
        || ladderLabel(ladderParams, c.v4Star, effPct, c.rate) === 'extrap';
      const normalAccPp = forwardGapSqrt(expAccV1, coeffs, deltaU);
      const normalPp = maxPp * Math.max(0, 5 * normalAccPp - 4);
      const expAccPp = forwardGapSqrt(effAccV1, coeffs, deltaU);
      const accMinus1Pp = forwardGapSqrt(Math.max(0, expAccV1 - 0.01), coeffs, deltaU);
      const ppMinus1 = maxPp * Math.max(0, 5 * accMinus1Pp - 4);
      const expDisplayAcc = isLazer ? v1ToLazerDisplayAcc(expAccV1, { deltaU }) : expAccV1;
      const effDisplayAcc = isLazer ? v1ToLazerDisplayAcc(effAccV1, { deltaU }) : effAccV1;
      rows[j] = {
        c, sortKey, primaryValue: sortKey,
        expAccV1, effAccV1, expDisplayAcc, effDisplayAcc, normalPp, expAccPp, ppMinus1, maxPp, extrap,
      };
    } else {
      const bandMed = diffView === 'band_residual' ? (allowLoved ? c.bandMedAll : c.bandMedRanked) : 0;
      rows[j] = {
        c,
        sortKey,
        primaryValue: sortKey,
        diffOffMinusV4: c.diffOffMinusV4,
        ratio: c.v4Star > 0 ? c.offStar / c.v4Star : null,
        bandMed,
        extrap: false,
      };
    }
  }

  return {
    total,
    rows,
    page,
    pageSize,
    pageCount,
    elapsedMs: performance.now() - t0,
  };
}

// ---------------------------------------------------------------- Shareable URL parameter codec

export function encodePpQueryParams(state) {
  const st = { ...defaultPpState(), ...state };
  const params = new URLSearchParams();
  params.set('tab', 'pp');
  if (PP_SUBTABS.includes(st.subtab) && st.subtab !== 'target') params.set('sub', st.subtab);
  if (st.subtab === 'target' && isNum(st.targetPp) && st.targetPp !== 300) {
    params.set('pp', String(Math.round(st.targetPp)));
  }
  if (st.subtab === 'skill' && isNum(st.mySkill)) {
    const clampedSkill = clampSkillStar(st.mySkill);
    if (Math.abs(clampedSkill - 4.5) > 1e-6) params.set('skill', clampedSkill.toFixed(2));
  }
  params.set('client', st.client === 'lazer' ? 'lazer' : 'stable');
  if (st.stressMinusOne) params.set('stress', '1');

  const mods = PP_MODS.filter(m => Array.isArray(st.mods) && st.mods.includes(m));
  if (mods.length > 0 && mods.length < PP_MODS.length) params.set('mods', mods.join(','));

  const snappedMin = snapDurationSec(st.durMin);
  const snappedMax = snapDurationSec(st.durMax);
  const effMin = Math.min(snappedMin, snappedMax);
  if (effMin > 0) params.set('dmin', String(effMin));
  if (snappedMax < DURATION_SLIDER_MAX_S) params.set('dmax', String(snappedMax));
  if (st.riceOnly) params.set('rice', '1');
  if (st.shortOnly) params.set('short', '1');

  if (st.subtab === 'diff') {
    if (PP_DIFF_VIEWS.includes(st.diffView) && st.diffView !== 'off_higher') params.set('view', st.diffView);
    if (st.includeLoved) params.set('loved', '1');
  }
  if (st.includeUnreliable) params.set('unrel', '1');
  if (isNum(st.offMin)) params.set('offmin', String(st.offMin));
  if (isNum(st.offMax)) params.set('offmax', String(st.offMax));
  if (isNum(st.v4Min)) params.set('v4min', String(st.v4Min));
  if (isNum(st.v4Max)) params.set('v4max', String(st.v4Max));
  if (isNum(st.odMin)) params.set('odmin', String(st.odMin));
  if (isNum(st.odMax)) params.set('odmax', String(st.odMax));
  if (typeof st.query === 'string' && st.query.trim()) params.set('q', st.query.trim().slice(0, 120));

  return '?' + params.toString();
}

function parseOptBound(raw, lo, hi) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const v = Number(raw);
  return isNum(v) && v >= lo && v <= hi ? v : null;
}

export function decodePpQueryParams(search) {
  const params = new URLSearchParams(search || '');
  const isPpTab = params.get('tab') === 'pp';
  const st = defaultPpState();

  const sub = params.get('sub');
  if (PP_SUBTABS.includes(sub)) st.subtab = sub;

  const ppVal = parseOptBound(params.get('pp'), 10, 5000);
  if (ppVal !== null) st.targetPp = Math.round(ppVal);

  const skillVal = parseOptBound(params.get('skill'), PP_SKILL_MIN, PP_SKILL_MAX);
  if (skillVal !== null) st.mySkill = clampSkillStar(skillVal);

  const clientParam = params.get('client');
  const hasExplicitClient = clientParam === 'stable' || clientParam === 'lazer';
  if (hasExplicitClient) st.client = clientParam;
  if (params.get('stress') === '1') st.stressMinusOne = true;

  const modsRaw = params.get('mods');
  if (modsRaw) {
    const parsed = modsRaw.split(',').map(s => s.trim().toLowerCase()).filter(m => PP_MODS.includes(m));
    if (parsed.length) st.mods = [...new Set(parsed)];
  }

  const dmin = parseOptBound(params.get('dmin'), 0, DURATION_SLIDER_MAX_S);
  const dmax = parseOptBound(params.get('dmax'), 0, DURATION_SLIDER_MAX_S);
  if (dmin !== null) st.durMin = snapDurationSec(dmin);
  if (dmax !== null) st.durMax = snapDurationSec(dmax);
  if (st.durMin > st.durMax) st.durMin = st.durMax;

  if (params.get('rice') === '1') st.riceOnly = true;
  if (params.get('short') === '1') {
    st.shortOnly = true;
    st.durMax = Math.min(st.durMax, SHORT_CHART_MAX_S);
    if (st.durMin > st.durMax) st.durMin = st.durMax;
  }

  const view = params.get('view');
  if (PP_DIFF_VIEWS.includes(view)) st.diffView = view;
  if (params.get('loved') === '1') st.includeLoved = true;
  if (params.get('unrel') === '1') st.includeUnreliable = true;

  st.offMin = parseOptBound(params.get('offmin'), 0, 50);
  st.offMax = parseOptBound(params.get('offmax'), 0, 50);
  st.v4Min = parseOptBound(params.get('v4min'), 0, 50);
  st.v4Max = parseOptBound(params.get('v4max'), 0, 50);
  st.odMin = parseOptBound(params.get('odmin'), 0, 10);
  st.odMax = parseOptBound(params.get('odmax'), 0, 10);

  const q = params.get('q');
  if (typeof q === 'string' && q.trim()) st.query = q.trim().slice(0, 120);

  return { isPpTab, hasExplicitClient, state: st };
}
