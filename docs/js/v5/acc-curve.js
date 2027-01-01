import { DEFAULT_PARAMS, evaluateM1, predictAccuracy, publicLevel } from './personal-predictor.js';
import { lazerAccuracy } from './rates.js?v=20270101b';

// replay-spread-r1: median within-player single-play standard deviation, in public stars.
const spread = .28;
const low = .90, high = .98;
const stars = value => value.toFixed(2) + '★';
const percent = value => (value * 100).toFixed(2) + '%';

// Locate the crossing on the actual curve, independent of SVG sampling density.
function crossing(acc, target, min, max) {
  if (acc(min) >= target) return min;
  if (acc(max) <= target) return max;
  for (let i = 0; i < 40; i++) {
    const mid = (min + max) / 2;
    if (acc(mid) < target) min = mid;
    else max = mid;
  }
  return (min + max) / 2;
}

export function curveSegments(acc, min, max) {
  const start = crossing(acc, low, min, max);
  const end = crossing(acc, high, min, max);
  return [
    {from:min, to:start, dashed:true},
    {from:start, to:end, dashed:false},
    {from:end, to:max, dashed:true},
  ].filter(part => part.from < part.to);
}

export function buildAccCurve({rating, player, params = DEFAULT_PARAMS, method, useLazer, od, rate = 1, ratioS1, deltaU}) {
  if (!rating) return null;
  const {s = 1, star_hm, star_pub} = rating;
  const anchor = star_pub ?? publicLevel(star_hm, params);
  if (!Number.isFinite(anchor) || anchor < 0 || !Number.isFinite(s) || s <= 0) return null;
  const pub = params.star_field === 'star_pub';
  const scale = pub ? 1 : params.pub_scale_a;
  const offset = pub ? 0 : params.pub_scale_b;
  const map = {rating, od, rate, ratioS1};
  const display = acc => useLazer ? lazerAccuracy(acc, map, deltaU).acc : acc;
  const m1 = eta => evaluateM1(eta, params);
  // Center on the published star to avoid rounding differences between the two stored scales.
  const publicAcc = x => display(m1(s * ((x - anchor) / scale)));
  const level = player?.count > 0 ? publicLevel(player.level, params) : null;
  const band = level == null ? null : [Math.max(0, level - spread), level + spread];
  // Vary only theta. Keep the same u, beta, chart (star_hm, s, v) and P1/P2 choice as the card.
  const personalAcc = level == null ? null : x => {
    const profile = x === level ? player : {...player, level:(x - offset) / scale};
    return display(predictAccuracy(profile, rating, {params, method}).acc);
  };

  // Keep the same star range in both displays. Shallow maps need more room at the top.
  const knots = params.m1.x;
  const at = target => anchor + crossing(m1, target, knots[0], knots.at(-1)) * scale / s;
  const center = level ?? anchor;
  const min = Math.max(0, Math.floor(10 * Math.min(anchor - 1.8, center - 1.8, at(.88))) / 10);
  const max = Math.ceil(10 * Math.max(anchor + 1.8, center + 1.8, at(.995))) / 10;
  return {anchor, level, band, min, max, publicAcc, personalAcc};
}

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

const left = 43, right = 16, top = 12, base = 208, height = base + 48;
const accent = 'var(--accent)', violet = 'var(--violet)', surface = 'var(--surface)';

// At most ten intervals on the 196px axis. Keep the usual 2% spacing on short ranges.
export function accuracyTicks(floor) {
  const bottom = Math.round(floor * 100);
  const step = bottom >= 80 ? 2 : bottom >= 50 ? 5 : 10;
  const ticks = [];
  for (let tick = 100; tick >= bottom; tick -= step) ticks.push(tick);
  return ticks;
}

export function createAccCurve(panel) {
  const get = name => panel.querySelector('#acc-curve-' + name);
  const body = get('body'), empty = get('empty'), host = panel.querySelector('#acc-curve');
  const svg = add(host, 'svg', {width:'100%', height, role:'slider', tabindex:0,
    'aria-label':'稳打 96% 的水平星数，按左右方向键查看预计准度', 'text-anchor':'middle'});
  const chart = add(svg, 'g', {});
  const cursor = add(svg, 'g', {});
  const pins = add(svg, 'g', {});
  const mode = get('mode'), pin = get('pin'), band = get('spread');
  const levelText = get('level'), publicText = get('public'), personalText = get('personal');
  let options, curve, current, width, floor;
  const x = value => left + (width - left - right) * (value - curve.min) / (curve.max - curve.min);
  const y = acc => top + (base - top) * (1 - acc) / (1 - floor);

  function read(value) {
    current = Math.max(curve.min, Math.min(value, curve.max));
    const common = curve.publicAcc(current), personal = curve.personalAcc?.(current);
    levelText.textContent = stars(current);
    publicText.textContent = percent(common);
    personalText.textContent = personal == null ? '' : percent(personal);
    attrs(svg, {'aria-valuenow':current, 'aria-valuetext':stars(current) + '，' + mode.textContent +
      '，零偏科 ' + percent(common) + (personal == null ? '' : '，个人 ' + percent(personal))});
    const cx = x(current);
    cursor.replaceChildren();
    add(cursor, 'line', {x1:cx, x2:cx, y1:top, y2:base, stroke:'var(--muted)', 'stroke-dasharray':'3 4'});
    for (const [acc, fill] of [[common, accent], [personal, violet]]) {
      if (acc != null) add(cursor, 'circle', {cx, cy:y(acc), r:4, fill, stroke:surface, 'stroke-width':1.5});
    }
  }

  function axes() {
    const {min, max, band} = curve;
    const span = width - left - right;
    for (const [a, b] of [[1, high], [low, floor]]) {
      add(chart, 'rect', {x:left, y:y(a), width:span, height:y(b)-y(a), fill:'var(--muted)', opacity:.065});
    }
    if (band) add(chart, 'rect', {x:x(band[0]), y:top, width:x(band[1])-x(band[0]),
      height:base-top, fill:violet, opacity:.13});
    const grid = add(chart, 'g', {fill:'var(--muted)'});
    const labels = accuracyTicks(floor);
    // Keep the shaded boundary and baseline even when their labels would overlap.
    for (const tick of new Set([...labels, 98, Math.round(floor * 100)])) {
      const row = y(tick / 100);
      add(grid, 'line', {x1:left, x2:width-right, y1:row, y2:row, stroke:'var(--line)',
        'stroke-dasharray':tick === 90 || tick === 98 || row === base ? 'none' : '4 4'});
      if (labels.includes(tick)) add(grid, 'text', {x:left-7, y:row+4, 'text-anchor':'end'}, tick + '%');
    }
    const gap = (max - min) * 48 / span;
    const step = [.25, .5, 1, 1.5, 2, 3, 4, 5].find(n => n >= gap) ?? Math.ceil(gap);
    for (let tick = Math.ceil(min / step) * step; tick <= max; tick += step) {
      const col = x(tick);
      add(grid, 'line', {x1:col, x2:col, y1:top, y2:base, stroke:'var(--line)', opacity:.55});
      add(grid, 'text', {x:col, y:base+17}, tick);
    }
    add(grid, 'text', {x:left+span/2, y:base+41}, 'V1 稳打 96% 的水平（★）');
  }

  function line(acc, color, mark) {
    const point = value => x(value).toFixed(2) + ',' + y(acc(value)).toFixed(2);
    for (const {from, to, dashed} of curveSegments(acc, curve.min, curve.max)) {
      const n = Math.ceil((x(to) - x(from)) / 3);
      const values = Array.from({length:n+1}, (_, i) => from + (to - from) * i / n);
      if (mark > from && mark < to) values.push(mark);
      const d = 'M' + values.sort((a,b) => a-b).map(point).join('L');
      add(chart, 'path', {d, fill:'none', stroke:color, 'stroke-width':2.5, 'stroke-linejoin':'round',
        'stroke-dasharray':dashed ? '6 4' : 'none'});
    }
    const cx = x(mark), cy = y(acc(mark));
    if (color === violet) add(pins, 'circle', {cx, cy, r:11, fill:color, opacity:.18});
    add(pins, 'circle', {cx, cy, r:5, fill:color, stroke:surface, 'stroke-width':2});
  }

  function draw() {
    if (!panel.open || !options) return;
    curve ??= buildAccCurve(options);
    empty.hidden = !!curve;
    body.hidden = !curve;
    if (!curve || host.clientWidth <= left + right || width === host.clientWidth) return;
    width = host.clientWidth;
    const {anchor, level, min, max, publicAcc, personalAcc} = curve;
    floor = Math.floor(Math.min(.88, publicAcc(min), personalAcc?.(min) ?? 1) * 50) / 50;
    attrs(svg, {viewBox:'0 0 ' + width + ' ' + height, 'aria-valuemin':min, 'aria-valuemax':max});
    mode.textContent = (options.useLazer ? 'lazer 305' : 'ScoreV1') + ' 预计准度';
    personalText.parentElement.hidden = band.hidden = !personalAcc;
    pin.className = personalAcc ? 'acc-curve-personal' : 'acc-curve-public';
    pin.textContent = personalAcc
      ? (options.usePeak ? '巅峰 ' : '当前 ') + stars(level) + ' · ' + percent(personalAcc(level))
      : '谱面 ' + stars(anchor) + ' · ' + percent(publicAcc(anchor));
    band.textContent = '平时单局波动 ±' + stars(spread);
    band.title = '紫色区间表示你平时单局发挥的常见起伏范围';
    chart.replaceChildren();
    pins.replaceChildren();
    axes();
    line(publicAcc, accent, anchor);
    if (personalAcc) line(personalAcc, violet, level);
    read(current ?? level ?? anchor);
  }

  function point(event) {
    if (!curve || !width) return;
    const box = svg.getBoundingClientRect();
    const ratio = ((event.clientX - box.left) * width / box.width - left) / (width - left - right);
    read(Math.round((curve.min + ratio * (curve.max - curve.min)) * 100) / 100);
  }
  svg.addEventListener('pointerdown', event => {
    svg.setPointerCapture(event.pointerId);
    point(event);
  });
  svg.addEventListener('pointermove', point);
  svg.addEventListener('pointerleave', event => {
    if (curve && event.pointerType === 'mouse') read(curve.level ?? curve.anchor);
  });
  svg.addEventListener('keydown', event => {
    const delta = {ArrowLeft:-1, ArrowRight:1, ArrowDown:-1, ArrowUp:1}[event.key];
    if (!curve || (!delta && event.key !== 'Home' && event.key !== 'End')) return;
    event.preventDefault();
    read(event.key === 'Home' ? curve.min : event.key === 'End' ? curve.max
      : (Math.round(current * 100) + delta * (event.shiftKey ? 10 : 1)) / 100);
  });
  panel.addEventListener('toggle', () => {
    if (!panel.open) return;
    draw();
    if (!width) requestAnimationFrame(draw);
  });
  if (globalThis.ResizeObserver) new ResizeObserver(draw).observe(host);
  else window.addEventListener('resize', draw);

  return {update(next) {
    options = next;
    curve = current = null;
    width = 0;
    if (!next.rating) {
      body.hidden = true;
      empty.hidden = false;
      for (const node of [chart,cursor,pins,levelText,publicText,personalText,pin,band,mode]) node.replaceChildren();
      for (const key of ['min','max','now','text']) svg.removeAttribute('aria-value' + key);
      return;
    }
    draw();
  }};
}
