// One local owner. Model-dependent data (including the features in plays)
// always lives in a separate namespace for each model build.
export const DB_NAME = 'osu-star-v5-local';
const TABLES = ['players', 'plays', 'ratings', 'profiles'];
const memories = new Map();
const buses = new Map();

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
  return {
    async read(table, keys) {
      const requests = await execute([table], 'readonly', tx => {
        const store = tx.objectStore(table);
        return keys.map(key => store.get(key));
      });
      return requests.map(req => req.result ?? null);
    },
    async plays(version) {
      const req = await execute(['plays'], 'readonly', tx =>
        tx.objectStore('plays').index('byModel').getAll(version));
      return req.result.map(row => row.play);
    },
    // Without Web Locks, serialize competing tabs with an IndexedDB write
    // transaction. The fit must finish inside the live request callback.
    async refit(version, needsFit, fit) {
      let written = false, reload = false;
      await execute(['profiles', 'plays'], 'readwrite', (tx, fail) => {
        const profiles = tx.objectStore('profiles');
        const saved = profiles.get(version);
        saved.onsuccess = () => {
          try {
            if (!needsFit(saved.result)) { reload = true; return; }
            const rows = tx.objectStore('plays').index('byModel').getAll(version);
            rows.onsuccess = () => {
              try {
                const profile = fit(saved.result, rows.result.map(row => row.play), {sync:true});
                if (!profile) return;
                profiles.put(profile, version);
                written = reload = true;
              } catch (error) { fail(error); }
            };
          } catch (error) { fail(error); }
        };
      });
      return {written, reload};
    },
    write(changes, player) {
      const tables = new Set(changes.map(change => change[0]));
      if (player) tables.add('players');
      if (!tables.size) return;
      return execute([...tables], 'readwrite', (tx, fail) => {
        function apply() {
          for (const [table, key, value] of changes) {
            const store = tx.objectStore(table);
            if (value === null) store.delete(key);
            else store.put(value, key);
          }
        }
        if (!player) return apply();
        // Checking and binding inside this same transaction prevents two tabs
        // from importing different players into an empty database at once.
        const players = tx.objectStore('players');
        const req = players.get('current');
        req.onsuccess = () => {
          try {
            checkOwner(req.result, player);
            if (!req.result) players.put(player, 'current');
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
  return {
    read: (table, keys) => copy(keys.map(key => tables[table].get(JSON.stringify(key)) ?? null)),
    plays: version => copy(Array.from(tables.plays.values())
      .filter(row => row.modelVersion === version).map(row => row.play)),
    write(changes, player) {
      const entries = copy(changes);
      if (player) {
        const key = JSON.stringify('current');
        const current = tables.players.get(key);
        checkOwner(current, player);
        if (!current) tables.players.set(key, player);
      }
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
    if (key === signalKey && (newValue === 'clear' || newValue === 'save'))
      publish({type: newValue});
  }
  if (legacy) globalThis.addEventListener('storage', onStorage);
  const bus = {
    listeners,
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
          globalThis.localStorage.setItem(signalKey, event.type);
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
  async function saveSnapshot({player, plays = [], profile}) {
    guard();
    const owner = player?.trim();
    const changes = plays.map(play => [
      'plays', [modelVersion, nonempty(play.id, '成绩编号')], {modelVersion, play},
    ]);
    if (profile !== undefined) changes.push(['profiles', modelVersion, profile]);
    await backend.write(changes, owner);
    bus.emit({type: 'save', modelVersion});
  }
  async function putRatings(entries) {
    guard();
    await backend.write(entries.map(({md5, rate, rating}) => {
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
  const getProfile = () => readOne('profiles', modelVersion);
  return {
    persistent: Boolean(db), modelVersion,
    withProfileLock: bus.withProfileLock,
    getPlayer: () => readOne('players', 'current'),
    setPlayer: player => saveSnapshot({player}),
    getProfile,
    saveProfile: profile => saveSnapshot({profile}),
    async refitIfNeeded(needsFit, fit) {
      guard();
      return bus.withProfileLock(async () => {
        if (db && !globalThis.navigator?.locks) {
          const {written, reload} = await backend.refit(modelVersion, needsFit, fit);
          if (written) bus.emit({type:'save', modelVersion});
          return reload;
        }
        const saved = await getProfile();
        if (!needsFit(saved)) return true; // Another tab committed the upgrade.
        const profile = await fit(saved, await backend.plays(modelVersion), {sync:false});
        if (!profile) return false;
        await saveSnapshot({profile});
        return true;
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
      if (!profile) throw new Error('尚无可导出的个人档案');
      const {exportAnonymousProfile} = await import('./personal-predictor.js');
      return JSON.stringify(exportAnonymousProfile(profile), null, 2);
    },
    async clear() {
      guard();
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
