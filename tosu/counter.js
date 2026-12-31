import { createReader, selection } from './reader.js';
import { localStore } from './storage.js';
import { playerName } from './score.js';
import { createRecorder } from './recorder.js';
import { activeProfile, calibrating, recordResult, directoryProfile, directoryBinding, isProfileChange, settings } from './profiles.js';
import { buildDanScale, cardView, renderCard } from './card.js';
import { createCurve } from './curve.js';
import { listen } from './connection.js';

export function createCounter({ store = localStore(), draw = renderCard, curve, forceCurve, danScale,
  readerOptions, recorderOptions } = {}) {
  let owner = '', previous = '', state, connected = false;
  let options = settings(store), file, player, dirty = true, last, beforePlay, live, reminder = '', collecting = false;
  const showCurve = () => forceCurve ?? options.showCurve;
  const bindDirectory = directoryBinding(store);
  const reader = createReader({ ...readerOptions, store, changed() { recorder.flush(); render(); } });
  const recorder = createRecorder({
    ...recorderOptions, lookup: reader.lookup,
    save(row, chart) {
      const retract = recordResult(store, row, chart);
      if (!retract) return false;
      if (owner === row.owner) dirty = true;
      return () => { retract(); dirty = true; };
    },
  });

  function render() {
    const reading = reader.view();
    const paused = state === 2 || state === 7;
    if (!paused && dirty) {
      collecting = calibrating(store, owner);
      try {
        const profile = options.showPrediction && activeProfile(store, owner);
        player = profile?.player;
        reminder = profile?.calibration?.active ? '校准 ' + profile.calibration.samples.length + '/3'
          : profile?.away ? '可校准' : '';
      } catch { player = null; reminder = ''; }
      dirty = false;
    }
    // Never run either solver during gameplay or train the displayed forecast
    // on the score that just arrived. Keep the pre-play estimate for state 7.
    const samePlay = beforePlay && beforePlay.owner === owner && beforePlay.key === reading.current?.key;
    const frozen = paused && samePlay && beforePlay.prediction;
    const view = cardView(reading, { ...options, connected, player, danScale, reminder,
      showPrediction: options.showPrediction && !frozen, paused });
    if (frozen && options.showPrediction) view.prediction = frozen;
    draw(view);
    curve?.show(showCurve() ? reading.entry?.result.detail : null, live, showCurve());
    last = view;
  }

  function bind() {
    if (bindDirectory(owner, state === 2 ? null : file)) dirty = true;
  }
  function frame(data) {
    const next = selection(data);
    const previousKey = reader.view().current?.key;
    reader.select(next, showCurve());  // hard interrupt comes before result or storage work
    connected = true;
    const was = state;
    state = next.state;
    const time = data.beatmap?.time;
    live = state === 2 && next.key && Number.isFinite(time?.live) && Number.isFinite(time?.firstObject)
      ? (time.live - time.firstObject) / next.mods.rate : null;
    const name = playerName(data);
    if (name !== owner) {
      owner = name;
      player = beforePlay = null;
      reminder = '';
      collecting = calibrating(store, owner);
      dirty = true;
      bind();
    } else if (state === 2 && was !== 2) {
      beforePlay = { owner, key: next.key, prediction: next.key && previousKey === next.key ? last?.prediction : null };
    }
    if (was === 2 && state !== 2) bind();
    if (state !== 7 && state !== 2) beforePlay = null;
    recorder.track(data, next, options.autoRecord || collecting || (state === 7 && was === 7), collecting);
    const signature = JSON.stringify([owner, state, next.key, next.error, next.mods.speedMod, next.mods.notes]);
    if (signature === previous) {
      if (state === 2 && showCurve()) curve?.move(live);
      return;
    }
    previous = signature;
    render();
  }
  function offline() {
    connected = false;
    state = beforePlay = player = live = null;
    previous = owner = '';
    dirty = true;
    reader.close();
    recorder.reset();
    render();
  }
  function refresh() {
    options = settings(store);
    collecting = calibrating(store, owner);
    reader.select(reader.view().current, showCurve());
    if (!options.autoRecord && !collecting && state !== 7) recorder.reset();
    dirty = true;
    render();
  }
  function imported(profile) {
    file = profile;
    bind();
    if (state !== 2) render();
  }
  function setScale(scale) {
    danScale = scale;
    render();
  }
  return { frame, offline, imported, refresh, setScale };
}

export async function loadDanScale(fetchFile = globalThis.fetch) {
  const res = await fetchFile(new URL('./dan-references-v5.json', import.meta.url),
    { mode: 'same-origin', redirect: 'error', cache: 'no-cache' });
  if (!res.ok) throw new Error('无法读取段位参照');
  return buildDanScale(await res.json());
}

// The settings page paints the very same markup via renderCard. Its preview
// must never open a second socket, fetch a chart or record a result.
if (typeof window !== 'undefined' && document.getElementById('card') &&
    !(window.frameElement?.id === 'preview' && new URLSearchParams(location.search).get('preview') === '1')) {
  const query = new URLSearchParams(location.search);
  const app = createCounter({ curve: createCurve(), forceCurve: query.has('curve') ? query.get('curve') === '1' : undefined });
  app.offline();
  const close = listen(app);
  loadDanScale().then(app.setScale).catch(() => { /* The raw experimental score remains usable. */ });
  if (query.get('profile') === '1') directoryProfile().then(app.imported).catch(() => { /* Optional. */ });
  window.addEventListener('storage', event => { if (isProfileChange(event.key)) app.refresh(); });
  window.addEventListener('pagehide', () => { close(); app.offline(); }, { once: true });
}
