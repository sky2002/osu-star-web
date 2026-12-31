import { DEFAULT_PARAMS, explain, impactLabel, impactReason } from './predictor.js';

// W2 stores the audited, equal-rank PAVA fit after merging gaps below 0.05.
// Keep the full-precision s17 experimental scale separate from public stars.
export function buildDanScale(refs, group = 'reform') {
  const audit = refs?.audit;
  const scale = audit?.scales?.[group]?.s17?.z_dan_pub;
  const { tiers } = scale ?? {};
  if (refs?.version !== 'v5-catalog-r1' || refs.rate !== 1 || refs.odSource !== 'file' ||
      audit?.scored !== 97 || audit.expected !== 97 || audit.gap !== .05 || !scale?.verified ||
      !Array.isArray(tiers) || tiers.length < 2 || tiers.some(({ value, pos, label }, i) =>
        !Number.isFinite(value) || !Number.isFinite(pos) || typeof label !== 'string' || !label ||
        (i > 0 && (value - tiers[i - 1].value < audit.gap || pos <= tiers[i - 1].pos)))) {
    throw new Error('V5 实验段位参照无效');
  }
  return tiers.map(({ value, pos, label }) => ({ z_dan_pub: value, position: pos, label }));
}

export function estimateDan(z, tiers, format = label => label) {
  if (!Number.isFinite(z) || !tiers || tiers.length < 2) return null;
  const i = tiers.findIndex(t => z <= t.z_dan_pub);
  if (tiers[i]?.z_dan_pub === z) {
    const { position, label } = tiers[i];
    return { position, label: format(label), extrapolated: false };
  }
  const right = i < 0 ? tiers.length - 1 : Math.max(1, i);
  const lo = tiers[right - 1], hi = tiers[right];
  const span = hi.z_dan_pub - lo.z_dan_pub;
  const f = (z - lo.z_dan_pub) / span;
  const position = lo.position + f * (hi.position - lo.position);
  if (!Number.isFinite(position)) return null;
  // Use the same unrounded fractions as the web scale, including at the ends.
  const nearest = format(f < .5 ? lo.label : hi.label);
  let label;
  if (i === 0) {
    const dist = (lo.z_dan_pub - z) / span;
    label = dist <= .5 ? `${nearest} 偏下（超范围）` : `低于 ${nearest}（超范围）`;
  } else if (i < 0) {
    const dist = (z - hi.z_dan_pub) / span;
    label = dist <= .5 ? `${nearest} 偏上（超范围）` : `高于 ${nearest}（超范围）`;
  } else if (f <= .15 || f >= .85) label = `≈ ${nearest}`;
  else label = f < .5 ? `${nearest} 高` : `${nearest} 低`;
  return { position, label, extrapolated: i <= 0 };
}

export function danLabel(z, tiers) {
  return estimateDan(z, tiers)?.label ?? '';
}

const axes = ['长条', '多押叠', '振指', '技巧'];
// The audited scale abbreviates merged names (2nd–3rd). Restore the full
// names before adding qualifiers such as ≈ or 低于, as on the web card.
const reformName = label => 'REFORM ' + label.replace('–', '–REFORM ');
const signed = v => (v < 0 && Math.abs(v).toFixed(2) !== '0.00' ? '-' : '+') + Math.abs(v).toFixed(2);

// Only the unrounded public value drives the edge and star colour.
export function starTheme(star) {
  return star < 4 ? 'jade' : star < 7 ? 'amber' : star < 9 ? 'coral' : 'iris';
}

export function predictionLine({ acc, gap, axis, delta, kind, confidence, selectionBias = acc < 88, warnings = [] }, n) {
  const neutral = Math.abs(delta) < .005;
  const absent = !neutral && (kind === 'weakness_avoid' || kind === 'strength_absent');
  const cause = neutral ? '偏科影响小'
    : kind ? impactLabel({ label: axes[axis], kind }) + ' ' + signed(delta) + '%'
    : axes[axis] + (delta > 0 ? '优势 ' : '偏弱 ') + signed(delta) + '%';
  const initial = confidence == null ? n > 0 && n < 3 : confidence === 'low';
  const caution = [initial && '初估', selectionBias && '低准度仅供参考'].filter(Boolean).join('·');
  const impact = neutral ? cause
    : absent ? '少' + axes[axis] + '·' + impactReason(kind) + ' ' + signed(delta) + '点'
    : axes[axis] + (delta > 0 ? '拉高 ' : '拉低 ') + Math.abs(delta).toFixed(2) + (selectionBias ? ' 点' : ' 个百分点');
  // Keep the reason and both warnings inside the 460×124 OBS card.
  const compactImpact = selectionBias && !neutral && (initial || absent)
    ? axes[axis] + signed(delta) + '点' + (absent ? '\n' + impactReason(kind) : '') : null;
  return { acc: acc.toFixed(2) + '%', gap: '距 96% ' + signed(gap) + '%',
    cause, impact, absent, compactImpact, caution, cautionTitle: warnings.join('\n') };
}

export function cardView({ current, phase, entry, error }, {
  connected = true, showPrediction = true, autoRecord = true, player, params = DEFAULT_PARAMS, paused = false, danScale, reminder,
} = {}) {
  const mods = current?.mods, chart = entry?.result;
  const tier = estimateDan(chart?.z_dan_pub, danScale, reformName);
  const status = !connected ? '正在连接 tosu…' : !current ? '等待选歌'
    : current.error || error || (chart ? '' : phase === 'playing' ? '打歌中，已暂停计算'
      : phase === 'retry' ? '正在同步谱面…' : '正在读谱…');
  const view = {
    status, reminder: status ? '' : reminder, star: chart ? chart.star_pub.toFixed(2) : '—',
    theme: chart ? starTheme(chart.star_pub) : null,
    pending: !connected || (!!status && !current?.error && !error && phase !== 'playing'),
    rate: mods?.ok ? (Number(mods.rate.toFixed(2)) === mods.rate ? mods.rate.toFixed(2) : String(mods.rate)) + '×' : '',
    mods: mods?.ok ? mods.speedMod : '',
    odAdjusted: !!mods?.odAdjusted,
    ignored: mods?.ignored ?? [],
    notes: mods?.ok ? mods.notes[0] ?? '' : '',
    extra: mods?.ok ? mods.notes.slice(1).join(' · ') : '',
    dan: chart ? chart.z_dan_pub.toFixed(2) : '—',
    tier: tier?.label ?? '',
    tierTitle: tier && !tier.extrapolated ? 'REFORM 整段估算位置 ' + tier.position.toFixed(2) : '',
    prediction: null,
  };
  if (!showPrediction) return view;
  if (!params) view.prediction = { hint: '预测参数不可用，请检查插件文件' };
  else if (paused) view.prediction = { hint: '回到选歌后更新预计 ACC' };
  else if (!player?.n) view.prediction = { hint: autoRecord ? '再打 1–2 局开启预计 ACC' : '导入档案或开启自动记局后查看预计 ACC' };
  else if (!chart) view.prediction = { hint: '预计 ACC  —' };
  else {
    try {
      const estimate = explain(params, player, chart);
      if (!Number.isFinite(estimate.acc)) throw new Error();
      view.prediction = predictionLine(estimate, player.n);
    } catch { view.prediction = { hint: '预计 ACC 暂不可用' }; }
  }
  return view;
}

export function renderCard(view, doc = document) {
  const el = id => doc.getElementById(id);
  const card = el('card');
  if (view.theme) card.dataset.theme = view.theme;
  card.ariaBusy = String(view.pending);
  for (const id of ['star', 'mods', 'dan', 'tier', 'status', 'reminder']) el(id).textContent = view[id] ?? '';
  // Keep exact rates in the model and accessible in the title, including
  // high-precision custom clocks that would crowd out the public star.
  el('rate').textContent = view.rate.length > 8 ? '≈' + Number(view.rate.slice(0, -1)).toFixed(4) + '×' : view.rate;
  el('rate').title = view.rate;
  const ignored = view.ignored.length > 2 ? '忽略 ' + view.ignored[0] + ' 等'
    : view.ignored.length ? '忽略 ' + view.ignored.join(' ') : '';
  el('notes').textContent = view.odAdjusted ? '按文件 OD' : ignored;
  el('extra').textContent = view.odAdjusted ? ignored : '';
  el('status').hidden = !view.status;
  el('rank').hidden = !!view.status;
  el('tier').title = view.tierTitle;
  el('notes').title = view.notes;
  el('extra').title = view.extra;
  el('status').title = view.status;
  el('prediction').hidden = !view.prediction;
  el('acc-label').hidden = !view.prediction?.acc;
  for (const id of ['acc', 'gap', 'caution', 'hint']) el(id).textContent = view.prediction?.[id] ?? '';
  const { cause = '', gap = '' } = view.prediction ?? {};
  el('caution').title = view.prediction?.cautionTitle ?? '';
  el('cause').textContent = view.prediction?.compactImpact ?? view.prediction?.impact ?? cause;
  el('cause').title = cause ? cause + '，表示该轴对本谱预计 ACC 的影响（百分点）' : '';
  el('gap').title = gap ? gap + '，表示预计 ACC 与 96% 的差距（百分点）' : '';
  el('gap').className = gap.includes('-') ? 'below' : '';
  el('cause').className = view.prediction?.absent ? 'absent'
    : cause.includes('-') ? 'weak' : cause.includes('+') ? '' : 'neutral';
}
