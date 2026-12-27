import { cardView, renderCard } from './card.js';
import { loadDanScale } from './counter.js';
import { createCurve } from './curve.js';
import { readMods } from './mods.js';
import { CACHE_KEY, selection } from './reader.js';
import { validateResult } from './v5-adapter.js';
import { playerName } from './score.js';

// Standalone settings still illustrate each switch before the first live
// selection. This example is never written to the chart cache or a profile.
const sample = {
  current: { mods: readMods({ rate: 1.25, array: ['DT'] }) },
  entry: { result: {
    star_pub: 6.4016724977882955, star_hm: 5.577537335216462, z_dan_pub: 6.0841014979615835,
    v: [1.1362632685064191, -.057846247534149665, -.4966082681487891, -.11931712027135064],
    s: .8538331923990049,
    detail: { hardest: 19, rows: [
      4.3, 4.9, 6, 5.8, 5.1, 5.2, 6.8, 7.3, 6.2, 4.5, 5, 5.6, 5.3, 5.1, 4.4,
      5, 6.2, 6.4, 6.9, 7.74, 5.3, 5.5, 6, 5.9, 5, 5.4, 6.6, 7.1, 6.3, 6, 5.4,
    ].map((star, i) => [i * 5000, i * 5000 + 10000, star, null, 120, 0]) },
  } },
};

function cached(store, key) {
  if (!key) return;
  const charts = store.get(CACHE_KEY);
  if (!Array.isArray(charts)) return;
  const entry = charts.findLast(pair => pair?.[0] === key)?.[1];
  if (entry) {
    try { return { result: validateResult(entry.result), objectCount: entry.objectCount }; } catch { /* No trustworthy entry yet. */ }
  }
}

// The preview only consumes cached public results. Never pass the example
// chart to the optional manual or live calibration tools.
export function createPreview(iframe, caption, store) {
  let doc, curve, danScale, current, entry, options = {}, player, live, previous;
  let account = '', signature = '';

  function draw() {
    if (!curve) return;
    const paused = current?.state === 2 || current?.state === 7;
    const reading = entry ? { current, entry } : sample;
    const view = cardView(reading, { ...options, player, danScale, paused });
    if (paused && options.showPrediction && previous?.prediction && previous.key === current.key && previous.owner === account) {
      view.prediction = previous.prediction;
    }
    if (!paused && entry) previous = { key: current.key, owner: account, prediction: view.prediction };
    if (!entry) previous = null;
    caption.textContent = entry ? '当前选歌' : '示例谱面';
    caption.title = entry ? '读取同浏览器选歌卡片的本机缓存' : '打开卡片并选歌后，这里会同步当前谱面';
    renderCard(view, doc);
    curve.show(options.showCurve ? reading.entry.result.detail : null, entry ? live : 62000, options.showCurve);
  }

  function mount() {
    doc = iframe.contentDocument;
    if (!doc?.getElementById('card')) return;
    curve = createCurve(doc);
    draw();
  }
  iframe.addEventListener('load', mount);
  mount();
  loadDanScale().then(scale => { danScale = scale; draw(); }).catch(() => { /* Show raw dan. */ });
  window.addEventListener('storage', event => {
    if (!event.key || event.key === CACHE_KEY) {
      entry = cached(store, current?.key);
      draw();
    }
  });

  return {
    selected: key => (!key || key === current?.key) ? entry : undefined,
    update(opts, profile) {
      options = opts;
      player = profile;
      draw();
    },
    frame(data) {
      const next = data && selection(data);
      const time = data?.beatmap?.time;
      live = next?.key && next.state === 2 && Number.isFinite(time?.live) && Number.isFinite(time?.firstObject)
        ? (time.live - time.firstObject) / next.mods.rate : null;
      account = data ? playerName(data) : '';
      const id = next && JSON.stringify([account, next.key, next.state, next.mods.speedMod, next.mods.notes]);
      if (signature === id) {
        if (entry && next?.state === 2 && options.showCurve) curve?.move(live);
        return;
      }
      signature = id;
      if (current?.key !== next?.key) entry = cached(store, next?.key);
      current = next;
      draw();
    },
  };
}
