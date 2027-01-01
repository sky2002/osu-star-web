import { rateBounds, selectRate } from './rates.js?v=20270101b';
import { starTier } from './ui.js?v=20270101b';

// The two SVGs keep their axes, paths and cursors between Worker messages.
const H = 158, left = 33, right = 21, top = 36, base = H - 25;
const accent = 'var(--accent)', violet = 'var(--violet)', surface = 'var(--surface)';
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const el = id => document.getElementById(id);
const valid = point => Number.isFinite(point?.star_pub) && point.star_pub >= 0;
const stars = n => n.toFixed(2) + ' ★';
const time = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
const duration = row => time(row.start) + ' – ' + time(row.end);

function attrs(node, fields) {
  for (const [name, value] of Object.entries(fields)) node.setAttribute(name, value);
  return node;
}

function add(parent, tag, fields, label) {
  const node = attrs(document.createElementNS('http://www.w3.org/2000/svg', tag), fields);
  if (label != null) node.textContent = label;
  parent.append(node);
  return node;
}

function plot(id, title, color) {
  const host = el(id);
  const svg = add(host, 'svg', { role: 'slider', tabindex: 0, 'aria-label': title,
    height: H, width: '100%', fill: 'none', 'font-size': 12, 'text-anchor': 'middle' });
  svg.style.cssText = 'display:block;cursor:crosshair;user-select:none;font-variant-numeric:tabular-nums';
  const grad = add(add(svg, 'defs', {}), 'linearGradient', {
    id: id + '-fill', x2: 0, y1: top, y2: base, gradientUnits: 'userSpaceOnUse',
  });
  add(grad, 'stop', { offset: 0, 'stop-color': color, 'stop-opacity': .32 });
  add(grad, 'stop', { offset: 1, 'stop-color': color, 'stop-opacity': .025 });
  const grid = add(svg, 'g', { fill: 'var(--muted)' });
  const fill = add(svg, 'path', { fill: 'url(#' + id + '-fill)' });
  const line = add(svg, 'path', { stroke: color, 'stroke-width': 2.3, 'stroke-linejoin': 'round',
    'stroke-linecap': 'round' });
  const anchors = add(svg, 'g', { 'data-anchors': '', 'aria-hidden': true,
    fill: surface, stroke: color, 'stroke-width': 2 });
  const empty = add(svg, 'text', { x: '50%', y: 83, fill: 'var(--muted)', 'font-size': 13 });
  const pin = add(svg, 'g', { visibility: 'hidden', 'pointer-events': 'none' });
  add(pin, 'line', { y1: 26, y2: base, stroke: 'currentColor', 'stroke-dasharray': '3 3', opacity: .85 });
  const dot = add(pin, 'g', {});
  add(dot, 'circle', { r: 10, fill: 'currentColor', opacity: .17 });
  add(dot, 'circle', { r: 5, fill: 'currentColor', stroke: surface, 'stroke-width': 2 });
  // Keep the readout in its own strip so it never masks nearby samples.
  const badge = add(pin, 'rect', { y: 2, height: 24, rx: 7, stroke: 'currentColor',
    'stroke-opacity': .48, fill: 'color-mix(in srgb, currentColor 8%, var(--surface))' });
  const text = add(pin, 'text', { y: 18, 'font-weight': 600, 'font-size': 12 });
  const context = add(text, 'tspan', { fill: 'var(--ink)' });
  const reading = add(text, 'tspan', { fill: 'currentColor', 'font-weight': 750 });
  let width, floor, limit, signature;
  const y = value => base - (base - top) * (value - floor) / (limit - floor);

  function frame(w, max, ticks, min = 0) {
    width = w;
    const step = [.5, 1, 2, 3, 4, 5, 6, 8, 10].find(n => n * 5 >= max - min) ?? Math.ceil((max - min) / 5);
    floor = Math.floor(min / step) * step;
    limit = Math.max(floor + step * 2, Math.ceil(max / step) * step);
    const key = [width, floor, limit, step, ...ticks].join('|');
    if (signature === key) return;
    signature = key;
    attrs(svg, { width });
    grid.replaceChildren();
    for (const [x, label] of ticks) {
      add(grid, 'line', { x1: x, x2: x, y1: top, y2: base, stroke: 'var(--line)', opacity: .55 });
      add(grid, 'text', { x: Math.min(x, width - 4 * label.length), y: H - 5 }, label);
    }
    for (let value = floor; value <= limit; value += step) {
      const row = y(value);
      add(grid, 'line', { x1: left, x2: width - right, y1: row, y2: row,
        stroke: 'var(--line)', 'stroke-dasharray': value === floor ? 'none' : '4 4' });
      add(grid, 'text', { x: left - 8, y: row + 4, 'text-anchor': 'end' }, value);
    }
  }

  function marker(x, value, label, tint = color) {
    if (!Number.isFinite(value)) return attrs(pin, { visibility: 'hidden' });
    const start = host.scrollLeft, end = start + host.clientWidth;
    if (x < start || x > end) return attrs(pin, { visibility: 'hidden' });
    attrs(pin, { color: tint, visibility: 'visible', transform: 'translate(' + x + ' 0)' });
    attrs(dot, { transform: 'translate(0 ' + y(value) + ')' });
    const valueLabel = stars(value);
    if (context.textContent !== label) context.textContent = label;
    reading.textContent = '\u2002' + valueLabel;
    const size = (label.length + valueLabel.length) * 7.3 + 28;
    const dx = clamp(x, start + size / 2 + 1, end - size / 2 - 1) - x;
    attrs(badge, { x: dx - size / 2, width: size });
    attrs(text, { x: dx });
  }

  function message(label) {
    empty.textContent = label;
    attrs(grid, { visibility: label ? 'hidden' : 'visible' });
    attrs(svg, { role: label ? 'img' : 'slider', tabindex: label ? -1 : 0,
      'aria-label': label || title, 'aria-disabled': !!label });
    if (label) {
      anchors.replaceChildren();
      context.textContent = reading.textContent = '';
      for (const key of ['min', 'max', 'now', 'text']) svg.removeAttribute('aria-value' + key);
      fill.removeAttribute('d');
      line.removeAttribute('d');
      marker();
    }
  }
  return { host, svg, frame, fill, line, anchors, marker, message, y };
}

function keyStep(event, current, min, max, step) {
  const change = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageUp: 10, PageDown: -10 };
  if (event.key === 'Home') current = min;
  else if (event.key === 'End') current = max;
  else if (change[event.key]) current += step * change[event.key];
  else return null;
  event.preventDefault();
  return clamp(current, min, max);
}

function ratePlot(onRate) {
  const p = plot('curve', '倍速曲线，方向键调整倍速', accent);
  p.svg.style.touchAction = 'pan-y pinch-zoom';
  let points = [], rate = 1, star, width, pending, preview;
  let available, { min, max } = rateBounds();
  const x = speed => left + (speed - min) / (max - min) * (width - left - right);
  const at = event => {
    const pixel = event.clientX - p.svg.getBoundingClientRect().left - left;
    return selectRate(min + pixel / (width - left - right) * (max - min), available);
  };

  function point() {
    // Only show sampled values on hover, including while a sparse curve streams in.
    let speed = rate, value = star;
    if (points.length && (preview != null || points.length === 1 && value == null)) {
      const near = points.reduce((a, b) => Math.abs(a.rate - preview) < Math.abs(b.rate - preview) ? a : b);
      speed = near.rate;
      value = near.star_pub;
    }
    const decimals = Math.abs(speed*100 - Math.round(speed*100)) > 1e-8 ? 3 : 2;
    p.marker(x(speed), value, speed.toFixed(decimals) + '×');
  }

  function draw() {
    pending = 0;
    width = p.host.clientWidth;
    if (width <= left + right) return;
    const ticks = [min];
    // Preserve both endpoints while thinning labels that would collide.
    for (const r of available ?? [1, 1.5, 2, 2.5, 3, 3.5]) {
      if (x(r) - x(ticks.at(-1)) >= 42 && x(max) - x(r) >= 42) ticks.push(r);
    }
    ticks.push(max);
    p.frame(width, points.reduce((n, row) => Math.max(n, row.star_pub), star ?? 0),
      ticks.map(r => [x(r), r + '×']));
    attrs(p.svg, { 'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': rate,
      'aria-valuetext': rate.toFixed(2) + '×' +
      (Number.isFinite(star) ? '，' + stars(star) : '') });
    p.message(!points.length && star == null ? '等待当前谱面的倍速数据' : '');
    p.anchors.replaceChildren();
    if (available || points.length <= 15) {
      for (const row of points) add(p.anchors, 'circle', {
        'data-rate': row.rate, cx: x(row.rate), cy: p.y(row.star_pub), r: 3.6,
      });
    }
    if (points.length > 1) {
      const d = 'M' + points.map(row => x(row.rate).toFixed(2) + ',' + p.y(row.star_pub).toFixed(2)).join('L');
      attrs(p.line, { d });
      attrs(p.fill, { d: d + 'V' + base + 'H' + x(points[0].rate) + 'Z' });
    } else {
      p.fill.removeAttribute('d');
      p.line.removeAttribute('d');
    }
    point();
  }
  function schedule() { pending ||= requestAnimationFrame(draw); }
  p.svg.addEventListener('keydown', event => {
    if (!points.length && star == null) return;
    const step = available
      ? keyStep(event, available.indexOf(rate), 0, available.length - 1, 1)
      : keyStep(event, rate, min, max, .01);
    if (step == null) return;
    const next = available ? available[step] : selectRate(step);
    preview = null;
    onRate(next, Math.sign(next - rate));
  });
  function choose(event) {
    if (!points.length && star == null) return;
    preview = null;
    onRate(at(event));
  }
  // Horizontal touch drags end with pointerup, but may not synthesize a click.
  p.svg.addEventListener('pointerup', event => {
    if (event.pointerType === 'touch' && event.isPrimary) choose(event);
  });
  p.svg.addEventListener('click', event => {
    if (event.pointerType !== 'touch') choose(event);
  });
  p.svg.addEventListener('pointermove', event => {
    preview = at(event);
    point();
  });
  function clearPreview() { preview = null; point(); }
  p.svg.addEventListener('pointerleave', clearPreview);
  p.svg.addEventListener('pointercancel', clearPreview);
  return {
    host: p.host, resize: schedule,
    update(rows, speed, current, supported) {
      available = supported?.length > 1 ? supported : null;
      ({ min, max } = rateBounds(available));
      if (speed !== rate || !rows?.length) preview = null;
      points = (rows ?? []).filter(row => valid(row) && row.rate >= min && row.rate <= max)
        .sort((a, b) => a.rate - b.rate);
      rate = speed;
      star = Number.isFinite(current) ? current : points.find(row => row.rate === rate)?.star_pub;
      if (!points.length && star == null) p.message('等待当前谱面的倍速数据');
      schedule();
    },
  };
}

function segmentPlot() {
  const p = plot('segments', '局部星数，方向键逐段查看', violet);
  p.host.style.cssText = 'overflow-x:auto;scrollbar-width:thin;scrollbar-color:var(--muted) transparent';
  const plus = el('in'), minus = el('out');
  let rows = [], peak = 0, active = 0, selected = 0, zoom = 1, width, from, span, empty;
  const x = s => left + (s - from) / span * (width - left - right);
  const center = row => x((row.start + row.end) / 2);
  const peakColor = () => 'var(--' + starTier(rows[peak].star_pub) + ')';

  function select(index, follow = false) {
    const row = rows[index];
    if (!row) return;
    active = index;
    if (follow) p.host.scrollLeft = center(row) - p.host.clientWidth / 2;
    p.marker(center(row), row.star_pub, duration(row), index === peak ? peakColor() : violet);
    attrs(p.svg, { 'aria-valuemin': 1, 'aria-valuemax': rows.length,
      'aria-valuenow': index + 1, 'aria-valuetext': duration(row) + ' ' + stars(row.star_pub) });
  }

  function draw() {
    const enabled = rows.length > 1;
    plus.disabled = !enabled || zoom >= 8;
    minus.disabled = !enabled || zoom === 1;
    el('scale').textContent = zoom + '×';
    width = p.host.clientWidth * zoom;
    if (width <= left + right) return;
    if (!rows.length) {
      p.frame(width, 0, []);
      p.message(empty ?? '目录谱不含局部曲线，拖入原谱即可查看');
      return;
    }
    p.message('');
    const count = Math.max(1, Math.floor((width - left - right) / 53));
    const step = [1, 2, 5, 10, 15, 20, 30, 60, 90, 120, 300, 600, 1200]
      .find(n => n * count >= span) ?? Math.ceil(span / count / 60) * 60;
    const ticks = [];
    for (let i = 0; i <= count && i * step <= span; i++) {
      const s = from + i * step;
      ticks.push([x(s), time(s)]);
    }
    if (ticks.length > 1 && x(from + span) - ticks.at(-1)[0] < 53) ticks.pop();
    ticks.push([x(from + span), time(from + span)]);
    const min = rows.reduce((n, row) => Math.min(n, row.star_pub), Infinity);
    p.frame(width, rows.reduce((n, row) => Math.max(n, row.star_pub), 0), ticks, min * .8);
    p.anchors.replaceChildren();
    // Each measured window owns one filled region, meeting its neighbours
    // halfway between sample centres. Never bridge a missing/sparse window.
    let line = '', area = '';
    const mid = (a,b) => [(center(a) + center(b)) / 2, p.y((a.star_pub + b.star_pub) / 2)];
    for (const [i, row] of rows.entries()) {
      const prev = rows[i - 1], next = rows[i + 1];
      const joinsPrev = prev && prev.index + 1 === row.index && prev.end >= row.start;
      const joinsNext = next && next.index === row.index + 1 && row.end >= next.start;
      const cx = center(row), cy = p.y(row.star_pub);
      const [x0, y0] = joinsPrev ? mid(prev, row) : [x(row.start), cy];
      const [x1, y1] = joinsNext ? mid(row, next) : [x(row.end), cy];
      area += 'M' + x0 + ',' + base + 'V' + y0 + 'L' + cx + ',' + cy + 'L' + x1 + ',' + y1 + 'V' + base + 'Z';
      if (!joinsPrev) line += 'M' + x0 + ',' + y0;
      line += 'L' + cx + ',' + cy;
      if (!joinsNext) line += 'L' + x1 + ',' + y1;
      if (i === peak || width > rows.length * 17) {
        add(p.anchors, 'circle', i === peak
          ? { cx, cy, r: 4.5, fill: peakColor(), stroke: surface }
          : { cx, cy, r: 2.5, 'stroke-width': 1.6 });
      }
    }
    attrs(p.fill, { d: area });
    attrs(p.line, { d: line });
    select(active, true);
  }

  function inspect(event) {
    if (!rows.length) return;
    const pixel = event.clientX - p.svg.getBoundingClientRect().left;
    let lo = 0, hi = rows.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pixel > (center(rows[mid]) + center(rows[mid + 1])) / 2) lo = mid + 1;
      else hi = mid;
    }
    if (event.type === 'click') selected = lo;
    if (lo !== active) select(lo);
  }
  p.host.addEventListener('scroll', () => select(active), { passive: true });
  p.svg.addEventListener('pointermove', inspect);
  p.svg.addEventListener('pointerleave', () => select(selected));
  p.svg.addEventListener('pointercancel', () => select(selected));
  p.svg.addEventListener('click', inspect);
  p.svg.addEventListener('keydown', event => {
    const next = keyStep(event, active, 0, rows.length - 1, 1);
    if (next != null) {
      selected = next;
      select(next, true);
    }
  });
  plus.addEventListener('click', () => { zoom *= 2; draw(); });
  minus.addEventListener('click', () => { zoom /= 2; draw(); });

  return {
    host: p.host, resize: draw,
    update(data, example, message) {
      empty = message;
      const windows = (data ?? []).filter(Boolean).map(row => ({
        start: row.start ?? row.start_ms / 1000, end: row.end ?? row.end_ms / 1000,
        star_pub: row.star_pub, hardest: row.hardest, sparse: row.sparse,
      })).filter(row => Number.isFinite(row.start) && Number.isFinite(row.end) && row.end > row.start)
        .sort((a, b) => a.start - b.start);
      rows = windows.filter((row, index) => {
        row.index = index;
        return valid(row) && (!row.sparse || row.hardest);
      });
      const highlighted = rows.findIndex(row => row.hardest);
      selected = active = peak = highlighted >= 0 ? highlighted
        : rows.reduce((best, row, i) => row.star_pub > rows[best].star_pub ? i : best, 0);
      from = windows[0]?.start;
      span = windows.at(-1)?.end - from;
      zoom = 1;
      el('hard').replaceChildren();
      if (rows.length) {
        const star = document.createElement('span');
        star.className = 'peak-star';
        star.dataset.tier = starTier(rows[peak].star_pub);
        star.style.color = peakColor();
        star.textContent = stars(rows[peak].star_pub);
        el('hard').append('最难段落 ' + duration(rows[peak]) + ' ', star);
      }
      el('slice-note').textContent = !rows.length ? (empty ? '' : '拖入原谱后，这里会画出整首歌的难度起伏，并标出最难的 10 秒。')
        : (example ? '示例按每 10 秒分段展示' : '每段按 10 秒算') + ' · 点 + 放大后可左右拖动';
      draw();
    },
  };
}

export function createPlots({ onRate }) {
  const curve = ratePlot(onRate), segments = segmentPlot();
  for (const p of [curve, segments]) {
    if (globalThis.ResizeObserver) new ResizeObserver(p.resize).observe(p.host);
    else window.addEventListener('resize', p.resize);
  }
  return { curve: curve.update, segments: segments.update };
}
