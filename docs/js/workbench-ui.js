const styles = new Map();
const parsed = new WeakMap();
const pending = new WeakMap();

function loadStyle(name) {
  if (!styles.has(name)) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('../css/' + name + '.css', import.meta.url);
    styles.set(name, new Promise((resolve, reject) => {
      link.onload = resolve;
      link.onerror = () => {
        styles.delete(name);
        link.remove();
        reject(new Error('样式未能载入，请重试。'));
      };
    }));
    document.head.append(link);
  }
  return styles.get(name);
}

async function showSlice(root, track, rate, segment, onClose) {
  const ticket = {};
  pending.set(root, ticket);
  const [{mountInspector}, {decodeOsu, loadChart}] = await Promise.all([
    import('./chart-inspector.js'), import('./osu.js'), loadStyle('chart-inspector'),
  ]);
  if (!segment || !root.isConnected || pending.get(root) !== ticket) return;
  if (!parsed.has(track)) {
    const {notes} = loadChart(decodeOsu(track.bytes));
    parsed.set(track, notes.map(([start, end, col]) => [start, col, end]));
  }
  mountInspector(root, {physicalEvents: parsed.get(track), rate, segment, onClose});
}

export function inspectSelection(root, track, result, selection) {
  const eligible = result.segments.filter(segment => Number.isFinite(segment.star));
  const wanted = selection.chartTime / track.rate;
  const segment = selection.hardest ? result.hardest : eligible.reduce((best, next) =>
    !best || Math.abs(next.startS - wanted) < Math.abs(best.startS - wanted) ? next : best, null);
  return showSlice(root, track, track.rate, segment, () => { track.inspection = null; });
}

export async function startMarathon(root, {enqueue, cancelJobs, cardView, ensureReady}) {
  const [{mountMarathon}] = await Promise.all([import('./dan-marathon.js'), loadStyle('dan-marathon')]);
  async function score(track, {rate, target, signal}) {
    ensureReady();
    signal.throwIfAborted();
    const item = {...track, results: new Map(), marathon: true};
    const options = {mode: 'v4', sub: false, od: null};
    const stop = () => cancelJobs(job => job.it === item);
    signal.addEventListener('abort', stop, {once: true});
    try {
      let raw = await enqueue(item, rate, 'marathon', options);
      if (target === 'v2' && raw.legacyPending) raw = await enqueue(item, rate, 'legacy', options);
      if (!raw?.v4?.ok) throw new Error(raw?.message || raw?.v4?.text || '当前曲目无星数读数。');
      const {r} = cardView(raw, 'v4');
      return {...r, multidim: raw.v4.multidim};
    } finally { signal.removeEventListener('abort', stop); }
  }
  return mountMarathon(root, {score, inspect(track, {root: target, rate, segment}) {
    return showSlice(target, track, rate, segment);
  }});
}
