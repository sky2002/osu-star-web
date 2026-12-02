import { fmtTime } from './ui-lib.js';
import { bottleneckLines, FORMULA, referenceLines, starText, TARGETS } from './dan-marathon-core.js';

export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function button(text, id) {
  const node = el('button', text, 'btn small');
  node.type = 'button';
  if (id) node.id = id;
  return node;
}
function svgNode(tag, attrs, label) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  if (label !== undefined) node.textContent = label;
  return node;
}

function drawCurve(summary) {
  const { rows, time } = summary;
  const width = Math.max(580, 140 * rows.length), height = 178;
  const left = 43, top = 38, right = width - 12, bottom = height - 26;
  const svg = svgNode('svg', { viewBox: '0 0 ' + width + ' ' + height, role: 'img',
    'aria-label': '各曲按有效时长连续拼接的 10 秒分段星数' });
  const x = t => left + t / time * (right - left);
  let low = Infinity, high = -Infinity;
  for (const row of rows) for (const p of row.points) {
    if (Number.isFinite(p.star)) { low = Math.min(low, p.star); high = Math.max(high, p.star); }
  }
  if (!Number.isFinite(low)) { svg.append(svgNode('text', { x: left, y: 80 }, '暂无分段读数')); return svg; }
  if (high - low < 0.2) { low -= 0.1; high += 0.1; }
  const y = value => bottom - (value - low) / (high - low) * (bottom - top);
  for (const value of [low, (low + high) / 2, high]) {
    const sy = y(value);
    svg.append(svgNode('line', { class: 'dm-grid', x1: left, x2: right, y1: sy, y2: sy }),
      svgNode('text', { x: left - 6, y: sy + 3, 'text-anchor': 'end' }, value.toFixed(1) + '★'));
  }
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = '11px system-ui, sans-serif';
  for (const [i, row] of rows.entries()) {
    const start = x(row.start);
    const group = svgNode('g', { class: 'dm-song dm-tone-' + (i % 2) });
    group.append(svgNode('title', {}, (i + 1) + '. ' + row.title + ' ' + fmtTime(row.start) + '–' + fmtTime(row.end)));
    group.append(svgNode('line', { class: 'dm-bound', x1: start, x2: start, y1: top - 8, y2: bottom + 4 }));
    const available = x(row.end) - start - 7;
    const number = String(i + 1), label = number + ' ' + row.title;
    let fitted = label;
    if (measure.measureText(label).width > available) {
      fitted = measure.measureText(number).width <= available ? number : '';
      let prefix = number + ' ';
      for (const ch of row.title) {
        if (measure.measureText(prefix + ch + '…').width > available) break;
        prefix += ch;
        fitted = prefix + '…';
      }
    }
    group.append(svgNode('text', { class: 'dm-name', x: start + 3, y: i % 2 ? 25 : 15 }, fitted));
    let path = '', pen = false;
    for (const p of row.points) {
      if (!Number.isFinite(p.star)) { pen = false; continue; }
      const px = x(p.t).toFixed(1), py = y(p.star).toFixed(1);
      if (!p.sparse) path += (pen ? 'L' : 'M') + px + ' ' + py + ' ';
      pen = !p.sparse;
      const marker = svgNode('circle', { class: p.sparse ? 'dm-sparse' : 'dm-point', cx: px, cy: py, r: p.sparse ? 2.6 : 1.8 });
      marker.append(svgNode('title', {}, row.title + ' · 联排 ' + fmtTime(p.t) + ' · ' + starText(p.star)));
      group.append(marker);
    }
    if (path) group.append(svgNode('path', { class: 'dm-path', d: path }));
    svg.append(group);
  }
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    svg.append(svgNode('text', { x: x(time * f), y: height - 6, 'text-anchor': f === 1 ? 'end' : 'middle' },
      fmtTime(time * f)));
  }
  return svg;
}
function metric(label, value) {
  const node = el('div');
  node.append(el('span', label), el('strong', value));
  return node;
}
export function showResults(out, summary, { onInspect, onCopy }) {
  const title = el('div', undefined, 'dm-heading');
  const copy = button('复制联排摘要', 'dan-copy');
  copy.onclick = onCopy;
  title.append(el('h2', '段位联排诊断'), copy);
  const { line, target, rows } = summary;
  const tiles = el('div', undefined, 'dm-metrics');
  tiles.append(metric('目标参考估星', starText(line?.estimate)), metric('按时长加权', starText(line?.average)),
    metric('有效连打时长', fmtTime(summary.time)));
  const refs = el('ul', undefined, 'dm-refs');
  for (const text of referenceLines(summary)) refs.append(el('li', text));
  const curve = el('div', undefined, 'dm-curve');
  curve.id = 'dan-curve';
  curve.append(drawCurve(summary));
  const description = el('p', '虚线标出曲首，曲间休息按 0 秒计算。每个点是 10 秒窗口的中点，空心点表示物件稀少。', 'dm-note');
  const bottlenecks = el('ul');
  bottlenecks.id = 'dan-bottlenecks';
  for (const line of bottleneckLines(summary)) bottlenecks.append(el('li', line));
  const scroll = el('div', undefined, 'dm-table-wrap');
  const table = el('table');
  table.id = 'dan-matrix';
  const heading = el('tr');
  const columns = ['曲序 / 曲目', '总星', ...(target === 'v2' ? ['目标星'] : []), '最难 10 秒', '有效时长', '平均 / 峰值 NPS', '主导键型 / 细类', '读谱'];
  for (const key of columns) { const cell = el('th', key); cell.scope = 'col'; heading.append(cell); }
  const head = el('thead'), body = el('tbody');
  head.append(heading);
  const host = el('div');
  host.id = 'dan-inspector-host';
  for (const [i, r] of rows.entries()) {
    const tr = el('tr'), name = el('th');
    name.scope = 'row';
    name.append(el('strong', (i + 1) + '. ' + r.title), el('small', r.track.header.version || ''));
    const peak = el('td', starText(r.hardest?.star));
    if (r.hardest) peak.append(el('small', fmtTime(r.hardest.startS) + '–' + fmtTime(r.hardest.endS)));
    const patterns = el('td', r.main);
    patterns.append(el('small', r.fine));
    const inspect = button('直视本曲最难 10 秒');
    inspect.dataset.inspect = String(i);
    inspect.disabled = !r.hardest;
    inspect.onclick = async () => {
      const slot = el('div');
      host.replaceChildren(slot);
      try { await onInspect(r, slot); }
      catch (err) { slot.textContent = '无法打开直视器。' + err.message; }
      if (slot.isConnected) slot.scrollIntoView({ block: 'start', behavior: 'instant' });
    };
    const cell = el('td');
    cell.append(inspect);
    const nps = v => Number.isFinite(v) ? v.toFixed(1) : '暂无';
    tr.append(name, el('td', starText(r.base)));
    if (target === 'v2') tr.append(el('td', starText(r.target)));
    tr.append(peak, el('td', fmtTime(r.duration)), el('td', nps(r.averageNps) + ' / ' + nps(r.peakNps)), patterns, cell);
    body.append(tr);
  }
  table.append(head, body);
  scroll.append(table);
  const guidance = el('details');
  guidance.append(el('summary', '估星和键型怎样计算？'), el('p', FORMULA),
    el('p', 'REFORM 两把尺都比较 96% ScoreV1。LN 整段尺比较 97% ScoreV2。最难窗口统一沿用总星的 96% 分段。'),
    el('p', '主导键型取八类动作中权重最多的一类。切换断层取主导键型不同的相邻两曲，比较八类动作占比的变化。细类列出本曲最常见的两种打法。'));
  out.replaceChildren(title, el('p', rows.length + ' 首 · ' + summary.rate.toFixed(2) + '× · ' + TARGETS[target], 'dm-note'),
    tiles, refs, guidance, el('h3', '连打难度曲线'), curve, description, el('h3', '瓶颈与换手'), bottlenecks,
    el('h3', '逐曲读数'), scroll, host);
}
