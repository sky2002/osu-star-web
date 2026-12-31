import {V5WorkerClient} from '../../js/v5/worker-client.js?v=20261231j';
import {waitForCatalog} from '../../js/v5/catalog-retry.js?v=20261231j';
import {catalogIndex, needsDan5Scan} from './v5-chart-flags.js?v=20261231j';
import {refreshHistory, rejudgeScanned} from './v5-import.js?v=20261231j';

const noop = () => {};
const sha = /^[a-f\d]{64}$/i;
const fields = ['star_pub','star_hm','star_nat','z_dan','z_dan_pub','s','g'];
const full = r => r?.mode !== 'dual' && r?.star_pub >= 0 && r.s > 0 &&
  fields.every(k => Number.isFinite(r[k])) && r.v?.length === 4 && r.v.every(Number.isFinite);
const reusable = (r, md5, rate) => full(r) && (r.source === 'catalog' || r.screened) &&
  !r.is_sv && !r.is_sb && !r.has_sv && !r.has_sb && !r.has_osb && !(r.flags & 0x87) &&
  (r.md5 == null || r.md5 === md5) && (r.rate == null || r.rate === rate) &&
  Number.isSafeInteger(r.n_obj) && r.n_obj > 0 && Number.isSafeInteger(r.n_ln) && r.n_ln >= 0 && r.n_ln <= r.n_obj;

function workerLimit() {
  const {hardwareConcurrency:cores, deviceMemory:ram} = globalThis.navigator ?? {};
  return Math.max(1, Math.min((cores || 2) - 1, ram <= 2 ? 1 : ram <= 4 ? 2 : 4));
}

// Only explicitly supplied handles/files reach this point. Keep directory
// traversal, header decoding, MD5 and the note/SV checks off the UI thread.
async function scan(source, options) {
  const {targets, signal, checkpoint, onBatch, onProgress} = options;
  if (typeof Worker === 'undefined' ||
      (source.kind === 'directory' && !(globalThis.FileSystemDirectoryHandle &&
        source instanceof FileSystemDirectoryHandle))) {
    const {scanDirectory} = await import('./v5-unranked-scan.js?v=20261231j');
    return scanDirectory(source, {...options, forModel:true});
  }
  let parts;
  if (source.kind !== 'directory') {
    const {fileParts} = await import('./v5-unranked-scan.js?v=20261231j');
    parts = fileParts(source, targets, async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      await checkpoint();
    });
  }
  const worker = new Worker(new URL('./v5-unranked-worker.js?v=20261231j', import.meta.url), {type:'module'});
  let abort, consuming;
  try {
    await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, {once:true});
      worker.onerror = event => reject(Error(event.message || '谱面扫描线程启动失败。'));
      worker.onmessageerror = () => reject(Error('无法读取扫描结果。'));
      worker.onmessage = async ({data}) => {
        try {
          if (data.done) return resolve();
          if (data.error) throw Object.assign(Error(data.error), {name:data.name});
          if (data.progress) onProgress(data.progress);
          if (data.batch) {
            consuming = onBatch(data.batch);
            await consuming;
            consuming = null;
          }
          await checkpoint();
          if (data.pull) {
            const {value} = await parts.next();
            signal.throwIfAborted();
            worker.postMessage({next:true, part:value});
          } else worker.postMessage({next:true});
        } catch (error) { reject(error); }
      };
      worker.postMessage({source:parts ? null : source, targets});
    });
  } finally {
    signal.removeEventListener('abort', abort);
    worker.terminate();
    // A stop may race an IndexedDB write in the acknowledged batch.
    await consuming;
  }
}

// A previously interrupted fit can leave committed ratings without matched
// plays. Satisfy those before requesting any file, once per distinct speed.
async function pendingTargets(plays, index, {store, client, stats, checkpoint, all, dan5ByMd5}) {
  const unique = new Map(), wanted = new Map(), catalog = [], addresses = new Map();
  for (const p of plays) {
    // A later JSON export may play a different speed of a Realm-linked map.
    if (sha.test(p.beatmapFileHash)) addresses.set(p.md5, p.beatmapFileHash);
    if (p.source === 'manual' || p.excluded || p.needsReplay || p.incomplete || index.excluded.has(p.md5)) continue;
    // Both scan modes can fill missing geometry on older local readings,
    // including non-1× speeds. Full prewarm still only calculates 1× stars.
    const local = !index.official.has(p.md5);
    const needsVersion = local && !p.version;
    const needsScan = Number.isFinite(p.rating?.star_pub)
      ? (!all || local) && needsDan5Scan(p, index) : !all;
    if (!needsScan && !needsVersion) continue;
    const key = p.md5 + '@' + p.rate;
    if (!unique.has(key)) unique.set(key, {md5:p.md5, rate:p.rate, plays:[]});
    const row = unique.get(key);
    if (needsVersion) row.needsVersion = true;
    if (needsScan) row.plays.push(p);
  }
  const entries = [...unique.values()];
  function targetFor(md5) {
    if (!wanted.has(md5)) wanted.set(md5, {
      rates:[], plays:[], beatmapFileHash:addresses.get(md5), replayFileHashes:[],
    });
    return wanted.get(md5);
  }
  function request({md5, rate, plays}, geometryOnly = false) {
    const target = targetFor(md5);
    // refreshHistory joins the description to the latest cached ratings
    // under the history lock. Don't retain a second copy of those readings.
    if (all) return;
    if (!geometryOnly) target.rates.push(rate);
    for (const p of plays) {
      if (geometryOnly && !(p.sourceKind === 'lazer-counts' && sha.test(p.replayFileHash))) continue;
      target.plays.push(p);
      if (sha.test(p.replayFileHash)) target.replayFileHashes.push(p.replayFileHash);
    }
  }
  for (let i = 0; i < entries.length; i += 512) {
    await checkpoint();
    const chunk = entries.slice(i, i + 512);
    const hits = await store.getRatings(chunk);
    chunk.forEach((row, j) => {
      const hit = hits[j];
      // A name-only rescan needs no inference or replay registration.
      if (row.needsVersion && !hit?.version) targetFor(row.md5).needsVersion = true;
      if (!row.plays.length) return;
      if (reusable(hit, row.md5, row.rate)) {
        if (!all) stats.cached++;
        if (hit.dan5) dan5ByMd5.set(row.md5, hit.dan5);
        else if (!index.official.has(row.md5)) request(row, true);
      } else if (row.plays.every(p => p.verifiedTotal && p.verifiedTotal === p.total &&
          Number.isFinite(p.rating?.z_dan_pub) && Number.isFinite(p.rating.s) && p.rating.s > 0 &&
          p.rating.v?.length === 4 && p.rating.v.every(Number.isFinite))) {
        request(row, true);
        wanted.get(row.md5).repairCounts = true;
      } else if (index.official.has(row.md5) && index.grid.has(row.rate)) catalog.push(row);
      else request(row);
    });
  }
  if (catalog.length) {
    // Retry a missing catalog join using the fixed, privacy-preserving bulk
    // lookup. Never send per-MD5 queries or substitute nearby speeds.
    await checkpoint();
    let hits;
    try {
      hits = await client().lookupMany(catalog.map(({md5,rate}) => ({md5,rate})), {throwOnFailure:true});
    } catch (error) {
      if (error.code !== 'V5_CATALOG') throw error;
      stats.warnings.push('谱面目录没下载成功。能找到原谱的成绩会继续用原谱计算。');
      hits = error.rows ?? [];
    }
    const recovered = [];
    catalog.forEach((row, i) => {
      const {md5,rate} = row;
      if (!reusable(hits[i], md5, rate)) return request(row);
      stats.official++;
      recovered.push({md5, rate, rating:{...hits[i], screened:true}});
    });
    await checkpoint();
    if (recovered.length) await store.putRatings(recovered);
  }
  return wanted;
}

function reading(output, chart, rate) {
  if (!full(output)) throw Error('V5 读数不完整。');
  // Whitelist the eleven model outputs and chart metadata. No filenames,
  // folders, score identifiers, replay hashes, timing data or file handles.
  const {md5, title, version, n_obj, n_ln, dan5} = chart;
  return {md5, rate, title, version, n_obj, n_ln, source:'unranked', mode:'single',
    screened:true, is_sv:false, is_sb:false, v:[...output.v], ...(dan5 ? {dan5} : {}),
    ...Object.fromEntries(fields.map(k => [k, output[k]]))};
}

/** Explicit grant only. A stopped job still commits its completed readings
 * and fits the latest history under the same lock as imports/calibration. */
export async function runUnranked(source, {
  store, params, mode = 'pending', signal, onProgress = noop, checkpoint:resume = noop,
  createClient = () => new V5WorkerClient(), concurrency = workerLimit(),
}) {
  if (mode !== 'pending' && mode !== 'all') throw Error('请选择有效的批算范围。');
  const stats = {phase:'scan', scanning:true, visited:0, found:0, invalid:0, sv:0, sb:0, missing:0,
    official:0, cached:0, computed:0, failed:0, total:0, speed:0, eta:null, warnings:[]};
  const report = () => onProgress({...stats});
  const controller = new AbortController(), active = controller.signal;
  const clients = [], jobs = new Map(), excluded = new Set(), rejudged = new Map();
  const width = Math.min(workerLimit(), Math.max(1, Math.floor(concurrency) || 1));
  const running = new Map(), retractions = new Map(), waiting = new Set();
  const all = mode === 'all', dan5ByMd5 = new Map(), charts = [];
  let cleared = false, indexReady = false, failedReplay = false, start = 0, paused = 0, failure;
  function stop() {
    if (active.aborted) return;
    controller.abort();
    for (const wake of waiting) wake();
    for (const client of clients) client?.close();
  }
  const unsubscribe = store.subscribe(({type, replaced}) => {
    if (type === 'clear' || replaced) { cleared = true; stop(); }
  });
  signal?.addEventListener('abort', stop, {once:true});
  if (signal?.aborted) stop();
  let resumedAt = 0;
  async function checkpoint() {
    active.throwIfAborted();
    const before = performance.now();
    const barrier = resume();
    if (barrier?.then) {
      // Stop/clear must also release a lane blocked at a pause checkpoint.
      let wake;
      try {
        await new Promise((resolve, reject) => {
          wake = resolve;
          waiting.add(wake);
          if (active.aborted) wake();
          barrier.then(resolve, reject);
        });
      } finally { waiting.delete(wake); }
    }
    active.throwIfAborted();
    const now = performance.now();
    if (start && now - before > 15) {
      paused += Math.max(0, now - Math.max(before, resumedAt));
      resumedAt = now;
    }
  }
  function client(i = 0) {
    active.throwIfAborted();
    return clients[i] ??= createClient();
  }
  function progress() {
    const finished = stats.computed + stats.failed;
    stats.speed = stats.computed * 1000 / Math.max(1, performance.now() - start - paused);
    stats.eta = !stats.scanning && stats.speed ? Math.ceil((stats.total - finished) / stats.speed) : null;
    report();
  }

  try {
    report();
    await checkpoint();
    const [index, plays, player] = await Promise.all([
      waitForCatalog(catalogIndex(), active), store.listPlays(), !all && store.getPlayer(),
    ]);
    active.throwIfAborted();
    indexReady = true;
    const wanted = await pendingTargets(plays, index, {store, client, stats, checkpoint, all, dan5ByMd5});
    // Only hashes are needed by the scanner; score history stays on the page.
    const targets = all ? null : new Map(Array.from(wanted, ([id,{beatmapFileHash,replayFileHashes}]) =>
      [id, {beatmapFileHash,replayFileHashes}]));
    let wake, queuedBytes = 0;
    function take(id) {
      const job = jobs.get(id);
      jobs.delete(id);
      queuedBytes -= job.chart.file.size;
      return job;
    }
    function pump() {
      // Warm the verified module/cache on one lane before opening other heaps.
      const lanes = stats.computed ? width : 1;
      for (let i = 0; i < lanes && jobs.size && !active.aborted; i++) {
        if (running.has(i)) continue;
        const job = take(jobs.keys().next().value);
        const task = checkpoint().then(() => compute(i, job)).catch(error => {
          if (!active.aborted) { failure = error; stop(); }
        }).finally(() => {
          running.delete(i);
          pump();
          wake?.();
          wake = null;
        });
        running.set(i, task);
      }
    }
    async function onBatch(batch) {
      const candidates = [];
      for (const chart of batch) {
        const {md5} = chart;
        if (chart.is_sv || chart.is_sb || index.excluded.has(md5)) {
          excluded.add(md5);
          if (jobs.has(md5)) {
            stats.total -= take(md5).target.rates.length;
          } else if (chart.retract || (all && chart.is_sb && !index.official.has(md5))) {
            retractions.set(md5, all ? [1] : wanted.get(md5).rates);
          }
        } else if (all && index.official.has(md5)) stats.official++;
        else if (!excluded.has(md5)) candidates.push(chart);
      }
      const hits = all && candidates.length ? await store.getRatings(candidates) : [];
      const enriched = [];
      for (const [i, chart] of candidates.entries()) {
        const {md5, title, version, dan5} = chart;
        if (excluded.has(md5)) continue;
        const target = wanted.get(md5);
        if (target?.repairCounts) {
          // Recover missing judgment counts during the locked merge without
          // keeping the map, linked replays or a worker registration alive.
          const {n_obj, n_ln} = chart;
          charts.push({md5, n_obj, n_ln, title, version, dan5, screened:true});
        } else if (target) {
          if (dan5) dan5ByMd5.set(md5, dan5);
          if (target.needsVersion && version) charts.push({md5, title, version, screened:true});
        }
        if (all && reusable(hits[i], md5, 1)) {
          stats.cached++;
          // Prewarmed charts need not have a play for refreshHistory to join.
          const hit = hits[i];
          if ((dan5 && (!hit.dan5 || !hit.source)) || (version && !hit.version))
            enriched.push({md5, rate:1, rating:{...hit, source:'unranked', dan5:hit.dan5 || dan5,
              title:hit.title || title, version:hit.version || version}});
          continue;
        }
        // A cached star does not mean a linked replay was already judged.
        if (all || target.rates.length || chart.replays?.size) {
          while (jobs.size >= width * 8 || (jobs.size && queuedBytes + chart.file.size > 8 * 1024 * 1024)) {
            active.throwIfAborted();
            await new Promise(resolve => { wake = resolve; });
          }
          await checkpoint();
          const job = {chart, target:all ? {rates:[1], plays:[]} : target};
          jobs.set(md5, job);
          queuedBytes += chart.file.size;
          stats.total += job.target.rates.length;
          if (!start) {
            start = performance.now();
            stats.phase = 'compute';
            report();
          }
          pump();
        }
      }
      if (enriched.length) {
        await checkpoint();
        await store.putRatings(enriched);
      }
    }
    await checkpoint();
    if (all || wanted.size) await scan(source, {
      targets, signal:active, checkpoint, onBatch,
      onProgress:value => { Object.assign(stats, value); report(); },
    });
    await checkpoint();
    stats.scanning = false;
    stats.phase = 'compute';
    progress();
    while (running.size) await Promise.all(running.values());
    async function compute(lane, {chart, target}) {
      const {file, md5} = chart;
      if (excluded.has(md5)) { stats.total -= target.rates.length; return; }
      const worker = client(lane);
      // replace:true bounds each heap to one registered map. Reuse its
      // prepared state across every speed and optional replay for that MD5.
      const {charts:[loaded]} = await worker.importFiles([file], {replace:true});
      if (loaded?.md5 !== md5 || loaded.n_obj !== chart.n_obj || loaded.n_ln !== chart.n_ln) {
        stats.failed += target.rates.length;
        return progress();
      }
      const done = new Set();
      for (const rate of target.rates) {
        await checkpoint();
        if (excluded.has(md5)) { stats.total--; continue; }
        let rating;
        try {
          const output = await worker.infer(loaded.chartId, rate);
          rating = reading(output, chart, rate);
        } catch (error) {
          if (error.name === 'AbortError' || error.code === 'V5_ASSET') throw error;
          stats.failed++;
          progress();
          continue;
        }
        // Commit before reporting a success, even if Stop was just clicked.
        if (cleared) return;
        if (excluded.has(md5)) { stats.total--; continue; }
        await store.putRatings([{md5, rate, rating}]);
        stats.computed++;
        done.add(rate);
        progress();
      }
      const replayRows = target.plays.filter(p => p.sourceKind === 'lazer-counts' &&
        (done.has(p.rate) || !target.rates.includes(p.rate)));
      if (replayRows.length && !excluded.has(md5)) {
        await checkpoint();
        const failed = await rejudgeScanned({...chart, chartId:loaded.chartId}, replayRows,
          {store, client:worker, player, checkpoint}, rejudged);
        failedReplay ||= failed;
      }
    }
  } catch (error) {
    if (!active.aborted) { failure = error; stop(); }
  } finally {
    await Promise.all(running.values());
    signal?.removeEventListener('abort', stop);
    if (!active.aborted) for (const worker of clients) worker.close();
    jobs.clear();
    stats.scanning = false;
  }

  try {
    // A later copy may be accompanied by an .osb. The store has separate
    // local and detail keys. Replace the screened reading with a flag on
    // the same local key, after any in-flight transaction has settled.
    const revoked = [];
    for (const [md5, rates] of retractions) {
      for (const rate of rates) revoked.push({md5, rate});
    }
    for (let i = 0; !cleared && i < revoked.length; i += 256) {
      const chunk = revoked.slice(i, i + 256);
      const hits = await store.getRatings(chunk);
      const updates = chunk.filter((_, i) => hits[i]?.source === 'unranked' && hits[i].screened && !hits[i].is_sb);
      if (!cleared && updates.length) await store.putRatings(updates.map(({md5, rate}) => ({
        md5, rate, rating:{md5, rate, source:'unranked', screened:true, is_sb:true},
      })));
    }
  } finally { unsubscribe(); }
  // Nothing could have been committed before the index was available.
  // A refit here would restart a failed or cancelled directory read.
  if (!cleared && indexReady) {
    for (const [id, change] of rejudged) if (excluded.has(change.before.md5)) rejudged.delete(id);
    stats.phase = 'fit';
    report();
    const outcome = await refreshHistory({store, params, excluded, rejudged, dan5ByMd5, charts, recoverSources:true});
    if (failedReplay) stats.warnings.push('部分回放未通过校验，保留六档换算准度。');
    if (rejudged.size) stats.warnings.push('已按 ScoreV1 重判 ' + rejudged.size + ' 局。');
    stats.warnings.push(...outcome.warnings.filter(w => /校准|判定数与整谱|谱面目录没下载成功/.test(w)));
  }
  if (failure) throw failure;
  stats.phase = active.aborted ? 'stopped' : 'done';
  report();
  return stats;
}
