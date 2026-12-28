import { validateRate, validateResult } from './v5-adapter.js';

const STORE = 'out11';
const PREFIX = 'v5-s17:';

export function ratingKey(md5, rate) {
  if (typeof md5 !== 'string' || !/^[a-f0-9]{32}$/i.test(md5)) throw Error('谱面 MD5 无效');
  validateRate(rate);
  return PREFIX + md5.toLowerCase() + ':' + rate;
}

function checkKey(key) {
  const [, md5, rate] = typeof key === 'string' ? key.split(':') : [];
  if (key !== ratingKey(md5, Number(rate))) throw Error('谱面缓存键无效');
}

// Rebuild the ABI vector even for arrays. Neither extra properties nor
// local curves, filenames or score metadata can cross the storage boundary.
export function packRating(result) {
  const { star_pub, star_hm, star_nat, z_dan, z_dan_pub, v, s, g } = validateResult(result);
  return [star_pub, star_hm, star_nat, z_dan, z_dan_pub, ...v, s, g];
}

export function createRatingCache(factory) {
  let opening, closed = false;
  function open() {
    if (closed) throw Error('谱面缓存已关闭');
    return opening ??= new Promise((resolve, reject) => {
      const request = (factory ?? globalThis.indexedDB).open('osu-star-tosu-v5-ratings', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        closed = true;
        reject(Error('谱面缓存被占用'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (closed) db.close();
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }

  async function transaction(mode, enqueue) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? Error('谱面缓存读写中断'));
      enqueue(tx.objectStore(STORE));
    });
  }

  async function getMany(keys) {
    const hits = new Map(), batch = [];
    const read = () => transaction('readonly', store => {
      for (const key of batch) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (!Array.isArray(request.result)) return;
          try { hits.set(key, packRating(request.result)); }
          catch { /* Treat a damaged vector as a cache miss. */ }
        };
      }
    });
    // Bound the number of outstanding requests even for very large libraries.
    for (const key of keys) {
      checkKey(key);
      batch.push(key);
      if (batch.length === 512) {
        await read();
        batch.length = 0;
      }
    }
    if (batch.length) await read();
    return hits;
  }

  async function put(key, result) {
    checkKey(key);
    const vector = packRating(result);
    await transaction('readwrite', store => store.put(vector, key));
  }

  function close() {
    closed = true;
    opening?.then(db => db.close(), () => {});
  }
  return { getMany, put, close };
}
