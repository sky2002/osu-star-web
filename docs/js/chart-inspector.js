import { extractNotePatterns } from './md-fine.mjs';

const groups = {
  vibro: ['振指 / 高频叠', '#ff89bf'],
  chord: ['常规多押叠', '#ffc079'],
  anchor: ['轴叠 / 小叠衔接', '#aea4ff'],
  stream: ['单押乱 / 轮指楼梯', '#71ddc7'],
  chordstream: ['高速多押切', '#70c6fa'],
  hold: ['反面长条 / 锁指盾', '#ffd65d'],
  release: ['独立松手 / 常规物件', '#c3d1dc'],
};
const labels = {
  jack_sparse_chord: '稀疏多押叠', jack_anchor_slow: '慢速轴叠', jack_anchor_long: '长轴叠',
  jack_chord_low: '低密度多押叠', jack_chord_mid: '常规多押叠', jack_chord_high: '高密度多押叠',
  jack_vibro_110: '振指', tech_minijack_flow: '小叠衔接', tech_roll_stair: '轮指楼梯',
  ln_inverse_or_hold: '反面与全按长条', ln_lock_shield: '锁指与盾', ln_release_open: '独立松手',
  stream_pure: '单押乱', chordstream_all: '高速多押切', ln_density_chord: '密集多押长条',
  timing_irregularity: '不规则节奏',
};
const activeMounts = new WeakMap();
class InspectorView extends HTMLElement {
  connectedCallback() { this.watchSize?.(); }
  disconnectedCallback() { this.releaseSize?.(); }
}
if (!customElements.get('chart-inspector-view')) customElements.define('chart-inspector-view', InspectorView);
const clip = (value, low, high) => Math.max(low, Math.min(value, high));
function clock(ms) {
  const tenths = Math.round(Math.abs(ms) / 100);
  return (ms < 0 ? '−' : '') + String(Math.floor(tenths / 600)).padStart(2, '0') + ':' +
    String(Math.floor(tenths / 10) % 60).padStart(2, '0') + '.' + tenths % 10;
}
function node(tag, className, content) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (content !== undefined) el.textContent = content;
  return el;
}
function button(text, fn) {
  const el = node('button', '', text);
  el.type = 'button';
  el.addEventListener('click', fn);
  return el;
}
function controlGroup(label) {
  const el = node('div', 'ci-controls');
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', label);
  el.append(node('span', 'ci-control-label', label));
  return el;
}

export function mountInspector(root, { physicalEvents, rate = 1, segment, losses = null, onClose }) {
  const prior = activeMounts.get(root);
  const preferences = prior?.preferences ?? { direction:'down', zoom:10, filter:'' };
  prior?.destroy();
  const left = segment.startS * 1000, right = segment.endS * 1000;
  const span = right - left;
  const notes = extractNotePatterns(physicalEvents, rate, left, right);
  const count = Object.fromEntries(Object.keys(groups).map(key => [key, 0]));
  const energy = new Float64Array(Math.max(1, Math.ceil(span / 250)));
  let heads = 0;
  const useLoss = losses?.length === physicalEvents.length && losses.length > 0;
  for (const note of notes) {
    count[note.group]++;
    if (Math.round(note.startMs * 1e6) < Math.round(left * 1e6)) continue;
    heads++;
    const bin = clip(Math.floor((note.startMs - left) / 250), 0, energy.length - 1);
    energy[bin] += useLoss ? Math.max(0, losses[note.sourceIndex]) : 1;
  }
  const maxEnergy = energy.reduce((a,b) => Math.max(a,b), 0);
  const percent = key => (100 * count[key] / Math.max(1, notes.length)).toFixed(0) + '%';
  const panel = node('chart-inspector-view', 'chart-inspector');
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', '4K 谱面直视器');
  panel.dataset.rate = rate;
  const heading = node('div', 'ci-heading'), titles = node('div');
  titles.append(node('h3', '', '4K 谱面直视器'),
    node('p', 'ci-meta', clock(left) + ' – ' + clock(right) + '　' + rate.toFixed(2) + '× 播放'));
  const close = button('收起', () => { destroy(); onClose?.(); });
  heading.append(titles, close);
  const toolbar = node('div', 'ci-toolbar');
  const directions = controlGroup('读谱方向'), zooms = controlGroup('视野');
  const buttons = [];
  for (const [id, text] of [['down','下卷 ↓'], ['up','上卷 ↑']]) {
    const el = button(text, () => { preferences.direction = id; refresh(); });
    el.dataset.direction = id;
    buttons.push(el); directions.append(el);
  }
  for (const seconds of [2,4,6,10]) {
    const el = button(seconds === 10 ? '全窗' : seconds + ' 秒', () => {
      const center = start + viewLength() / 2;
      preferences.zoom = seconds;
      start = clip(center - viewLength() / 2, left, right - viewLength());
      refresh();
    });
    el.dataset.zoom = seconds;
    if (seconds === 10) el.title = '显示完整分段，最长 10 秒';
    buttons.push(el); zooms.append(el);
  }
  toolbar.append(directions, zooms);
  const layout = node('div', 'ci-layout'), main = node('div', 'ci-main');
  const stage = node('div', 'ci-stage'), canvas = node('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', '四轨谱面。左右方向键平移，上下方向键选择音符。');
  const tip = node('div', 'ci-tooltip');
  tip.setAttribute('role', 'status');
  tip.hidden = true;
  stage.append(canvas, tip);
  const panLabel = node('label', 'ci-pan'), slider = node('input'), readout = node('output');
  slider.type = 'range'; slider.step = 'any'; slider.setAttribute('aria-label', '平移谱面视野');
  panLabel.append(node('span', '', '时间'), slider, readout);
  main.append(stage, panLabel);
  const aside = node('aside', 'ci-aside');
  const tally = node('div', 'ci-tally');
  function metric(value, title) {
    const el = node('div');
    el.append(node('strong', '', value), node('span', '', title));
    return el;
  }
  tally.append(metric(Number.isFinite(segment.star) ? segment.star.toFixed(2) + '★' : '—', '分段星数'),
    metric(span > 0 ? (heads / (span / 1000)).toFixed(1) : '—', '平均 NPS'));
  aside.append(tally, node('h4', '', '窗口键型占比'));
  const legend = node('div', 'ci-legend');
  for (const [key, [name, color]] of Object.entries(groups)) {
    const el = button('', () => {
      preferences.filter = preferences.filter === key ? '' : key;
      refresh();
    });
    el.dataset.group = key;
    const swatch = node('i');
    swatch.style.backgroundColor = color;
    el.append(swatch, node('span', '', name), node('b', '', percent(key)));
    buttons.push(el); legend.append(el);
  }
  aside.append(legend, node('p', 'ci-hint', '点击键型可单独高亮，再点一次恢复全部。'),
    node('p', 'ci-hint', useLoss ? '左侧亮条显示每 0.25 秒的预期失分总量。' : '左侧亮条显示每 0.25 秒的按键密度。'));
  layout.append(main, aside);
  panel.append(heading, toolbar, layout);
  root.append(panel);

  const ctx = canvas.getContext('2d');
  let start = left, hits = [], selected = -1;
  function viewLength() { return Math.min(span, preferences.zoom * 1000); }
  function hideTip() { tip.hidden = true; selected = -1; }
  function render() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = window.devicePixelRatio || 1;
    const pw = Math.round(w * ratio), ph = Math.round(h * ratio);
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
    const x0 = 63, x1 = w - 12, top = 26, bottom = h - 18;
    const width = (x1 - x0) / 4, height = bottom - top;
    const length = viewLength(), end = start + length;
    function y(t) {
      const part = length ? (t - start) / length : .5;
      return preferences.direction === 'down' ? bottom - part * height : top + part * height;
    }
    ctx.fillStyle = '#102326'; ctx.fillRect(0, 0, w, h);
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    for (let c = 0; c < 4; c++) {
      ctx.fillStyle = c === 1 || c === 2 ? '#20393c' : '#1a3135';
      ctx.fillRect(x0 + c * width + 1, top, width - 1, height);
      ctx.fillStyle = '#bfd3d2';
      ctx.fillText((c + 1) + 'K', x0 + (c + .5) * width, 17);
    }
    ctx.textAlign = 'right';
    const interval = length <= 2100 ? 250 : length <= 6100 ? 500 : 1000;
    for (let t = Math.ceil(start / interval) * interval; t <= end; t += interval) {
      const row = y(t), major = t % 1000 === 0;
      ctx.fillStyle = major ? '#476063' : '#32494d';
      ctx.fillRect(x0, row, x1 - x0, 1);
      ctx.fillStyle = major ? '#d5e2e0' : '#a1b9b9';
      ctx.fillText(clock(t), 49, row + 4);
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(x0 - 9, top - 2, x1 - x0 + 9, height + 4); ctx.clip();
    if (maxEnergy > 0) energy.forEach((v, i) => {
      if (!v) return;
      const t = left + i * 250;
      const a = y(t), b = y(Math.min(right, t + 250));
      ctx.globalAlpha = .18 + .82 * v / maxEnergy;
      ctx.fillStyle = '#71ddc7'; ctx.fillRect(x0 - 8, Math.min(a,b), 4, Math.max(1, Math.abs(b-a)));
    });
    ctx.globalAlpha = 1;
    hits = [];
    for (const note of notes) {
      const tail = note.endMs ?? note.startMs;
      if (tail < start - .000001 || note.startMs > end + .000001) continue;
      const x = x0 + width * note.col + 4, size = width - 8;
      const headY = y(note.startMs), tailY = y(tail);
      const muted = preferences.filter && preferences.filter !== note.group;
      ctx.fillStyle = muted ? '#879799' : groups[note.group][1];
      if (note.endMs !== null) {
        ctx.globalAlpha = muted ? .10 : .40;
        ctx.fillRect(x + 2, Math.min(headY, tailY), size - 4, Math.abs(headY - tailY));
        ctx.globalAlpha = muted ? .28 : 1;
        ctx.fillRect(x + 2, tailY - 1.5, size - 4, 3);
      }
      ctx.globalAlpha = muted ? .24 : 1;
      ctx.fillRect(x, headY - 2.5, size, 5);
      hits.push({ note, x, size, headY, top:Math.max(top - 2, Math.min(headY, tailY) - 3),
        bottom:Math.min(bottom + 2, Math.max(headY, tailY) + 3) });
    }
    ctx.restore();
    if (!hits.length) {
      ctx.fillStyle = '#d5e2e0'; ctx.textAlign = 'center';
      ctx.fillText('当前视野没有音符', (x0 + x1) / 2, (top + bottom) / 2);
    }
  }
  function refresh() {
    hideTip();
    const end = start + viewLength();
    Object.assign(panel.dataset, { ...preferences, startMs:start, endMs:end });
    for (const el of buttons) {
      const d = el.dataset;
      const pressed = d.direction === preferences.direction || Number(d.zoom) === preferences.zoom ||
        d.group === preferences.filter;
      el.setAttribute('aria-pressed', String(pressed));
    }
    slider.min = left; slider.max = Math.max(left, right - viewLength()); slider.value = start;
    slider.disabled = viewLength() >= span;
    slider.setAttribute('aria-valuetext', clock(start));
    readout.value = clock(start) + ' – ' + clock(end);
    render();
  }
  function pan(to) {
    start = clip(to, left, right - viewLength());
    refresh();
  }
  slider.addEventListener('input', () => pan(slider.valueAsNumber));
  function diagnose(index, x, y) {
    if (index === selected && !tip.hidden) return;
    selected = index;
    const {note} = hits[index];
    const name = labels[note.primaryChannel] ?? (note.endMs === null ? '常规单点' : '常规长条');
    const interval = (ms, bpm) => ms === null ? '无前音' :
      Math.round(ms) + ' ms' + (bpm !== null ? ' · 等效 1/4 BPM ' + bpm.toFixed(1) : ' · 同时按下');
    const channels = Object.entries(note.channels).filter(([,v]) => v > 0).sort((a,b) => b[1]-a[1]);
    const details = [node('strong', '', (note.col + 1) + 'K　' + name + '　' + clock(note.startMs)),
      node('span', '', note.endMs === null ? '单点' : '长条 ' + Math.round(note.endMs - note.startMs) + ' ms · 松手 ' + clock(note.endMs)),
      node('span', '', '同轨间隔 ' + interval(note.ioiMs, note.bpm)),
      node('span', '', '跨轨间隔 ' + interval(note.crossIoiMs, note.crossBpm)),
      node('span', '', groups[note.group][0] + '占本窗物件 ' + percent(note.group))];
    if (channels.length) details.push(node('small', '', channels.map(([key]) => labels[key] + ' (' + key + ')').join('、')));
    tip.replaceChildren(...details);
    tip.hidden = false;
    const place = (cursor, box, limit) => clip(cursor + box + 12 > limit ? cursor - box - 10 : cursor + 10, 4, Math.max(4, limit - box - 4));
    tip.style.left = place(x, tip.offsetWidth, stage.clientWidth) + 'px';
    tip.style.top = place(y, tip.offsetHeight, stage.clientHeight) + 'px';
  }
  function pick(event) {
    const rect = canvas.getBoundingClientRect(), x = event.clientX - rect.left, y = event.clientY - rect.top;
    let best = -1, closest = Infinity;
    hits.forEach((hit, i) => {
      if (x < hit.x || x > hit.x + hit.size || y < hit.top - 2 || y > hit.bottom + 2) return;
      const distance = Math.abs(y - hit.headY);
      if (distance < closest) { best = i; closest = distance; }
    });
    if (best < 0) hideTip(); else diagnose(best, x, y);
  }
  canvas.addEventListener('pointermove', pick);
  canvas.addEventListener('click', pick);
  canvas.addEventListener('pointerleave', hideTip);
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') { hideTip(); return; }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      pan(start + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1000 : 100));
    } else if (event.target === canvas && hits.length && ['ArrowUp','ArrowDown'].includes(event.key)) {
      event.preventDefault();
      const index = selected < 0 ? 0 : clip(selected + (event.key === 'ArrowDown' ? 1 : -1), 0, hits.length - 1);
      const hit = hits[index];
      diagnose(index, hit.x + hit.size / 2, (hit.top + hit.bottom) / 2);
    }
  });
  const observer = new ResizeObserver(() => { hideTip(); render(); });
  panel.watchSize = () => observer.observe(canvas);
  panel.releaseSize = () => observer.disconnect();
  if (panel.isConnected) panel.watchSize();
  function destroy() {
    observer.disconnect(); panel.remove();
    panel.watchSize = null; panel.releaseSize = null;
    if (activeMounts.get(root)?.destroy === destroy) activeMounts.delete(root);
  }
  activeMounts.set(root, { destroy, preferences });
  refresh();
  return { destroy };
}
