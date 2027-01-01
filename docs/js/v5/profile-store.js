// One local profile with an ordered account list. Model-dependent data
// always lives in a separate namespace for each model build.
import {SOLVER_VERSION} from './personal-predictor.js';

export const DB_NAME = 'osu-star-v5-local';
const TABLES = ['players', 'plays', 'ratings', 'profiles'];
const memories = new Map();
const buses = new Map();
const SLOT = '__v5ProfileSlot';
const digest = v => v == null ? null : JSON.stringify(v);

function checkRating(rating) {
  if (rating?.isSpark || rating?.mode === 'spark' || rating?.model === 'v5-spark')
    throw Error('V5 Spark 读数不能写入 V5 缓存或个人档案。');
}

const ascending = (a, b) => a - b;

// IndexedDB and the memory store can return the same plays in different orders.
// Keep only a fixed-size fingerprint in the slot, even for very large histories.
export function playsSummary(rows) {
  const matched = rows.filter(p => !p.incomplete && !p.excluded && !p.needsReplay &&
    Number.isFinite(p.rating?.star_pub) && p.rating.star_pub >= 0);
  matched.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const days = new Set(), bins = new Map();
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (const p of matched) {
    if (Number.isFinite(p.at)) {
      const day = Math.floor(p.at / 86_400_000), bin = Math.floor(day / 14);
      days.add(day);
      // The OU predictor stores one mean UTC day per 14-day history node.
      if (!bins.has(bin)) bins.set(bin, {sum:0, count:0});
      const node = bins.get(bin);
      node.sum += day;
      node.count++;
    }
    const {star_pub, star_hm, s, v} = p.rating;
    const row = JSON.stringify([p.id, p.acc, p.at, p.md5, p.rate, star_pub, star_hm, s, v,
      p.verifiedTotal, p.source]);
    for (let i = 0; i < row.length; i++) {
      const c = row.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b ^ c, 0x5bd1e995);
    }
  }
  const playsDigest = [matched.length, a >>> 0, b >>> 0].join(':');
  const nodeDays = Array.from(bins.values(), node => node.sum / node.count).sort(ascending);
  return {rawCount:rows.length, matchedCount:matched.length, days:[...days].sort(ascending), nodeDays, playsDigest};
}

function sameDays(legacy, summary) {
  if (legacy.history == null) return true;
  if (!Array.isArray(legacy.history)) return false;
  const days = [...new Set(legacy.history.map(h => h?.day))].sort(ascending);
  const matches = expected => days.length === expected.length && days.every((day, i) => day === expected[i]);
  return matches(summary.days) || matches(summary.nodeDays);
}

function wrap(profile, legacy, playsDigest) {
  return {[SLOT]: 1, profile, legacy: digest(legacy), plays: playsDigest};
}

function unwrap(slot, legacy, summary) {
  let profile = slot ?? legacy ?? null;
  if (slot?.[SLOT] === 1) {
    const matches = () => legacy != null && legacy.count === summary.matchedCount && sameDays(legacy, summary);
    if (slot.plays != null && slot.plays !== summary.playsDigest) {
      // Concurrent appends can leave both versions one or more plays behind.
      profile = matches() ? legacy : {...slot.profile, solverVersion:'stale-plays'};
    } else {
      // A bare record first appearing after a fresh import may be a delayed
      // calibration from before clear(), even at the very same count and day.
      profile = slot.legacy !== null && digest(legacy) !== slot.legacy && matches() ? legacy : slot.profile;
    }
  }
  return profile?.count > 0 && summary.rawCount === 0 ? null : profile;
}

const staleProfile = () => new Error('本机档案已更新，请基于最新档案重新校准。');

function checkBase(expect, owner, plays, accounts) {
  if (!expect) return;
  if ((expect.owner && expect.owner.toLowerCase() !== owner?.toLowerCase()) ||
      (expect.hadPlays && !plays.length)) {
    throw expect.clearedError ?? new DOMException('档案已清除，导入已取消。', 'AbortError');
  }
  if (('accounts' in expect && (expect.owner !== (owner ?? null) || digest(expect.accounts) !== digest(accounts))) ||
      (expect.rawCount != null && expect.rawCount !== plays.length) ||
      (expect.playsDigest != null && playsSummary(plays).playsDigest !== expect.playsDigest)) {
    throw Object.assign(staleProfile(), {code:'V5_PLAYS_CONFLICT'});
  }
}

function snapshot(slot, legacy, plays) {
  const summary = playsSummary(plays);
  return {profile:unwrap(slot, legacy, summary), plays, legacy, summary};
}

// Called synchronously in the write transaction, or before mutating memory.
function replacement({profile, plays, legacy, summary}, update) {
  const next = update(profile, plays, summary);
  if (!next) return;
  if (next.count > 0 && !summary.rawCount) throw staleProfile();
  return wrap(next, legacy, summary.playsDigest);
}

function nonempty(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} 不能为空`);
  return value.trim();
}

function ratingKey(version, chartId, rate = 1) {
  const speed = Math.round(rate * 100);
  if (!Number.isFinite(rate) || speed < 25 || speed > 400 || Math.abs(speed / 100 - rate) > 1e-9)
    throw new RangeError('倍速须为 0.25–4.00，步长 0.01');
  return [version, nonempty(chartId, '谱面编号'), speed];
}

function checkOwner(current, next) {
  if (current && current.toLowerCase() !== next.toLowerCase()) {
    throw new Error('本机已绑定其他账号。请先导出档案并清除本机记录，再切换账号。');
  }
}

function openDatabase(factory, name) {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      for (const table of TABLES) {
        const store = request.result.createObjectStore(table);
        if (table === 'plays') store.createIndex('byModel', 'modelVersion');
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function indexedBackend(db) {
  function execute(tables, mode, run) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(tables, mode);
      // Resolve only on commit. A quota error can still abort after put().
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error('本地数据库写入已取消'));
      const fail = error => {
        reject(error);
        tx.abort();
      };
      try { result = run(tx, fail); } catch (error) { fail(error); }
    });
  }
  const readPlays = (tx, version) => tx.objectStore('plays').index('byModel').getAll(version);
  const unpack = req => req.result.map(row => row.play);
  function profileRequests(tx, version, profileKey) {
    const profiles = tx.objectStore('profiles');
    const current = profiles.get(profileKey);
    const legacy = profiles.get(version);
    const rows = readPlays(tx, version);
    return {profiles, rows, value: () => snapshot(current.result, legacy.result, unpack(rows))};
  }
  function putProfile(tx, store, key, profile, fitPlaysDigest, readHistory, fail) {
    if (typeof store.get !== 'function') return store.put(wrap(profile, null, null), key);
    const legacy = store.get(key[0]);
    // This request follows every play put. Direct snapshot saves bind to the
    // resulting history, including any rows not present in the update batch.
    const rows = readHistory && readPlays(tx, key[0]);
    (rows || legacy).onsuccess = () => {
      try {
        if (rows && !rows.result.length && profile.count > 0) throw staleProfile();
        const fingerprint = fitPlaysDigest ?? (rows ? playsSummary(unpack(rows)).playsDigest : null);
        store.put(wrap(profile, legacy.result, fingerprint), key);
      } catch (error) { fail(error); }
    };
  }
  return {
    async read(table, keys) {
      const requests = await execute([table], 'readonly', tx => {
        const store = tx.objectStore(table);
        return keys.map(key => store.get(key));
      });
      return requests.map(req => req.result ?? null);
    },
    async plays(version) {
      return unpack(await execute(['plays'], 'readonly', tx => readPlays(tx, version)));
    },
    async snapshot(version, profileKey) {
      const requests = await execute(['profiles', 'plays'], 'readonly', tx =>
        profileRequests(tx, version, profileKey));
      return requests.value();
    },
    // An unlocked tab can still commit between a final read and this write.
    // Validate the source and put the derived profile in one transaction.
    async replaceProfile(version, profileKey, update) {
      let written = false;
      await execute(['profiles', 'plays'], 'readwrite', (tx, fail) => {
        const {profiles, rows, value} = profileRequests(tx, version, profileKey);
        rows.onsuccess = () => {
          try {
            const slot = replacement(value(), update);
            if (!slot) return;
            profiles.put(slot, profileKey);
            written = true;
          } catch (error) { fail(error); }
        };
      });
      return written;
    },
    write(changes, {player, version, expect, fitPlaysDigest, readHistory, replace} = {}) {
      const tables = new Set(changes.map(change => change[0]));
      if (player || expect) tables.add('players');
      if (expect) tables.add('profiles');
      if (expect || readHistory) tables.add('plays');
      if (!tables.size) return;
      return execute([...tables], 'readwrite', (tx, fail) => {
        function apply() {
          // The owner is shared by all model builds. Retire every old fit
          // and play in this transaction, keeping the chart rating cache.
          if (replace) {
            tx.objectStore('plays').clear();
            tx.objectStore('profiles').clear();
          }
          for (const [table, key, value] of changes) {
            const store = tx.objectStore(table);
            if (value === null) store.delete(key);
            else if (table === 'profiles') putProfile(tx, store, key, value, fitPlaysDigest, readHistory, fail);
            else store.put(value, key);
          }
        }
        if (!player && !expect) return apply();
        // Verify the complete read set before binding an owner or issuing any
        // puts. Without Web Locks another tab may have committed during fit.
        const players = tx.objectStore('players');
        const req = players.get('current');
        const accounts = expect && players.get('accounts');
        const rows = expect && readPlays(tx, version);
        (rows || req).onsuccess = () => {
          try {
            checkBase(expect, req.result, rows && unpack(rows), accounts?.result);
            if (player) {
              checkOwner(req.result, player);
              if (!req.result) players.put(player, 'current');
            }
            apply();
          } catch (error) { fail(error); }
        };
      });
    },
    clear: () => execute(TABLES, 'readwrite', tx => {
      for (const table of TABLES) tx.objectStore(table).clear();
    }),
  };
}

function memoryBackend(name) {
  if (!memories.has(name)) memories.set(name, Object.fromEntries(TABLES.map(t => [t, new Map()])));
  const tables = memories.get(name);
  const copy = globalThis.structuredClone ?? (value => JSON.parse(JSON.stringify(value)));
  const rows = version => Array.from(tables.plays.values()).filter(row => row.modelVersion === version).map(row => row.play);
  const legacy = version => tables.profiles.get(JSON.stringify(version));
  function readSnapshot(version, profileKey) {
    const slot = tables.profiles.get(JSON.stringify(profileKey));
    return snapshot(copy(slot ?? null), copy(legacy(version) ?? null), copy(rows(version)));
  }
  return {
    read: (table, keys) => copy(keys.map(key => tables[table].get(JSON.stringify(key)) ?? null)),
    plays: version => copy(rows(version)),
    snapshot:readSnapshot,
    replaceProfile(version, profileKey, update) {
      const slot = replacement(readSnapshot(version, profileKey), update);
      if (!slot) return false;
      tables.profiles.set(JSON.stringify(profileKey), copy(slot));
      return true;
    },
    write(changes, {player, version, expect, fitPlaysDigest, readHistory, replace} = {}) {
      const entries = copy(changes);
      const ownerKey = JSON.stringify('current');
      const current = tables.players.get(ownerKey);
      const existing = expect && rows(version);
      checkBase(expect, current, existing, tables.players.get(JSON.stringify('accounts')));
      if (player) checkOwner(current, player);
      // Validate before changing either the owner or the stored rows.
      for (const entry of entries) {
        const [table, key, profile] = entry;
        if (table !== 'profiles' || profile === null) continue;
        if (readHistory) {
          const next = new Map(replace ? [] : (existing ?? rows(version)).map(p => [p.id.trim(), p]));
          for (const [name, id, value] of entries) if (name === 'plays') next.set(id[1], value.play);
          if (!next.size && profile.count > 0) throw staleProfile();
          fitPlaysDigest ??= playsSummary([...next.values()]).playsDigest;
        }
        entry[2] = wrap(profile, replace ? null : legacy(key[0]), fitPlaysDigest ?? null);
      }
      if (replace) {
        tables.plays.clear();
        tables.profiles.clear();
      }
      if (player && !current) tables.players.set(ownerKey, player);
      for (const [table, key, value] of entries) {
        if (value === null) tables[table].delete(JSON.stringify(key));
        else tables[table].set(JSON.stringify(key), value);
      }
    },
    clear() { for (const table of TABLES) tables[table].clear(); },
  };
}

// Send invalidations only. Subscribers reread committed values locally.
function changeBus(name, persistent) {
  const key = JSON.stringify([name, persistent]);
  if (buses.has(key)) return buses.get(key);
  let channel, pendingFit = Promise.resolve();
  const listeners = new Set();
  function publish(event) {
    for (const listener of listeners) queueMicrotask(() => listener(event));
  }
  if (persistent && globalThis.BroadcastChannel) {
    try {
      channel = new BroadcastChannel(name);
      channel.onmessage = ({data}) => publish(data);
    } catch { /* Same-page subscriptions still work in restricted contexts. */ }
  }
  // Older browsers can listen for a transient storage notification. Only
  // operation names are sent; profile/owner data stays inside IndexedDB.
  const legacy = persistent && !channel && globalThis.addEventListener;
  const signalKey = name + ':changed';
  function onStorage({key, newValue}) {
    if (key === signalKey && (newValue === 'clear' || newValue === 'save' || newValue === 'replace'))
      publish(newValue === 'replace' ? {type:'save', replaced:true} : {type:newValue});
  }
  if (legacy) globalThis.addEventListener('storage', onStorage);
  const bus = {
    listeners, profileEpoch: 0,
    // Share the fit queue between handles, even without IndexedDB or Web Locks.
    // On supported browsers the same lock also covers other tabs and clear().
    withProfileLock(update) {
      const locks = persistent && globalThis.navigator?.locks;
      if (locks) return locks.request(name + ':fit', () => update());
      const result = pendingFit.then(update);
      pendingFit = result.then(() => {}, () => {});
      return result;
    },
    emit(event) {
      publish(event);
      try {
        if (channel) channel.postMessage(event);
        else if (legacy) {
          globalThis.localStorage.setItem(signalKey, event.replaced ? 'replace' : event.type);
          globalThis.localStorage.removeItem(signalKey);
        }
      } catch { /* Notifications must never turn a committed write into an error. */ }
    },
    release() {
      if (listeners.size) return;
      channel?.close();
      if (legacy) globalThis.removeEventListener('storage', onStorage);
      buses.delete(key);
    },
  };
  buses.set(key, bus);
  return bus;
}

/** Open a model-bound view. Pass indexedDB: null for a memory-only session. */
export async function openProfileStore(options = {}) {
  const name = nonempty(options.name ?? DB_NAME, '数据库名');
  const modelVersion = nonempty(options.modelVersion ?? 'v5', '模型版本');
  // Older tabs refit on every solver mismatch. Keep their model-only key
  // as a migration source and share the underlying plays and ratings.
  const profileKey = [modelVersion, SOLVER_VERSION];
  // Only the frozen s17 release owns this namespace. Preview parameters
  // and future weights retain their own model-bound compound keys.
  const s17 = modelVersion === 's17-da70da5a/e86e7802cd6ab1f8ab5c9a27a84062ccbd4bca3e47a98add928f80cc581980f2';
  const localKey = ([,md5,tick]) => 'v5-s17:' + md5 + ':' + tick / 100;
  let db;
  try {
    const factory = 'indexedDB' in options ? options.indexedDB : globalThis.indexedDB;
    if (factory) db = await openDatabase(factory, name);
  } catch { /* Private browsing or a blocked origin. Expose persistent=false. */ }
  const backend = db ? indexedBackend(db) : memoryBackend(name);
  const bus = changeBus(name, Boolean(db));
  const subscribers = new Set();
  const dispatch = event => { for (const fn of subscribers) fn(event); };
  bus.listeners.add(dispatch);
  let closed = false;
  function guard() { if (closed) throw new Error('本机档案已关闭'); }
  async function readOne(table, key) {
    guard();
    return (await backend.read(table, [key]))[0];
  }
  async function saveSnapshot({player, accounts, replace = false, plays = [], profile, expect, fitPlaysDigest}) {
    guard();
    for (const play of plays) checkRating(play.rating);
    if (profile !== undefined) bus.profileEpoch++;
    const owner = player?.trim();
    const changes = plays.map(play => [
      'plays', [modelVersion, nonempty(play.id, '成绩编号')], {modelVersion, play},
    ]);
    // Only an import bound to the observed owner and account list may
    // change the display name. Plain setPlayer/saveSnapshot stay strict.
    if (accounts || replace) {
      if (!owner || !accounts?.length || !expect || !('accounts' in expect) ||
          (replace && (!plays.length || profile === undefined))) throw staleProfile();
      changes.push(['players', 'current', owner], ['players', 'accounts', accounts]);
    }
    if (profile === null) {
      changes.push(['profiles', profileKey, null], ['profiles', modelVersion, null]);
    } else if (profile !== undefined) {
      changes.push(['profiles', profileKey, profile]);
    }
    // Imports supply the fitted fingerprint and check the base atomically.
    // Direct saves must derive it after the upserts, or verify a nonempty base.
    const readHistory = profile != null && (
      (fitPlaysDigest == null && (plays.length > 0 || profile.count != null)) ||
      (profile.count > 0 && !plays.length && !expect?.hadPlays));
    await backend.write(changes, {player:accounts ? undefined : owner, version:modelVersion, expect,
      fitPlaysDigest, readHistory, replace});
    bus.emit({type:'save', modelVersion, ...(replace ? {replaced:true} : {})});
  }
  async function putRatings(entries) {
    guard();
    await backend.write(entries.map(({md5, rate, rating}) => {
      checkRating(rating);
      const key = ratingKey(modelVersion, md5, rate);
      const local = s17 && rating?.screened && rating.source === 'unranked';
      return ['ratings', local ? localKey(key) : key, rating];
    }));
  }
  async function getRatings(entries) {
    guard();
    const keys = entries.map(({md5,rate}) => ratingKey(modelVersion, md5, rate));
    if (!s17) return backend.read('ratings', keys);
    // A single transaction for both generations. An unscreened detail read
    // from the main page cannot overwrite a verified local rating.
    const rows = await backend.read('ratings', keys.concat(keys.map(localKey)));
    return keys.map((_,i) => rows[i + keys.length] ?? rows[i]);
  }
  async function getSnapshot() {
    guard();
    const {profile, plays} = await backend.snapshot(modelVersion, profileKey);
    return {profile, plays};
  }
  const getProfile = async () => (await getSnapshot()).profile;
  async function replaceProfile(update) {
    guard();
    const written = await backend.replaceProfile(modelVersion, profileKey, update);
    if (written) {
      bus.profileEpoch++;
      bus.emit({type:'save', modelVersion});
    }
    return written;
  }
  return {
    persistent: Boolean(db), modelVersion,
    get solverIsolation() { return SOLVER_VERSION; },
    withProfileLock:bus.withProfileLock,
    playsSummary,
    getPlayer: () => readOne('players', 'current'),
    getAccounts: () => readOne('players', 'accounts'),
    setPlayer: player => saveSnapshot({player}),
    getProfile, getSnapshot,
    async saveProfile(profile, options) {
      // saveSnapshot advances the epoch before its first await. Deletion can
      // therefore run inside the caller's lock and invalidate a pending fit.
      if (profile === null || options?.expected === undefined) return saveSnapshot({profile});
      const expected = digest(options.expected);
      await replaceProfile(current => {
        if (digest(current) !== expected) throw staleProfile();
        return profile;
      });
    },
    async refitIfNeeded(needsFit, fit) {
      guard();
      // A cached importer can pass the predictor predicate straight through.
      // This store owns an isolated slot even when that caller predates it.
      const required = saved => needsFit(saved, {isolated:true}) || saved?.solverVersion === 'stale-plays';
      return bus.withProfileLock(async () => {
        const startEpoch = bus.profileEpoch;
        if (db && !globalThis.navigator?.locks) {
          // Without a cross-tab lock, run the synchronous upgrade entirely
          // inside the live readwrite transaction.
          let reload = false;
          const written = await replaceProfile((saved, plays) => {
            if (bus.profileEpoch !== startEpoch) return;
            if (!required(saved)) { reload = true; return; }
            return fit(saved, plays, {sync:true});
          });
          return written || reload;
        }
        const {profile:saved, plays, summary} = await backend.snapshot(modelVersion, profileKey);
        if (!required(saved)) return true; // Another tab committed the upgrade.
        const startSaved = digest(saved);
        const profile = await fit(saved, plays, {sync:false});
        if (!profile || bus.profileEpoch !== startEpoch) return false;
        return replaceProfile((current, _, latest) => {
          if (bus.profileEpoch === startEpoch && digest(current) === startSaved &&
              latest.playsDigest === summary.playsDigest) return profile;
        });
      });
    },
    async listPlays() { guard(); return backend.plays(modelVersion); },
    putPlays: plays => saveSnapshot({plays}),
    saveSnapshot,
    async getRating(md5, rate) { return (await getRatings([{md5, rate}]))[0]; },
    getRatings,
    putRating: (md5, rate, rating) => putRatings([{md5, rate, rating}]),
    putRatings,
    async exportProfile() {
      const profile = await getProfile();
      if (!profile || profile.solverVersion === 'stale-plays') throw new Error('尚无可导出的个人档案');
      const {exportAnonymousProfile} = await import('./personal-predictor.js');
      return JSON.stringify(exportAnonymousProfile(profile), null, 2);
    },
    async clear() {
      guard();
      bus.profileEpoch++;
      // Serialize with the multi-step read/fit/write in v5-import.js. A fit
      // already in progress must finish before its source history is erased.
      await bus.withProfileLock(() => backend.clear());
      bus.emit({type: 'clear', modelVersion});
    },
    subscribe(fn) {
      guard();
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    close() {
      if (closed) return;
      closed = true;
      subscribers.clear();
      bus.listeners.delete(dispatch);
      bus.release();
      db?.close();
    },
  };
}
