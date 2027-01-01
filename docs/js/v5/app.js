import { $, createChartSearch, el, icon, notice, pickFiles, setup, signed, download, starTier, paintBar } from './ui.js?v=20270101b';
import { exampleBytes, exampleCurve, exampleRating } from './example.js';
import { estimateDan } from './dan-scale.js';
import { JACK_DESCRIPTION, impactLabel, impactReason, predictAccuracy, profileAtPeak, publicLevel } from './personal-predictor.js';
import { createPlots } from './plots.js?v=20270101b';
import { createAccCurve } from './acc-curve.js?v=20270101b';
import { lazerAccuracy, localLazerDeltaU, missingRates, rateBounds, selectableRates, selectRate } from './rates.js?v=20270101b';
import { droppedRecords, fileRecords } from '../app-import.js';
import { createPackNav } from './pack-nav.js?v=20270101b';
import { buildRetryIndex, formatRetryAge, loadRetryModel } from './retry-predictor.js?v=20270101b';
import { createChartRetry, retryDisplay } from './chart-retry.js?v=20270101b';
import { withCatalogRetry } from './catalog-retry.js?v=20270101b';

let refs;
function references() {
  return refs ??= withCatalogRetry(async signal => {
    const response = await fetch(new URL('./model/dan-references-v5.json?v=20270101b', import.meta.url), {signal});
    if (!response.ok) throw Error('段位参考表没下载成功');
    const data = await response.json();
    if (!data?.groups?.some(group => group?.entries?.length)) throw Error('段位参考表内容不完整');
    return data;
  }, {timeoutMs:8000}).catch(() => { refs = null; return null; });
}
const sparkInput = $('spark-mode');
let sparkMode = false;
try { sparkMode = !!sparkInput && localStorage.getItem('v5-spark-mode') === '1'; } catch { /* Session only. */ }
if (sparkInput) {
  sparkInput.checked = sparkMode;
  sparkInput.disabled = true;
}
const sparkChart = () => sparkMode && selected?.source !== 'catalog';
if (!sparkMode) references();
let account, selected, rating, display, charts = [], rate = 1, loading = 0, generation = 0;
let usePeak = false, useLazer = false, predict, localDeltaU, linkedRatio;
let retryIndex, retryLookup, retryLoad, retryModel = null;
const retryInput = $('use-retry'), retryNote = $('retry-note');
const dualInput = $('dual'), dualResult = $('dual-result');
$('acc-jack')?.replaceChildren(JACK_DESCRIPTION);
const historyCharts = new Map();
let nav, packItem, points = new Map();
const plots = createPlots({onRate:(value, direction) => setRate(value,false,direction)});
const accCurve = createAccCurve($('acc-curve-panel'));
let curveOptions;
const context = await setup({
  deferCatalog:sparkMode,
  onState(state) {
    account = state;
    retryIndex = buildRetryIndex(account.plays);
    localDeltaU = linkedRatio = undefined;
    updatePredictions();
  },
  getCharts: () => [...charts, ...historyCharts.values()],
  onCharts: rows => rows.forEach(c => historyCharts.set(c.md5,c)),
  async onDrop(transfer) {
    const entries = [...transfer.items].filter(i => i.kind === 'file');
    // Obtain all handles in the same synchronous drop turn. Only old browsers
    // without transferable handles enumerate folders on the main thread.
    if (entries.length && entries.every(i => i.getAsFileSystemHandle)) {
      const handles = entries.map(i => i.getAsFileSystemHandle());
      const fallback = [...transfer.files];
      const files = await Promise.all(handles).catch(() => []);
      return openPack(files.length && files.every(Boolean) ? files : fallback);
    }
    return openPack(await droppedRecords(transfer));
  },
});
const {client, store} = context;
client.setSparkMode(sparkMode);
nav = createPackNav(client, selectChart);
updatePredictions();

function updatePredictions() {
  const {profile, params} = account;
  const peak = profileAtPeak(profile, params);
  if (peak === profile) usePeak = false;
  const player = usePeak ? peak : profile;
  $('acc-current')?.setAttribute('aria-pressed', !usePeak);
  $('acc-peak')?.setAttribute('aria-pressed', usePeak);
  $('acc-peak')?.toggleAttribute('disabled', peak === profile);
  $('acc-stable')?.setAttribute('aria-pressed', !useLazer);
  $('acc-lazer')?.setAttribute('aria-pressed', useLazer);
  if (player?.count) {
    if (useLazer) localDeltaU ??= localLazerDeltaU(account.plays);
    const level = publicLevel(player.level, params).toFixed(2);
    $('acc-basis-note')?.replaceChildren(peak === profile ? '按当前水平估算 · 当前即巅峰'
      : '按' + (usePeak ? '历史巅峰' : '当前水平') + ' ' + level + '★ 估算');
  }
  // One transient predictor for the active speed and every original-speed pack row.
  const options = {params, method:$('method')?.value ?? 'P1_prior'};
  curveOptions = {...options, player, usePeak, useLazer};
  predict = player?.count ? total => predictAccuracy(player, total, options) : null;
  retryLookup = createChartRetry({player, method:options.method, usePeak, index:retryIndex, getModel:getRetryModel});
  $('retry-option')?.toggleAttribute('hidden', !retryInput || !retryIndex.size);
  if (retryInput) retryInput.disabled = !retryLookup;
  personal();
  estimatePack();
}

function getRetryModel() {
  // Paint P1 immediately. A late response must use the current account, chart
  // and controls, even if the first hit came from a different pack.
  retryLoad ??= loadRetryModel().then(model => {
    retryModel = model;
    if (model && retryLookup && retryInput?.checked) refreshRetry();
  });
  return retryModel;
}

function refreshRetry() {
  // The retry toggle and model arrival don't move the level curve cursor.
  renderPersonal(currentMap());
  estimatePack();
}

function estimatePack() {
  const retry = retryInput?.checked ? retryLookup : null;
  nav?.setEstimate(predict && !sparkMode ? (total, chart) => {
    const mu = predict(total).acc;
    const v1 = retry?.(mu, chart.md5, 1)?.acc ?? mu;
    return useLazer ? lazerAccuracy(v1, {od:chart.od, rate:1, rating:total}, localDeltaU).acc : v1;
  } : null);
}

function setBasis(peak) {
  if (usePeak === peak) return;
  usePeak = peak;
  updatePredictions();
}

function setLazer(lazer) {
  if (useLazer === lazer) return;
  useLazer = lazer;
  updatePredictions();
}

const percent = acc => (acc * 100).toFixed(2) + '%';

function impactDelta(n, unit = '') {
  if (n && Math.abs(n) < .005) return n > 0 ? '+微量' : '-微量';
  return signed(n) + unit;
}

function currentMap() {
  return {rating, od:selected?.od, rate, ratioS1:linkedRatio?.ratioS1, deltaU:linkedRatio?.deltaU ?? localDeltaU};
}

function personal() {
  const map = currentMap();
  $('acc-curve-panel')?.toggleAttribute('hidden', sparkChart());
  accCurve.update({...curveOptions, ...map, rating:sparkChart() ? null : rating});
  renderPersonal(map);
}

function renderPersonal(map) {
  const spark = sparkChart(), active = !spark && Boolean(predict);
  for (const section of ['acc','dan']) {
    const help = $(section + '-help');
    if (!help) continue;
    help.hidden = spark;
    if (spark) {
      $(section + '-info').hidden = true;
      help.setAttribute('aria-expanded','false');
    }
  }
  if ($('method')) $('method').disabled = spark;
  $('spark-info')?.toggleAttribute('hidden', !spark);
  $('cold').hidden = active || spark;
  $('edit').hidden = !active;
  $('personal').hidden = !active;
  if (retryNote) retryNote.hidden = true;
  if (!active || !rating) {
    $('prediction').textContent = '—';
    $('warnings').textContent = $('gap').textContent = $('confidence').textContent = '';
    $('confidence').title = $('gap').title = '';
    $('effects').hidden = true;
    $('impacts').replaceChildren();
    $('net-stars').textContent = $('net-acc').textContent = '';
    for (const id of ['retry-last','retry-base','retry-range']) $(id)?.replaceChildren();
  }
  // The PP page can preview a target level even without a local profile.
  // Keep that estimate separate from the user's own chart predictions.
  const preview = $('pp-preview');
  if (!active) {
    if (preview) {
      preview.hidden = spark || !rating || !useLazer || linkedRatio?.v1 == null;
      if (preview.hidden) preview.textContent = '';
      if (!preview.hidden) {
        const value = lazerAccuracy(linkedRatio.v1, map, map.deltaU).acc;
        preview.textContent = 'PP 试看 · ' + (linkedRatio.upper ? '发挥上沿' : '常态') + ' · lazer 305 ' + percent(value);
      }
    }
    return;
  }
  if (!rating) return;
  $('effects').hidden = !rating.v || !account.hasAxes;
  const result = predict(rating);
  const {deltaU} = map;
  const repeat = retryInput?.checked && retryLookup?.(result.acc, selected?.md5, rate);
  const adjusted = repeat && retryDisplay(repeat, map, useLazer, deltaU);
  // PP uses a last-score median with a 90-day guard, whereas this page
  // models the time since the last play. Preserve both models' predictions.
  const v1 = repeat ? repeat.acc : result.acc;
  const fromPp = useLazer && linkedRatio?.v1 != null && usePeak === linkedRatio.peak &&
    curveOptions.method === 'P1_prior' && (usePeak || !retryLookup || retryInput?.checked) &&
    (linkedRatio.upper || linkedRatio.v1 !== v1);
  const shownV1 = fromPp ? linkedRatio.v1 : v1;
  if (repeat && retryNote) {
    $('retry-last').textContent = '上次 V1 ' + percent(repeat.lastAcc) + '（' + formatRetryAge(repeat.ageSec) +
      ' · 已打 ' + repeat.n + ' 次）';
    $('retry-base').textContent = percent(adjusted.baseAcc);
    $('retry-range').textContent = percent(adjusted.lo) + '–' + percent(adjusted.hi);
    retryNote.hidden = false;
  }
  // Axis deltas compare the original prediction with and without each axis.
  const shown = useLazer ? lazerAccuracy(result.acc, map, deltaU) : null;
  const difference = acc => shown ? shown.difference(acc) : acc;
  const forecast = fromPp ? lazerAccuracy(shownV1, map, deltaU).acc : adjusted?.acc ?? shown?.acc ?? result.acc;
  $('prediction').textContent = percent(forecast);
  $('confidence').textContent = fromPp ? 'PP 推荐 · ' + (linkedRatio.upper ? '发挥上沿' : '常态') :
    result.confidence === 'low' ? '样本少' : '基于 ' + account.matched + ' 局';
  $('confidence').title = result.confidence === 'low' ? '目前不到 3 局，估得还不稳' : '';
  const gap = $('gap');
  const gap96 = shownV1 - .96;
  if (useLazer) {
    gap.className = (repeat || fromPp ? gap96 : result.gapStars) >= 0 ? 'pos' : 'neg';
    gap.title = 'V5 谱面星按 V1 稳打 96% 来算，lazer 305 准度一般会比 V1 低一点';
    gap.replaceChildren(el('b', '对应 V1 ' + percent(shownV1)));
  } else {
    gap.className = gap96 >= 0 ? 'pos' : 'neg';
    gap.removeAttribute('title');
    gap.replaceChildren(el('span', gap96 >= 0 ? '高出 96% 线' : '离 96% 还差'), el('b', signed(gap96*100) + '%'));
  }
  // The D quantiles correct accuracy only. The P1 star gap can have the opposite sign.
  if (!repeat && !fromPp && curveOptions.method === 'P1_prior') gap.append(el('span',signed(result.gapStars) + '★'));
  const max = Math.max(.05,...result.impacts.map(x => Math.abs(x.stars)));
  const effects = $('impacts');
  for (const [index,impact] of result.impacts.entries()) {
    const {label,stars,acc,kind,v} = impact;
    if (!effects.children[index]) {
      const row = el('div','','impact'), bar = el('i','');
      bar.append(el('em',''));
      row.append(el('div','','impact-label'),bar,el('b',''),el('b',''));
      effects.append(row);
    }
    const [name,bar,starsLabel,accLabel] = effects.children[index].children;
    const reason = impactReason(kind), axis = el('span',label);
    name.title = axis.title = impactLabel(impact) + (label === '四连振指' ? '\n' + JACK_DESCRIPTION : '');
    name.replaceChildren(v < 0 && reason ? '少' : '',axis);
    if (reason) name.append(el('small',reason));
    accLabel.className = paintBar(bar,stars,max);
    starsLabel.textContent = impactDelta(stars,'★');
    accLabel.textContent = impactDelta(difference(acc)*100);
  }
  const {stars,acc} = result.netImpact;
  $('net-stars').textContent = impactDelta(stars,'★');
  $('net-acc').textContent = impactDelta(difference(acc)*100,'%');
  $('net-stars').className = $('net-acc').className = stars > 0 ? 'pos' : stars < 0 ? 'neg' : '';
  const warnings = [...result.warnings];
  if ($('effects').hidden) warnings.push('只填了星数没选具体谱面，算不出四轴偏科；选谱记录或导入成绩后就能看。');
  $('warnings').textContent = warnings.join(' ');
}

async function dan() {
  const spark = sparkChart();
  $('dan-group')?.toggleAttribute('hidden',spark);
  $('dan-note')?.toggleAttribute('hidden',spark);
  $('dan').classList.toggle('muted',spark);
  if (spark) {
    $('dan').textContent = 'V5 Spark（测试版）不估算段位，切回 V5 完整版即可查看。';
    return;
  }
  $('dan').textContent = '';
  if (!rating) return;
  const rev = generation;
  const scale = await references();
  if (rev !== generation || sparkChart()) return;
  const value = estimateDan(rating,scale,$('dan-group')?.value ?? 'reform');
  $('dan').textContent = value?.label ?? (!scale ? '段位参考表没下载成功，请联网后刷新页面。' : '这张谱暂无段位估算');
}
function draw() {
  plots.curve([...points.values()],rate,rating?.star_pub ?? points.get(rate)?.star_pub,selected.available);
}
function showReadings() {
  // CAB compares the two outputs of one s17 pass, even when the card shows a dual mean.
  const source = sparkChart() ? 'V5 Spark（测试版）' : selected.source === 'catalog'
    ? 'V5 目录查表 · s17 原始读数' : rating?.interpolated ? '示例插值' : 's17 原始读数';
  $('raw-context').textContent = source + ' · ' + rate.toFixed(2) + '×';
  $('raw-star').textContent = rating?.star_pub ?? '—';
  $('raw-dan').textContent = rating?.z_dan_pub ?? '—';
  $('copy-readings').disabled = !Number.isFinite(rating?.star_pub) || !Number.isFinite(rating?.z_dan_pub);
  $('copy-status').textContent = '';
}
function show(single, publicResult = single) {
  document.querySelector('main').removeAttribute('aria-busy');
  rating = single;
  display = publicResult;
  showReadings();
  if (rating) points.set(rate,{rate,star_pub:rating.star_pub});
  if (paused) $('curve-note').textContent = '已暂停 · 保留已算的 ' + points.size + ' 个倍速';
  $('star').textContent = display ? display.star_pub.toFixed(2) : '—';
  document.querySelector('.public').dataset.tier = starTier(display?.star_pub);
  $('model').textContent = !display ? '等待计算' : display.isSpark ? '极速省流 · 14.4 KiB 权重 · 本地实算'
    : display.mode === 'dual' ? '双底模均值'
    : display.sliced ? (display.interpolated ? '示例估算' : '示例谱面')
    : selected.source === 'catalog' ? '离线目录' : '本地实算';
  draw();
  plots.segments(rating?.segments, Boolean(rating?.sliced), rating ? undefined : '暂无局部数据');
  personal();
  dan();
  if (single?.isSpark && pendingSparkCurve === series) {
    pendingSparkCurve = null;
    startCurve(series);
  }
}

const defaultDual = dualResult?.textContent;
async function infer(rev) {
  const chart = selected, speed = rate, item = packItem, pack = nav.pack;
  try {
    // The bundled sample already has measured s17 outputs at 0.05× intervals.
    // Keep the first visit and catalog searches independent of the WASM download.
    if (chart.example && !sparkMode && !dualInput?.checked) {
      const sample = exampleRating(speed);
      if (!sample.interpolated) return show({...sample,sliced:true});
    }
    const hit = item && pack.cached(item, speed);
    const single = hit || await (item ? pack.read(item, speed)
      : client.infer(chart.chartId, speed, {detail:true,catalog:chart.source === 'catalog'}));
    if (rev !== generation) return;
    if (!single.isSpark && !single.segments?.length && chart.example) {
      single.segments = exampleRating(speed).segments;
      single.sliced = true;
    }
    const dualHit = item && dualInput?.checked && pack.cached(item, speed, true);
    if (!dualHit) show(single);
    if (!context.preview && !single.isSpark && !hit && chart.md5 && single.v) {
      const {segments, ...total} = single;
      const {n_obj,n_ln,title,version} = chart;
      store.putRating(chart.md5, speed, {...total,n_obj,n_ln,title,version}).catch(() => notice('此读数未能写入本机缓存。',true));
    }
    if (single.isSpark || !dualInput?.checked) return;
    if (!dualHit && dualResult) dualResult.textContent = '正在跑第二套模型…';
    const dual = dualHit || await (item ? pack.read(item, speed, true) : client.infer(chart.chartId,speed,{dual:true}));
    if (rev !== generation) return;
    show(single, dual);
    if (dualResult) dualResult.textContent = `主模型（s17）为 ${single.star_pub.toFixed(3)}★，双模型均值 ${dual.star_pub.toFixed(3)}★（已更新到主卡）。下方原始读数、段位、曲线和个人预计 ACC 仍以主模型为准。`;
  } catch (err) {
    if (rev !== generation || err.name === 'AbortError') return;
    if (dualInput?.checked && rating) {
      dualInput.checked = false;
      if (item) item.dual = false;
      if (dualResult) dualResult.textContent = '复核未完成，继续使用主模型。' + err.message;
    } else if (chart.example && !sparkMode) {
      const sample = exampleRating(speed);
      show({...sample,sliced:true});
      notice(err.message,true);
    } else {
      show(null);
      $('model').textContent = '未能计算';
      notice(err.message,true);
      if (pendingSparkCurve === series) $('curve-note').textContent = '当前谱面暂时无法生成曲线';
      if (err.code === 'V5_CATALOG' || (sparkChart() && err.code === 'V5_ASSET')) {
        const retry = el('button', '重试这个倍速', 'text');
        retry.id = 'rate-retry';
        retry.type = 'button';
        retry.onclick = () => {
          if (rev === generation && chart === selected) setRate(speed, true);
        };
        $('status').append(' ', retry);
      }
    }
  }
}

let debounce;
function setRate(next, immediate = false, direction = 0) {
  if (!selected) return;
  const speed = selectRate(next,selected.available,direction);
  if (speed === rate && !immediate) {
    $('rate').value = rate;
    return;
  }
  const rev = ++generation;
  if ($('rate-retry')) notice();
  clearTimeout(debounce);
  client.cancel('infer');
  resetComparison();
  const fromCatalog = selected.source === 'catalog';
  if (dualResult) dualResult.textContent = sparkMode ? '双模型复核仅适用于 V5 完整版。'
    : fromCatalog ? '目录谱不支持双模型复核，拖入原谱后可开启。' : defaultDual;
  rate = speed;
  if (linkedRatio && linkedRatio.rate !== rate) linkedRatio = undefined;
  if (packItem) {
    packItem.rate = rate;
    packItem.dual = dualInput?.checked ?? false;
  }
  $('rate').value = rate;
  $('rate-num').value = rate.toFixed(2);
  const {min,max} = $('rate');
  $('rate').style.setProperty('--fill', (rate-min)/(max-min)*100 + '%');
  for (const b of document.querySelectorAll('button[data-rate]')) b.setAttribute('aria-pressed',Number(b.dataset.rate) === rate);
  const seconds = Math.round(selected.duration/rate);
  const meta = [
    ['music', selected.bpm && Math.round(selected.bpm*rate) + ' BPM'],
    ['clock', seconds > 0 && Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0')],
    ['notes', selected.notes && selected.notes.toLocaleString() + ' 物件'],
  ];
  $('metadata').replaceChildren(...meta.filter(([,s])=>s).map(([name,s])=>{
    const node = el('span','');
    node.innerHTML = icon(name);
    node.append(s);
    return node;
  }));
  // A visited difficulty is fully synchronous, including the detailed s17
  // windows and optional s29 result. Don't paint a loading state on a hit.
  if (packItem && nav.pack.cached(packItem, rate)) return void infer(rev);
  rating = display = null;
  showReadings();
  plots.segments(null,false,'等待当前谱面的局部数据');
  personal();
  dan();
  $('star').textContent = points.get(rate)?.star_pub.toFixed(2) ?? '…';
  document.querySelector('.public').dataset.tier = starTier(points.get(rate)?.star_pub);
  $('model').textContent = '正在计算…';
  document.querySelector('main').setAttribute('aria-busy','true');
  draw();
  if (immediate) void infer(rev);
  else debounce = setTimeout(() => infer(rev), 70);
}

let series = 0, paused = false, pendingSparkCurve = null;
function stopCurve() {
  series++;
  paused = true;
  client.cancel('curve');
  $('stream').textContent = '继续计算';
  $('stream').onclick = stream;
  $('curve-note').textContent = '已暂停 · 保留已算的 ' + points.size + ' 个倍速';
}
function startCurve(rev) {
  if (!packItem) return stream();
  // Give rapid paging a chance to settle before allocating curve workers.
  // The foreground detail request has already been posted.
  $('stream').hidden = false;
  $('stream').onclick = stopCurve;
  $('stream').textContent = '停止计算';
  $('curve-note').textContent = '计算中 · 已出 ' + points.size + ' 个倍速';
  setTimeout(() => { if (rev === series) void stream(); }, 160);
}
async function stream() {
  const rev = ++series;
  paused = false;
  const {rates} = missingRates(points);
  $('stream').hidden = false;
  $('stream').textContent = '停止计算';
  $('stream').onclick = stopCurve;
  let failure;
  try {
    await client.curve(selected.chartId, rates, {onPoint:({rate,rating,error})=>{
      if (rev !== series) return;
      if (rating && rate === 1 && packItem && packItem.star == null) {
        // A quick speed change may have cancelled the first 1× detail read.
        nav.pack.total(packItem, rating);
      } else if (rating) points.set(rate,{rate,star_pub:rating.star_pub});
      else failure = error;
      $('curve-note').textContent = '计算中 · 已出 ' + points.size + ' 个倍速';
      draw();
    }});
  } catch (err) { failure = err.message; }
  if (rev !== series) return;
  $('curve-note').textContent = failure || '已计算 ' + points.size + ' 个倍速 · 点曲线可直接调速';
  $('stream').hidden = !missingRates(points).rates.length;
  $('stream').textContent = failure ? '重试' : '补齐 0.01×';
  $('stream').onclick = stream;
}

async function selectChart(chart, initialRate = 1, ratio) {
  // A running series belongs to the outgoing chart. Keep its completed
  // points and resume action without starting the entire series on return.
  if (packItem?.loaded && pendingSparkCurve !== series) {
    packItem.curveState = {paused, resume:$('stream').onclick === stopCurve, note:$('curve-note').textContent,
      hidden:$('stream').hidden, label:$('stream').textContent};
  }
  const rev = ++series;
  client.cancel('curve');
  client.cancel('catalogCurve');
  packItem = nav.activate(chart);
  const saved = packItem?.curveState;
  paused = saved?.paused ?? false;
  points = packItem?.points ?? new Map();
  rating = display = null;
  selected = chart = packItem?.chart ?? chart;
  document.querySelector('.public-label').textContent = sparkChart() ? 'V5 Spark 谱面星数（测试版）'
    : chart.source === 'catalog' ? 'V5 目录星数（查表免下载）' : 'V5 谱面星数';
  // A PP offset and its residuals belong to just this selection and speed.
  linkedRatio = ratio && {rate:initialRate, peak:usePeak, ...ratio};
  $('source').textContent = chart.example ? '示例谱面' : chart.source === 'catalog' ? '离线目录' : '本地谱面';
  $('difficulty').textContent = /^4K\b/i.test(chart.version) ? chart.version : '4K  /  ' + (chart.version || '未命名难度');
  $('title').textContent = chart.title || '未命名谱面';
  $('artist').textContent = [chart.artist,chart.creator && chart.creator !== chart.artist && '谱师 ' + chart.creator].filter(Boolean).join('   ·   ');
  $('stream').hidden = saved?.hidden ?? true;
  $('stream').textContent = saved?.label ?? '生成曲线';
  $('stream').onclick = stream;
  $('curve-note').textContent = saved?.note ?? '读取倍速曲线…';
  const known = sparkChart() ? [] : chart.example ? exampleCurve() : chart.curve;
  if (known) for (const row of known) points.set(row.rate,row);
  if (chart.source === 'catalog') chart.available = selectableRates(known);
  const bounds = rateBounds(chart.available);
  for (const input of [$('rate'),$('rate-num')]) Object.assign(input,bounds);
  $('compare').disabled = chart.source === 'catalog';
  if (dualInput) {
    dualInput.checked = !sparkMode && !!packItem?.dual;
    dualInput.disabled = sparkMode || $('compare').disabled;
  }
  notice(chart.source === 'catalog' && chart.notes === 0
    ? '目录中这张谱的物件数为 0。请核对所选难度，或导入原谱重新计算。' : '');
  setRate(packItem?.rate ?? initialRate,true);
  if (saved) {
    if (saved.resume) startCurve(rev);
    return;
  }
  const values = known ?? await client.catalogCurve(chart.md5).catch(() => []);
  if (rev !== series) return;
  if (packItem) packItem.loaded = true;
  for (const row of values) if (!points.has(row.rate)) points.set(row.rate,row);
  draw();
  if (!values.length && chart.source !== 'catalog') {
    // A bad map or weight file must not trigger another download or a whole
    // curve of failed requests. A successful foreground retry starts it too.
    if (sparkChart() && !rating) {
      pendingSparkCurve = rev;
      $('curve-note').textContent = '等待 Spark 星数…';
      return;
    }
    return startCurve(rev);
  }
  $('curve-note').textContent = (chart.example ? '示例自带 ' : '离线目录 · ') + values.length + ' 个倍速 · 点曲线可直接调速';
  const missing = missingRates(points);
  if (chart.source === 'catalog') {
    $('curve-note').textContent = '目录自带 ' + values.length + ' 档倍速 · 拖入原谱可自由调速并查看局部难度';
  }
  $('stream').hidden = !missing.rates.length || chart.source === 'catalog';
  $('stream').textContent = missing.fine ? '补齐 0.01×' : '补算曲线';
  $('stream').onclick = stream;
}

function chartTitle(chart) {
  return [chart.title, chart.version && '[' + chart.version + ']'].filter(Boolean).join(' ');
}
async function openPack(files) {
  const rev = ++loading;
  closeResults();
  nav.pack?.stop();
  stopCurve();
  clearTimeout(debounce);
  notice('正在本机筛选 4K 谱面…');
  try {
    let paths;
    const {charts:rows,skipped,issues} = await client.importFiles(files,{
      onProgress: ({processed,accepted,packPaths})=>{
        paths = packPaths;
        notice(`已读取 ${processed} 份文件 · ${accepted} 张 4K 谱面`);
      },
    });
    if (rev !== loading) return;
    if (!rows.length) throw Error(issues[0] || '未找到 osu!mania 4K 谱面。请检查文件或目录。');
    if (paths) rows.forEach((c,i) => { c.packPath = paths[i]; });
    charts = rows;
    nav.open(rows);
    selectChart(rows[0]);
    if (skipped) notice(`已导入 ${rows.length} 张，跳过 ${skipped} 张。${issues[0] || ''}`);
    if (!sparkMode && (account.pending || account.plays.some(p=>p.source!=='manual' && !p.rating?.v))) context.history([],true);
  } catch (err) {
    if (rev === loading && err.name !== 'AbortError') {
      notice(err.message,true);
      if (selected && !rating) setRate(rate,true);
    }
  }
}

const {search, closeResults} = createChartSearch(client, $('search'), $('results'), {
  empty:'目录里没找到这张 4K 谱，直接把 .osu 或 .osz 拖进来也能算。',
  footer:'离线目录收了 22,668 张 4K 谱，自带 0.50×–2.00× 共 7 档倍速星数。',
  buttonFor(c) {
    const b = el('button','');
    b.append(el('span',c.source === 'catalog' ? '目录' : c.chartId === 'example' ? '示例' : '本地','badge'),
      el('span',chartTitle(c) + ' · ' + (c.artist || c.creator || '')));
    if (Number.isFinite(c.star_pub)) {
      b.dataset.tier = starTier(c.star_pub);
      b.append(el('b',c.star_pub.toFixed(2)+'★'));
    }
    b.onclick = () => {
      closeResults();
      $('search').value = '';
      selectChart(c.chartId === 'example' ? {...c,example:true} : c);
    };
    return b;
  },
});
$('search').onfocus = () => { if ($('results').hidden && $('search').value.trim()) search(); };
document.addEventListener('click', e => { if (!e.target.closest('.search')) closeResults(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeResults();
  if (e.key === '/' && !document.querySelector('dialog[open]') && !/INPUT|SELECT/.test(e.target.tagName)) {
    e.preventDefault(); $('search').focus();
  }
  if (e.target === $('search') && ! $('results').hidden) {
    if (e.key === 'ArrowDown') $('results').querySelector('button')?.focus();
    if (e.key === 'Enter') {
      const first = $('results').querySelector('button');
      if (first) first.click();
      else search();
    }
  }
});

let comparison = 0;
function resetComparison() {
  comparison++;
  client.cancel('legacy');
  const unavailable = !selected || selected.source === 'catalog';
  const extra = sparkMode && $('legacy').value !== 'v5-spark';
  $('compare').disabled = unavailable;
  $('compare').textContent = extra ? '下载旧模型并对比' : '加载并对比';
  $('comparison').textContent = unavailable ? '模型对比需要拖入原谱。' : extra
    ? '对比旧模型会额外下载该模型和 WASM。主卡仍使用 V5 Spark。'
    : sparkMode ? '可修改 OD 对比 Spark 星数。' : '点「加载并对比」后才会下载所选模型。';
}
function switchMode(enabled) {
  if (!sparkInput || enabled === sparkMode) return;
  sparkMode = sparkInput.checked = enabled;
  try { localStorage.setItem('v5-spark-mode', enabled ? '1' : '0'); } catch { /* Session only. */ }
  client.setSparkMode(enabled);
  if (enabled) $('legacy').value = 'v5-spark';
  nav.resetRatings();
  estimatePack();
  if (!selected) return;
  if (selected.source === 'catalog') return setRate(rate,true);
  packItem = undefined;
  void selectChart(selected,rate);
}
if (sparkInput) sparkInput.disabled = false;
if (sparkMode) $('legacy').value = 'v5-spark';
sparkInput?.addEventListener('change', () => switchMode(sparkInput.checked));
$('spark-full')?.addEventListener('click', () => switchMode(false));
$('legacy').addEventListener('change',resetComparison);
$('od').addEventListener('input',resetComparison);

$('compare').onclick = async () => {
  if (!selected || selected.source === 'catalog' || !$('od').reportValidity()) return;
  const rev = ++comparison;
  const model = $('legacy').value, od = $('od').value === '' ? null : $('od').valueAsNumber;
  const output = $('comparison'), label = model === 'v5-spark' ? 'V5 Spark（测试版）' : model;
  $('compare').disabled = true;
  output.textContent = '加载 ' + label + ' 并计算…';
  try {
    const result = await client.legacy(selected.chartId,rate,{model,od,allowDownload:true});
    if (rev !== comparison) return;
    const items = result.items.map(x=> x.label + ' ' + (x.display ? x.star.toFixed(2)+'★' : '—'));
    output.textContent = [label + ' · ' + rate.toFixed(2) + '× · OD ' + (od ?? selected.od ?? '原谱') + '　' + result.star.toFixed(3) + '★',
      items.join('　'),...result.warnings].filter(Boolean).join('\n');
  } catch (err) {
    if (rev === comparison && err.name !== 'AbortError') output.textContent = err.message;
  } finally {
    if (rev === comparison) $('compare').disabled = selected.source === 'catalog';
  }
};
$('copy-readings').onclick = async () => {
  const readings = $('raw-readings'), rev = generation;
  try {
    await navigator.clipboard.writeText(readings.innerText);
    if (rev === generation) $('copy-status').textContent = '已复制';
  } catch {
    if (rev !== generation) return;
    window.getSelection()?.selectAllChildren(readings);
    $('copy-status').textContent = '请手动复制上方读数';
  }
};
$('feedback').onclick = () => {
  const data = {
    schema:'osu-star-v5-diagnostic/1', rate, mode:display?.mode ?? 'unavailable',
    star_pub:display?.star_pub ?? null, z_dan_pub:rating?.z_dan_pub ?? null,
    detail_windows:rating?.segments?.length ?? 0, elapsed_ms:display ? Math.round(display.elapsed_ms ?? 0) : null,
  };
  $('payload').textContent = JSON.stringify(data,null,2);
  $('diagnostics').showModal();
};
$('download').onclick = () => download('v5-diagnostic.json',$('payload').textContent);
dualInput?.addEventListener('change', () => setRate(rate,true));
$('acc-current')?.addEventListener('click', () => setBasis(false));
$('acc-peak')?.addEventListener('click', () => setBasis(true));
$('acc-stable')?.addEventListener('click', () => setLazer(false));
$('acc-lazer')?.addEventListener('click', () => setLazer(true));
retryInput?.addEventListener('change', refreshRetry);
$('method')?.addEventListener('change', updatePredictions);
$('dan-group')?.addEventListener('change', dan);
for (const section of ['dan', 'acc']) {
  const help = $(section + '-help'), info = $(section + '-info');
  if (help && info) help.onclick = () => {
    info.hidden = !info.hidden;
    help.setAttribute('aria-expanded', !info.hidden);
  };
}
$('rate').oninput = e => setRate(e.target.valueAsNumber);
$('rate').onkeydown = e => {
  const direction = {ArrowRight:1,ArrowUp:1,ArrowLeft:-1,ArrowDown:-1}[e.key];
  if (direction && selected?.available) {
    e.preventDefault();
    setRate(rate+direction*.01,false,direction);
  }
};
$('rate-num').onchange = e => setRate(e.target.value ? e.target.valueAsNumber : rate,true);
for (const b of document.querySelectorAll('button[data-rate]')) b.onclick = () => setRate(Number(b.dataset.rate),true);
pickFiles('pick','maps',openPack);
pickFiles('folder','folders',files => openPack(fileRecords(files)));

try {
  const chart = await client.registerChart('example',exampleBytes(),{transfer:true});
  if (!loading) selectChart({...chart,example:true});
} catch (err) { notice(err.message,true); }

// Load the manual form only when requested.
async function openManual() {
  try {
    const {wireManual} = await import('./manual.js?v=20270101b');
    if ($('manual').onclick !== openManual) return;
    wireManual(context, () => ({charts,selected,rate,rating}));
    $('manual').click();
  } catch (error) { notice(error.message,true); }
}
$('manual').onclick = $('shortcut').onclick = openManual;
// Consume a same-tab PP click once. Pasted links use the local play history.
function takeCurveRatio() {
  try {
    const raw = sessionStorage.getItem('v5-curve-ratio');
    sessionStorage.removeItem('v5-curve-ratio');
    const saved = JSON.parse(raw);
    if (saved?.href !== location.href || !Number.isFinite(saved?.deltaU)) return;
    const {deltaU, ratioS1, v1, upper} = saved;
    if (!Array.isArray(ratioS1) || ratioS1.length !== 6 || !ratioS1.every(Number.isFinite)) return {deltaU};
    return {deltaU, ratioS1, v1:Number.isFinite(v1) && v1 >= .88 && v1 <= 1 ? v1 : null, upper:upper === true};
  } catch { /* Storage may be blocked. */ }
}

function followLink() {
  client.cancel('linked');
  if ($('linked-retry')) notice();
  if (location.hash === '#manual') return $('manual').click();
  const hash = location.hash, query = new URLSearchParams(hash.slice(1));
  // An automatically started Spark curve can advance series while the link
  // is still loading. Only a new selection, rate or import supersedes it.
  const bid = query.get('b'), rev = generation, batch = loading;
  if (!/^[1-9]\d{0,9}$/.test(bid)) return;
  const lazer = query.get('client') === 'lazer';
  const owner = account, ratio = lazer ? takeCurveRatio() : undefined;
  const current = () => rev === generation && batch === loading && hash === location.hash;
  // Retrying this link reuses its one-shot PP preview for the original account.
  async function openLink() {
    if (!current()) return;
    notice('正在读取目录谱面…');
    try {
      const [hit] = await client.search('#mania/' + bid, {
        catalog:true, withCurve:true, scope:'linked', limit:1, throwOnFailure:true,
      });
      if (!current()) return;
      if (hit?.beatmapId !== Number(bid)) throw Error('V5 目录中没有这张谱面。');
      const rawOd = query.get('od')?.trim(), od = Number(rawOd);
      if (rawOd && Number.isFinite(od) && od >= 0 && od <= 12) hit.od = od;
      const mod = query.get('mod'), speed = mod === 'HT' ? .75 : mod === 'DT' ? 1.5 : 1;
      useLazer = lazer;
      usePeak = query.get('basis') === 'peak';
      updatePredictions();
      await selectChart(hit, speed, account === owner ? ratio : undefined);
    } catch (err) {
      if (!current() || err.name === 'AbortError') return;
      notice(err.message,true);
      if (err.code === 'V5_CATALOG') {
        const retry = el('button','重新打开谱面','text');
        retry.type = 'button';
        retry.id = 'linked-retry';
        retry.onclick = openLink;
        $('status').append(' ', retry);
      }
    }
  }
  void openLink();
}
window.addEventListener('hashchange', followLink);
followLink();
