const axisNames = {
  jack_chord_mid: '常规多押叠', jack_vibro_110: '振指', jack_anchor_long: '长锚',
  stream_total: '乱', chordstream_all: '切', ln_inverse_or_hold: '反面全按',
  ln_release_open: '开放松手', ln_lock_shield: '锁指',
};
const fineNames = {
  density: '密度长条', hybrid: '米面混合', inverse: '反面长条', release: '独立松手',
  speed: '速度长条', tech: '面技', 'jack tech': '叠技', 'mix tech': '混合技巧', 'stream tech': '乱技',
};
const localNames = {
  jack_sparse_chord: '稀疏多押叠', jack_anchor_slow: '慢速轴叠', jack_anchor_long: '长轴叠',
  jack_chord_low: '低密度多押叠', jack_chord_mid: '常规多押叠', jack_chord_high: '高密度多押叠',
  jack_vibro_110: '振指', tech_minijack_flow: '小叠衔接', tech_roll_stair: '楼梯与轮指',
  ln_inverse_or_hold: '反面与全按长条', ln_lock_shield: '锁指与盾', ln_release_open: '开放松手',
  stream_pure: '单押乱', chordstream_all: '切', ln_density_chord: '密集多押长条', timing_irregularity: '不规则节奏',
};
const volatilityNames = { stable: '偏稳', typical: '常见', volatile: '波动较大' };

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function clock(ms) {
  const sec = Math.floor(ms / 1000);
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
}

function axisCard(axis) {
  const item = element('li', 'md-axis');
  item.append(element('span', 'md-axis-name', axisNames[axis.axis]));
  item.append(element('strong', 'md-star', axis.star.toFixed(2) + ' ★'));
  if (Number.isFinite(axis.loss_share)) {
    item.append(element('small', 'md-share', '失分占比 ' + (axis.loss_share * 100).toFixed(1) + '%'));
  }
  return item;
}

function fineRow(title, match) {
  const row = element('div', 'md-fine-row');
  row.append(element('dt', null, title));
  const value = element('dd', null, '最接近');
  value.append(element('strong', null, fineNames[match.label]));
  const scores = Object.entries(match.probabilities)
    .filter(([key, score]) => fineNames[key] && Number.isFinite(score))
    .sort((a, b) => b[1] - a[1]);
  if (scores.length) {
    const detail = element('details', 'md-matches');
    detail.append(element('summary', null, '各细类匹配度'));
    const list = element('dl', 'md-match-list');
    for (const [key, score] of scores) {
      const pair = element('div');
      pair.append(element('dt', null, fineNames[key]), element('dd', null, (100 * score).toFixed(1) + '%'));
      list.append(pair);
    }
    detail.append(list);
    value.append(detail);
  }
  row.append(value);
  return row;
}

function timelineDetails(timeline) {
  const details = element('details', 'md-timeline');
  details.append(element('summary', null, '查看逐秒键型高亮'));
  details.addEventListener('toggle', () => {
    if (!details.open || details.childElementCount > 1) return;
    const content = element('div', 'md-timeline-body');
    const active = timeline.filter(p => Number.isFinite(p.time_ms) && localNames[p.label]);
    if (!active.length) {
      content.append(element('p', null, '这张谱暂无可显示的逐秒高亮。'));
      details.append(content);
      return;
    }
    const peak = active.reduce((a, b) => b.strength > a.strength ? b : a);
    const chunks = new Map();
    for (const p of active) {
      const minute = Math.floor(p.time_ms / 60000);
      if (!chunks.has(minute)) chunks.set(minute, []);
      chunks.get(minute).push(p);
    }
    const intro = element('div', 'md-timeline-nav');
    intro.append(element('p', 'md-peak', '最突出的一秒是 ' + clock(peak.time_ms) + '，键型为' + localNames[peak.label] + '。'));
    const field = element('label', null, '查看时段');
    const select = element('select');
    const last = timeline.at(-1).time_ms;
    for (const minute of chunks.keys()) {
      const opt = element('option', null, clock(minute * 60000) + '–' + clock(Math.min(last, (minute + 1) * 60000 - 1000)));
      opt.value = String(minute);
      select.append(opt);
    }
    field.append(select);
    intro.append(field);
    const list = element('ol', 'md-moments');
    function showMinute() {
      const fragment = document.createDocumentFragment();
      for (const p of chunks.get(Number(select.value))) {
        const li = element('li', p === peak ? 'md-strong-moment' : '');
        li.append(element('span', 'md-time', clock(p.time_ms)), element('span', null, localNames[p.label]));
        fragment.append(li);
      }
      list.replaceChildren(fragment);
    }
    select.value = String(Math.floor(peak.time_ms / 60000));
    select.addEventListener('change', showMinute);
    showMinute();
    content.append(intro, element('p', 'md-help', '时间从第一个物件算起，随当前倍速换算。每秒只列出最突出的键型。'), list);
    details.append(content);
  });
  return details;
}

export function multidimPanel({ axes, profile }) {
  const panel = element('details', 'md-panel');
  const visible = axes.filter(a => axisNames[a.axis] && Number.isFinite(a.star));
  const summary = element('summary');
  summary.append(
    element('span', 'md-heading', '八类键型分项'),
    element('small', 'md-summary-note', profile ? '分项星数、细类与逐秒高亮' : '分项星数与失分占比')
  );
  panel.append(summary);
  panel.addEventListener('toggle', () => {
    if (!panel.open || panel.childElementCount > 1) return;
    const body = element('div', 'md-body');
    if (visible.length) {
      body.append(element('p', 'md-help', '分项星数衡量这类键有多难。失分占比表示整首刚好打到 96% 时，有多少预期失分落在这类键上。同一动作可计入多类，占比相加可能超过 100%。'));
      const grid = element('ul', 'md-axes');
      visible.forEach(axis => grid.append(axisCard(axis)));
      body.append(grid);
    } else {
      body.append(element('p', 'md-help', '这张谱各类动作的样本较少，暂无分项星数。'));
    }
    if (profile) {
      const fine = element('dl', 'md-fine');
      const { ln6, tech3 } = profile.community || {};
      if (ln6 && fineNames[ln6.label] && profile.features?.ln_frac > 0) fine.append(fineRow('长条六细类', ln6));
      if (tech3 && fineNames[tech3.label]) fine.append(fineRow('技巧三细类', tech3));
      const { v_j: value, label } = profile.volatility || {};
      if (Number.isFinite(value)) {
        const row = element('div', 'md-fine-row');
        const estimate = element('dd', null, value.toFixed(2) + (volatilityNames[label] ? ' · ' + volatilityNames[label] : ''));
        estimate.append(element('small', null, '数值越高，预计同一位玩家重打这张谱时，准确率越容易起伏。'));
        row.append(element('dt', null, '谱内波动度'), estimate);
        fine.append(row);
      }
      if (fine.childElementCount) body.append(fine);
      if (Array.isArray(profile.timeline)) body.append(timelineDetails(profile.timeline));
    } else {
      body.append(element('p', 'md-help', '长条 / 技巧细类、谱内波动度与逐秒键型高亮需读取本地 .osu 文件，拖入本地谱面即可查看。'));
    }
    panel.append(body);
  });
  return panel;
}
