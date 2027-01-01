import { DEFAULT_PARAMS, fitProfile, publicLevel, validatePlayer, fromProfile, toProfile,
  importAnonymousProfile, exportAnonymousProfile } from './predictor.js';
import { daysAway, offsetPlayer, recalibrate } from './calibration.js';
import { ENGINE } from './reader.js';

// History records contain model inputs, not fitted parameters. Keep those
// records across calibration updates and gate imported fits by paramsVersion.
const PREFIX = 'osu-star-tosu|' + ENGINE + '|local:1|';
const SETTINGS = PREFIX + 'settings', FILE_OWNER = PREFIX + 'file-owner';
const account = owner => owner.trim().toLowerCase();
const playsKey = owner => PREFIX + 'plays|' + account(owner);
const importKey = owner => PREFIX + 'profile|' + account(owner);
const databaseKey = owner => PREFIX + 'database|' + account(owner);
const calibrationKey = (owner, db) => PREFIX + 'calibration|' + (db ? 'db|' : 'regular|') + account(owner);
const validDays = n => Number.isInteger(n) && n >= 1 && n <= 365;
export const PROFILE_LIMIT = 32768;

export function settings(store) {
  const value = store.get(SETTINGS);
  return { showPrediction: value?.showPrediction !== false, autoRecord: value?.autoRecord !== false,
    showCurve: value?.showCurve === true, precisionMode: value?.precisionMode === true,
    awayDays: validDays(value?.awayDays) ? value.awayDays : 14 };
}

export function configure(store, change) {
  const next = { ...settings(store), ...change };
  store.set(SETTINGS, { showPrediction: !!next.showPrediction, autoRecord: !!next.autoRecord,
    showCurve: !!next.showCurve, precisionMode: !!next.precisionMode,
    awayDays: validDays(next.awayDays) ? next.awayDays : 14 });
}

export function isProfileChange(key) {
  return !key || key.startsWith(PREFIX);
}

export function parseProfile(text) {
  if (typeof text !== 'string' || text.length > PROFILE_LIMIT) throw new Error('请选择网页导出的 profile.json');
  const file = JSON.parse(text.replace(/^\uFEFF/, ''));
  const profile = importAnonymousProfile(file);
  if (profile.paramsVersion !== DEFAULT_PARAMS?.version) throw new Error('档案与当前 V5 预测参数版本不符');
  if (!profile.count) throw new Error('档案中还没有有效成绩');
  const clean = exportAnonymousProfile(profile);
  if (Object.keys(file).some(key => !Object.hasOwn(clean, key)) ||
      Object.keys(file.player).some(key => !Object.hasOwn(clean.player, key))) {
    throw new Error('请使用不含成绩的匿名档案');
  }
  return clean;
}

export async function directoryProfile(fetchFile = globalThis.fetch) {
  const url = new URL('./profile.json', import.meta.url);
  const res = await fetchFile(url, { mode: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (res.status === 404) return null;
  if (!res.ok || Number(res.headers?.get('content-length')) > PROFILE_LIMIT) throw new Error('无法读取目录档案');
  return parseProfile(await res.text());
}

// Observe the owner at connection time, independently of the optional file's
// arrival. A late response must not attach Alice's snapshot to Bob.
export function directoryBinding(store) {
  let first = store.get(FILE_OWNER);
  return (owner, file) => {
    if (!owner) return false;
    first ||= account(owner);
    return first === account(owner) && !!file && useProfile(store, owner, file, true);
  };
}

// A directory file carries no identity. Bind it to just the first logged-in
// account in this browser. A manual choice (including local history) wins.
export function useProfile(store, owner, file, automatic = false) {
  if (!account(owner)) throw new Error('请先登录 osu! 账号');
  const key = importKey(owner);
  const profile = file && parseProfile(JSON.stringify(file));
  if (automatic) {
    if (!profile) return false;
    const bound = store.get(FILE_OWNER);
    if (bound && bound !== account(owner)) return false;
    if (!bound) store.set(FILE_OWNER, account(owner));
    const current = store.get(key);
    if (current && current.source !== 'directory') return false;
    if (JSON.stringify(current?.profile) === JSON.stringify(profile)) return false;
  }
  if (store.get(calibrationKey(owner, false))) store.set(calibrationKey(owner, false), null);
  store.set(key, { source: !profile ? 'local' : automatic ? 'directory' : 'manual', profile });
  return true;
}

// The database has a separate slot. Switching the feature off immediately
// restores the previous source, including any calibration attached to it.
export function useDatabase(store, owner, profile, summary, { refit = false } = {}) {
  if (!account(owner) || !settings(store).precisionMode) throw Error('请先登录并开启精准预测模式。');
  const { integrity, stopOffset, completeCount, fitCount, pendingCount } = summary ?? {};
  if (!profile || integrity !== 'complete' || stopOffset !== null || summary.damagedCount || !Number.isSafeInteger(fitCount) ||
      fitCount <= 0 || fitCount !== summary.matched || !Number.isSafeInteger(pendingCount) ||
      pendingCount < 0 || completeCount !== fitCount + pendingCount || completeCount > summary.total) {
    throw Error('成绩库不完整或没有可拟合的成绩，原档案没动。');
  }
  const clean = parseProfile(JSON.stringify(profile));
  const { kind, total, matched, lastPlayUtcMs, peakTheta, peakIndex, peakDate, unranked = 0, refined = 0 } = summary ?? {};
  if (!['stable', 'lazer'].includes(kind) || !Number.isSafeInteger(total) || total < matched ||
      !Number.isSafeInteger(unranked) || !Number.isSafeInteger(refined) ||
      unranked < 0 || refined < 0 || unranked + refined > matched ||
      matched !== clean.player.n || !Number.isSafeInteger(lastPlayUtcMs) || lastPlayUtcMs <= 0 ||
      lastPlayUtcMs > Date.now() || !Number.isFinite(peakTheta) || publicLevel(peakTheta) < publicLevel(clean.player.theta) ||
      (clean.peakStarPub != null && clean.peakStarPub !== publicLevel(peakTheta))) {
    throw Error('成绩库摘要无效，请重新读取。');
  }
  const counts = { kind, total, matched, lastPlayUtcMs, peakTheta, integrity, stopOffset, completeCount, fitCount, pendingCount };
  if (peakIndex != null || peakDate != null) {
    if (!Number.isSafeInteger(peakIndex) || peakIndex < 0 || peakIndex >= clean.player.nodes ||
        typeof peakDate !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(peakDate) ||
        peakDate.slice(0, 7) !== clean.peakMonth || !(Date.parse(peakDate) <= lastPlayUtcMs)) {
      throw Error('历史巅峰节点无效，请重新读取。');
    }
    Object.assign(counts, { peakIndex, peakDate });
  }
  const cal = refit && readCalibration(calibrationSlot(store, owner, true));
  // A supplement to the open database keeps the player's calibration, but
  // recalculates its level offset against the newly fitted axes and slope.
  const calibration = cal ? prepareCalibration({ ...cal, base: clean.player, peakTheta }, cal.calibratedAt) : null;
  if (unranked) counts.unranked = unranked;
  if (refined) counts.refined = refined;
  // Replace the fit and its calibration with one atomic localStorage write.
  store.set(databaseKey(owner), { source: 'database', profile: clean, summary: counts, calibration }, { strict: true });
}

function database(store, owner, opts) {
  if (!opts.precisionMode) return null;
  const db = store.get(databaseKey(owner));
  return db?.profile?.paramsVersion === DEFAULT_PARAMS?.version && db?.summary ? db : null;
}

function history(store, owner) {
  const rows = store.get(playsKey(owner));
  return Array.isArray(rows) ? rows.filter(r => r && Number.isFinite(r.at) &&
    Number.isFinite(r.acc) && r.acc >= 0 && r.acc <= 100 && typeof r.md5 === 'string' &&
    Number.isFinite(r.rate) && r.rate >= .25 && r.rate <= 4 && Number.isFinite(r.star_hm) &&
    Number.isFinite(r.s) && r.s > 0 && Array.isArray(r.v) && r.v.length === 4 && r.v.every(Number.isFinite)) : [];
}

const DUPLICATE_MS = 15_000;
function samePlay(a, b) {
  if (a.id === b.id) return true;
  // Distinct server IDs always win, even for two identical perfect plays.
  if (typeof a.id === 'string' && a.id.startsWith('id:') && b.id.startsWith('id:')) return false;
  if (!b.fingerprint || a.fingerprint !== b.fingerprint) return false;
  // Compare server times if both were supplied. Otherwise compare the
  // first state-7 arrivals, including across a 15 s clock boundary.
  const elapsed = a.observedAt != null && b.observedAt != null
    ? a.at - b.at : (a.observedAt ?? a.at) - (b.observedAt ?? b.at);
  return Math.abs(elapsed) <= DUPLICATE_MS;
}

// A settled score is visible in setup immediately. Until state 7 ends,
// the recorder can retract only its own insertion if tosu corrects it.
export function recordResult(store, row, { star_hm, s, v }, { calibrationOnly = false } = {}) {
  const { owner, id, at, acc, checksum: md5, rate, fingerprint, observedAt } = row;
  if (!owner) return false;
  const opts = settings(store);
  const slot = calibrationSlot(store, owner, !!database(store, owner, opts));
  const cal = readCalibration(slot);
  // A second overlay may see the third result after the session closed.
  if (cal?.mode === 'auto' && cal.samples.some(x => samePlay(x, row))) return false;
  if (!cal?.active && (calibrationOnly || !opts.autoRecord || row.calibrationOnly)) return false;
  const rows = history(store, owner).slice(-1000);
  if (rows.some(x => samePlay(x, row))) return false;
  if (cal?.active) {
    if ((row.enteredAt ?? observedAt ?? at) < cal.startedAt || !Number.isFinite(at) ||
        at < cal.startedAt - DUPLICATE_MS) return false;
    const sample = { acc, star_hm, s, v, id, at, observedAt, fingerprint };
    const samples = [...cal.samples, sample];
    writeCalibration(slot, { ...cal, samples, active: samples.length < 3 }, Date.now());
    return () => {
      const current = readCalibration(slot);
      if (current?.mode !== 'auto' || current.startedAt !== cal.startedAt) return;
      const kept = current.samples.filter(x => x.id !== id || x.at !== at);
      if (kept.length === current.samples.length) return;
      writeCalibration(slot, { ...current, active: true, samples: kept }, cal.calibratedAt);
    };
  }
  const item = { id, at, acc, md5, rate, fingerprint, observedAt, star_hm, s, v };
  rows.push(item);
  rows.sort((a, b) => a.at - b.at);
  const evicted = rows.length > 1000 ? rows.shift() : null;
  if (evicted === item) return false;
  const key = playsKey(owner);
  store.set(key, rows);
  return () => {
    // Re-read so a different play written by another overlay survives.
    const current = history(store, owner);
    const index = current.findIndex(x => x.id === id && x.at === at && x.fingerprint === fingerprint);
    if (index < 0) return;
    current.splice(index, 1);
    if (evicted && !current.some(x => x.id === evicted.id)) current.unshift(evicted);
    store.set(key, current.slice(-1000));
  };
}

export function addScore(store, row, chart) {
  return !!recordResult(store, row, chart);
}

// Earlier installs store database calibration in a separate key. Keep using
// it until a successful import, and let an explicit null supersede it.
function calibrationSlot(store, owner, db) {
  const key = calibrationKey(owner, db);
  const snapshot = () => db && store.get(databaseKey(owner));
  return {
    get() {
      const current = snapshot();
      return current && Object.hasOwn(current, 'calibration') ? current.calibration : store.get(key);
    },
    set(calibration) {
      const current = snapshot();
      if (current && Object.hasOwn(current, 'calibration')) {
        store.set(databaseKey(owner), { ...current, calibration }, { strict: true });
      } else store.set(key, calibration);
    },
  };
}

function readCalibration(slot, params = DEFAULT_PARAMS) {
  const cal = slot.get();
  if (!cal || cal.paramsVersion !== params?.version || !['auto', 'manual', 'offset'].includes(cal.mode) ||
      !Array.isArray(cal.samples) || cal.samples.length > 3 || !Number.isFinite(cal.peakTheta) ||
      !Number.isFinite(cal.theta_now) || !Number.isFinite(cal.deltaLevel) ||
      (cal.active && (cal.mode !== 'auto' || cal.samples.length >= 3))) return null;
  try { validatePlayer(cal.base); } catch { return null; }
  return cal;
}

function prepareCalibration(cal, time) {
  const { base, samples, mode, peakTheta, offset } = cal;
  const player = mode === 'offset' ? offsetPlayer(base, offset)
    : samples.length ? recalibrate(base, samples) : base;
  const deltaLevel = publicLevel(player.theta) - publicLevel(peakTheta);
  return { ...cal, theta_now: player.theta, deltaLevel,
    calibratedAt: samples.length || mode === 'offset' ? time : null };
}

function writeCalibration(slot, cal, time) {
  const next = prepareCalibration(cal, time);
  slot.set(next);
  return next;
}

// Each re-fit starts with the same unmodified historical parameters. Keep at
// most three observations, entirely separate from normal recording and export.
export function setCalibration(store, owner, { mode, samples = [], offset = 0 }, now = Date.now()) {
  const profile = activeProfile(store, owner);
  if (!profile.player) throw Error('请先导入档案或完成一局有效成绩。');
  if (!['auto', 'manual', 'offset'].includes(mode)) throw Error('请选择校准方式。');
  const manual = [];
  if (mode === 'manual') {
    if (!Array.isArray(samples) || samples.length < 1 || samples.length > 3) throw Error('请填写 1–3 局。');
    for (const { acc, star_pub, star_hm, v, s } of samples) {
      manual.push(star_hm == null ? { acc, star_pub } : { acc, star_hm, v, s });
    }
  }
  return writeCalibration(calibrationSlot(store, owner, profile.source === 'database'), {
    paramsVersion: DEFAULT_PARAMS.version, mode, active: mode === 'auto', startedAt: now,
    base: profile.calibration?.base ?? profile.player, peakTheta: profile.peakTheta,
    // Imported and database snapshots keep their own immutable peak metadata.
    ...(profile.source === 'local' && { peakDate: profile.peakDate, peakIndex: profile.peakIndex }),
    samples: manual, offset: mode === 'offset' ? offset : 0,
  }, now);
}

export function resetCalibration(store, owner) {
  if (owner) calibrationSlot(store, owner, !!database(store, owner, settings(store))).set(null);
}

export function calibrating(store, owner) {
  return !!owner && !!readCalibration(calibrationSlot(store, owner, !!database(store, owner, settings(store))))?.active;
}

export function finishCalibration(store, owner) {
  if (!owner) return;
  const slot = calibrationSlot(store, owner, !!database(store, owner, settings(store)));
  const cal = readCalibration(slot);
  if (cal?.active) slot.set(cal.samples.length ? { ...cal, active: false } : null);
}

export function activeProfile(store, owner, params = DEFAULT_PARAMS) {
  const view = { source: 'local', player: null, plays: 0, lastPlayUtcMs: null, calibration: null, away: 0 };
  if (!owner) return view;
  const opts = settings(store);
  const rows = history(store, owner);
  view.plays = rows.length;
  const db = database(store, owner, opts);
  const saved = db ?? store.get(importKey(owner));
  if (saved?.profile && saved.profile.paramsVersion === params?.version) {
    try {
      const fit = importAnonymousProfile(saved.profile);
      const player = fromProfile(fit);
      if (player.n) {
        Object.assign(view, { source: saved.source, player, summary: db?.summary });
        if (fit.peakLevelPub != null) {
          view.peakLevelPub = fit.peakLevelPub;
          view.peakMonth = fit.peakMonth;
          // The anonymous snapshot only carries the public scale. Convert it
          // back for the existing calibration baseline, never for prediction.
          view.peakTheta = params.star_field === 'star_pub' ? fit.peakLevelPub
            : (fit.peakLevelPub - params.pub_scale_b) / params.pub_scale_a;
        }
      }
    } catch { /* An old or corrupted snapshot cannot override local results. */ }
  }
  const cal = readCalibration(calibrationSlot(store, owner, view.source === 'database'), params);
  let peak = view.summary;
  // A 0.5.0 local calibration saved the peak level without its date.
  // Recover that date only when the recorded plays still reproduce the fit.
  if (!view.player && params && rows.length && (!cal || (!cal.peakDate && cal.base.n === rows.length))) {
    const fit = fitProfile(rows.map(row => ({ ...row, acc: row.acc / 100 })), params, { history: true });
    if (!cal || (fit.level === cal.base.theta && fit.peakLevelPub === publicLevel(cal.peakTheta, params))) {
      peak = fit;
      view.player = fromProfile(fit);
      view.peakTheta = fit.history[fit.peakIndex].level;
    }
  }
  if (cal) {
    view.calibration = cal;
    view.player = { ...cal.base, theta: cal.theta_now };
    view.peakTheta = cal.peakTheta;
    if (view.source === 'local') peak ??= cal;
  } else view.peakTheta = view.summary?.peakTheta ?? view.peakTheta ?? view.player?.theta;
  if (peak) {
    view.peakLevelPub = publicLevel(view.peakTheta, params);
    if (peak.peakDate) {
      view.peakIndex = peak.peakIndex;
      view.peakDate = peak.peakDate;
      view.peakMonth = peak.peakDate.slice(0, 7);
    }
  }
  const latest = cal?.mode === 'manual' ? cal.calibratedAt : cal?.samples.at(-1)?.at;
  view.lastPlayUtcMs = Math.max(rows.at(-1)?.at ?? 0, view.summary?.lastPlayUtcMs ?? 0, latest ?? 0) || null;
  view.away = daysAway(Math.max(view.lastPlayUtcMs ?? 0, cal?.calibratedAt ?? 0), opts.awayDays);
  return view;
}

export function downloadText(player, { peakLevelPub, peakMonth } = {}) {
  const fit = toProfile(player);
  if (peakMonth) Object.assign(fit, { peakLevelPub, peakMonth });
  return JSON.stringify(exportAnonymousProfile(fit), null, 2);
}
