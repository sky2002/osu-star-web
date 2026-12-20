import {
  ladder, ladderCurvePoints, ladderWithCurve, parseAcc,
  LADDER_LABEL, LADDER_UNRELIABLE_NOTE, reverseNote, reverseCaption, lnNote,
} from './acc-ladder.js';
import { danPoints, danTiers, singlePoints, locateDan, danText } from './dan-estimate.js';
import { normalizeRate, RATE_ANCHORS, buildRateCurve, missingAnchors } from './rate-curve.js';
import { createPlot, liveRegion } from './chart-plot.js';

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function button(text, role, click) {
  const el = node('button', '', text);
  el.type = 'button';
  el.dataset.role = role;
  el.addEventListener('click', click);
  return el;
}

function input(type, min, max, step, value, name, role) {
  const el = node('input');
  Object.assign(el, { type, min, max, step, value });
  if (type === 'number') el.inputMode = 'decimal';
  el.setAttribute('aria-label', name);
  el.dataset.role = role;
  return el;
}

function referenceScale(data) {
  const whole = danTiers(danPoints(data, 'reform')), singles = danTiers(singlePoints(data));
  return {
    tiers: whole,
    text(star) {
      const single = singles.length > 1 ? locateDan(star, singles) : null;
      return `整段：${danText(locateDan(star, whole))} / 单曲：${danText(single)}`;
    },
  };
}

function accuracyLines(params, star, rate, curveOpts = null) {
  const samples = curveOpts?.useChartCurve && curveOpts?.accCurve
    ? Array.from({ length: 30 }, (_, i) => {
      const acc = 85 + i / 2;
      return { acc, ...ladderWithCurve(params, star, acc, rate, curveOpts) };
    })
    : ladderCurvePoints(params, star, rate);
  let current = { kind: samples[0].label, points: [] };
  const lines = [current];
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    if (current.kind !== sample.label) {
      const x = (samples[i - 1].acc + sample.acc) / 2;
      const join = { x, star: ladderWithCurve(params, star, x, rate, curveOpts || undefined).star };
      current.points.push(join);
      current = { kind: sample.label, points: [join] };
      lines.push(current);
    }
    current.points.push({ x: sample.acc, star: sample.star });
  }
  return lines;
}

function chartOverlayLine(params, star, rate, accCurve) {
  if (!accCurve) return null;
  const points = [];
  for (let i = 0; i < 30; i++) {
    const acc = 85 + i / 2;
    const reading = ladderWithCurve(params, star, acc, rate, { accCurve, useChartCurve: true });
    if (Number.isFinite(reading?.star)) points.push({ x: acc, star: reading.star });
  }
  return points.length >= 2 ? { kind: 'model-ref', points } : null;
}

export function createAccChart({
  params, P = params, result, references, acc = 96, onAcc,
  useChartCurve = false, showModelCurve = false, onToggleModelCurve = null,
}) {
  const section = node('section', 'acc-panel');
  section.setAttribute('aria-label', '准确率与达成水平');
  section.append(node('h3', 'chart-heading', '准确率与达成水平'));
  if (!P || !Number.isFinite(result?.star)) {
    section.append(node('p', 'chart-note', '暂时没有可用的准确率曲线。'));
    return section;
  }
  const { star, rate = 1 } = result;
  const curveOpts = { accCurve: result.accCurve || null, useChartCurve: Boolean(useChartCurve && result.accCurve) };
  const overlayLine = !curveOpts.useChartCurve && result.accCurve
    ? chartOverlayLine(P, star, rate, result.accCurve)
    : null;
  let overlayOn = Boolean(showModelCurve && overlayLine);
  const scale = referenceScale(references);
  const legend = node('div', 'chart-legend');
  const legendModel = overlayLine ? node('span', 'legend-model-ref', '点划线 · v4 逐谱参考') : null;
  if (legendModel) legendModel.hidden = !overlayOn;
  legend.append(node('span', 'legend-observed', '实线 · 观测'), node('span', 'legend-extrap', '虚线 · 外推'),
    node('span', 'legend-dan', '水平线 · REFORM 整段'));
  if (legendModel) legend.append(legendModel);
  const plotWrap = node('div', 'acc-plot-wrap');
  const readout = node('output', 'chart-readout');
  readout.setAttribute('aria-live', 'off');
  const caution = node('p', 'chart-note');
  const controls = node('div', 'chart-controls'), chips = node('div', 'chart-chips');
  const slider = input('range', 85, 99.5, 0.1, acc, '目标准确率滑条（%）', 'acc-range');
  const number = input('number', 85, 99.5, 0.1, acc, '目标准确率（%）', 'acc-number');
  let editing = false;
  let currentAcc = parseAcc(P, acc) ?? 96;
  const describe = (value, score) => `${value.toFixed(1)}%，${score.toFixed(2)} 星`;
  function show(value) {
    currentAcc = value;
    const reading = curveOpts.useChartCurve
      ? ladderWithCurve(P, star, value, rate, curveOpts)
      : ladder(P, star, value, rate);
    const category = LADDER_LABEL[reading.label];
    const needed = reading.below ? '低于刻度' : `★ ${reading.star.toFixed(2)}`;
    const label = node('span', 'ladder-tag ' + reading.label, category.text);
    label.title = category.title;
    const nodes = [document.createTextNode(`打出 ${value.toFixed(1)}% ≈ ${needed}（${scale.text(reading.star)}） `), label];
    if (overlayOn && result.accCurve) {
      const refReading = ladderWithCurve(P, star, value, rate, { accCurve: result.accCurve, useChartCurve: true });
      if (Number.isFinite(refReading?.star)) {
        const refStarText = refReading.below ? '低于刻度' : `★ ${refReading.star.toFixed(2)}`;
        const refSuffix = refReading.label === 'extrap' ? '（外推）' : '';
        nodes.push(node('span', 'acc-model-ref-val', ` · 逐谱参考 ${refStarText}${refSuffix}`));
      }
    }
    readout.replaceChildren(...nodes);
    slider.value = value;
    if (!editing) number.value = value.toFixed(1);
    for (const chip of chips.children) chip.setAttribute('aria-pressed', Number(chip.value) === value);
    const note = reverseNote(P, value);
    caution.hidden = !note;
    caution.textContent = note?.text || '';
    onAcc?.(value);
  }
  const baseLines = accuracyLines(P, star, rate, curveOpts);
  let plot = null;
  function mountPlot(targetAcc) {
    const lines = overlayOn && overlayLine ? [...baseLines, overlayLine] : baseLines;
    plot = createPlot({
      title: 'ScoreV1 准确率与所需水平。方向键每次调整 0.1%。', yTitle: '所需水平 ★', min: 85, max: 99.5, step: 0.1,
      ticks: [85, 90, 93, 96, 98, 99], tickLabel: t => t + '%', describe, lines,
      tiers: scale.tiers, anchor: { x: 96, star, label: `96% · ★ ${star.toFixed(2)}` },
      initial: targetAcc, valueAt: value => (curveOpts.useChartCurve ? ladderWithCurve(P, star, value, rate, curveOpts) : ladder(P, star, value, rate)).star,
      onMove: show,
    });
    plotWrap.replaceChildren(plot.host);
    if (legendModel) legendModel.hidden = !overlayOn;
    plot.move(targetAcc);
  }
  for (const value of [90, 93, 96, 98, 99]) {
    const chip = button(value + '%', 'acc-preset', () => plot.move(value));
    chip.value = value;
    chips.append(chip);
  }
  slider.addEventListener('input', () => plot.move(Number(slider.value)));
  number.addEventListener('input', () => {
    const value = parseAcc(P, number.value);
    if (value == null) return;
    editing = true;
    plot.move(value);
    editing = false;
  });
  number.addEventListener('change', () => plot.move(parseAcc(P, number.value) ?? Number(slider.value)));
  const field = node('label', 'chart-field', '目标准确率（%）');
  field.append(number);
  controls.append(chips, slider, field);
  section.append(node('p', 'chart-note', '按 stable ScoreV1 和当前 OD 换算。96% 对应这张谱的总星数。'),
    legend, plotWrap, controls, readout, caution);
  if (overlayLine) {
    const chk = node('input');
    chk.type = 'checkbox';
    chk.checked = overlayOn;
    chk.dataset.role = 'acc-curve-overlay';
    chk.addEventListener('change', () => {
      overlayOn = chk.checked;
      onToggleModelCurve?.(overlayOn);
      mountPlot(currentAcc);
    });
    const toggleRow = node('label', 'acc-curve-toggle');
    toggleRow.append(chk, node('span', '', '显示 v4 逐谱模型曲线（参考）'));
    section.append(toggleRow, node('p', 'chart-note acc-curve-ref-note', '群体阶梯用于 PP 推荐与水平估计，逐谱曲线为模型参考。'));
  }
  section.append(node('p', 'chart-note', reverseCaption(P)));
  const holdNote = lnNote(result);
  if (holdNote) section.append(node('p', 'chart-note dan-caution', holdNote));
  if (result.reliable === false) section.append(node('p', 'chart-note dan-caution', LADDER_UNRELIABLE_NOTE));
  mountPlot(currentAcc);
  return section;
}

export function createRateChart({ points, rate, references, onRate, catalogOnly = false, catalogRates = null, onPreviewRate = null }) {
  const chart = node('div', 'rate-chart');
  const curve = buildRateCurve(points), scale = referenceScale(references);
  if (curve.length !== 151) return chart;
  const byRate = new Map(curve.map(p => [p.rate, p]));
  const readout = node('output', 'chart-readout');
  readout.setAttribute('aria-live', 'off');
  const current = normalizeRate(rate);
  const describe = (value, star) => `${value.toFixed(2)}× · ★ ${star.toFixed(2)}`;
  const catalogSet = Array.isArray(catalogRates) ? new Set(catalogRates.map(normalizeRate)) : null;
  const plot = createPlot({
    title: catalogOnly
      ? '倍速与总星数，方向键预览插值星数，点击已收录倍速切换完整读数。'
      : '倍速与总星数，方向键预览，回车计算。',
    yTitle: '总星数 ★', min: 0.5, max: 2, step: 0.01,
    ticks: RATE_ANCHORS, tickLabel: value => value.toFixed(2) + '×', describe,
    lines: [{ points: curve.map(p => ({ x: p.rate, star: p.star })) }],
    marks: curve.filter(p => p.measured).map(p => ({ x: p.rate, star: p.star })),
    tiers: scale.tiers, selected: current, initial: current, resetOnLeave: true, valueAt: value => byRate.get(value).star,
    onMove(value) {
      const p = byRate.get(value);
      const tag = p.measured ? (catalogOnly ? '静态实算锚点' : '实算') : '插值预览';
      readout.textContent = `${describe(value, p.star)}（${scale.text(p.star)}） · ${tag}`;
      onPreviewRate?.(value, p);
    },
    onPick(value) {
      if (catalogOnly && catalogSet && !catalogSet.has(normalizeRate(value))) {
        const p = byRate.get(normalizeRate(value));
        if (p) {
          readout.textContent = `${describe(p.rate, p.star)}（${scale.text(p.star)}） · 插值预览（拖入 .osu 可看该倍速完整读数）`;
          onPreviewRate?.(p.rate, p);
        }
        return;
      }
      onRate?.(value);
    },
  });
  const caption = catalogOnly
    ? '实心点为静态目录实算锚点，连线为平滑插值预览。点击 0.75× / 1.00× / 1.50× 切换完整读数，悬停或拖动可预览其他倍速星数。'
    : '实心点为模型实算值，连线为平滑插值预览。点击曲线可按 0.01× 精算，并更新下方准确率曲线。';
  chart.append(node('p', 'chart-note', caption), plot.host, readout);
  plot.move(current);
  return chart;
}

export function createRatePanel({ state, rate = 1, references, nActions = 0, nLongNotes = 0, seconds,
  catalogOnly = false, catalogRates = null, hasPrecomputedCurve = false, onUnsupported = null,
  getPoints, onPreview, onSelect, computeAnchor, cancelAnchor }) {
  const section = node('section', 'rate-panel');
  section.setAttribute('aria-label', '倍速调节');
  const current = normalizeRate(rate);
  const controls = node('div', 'chart-controls'), chips = node('div', 'chart-chips');
  const slider = input('range', 0.5, 2, 0.01, current, '播放倍速滑条', 'rate-range');
  const number = input('number', 0.5, 2, 0.01, current.toFixed(2), '播放倍速（×）', 'rate-number');
  const longNote = node('p', 'chart-note'), longChart = nActions >= 10000 || nLongNotes >= 4000;
  const previewStar = node('p', 'chart-note');
  previewStar.hidden = true;
  const cached = value => getPoints().some(p => normalizeRate(p.rate) === value && Number.isFinite(p.star));
  let cachedCurveMap = null;
  function interpolatedPoint(value) {
    const pts = getPoints();
    if (missingAnchors(pts).length) return null;
    if (!cachedCurveMap) {
      cachedCurveMap = new Map(buildRateCurve(pts).map(p => [p.rate, p]));
    }
    return cachedCurveMap.get(normalizeRate(value)) || null;
  }
  function preview(value, format = true) {
    slider.value = value;
    if (format) number.value = value.toFixed(2);
    for (const chip of chips.children) chip.setAttribute('aria-pressed', Number(chip.value) === value);
    longNote.hidden = catalogOnly || !longChart || cached(value);
    if (catalogOnly && hasPrecomputedCurve) {
      const pt = interpolatedPoint(value);
      if (pt) {
        previewStar.hidden = false;
        previewStar.textContent = `预览 ${pt.rate.toFixed(2)}×：★ ${pt.star.toFixed(2)}（${pt.measured ? '静态实算锚点' : '样条插值'}）`;
      }
    }
    onPreview?.(value);
  }
  const catalogSet = Array.isArray(catalogRates) ? new Set(catalogRates.map(normalizeRate)) : null;
  function select(value) {
    const norm = normalizeRate(value);
    if (catalogOnly && catalogSet && !catalogSet.has(norm)) {
      state.dismiss();
      preview(norm);
      const pt = hasPrecomputedCurve ? interpolatedPoint(norm) : null;
      previewStar.hidden = false;
      previewStar.textContent = pt
        ? `预览 ${pt.rate.toFixed(2)}×：★ ${pt.star.toFixed(2)}（样条插值预览，静态目录仅含 HT / NoMod / DT 完整读数；拖入 .osu 可算该倍速完整读数）`
        : `${norm.toFixed(2)}× 暂无静态目录读数，拖入本地 .osu 可计算完整读数（已保留当前 ${current.toFixed(2)}× 读数）。`;
      return;
    }
    state.dismiss();
    preview(norm);
    onSelect(norm);
  }
  for (const [value, name] of [[0.75, 'HT'], [1, 'NoMod'], [1.5, 'DT']]) {
    const chip = button(`${name} ${value.toFixed(2)}×`, 'rate-preset', () => select(value));
    chip.value = value;
    chips.append(chip);
  }
  function commitNumber() {
    if (Number.isFinite(number.valueAsNumber)) select(normalizeRate(number.valueAsNumber));
    else preview(current);
  }
  slider.addEventListener('input', () => preview(normalizeRate(slider.value)));
  slider.addEventListener('change', () => select(normalizeRate(slider.value)));
  number.addEventListener('input', () => {
    if (Number.isFinite(number.valueAsNumber)) preview(normalizeRate(number.valueAsNumber), false);
  });
  number.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    commitNumber();
  });
  const field = node('label', 'chart-field', '倍速（×）');
  field.append(number);
  longNote.textContent = '这张谱的物件或长条较多，单次计算预计约 10–30 秒，可随时点击取消。';
  controls.append(chips, slider, field, button('计算', 'rate-calculate', commitNumber));
  section.append(node('h3', 'chart-heading', '倍速与星数'), controls, previewStar, longNote);
  const curveArea = node('div', 'curve-area');
  function renderCurve(focusRole = '') {
    cachedCurveMap = null;
    const phase = state.phase;
    const points = getPoints(), missing = missingAnchors(points);
    if (!missing.length && (phase === 'complete' || hasPrecomputedCurve)) {
      curveArea.replaceChildren(createRateChart({
        points, rate: current, references, onRate: select, catalogOnly, catalogRates,
        onPreviewRate(val) { onPreview?.(val); },
      }));
    } else if (phase === 'warning' || phase === 'confirm') {
      const second = phase === 'confirm', box = node('div', 'curve-warning');
      box.dataset.step = second ? '2' : '1';
      const perPoint = seconds > 0 && Number.isFinite(seconds) ? seconds : (longChart ? 30 : Math.max(3, Math.ceil(nActions / 750)));
      const duration = Math.ceil(perPoint * missing.length), count = missing.length;
      const firstHint = `还需计算 ${count} 个锚点，预计约 ${duration} 秒。全倍速曲线需要在你的浏览器本地连续运行多次神经网络计算，期间可能较耗时且占用较高 CPU，是否继续？`;
      const secondHint = `再次确认：即将开始后台逐点计算 ${count} 个倍速锚点（预计约 ${duration} 秒），过程中可随时点击取消，确定现在开始吗？`;
      const actions = node('div', 'curve-actions');
      actions.append(second ? button('确认开始计算', 'curve-confirm', () => state.start({ getPoints, computeAnchor, cancelAnchor }))
        : button('继续', 'curve-continue', state.proceed), button(second ? '放弃' : '取消', 'curve-dismiss', state.dismiss));
      box.append(node('p', '', second ? secondHint : firstHint), actions);
      curveArea.replaceChildren(box);
    } else if (phase === 'running') {
      const status = node('div', 'curve-progress');
      status.setAttribute('role', 'status');
      status.textContent = `全倍速曲线计算中 ${7 - missing.length} / 7（${state.current.toFixed(2)}×）…`;
      curveArea.replaceChildren(status, button('停止计算', 'curve-stop', state.dismiss));
    } else {
      const children = [];
      if (phase === 'failed') children.push(node('p', 'chart-note dan-caution', `计算中断：${state.error}。已完成的倍速已保留。`));
      if (phase === 'stopped') children.push(node('p', 'chart-note', `已停止全倍速计算，已保留 ${7 - missing.length} 个锚点。`));
      children.push(button('生成全倍速曲线（0.50×–2.00×）', 'curve-generate', catalogOnly ? () => onUnsupported?.('curve') : state.request));
      curveArea.replaceChildren(...children);
    }
    if (focusRole) {
      const target = { warning: 'curve-continue', confirm: 'curve-confirm', running: 'curve-stop',
        idle: 'curve-generate', stopped: 'curve-generate', failed: 'curve-generate' }[phase];
      const next = target ? curveArea.querySelector(`[data-role="${target}"]`) : curveArea.querySelector('svg');
      next?.focus({ preventScroll: true });
    }
  }
  const lifecycle = liveRegion(() => {
    renderCurve();
    return state.subscribe(() => renderCurve(curveArea.contains(document.activeElement)));
  });
  lifecycle.append(curveArea);
  section.append(lifecycle);
  for (const chip of chips.children) chip.setAttribute('aria-pressed', Number(chip.value) === current);
  longNote.hidden = catalogOnly || !longChart || cached(current);
  return section;
}
