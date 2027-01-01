import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {registerHooks} from 'node:module';

// Resolve the entire old tab (including dynamic imports) from its release
// tree. Relative imports inherit the scheme, keeping both module graphs and
// their in-page buses separate without modifying source or the checkout.
registerHooks({
  load(url, context, nextLoad) {
    const release = url.startsWith('v5-old:/docs/') ? '3d888d7'
      : url.startsWith('v5-v1:/docs/') ? 'd7755bb' : null;
    if (!release) return nextLoad(url, context);
    const path = new URL(url).pathname.slice(1);
    const source = execFileSync('git', ['show', release + ':' + path], {
      cwd:new URL('../../', import.meta.url), encoding:'utf8', windowsHide:true,
    });
    return {format:'module', source, shortCircuit:true};
  },
});
export const oldStore = await import('v5-old:/docs/js/v5/profile-store.js');
export const oldImport = await import('v5-old:/docs/tizhi/js/v5-import.js');
export const oldPredictor = await import('v5-old:/docs/js/v5/personal-predictor.js');
export const oldCalibration = await import('v5-old:/docs/tizhi/js/v5-calibration.js');

export function setLocks(t, enabled) {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'locks');
  let pending = Promise.resolve();
  const manager = navigator.locks ?? {request(_, run) {
    const result = pending.then(run);
    pending = result.catch(() => {});
    return result;
  }};
  Object.defineProperty(navigator, 'locks', {configurable:true, value:enabled ? manager : undefined});
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'locks', previous);
    else delete navigator.locks;
  });
}

// Node does not expose IndexedDB. Queue requests by transaction, including any
// queued from onsuccess, so two overlapping writers observe commit order.
export function transactionFixture({count = false} = {}) {
  let rows = new Map(), commitError;
  const profileWrites = [], transactions = [];
  const db = {
    createObjectStore(name) {
      rows.set(name, new Map());
      return {createIndex() {}};
    },
    close() {},
    transaction(names, mode) {
      transactions.push({names, mode});
      let tables, aborted = false;
      const queue = [];
      const request = run => {
        const req = {};
        queue.push(() => { req.result = structuredClone(run()); req.onsuccess?.(); });
        return req;
      };
      const tx = {
        objectStore(name) {
          assert.ok(names.includes(name));
          const data = () => tables.get(name);
          return {
            get: key => request(() => data().get(JSON.stringify(key))),
            count: () => request(() => data().size),
            put: (value, key) => request(() => {
              if (name === 'profiles') profileWrites.push(key);
              data().set(JSON.stringify(key), structuredClone(value));
            }),
            delete: key => request(() => data().delete(JSON.stringify(key))),
            clear: () => request(() => data().clear()),
            index(index) {
              assert.equal(index, 'byModel');
              const rowsFor = version => [...data().values()].filter(row => row.modelVersion === version);
              const api = {getAll: version => request(() => rowsFor(version))};
              if (count) api.count = version => request(() => rowsFor(version).length);
              return api;
            },
          };
        },
        abort() { aborted = true; },
      };
      queueMicrotask(() => {
        tables = structuredClone(rows);
        for (const task of queue) {
          if (aborted) break;
          task();
        }
        if (aborted) return tx.onabort();
        if (mode === 'readwrite' && commitError) {
          tx.error = commitError;
          commitError = undefined;
          return tx.onabort();
        }
        if (mode === 'readwrite') rows = tables;
        tx.oncomplete();
      });
      return tx;
    },
  };
  return {
    db, profileWrites, transactions,
    dump: () => structuredClone(rows),
    failNextCommit(error) { commitError = error; },
    open() {
      const req = {result: db};
      queueMicrotask(() => {
        if (!rows.size) req.onupgradeneeded();
        req.onsuccess();
      });
      return req;
    },
  };
}

// The previous release sees only the bare model key, including after a
// save broadcast. Read it through the same transactional DB as the new tab.
export function profileRow(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['profiles'], value === undefined ? 'readonly' : 'readwrite');
    const table = tx.objectStore('profiles');
    const request = value === undefined ? table.get(key) : table.put(value, key);
    tx.oncomplete = () => resolve(request.result ?? null);
    tx.onabort = () => reject(tx.error);
  });
}
