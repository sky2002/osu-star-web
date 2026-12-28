import { $, icon, signed } from '../../js/v5/ui.js';
import { publicLevel } from '../../js/v5/personal-predictor.js';
import { daysAway, offsetProfile, recalibrate, saveCalibration } from './v5-calibration.js';

const rows = [1, 2, 3];
const stars = level => level.toFixed(2) + '★';
const delta = level => signed(level) + '★';

function sampleFields(i) {
  return `<div class="cal-pair">
    <span>第 ${i} 局</span>
    <label><span class="sr">第 ${i} 局 V5 公共星</span>
      <input id="cal-star-${i}" type="number" inputmode="decimal" min="0" step="any" placeholder="公共星"><span>★</span></label>
    <label><span class="sr">第 ${i} 局 ScoreV1 准度</span>
      <input id="cal-acc-${i}" type="number" inputmode="decimal" min="0" max="100" step="any" placeholder="准度"><span>%</span></label>
  </div>`;
}

function readSamples() {
  const samples = [];
  for (const i of rows) {
    const star = $('cal-star-' + i), acc = $('cal-acc-' + i);
    if (!star.validity.valid || !acc.validity.valid) throw Error(`请检查第 ${i} 局的公共星和准度（0–100%）。`);
    if (!star.value && !acc.value) continue;
    if (!star.value || !acc.value) throw Error(`请补全第 ${i} 局的公共星和准度。`);
    samples.push({star_pub:star.valueAsNumber, acc:acc.valueAsNumber});
  }
  return samples;
}

export function createCalibrationPanel({store, params}) {
  const box = $('calibration');
  box.innerHTML = `
    <div class="row heading">
      <div>
        <h2>${icon('tune')}<span id="cal-title"></span></h2>
        <p class="muted small" id="cal-hint" role="status"></p>
      </div>
      <div class="row">
        <button class="text" id="cal-reset" hidden>一键还原</button>
        <button class="soft" id="cal-toggle" aria-expanded="false" aria-controls="cal-form">开始校准</button>
      </div>
    </div>
    <form id="cal-form" hidden novalidate autocomplete="off">
      <div>
        <div class="row pills" role="group" aria-label="校准方式">
          <button type="button" id="cal-manual" aria-controls="cal-samples">手填成绩 · 1–3 局</button>
          <button type="button" id="cal-slider" aria-controls="cal-offset-box">手感偏移</button>
        </div>
        <div id="cal-samples">
          <p class="muted small">填写新成绩的 V5 公共星和 ScoreV1 准度，空行可跳过。这些成绩只用于本次校准。</p>
          <div class="cal-fields">${rows.map(sampleFields).join('')}</div>
        </div>
        <div id="cal-offset-box" hidden>
          <label for="cal-offset" class="row heading small">相对校准前的水平微调 <b id="cal-shift"></b></label>
          <input type="range" id="cal-offset" min="-1.50" max="1.50" step="0.01" value="0">
          <div class="row heading muted small"><span>−1.50★</span><span>0</span><span>+1.50★</span></div>
        </div>
      </div>
      <div class="cal-preview">
        <div>
          <span class="small muted" id="cal-base"></span>
          <div class="row" aria-live="polite"><strong id="cal-level"></strong><span class="badge" id="cal-delta"></span></div>
        </div>
        <button type="submit" class="primary" id="cal-apply">应用校准</button>
        <p class="muted small">保留四轴偏科、个人斜率和历史成绩。参与拟合的成绩变化后将自动结束校准，重新估算水平。</p>
      </div>
    </form>
    <p class="warn small" role="alert" id="cal-error" hidden></p>`;

  const form = $('cal-form'), slider = $('cal-offset'), apply = $('cal-apply');
  const toggle = $('cal-toggle'), reset = $('cal-reset');
  const level = theta => publicLevel(theta, params);
  let profile, base, manual = true, saving = false;

  function message(text = '') {
    $('cal-error').textContent = text;
    $('cal-error').hidden = !text;
  }
  function preview() {
    message();
    apply.disabled = true;
    $('cal-shift').textContent = delta(slider.valueAsNumber);
    $('cal-level').textContent = '—';
    $('cal-delta').hidden = true;
    try {
      const input = manual ? readSamples() : slider.valueAsNumber;
      if (manual && !input.length) return;
      const next = manual ? recalibrate(profile, input, params) : offsetProfile(profile, input, params);
      const current = level(next.level);
      $('cal-level').textContent = stars(current);
      $('cal-delta').textContent = delta(current - base);
      $('cal-delta').hidden = false;
      apply.disabled = saving;
      return input;
    } catch (err) { message(err.message); }
  }
  function mode(useSamples) {
    manual = useSamples;
    $('cal-manual').setAttribute('aria-pressed', String(manual));
    $('cal-slider').setAttribute('aria-pressed', String(!manual));
    $('cal-samples').hidden = !manual;
    $('cal-offset-box').hidden = manual;
    preview();
  }
  function open(show) {
    message();
    form.hidden = !show;
    toggle.setAttribute('aria-expanded', String(show));
    toggle.textContent = show ? '收起' : profile?.calibration ? '重新校准' : '开始校准';
    form.reset();
    if (show) {
      slider.value = profile.calibration?.delta ?? 0;
      $('cal-base').textContent = '96% 水平预览 · 校准前 ' + stars(base);
      mode(true);
    }
  }
  async function save(input) {
    if (saving || input === undefined) return;
    saving = toggle.disabled = reset.disabled = apply.disabled = true;
    form.inert = true;
    try {
      await saveCalibration({store, profile, params}, input);
      // The shared store publishes the committed profile to both views.
    } catch (err) {
      message(err.message);
      apply.disabled = false;
    } finally {
      saving = toggle.disabled = reset.disabled = form.inert = false;
    }
  }
  toggle.onclick = () => open(form.hidden);
  reset.onclick = () => save(null);
  $('cal-manual').onclick = () => mode(true);
  $('cal-slider').onclick = () => mode(false);
  form.oninput = preview;
  form.onsubmit = event => { event.preventDefault(); save(preview()); };

  return state => {
    profile = state.demo ? null : state.profile;
    open(false);
    box.hidden = !profile?.count;
    if (box.hidden) return;
    const cal = profile.calibration;
    base = level(cal?.baseLevel ?? profile.level);
    const away = daysAway(state.plays, Date.now(), cal?.calibratedAt);
    reset.hidden = !cal;
    box.classList.toggle('away', !!away);
    $('cal-title').textContent = away ? '久未游玩 · 水平校准' : cal ? '水平校准已生效' : '水平校准';
    const hint = away ? `距上次记录已过 ${away} 天。可以用刚打完的 1–3 局更新水平，或按手感微调。` : '';
    $('cal-hint').textContent = cal
      ? hint + `校准前 ${stars(base)} → 当前 ${stars(level(profile.level))}（${delta(level(profile.level) - base)}），四轴偏科已保留。`
      : hint || '用刚打完的成绩或手感微调当前水平，保留四轴偏科。';
  };
}
