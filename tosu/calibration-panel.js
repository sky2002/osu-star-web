import { publicLevel } from './predictor.js';
import { setCalibration, finishCalibration, resetCalibration, recordResult } from './profiles.js';
import { createReader, selection } from './reader.js';
import { createRecorder } from './recorder.js';

const signed = x => (x > 0 ? '+' : '') + x.toFixed(2) + '★';
const $ = id => document.getElementById(id);

// Reuse the settings socket. When no counter is open, read a missing chart
// only on the result screen, and only for an explicitly armed calibration.
function liveCapture(store, preview, refresh) {
  let reader;
  const recorder = createRecorder({
    lookup: key => reader?.lookup(key) ?? preview.selected(key),
    save(row, chart) {
      const undo = recordResult(store, row, chart, { calibrationOnly: true });
      if (!undo) return false;
      queueMicrotask(refresh);
      return () => { undo(); queueMicrotask(refresh); };
    },
  });
  return {
    frame(data, next) {
      if (next.state === 2) reader?.select(next);
      if (next.state === 7 && next.key && !preview.selected(next.key)?.objectCount) {
        reader ??= createReader({ store, changed: recorder.flush });
        reader.select(next);
      }
      recorder.track(data, next, true, true);
    },
    close() { reader?.close(); recorder.reset(); },
  };
}

function manualRow(index, preview) {
  const row = document.createElement('div');
  row.className = 'cal-row';
  let chart;
  function field(id, label) {
    const input = document.createElement('input');
    input.type = 'number';
    input.id = id + index;
    input.min = '0';
    input.step = 'any';
    input.placeholder = label;
    input.setAttribute('aria-label', '第 ' + index + ' 局' + label);
    row.append(input);
    return input;
  }
  const star = field('calStar', '星数 ★'), acc = field('calAcc', '准度 %');
  acc.max = '100';
  const pick = document.createElement('button');
  pick.textContent = '用选歌';
  pick.setAttribute('aria-label', '第 ' + index + ' 局使用当前选歌');
  star.oninput = () => {
    chart = null;
    star.classList.remove('linked');
    pick.textContent = '用选歌';
  };
  pick.onclick = () => {
    chart = preview.selected()?.result;
    if (!chart) {
      $('calError').textContent = '当前没有已计算的选歌，请先打开卡片并选歌，或直接填写星数。';
      return;
    }
    star.value = chart.star_pub.toFixed(2);
    star.classList.add('linked');
    pick.textContent = '已带入';
    $('calError').textContent = '';
    acc.focus();
  };
  row.append(pick);
  $('calRows').append(row);
  return {
    enable(on) { star.disabled = acc.disabled = pick.disabled = !on; },
    clear() { star.value = acc.value = ''; star.oninput(); },
    read() {
      if (!star.value && !acc.value && !star.validity.badInput && !acc.validity.badInput) return [];
      if (!star.value || !acc.value || !star.validity.valid || !acc.validity.valid) {
        throw Error('请补全第 ' + index + ' 局的星数和 0–100% 的准度。');
      }
      return [{ ...(chart ?? { star_pub: star.valueAsNumber }), acc: acc.valueAsNumber }];
    },
  };
}

export function createCalibrationPanel({ store, preview, refresh }) {
  const rows = [1, 2, 3].map(i => manualRow(i, preview));
  const start = $('calStart'), reset = $('calReset'), offset = $('calOffset');
  let owner = '', capture, active = false, state;

  function close() {
    capture?.close();
    capture = null;
    active = false;
  }
  function act(fn) {
    $('calError').textContent = '';
    try { fn(); refresh(); }
    catch (error) { $('calError').textContent = error.message; }
  }
  start.onclick = () => act(() => active ? finishCalibration(store, owner)
    : setCalibration(store, owner, { mode: 'auto' }));
  reset.onclick = () => act(() => {
    resetCalibration(store, owner);
    rows.forEach(row => row.clear());
  });
  offset.oninput = () => act(() => setCalibration(store, owner, { mode: 'offset', offset: offset.valueAsNumber }));
  $('calApply').onclick = () => act(() => {
    setCalibration(store, owner, { mode: 'manual', samples: rows.flatMap(row => row.read()) });
    $('calManual').open = false;
  });

  function update(name, profile, playing) {
    if (owner !== name) {
      close();
      rows.forEach(row => row.clear());
      $('calError').textContent = '';
      owner = name;
    }
    const cal = profile?.calibration, player = profile?.player;
    const enabled = !playing && !!player;
    if (!playing) {
      active = !!cal?.active;
      if (active) capture ??= liveCapture(store, preview, refresh);
      else if (state !== 7) close();
    }
    start.disabled = !enabled;
    reset.disabled = !enabled || !cal;
    offset.disabled = $('calApply').disabled = !enabled || active;
    rows.forEach(row => row.enable(enabled && !active));
    if (playing) {
      $('calPeak').hidden = $('awayHint').hidden = true;
      $('calLevel').textContent = '—';
      $('calStatus').textContent = '返回选歌后更新水平。';
      return;
    }
    const count = cal?.samples.length ?? 0;
    start.textContent = !active ? '开启水平校准（1–3 局）' : count ? '以这 ' + count + ' 局完成校准' : '取消实战校准';
    start.setAttribute('aria-pressed', String(active));
    const hint = $('awayHint');
    hint.hidden = !profile?.away || active;
    hint.textContent = hint.hidden ? '' : '距上次有效记录已过 ' + profile.away + ' 天，若手感生疏，试试 1–3 局快速校准。';
    const level = player && publicLevel(player.theta);
    $('calLevel').textContent = player ? level.toFixed(2) + '★' : '—';
    const hasPeak = !!player && Number.isFinite(profile.peakLevelPub);
    $('calPeak').hidden = !hasPeak;
    $('peakLevel').textContent = hasPeak ? profile.peakLevelPub.toFixed(2) + '★' : '';
    $('peakMonth').textContent = hasPeak && profile.peakMonth ? '（' + profile.peakMonth + '）' : '';
    $('peakNow').hidden = !hasPeak || Math.abs(level - profile.peakLevelPub) > 1e-10;
    const delta = cal && (hasPeak ? '较历史巅峰 ' : '较导入水平 ') + signed(cal.deltaLevel) + '，保留四轴偏科。';
    $('calStatus').textContent = !player ? '完成一局或导入档案后即可校准。'
      : !cal ? hasPeak ? '校准后可随时重置。' : '这份档案未记录历史巅峰。校准后可随时重置。'
      : cal.mode === 'offset' ? '已微调手感，' + delta
      : active && !count ? '等待第 1 局。请保持本页或卡片打开。'
      : '已按近 ' + count + ' 局校准，' + delta + (active ? '可再打 ' + (3 - count) + ' 局。' : '');
    offset.value = cal?.mode === 'offset' ? cal.offset : 0;
    $('offsetValue').value = signed(offset.valueAsNumber);
  }
  function frame(data) {
    const next = selection(data);
    state = next.state;
    if (capture && (active || state === 7)) capture.frame(data, next);
    else if (!active && capture) close();
  }
  return { update, frame, close };
}
