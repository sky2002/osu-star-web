// Storage may throw even on access in a restricted embedded browser. Fall
// back per key, so that a quota failure cannot silently revert a setting.
export function localStore(storage) {
  try { if (storage === undefined) storage = globalThis.localStorage; } catch { storage = null; }
  const fallback = new Map();
  return {
    get persistent() { return !!storage && !fallback.size; },
    get(key) {
      if (fallback.has(key)) return fallback.get(key);
      try { return JSON.parse(storage?.getItem(key) ?? 'null'); } catch { return null; }
    },
    set(key, value) {
      try {
        storage.setItem(key, JSON.stringify(value));
        fallback.delete(key);
      } catch { fallback.set(key, value); }
    },
  };
}
