import {$, el, icon, setup, signed, starTier} from '../js/v5/ui.js';
import {AXES, historicalPeak, impactLabel, JACK_DESCRIPTION, profileAtPeak, publicLevel} from '../js/v5/personal-predictor.js';
import {pendingUnranked, shouldRemindUnranked} from '../js/v5/unranked-reminder.js';
import {cleanRetryPlays, formatRetryAge} from '../js/v5/retry-predictor.js';

let worker, state, pendingState, generation = 0, frame, ratesReady = false, loadRates = false;
let mod = 'nm', client = 'stable', page = 1, basis = 'current', peak;
let estimateMode = 'typical', hasImports;
const missingRatio = new Set(), pairedClients = new Set();
const results = $('results'), empty = $('empty'), pager = document.querySelector('.pagination');
const count = n => n.toLocaleString('en-US');
const percent = acc => (acc * 100).toFixed(2) + '%';
const ppDetail = new Intl.NumberFormat('en-US', {maximumFractionDigits:2});
const template = $('card').content.firstElementChild;
template.querySelector('.curve').insertAdjacentHTML('afterbegin', icon('pulse'));
$('pp-jack').textContent = JACK_DESCRIPTION;

function card(row, deltaU) {
  const node = template.cloneNode(true);
  const find = selector => node.querySelector(selector);
  const write = (selector, text) => {
    const target = find(selector);
    target.textContent = text;
    return target;
  };
  node.dataset.bid = row.bid;
  node.dataset.mod = row.mod;
  node.dataset.tier = starTier(row.star);
  write('.rank', String(row.rank).padStart(2,'0')).classList.toggle('long', row.rank >= 1000);
  write('.mod', row.mod.toUpperCase());
  write('h3', row.title).title = row.title;
  const version = '[' + row.version + ']';
  write('.difficulty', version).title = version;
  const credits = [row.artist, '谱师 ' + row.creator, 'OD ' + row.od].join('  ·  ');
  write('.credits', credits).title = credits;
  write('.comparison strong', row.star.toFixed(2) + '★');
  write('.comparison b', row.sr.toFixed(2) + '★');
  const diff = row.sr - row.star;
  const delta = write('.comparison span', signed(diff));
  delta.className = diff > 0 ? 'pos' : 'muted';
  delta.title = '官方 SR − V5 谱面星，越正说明官方标星越高、相对越容易出 PP';
  const impact = row.impact;
  if (impact) {
    const pct = impact.delta * 100;
    const change = Math.abs(pct) < .005 ? (pct > 0 ? '+微量' : '−微量') : signed(pct) + '%';
    const label = write('.influence b', impactLabel(impact) + ' ');
    label.append(el('span', change));
    label.className = pct > 0 ? 'pos' : 'neg';
    label.title = '这一项键型单独把预计 ACC 拉高或拉低了多少（百分点）' +
      (impact.label === AXES[2] ? '\n' + JACK_DESCRIPTION : '');
  } else write('.influence b', '影响不大');
  write('.expected strong', row.pp.toFixed(1));
  write('.expected b', percent(row.acc));
  if (row.retry) {
    const {n, lastAcc, ageSec, baseAcc, basePp, loAcc, hiAcc} = row.retry;
    find('.retry-detail').hidden = false;
    find('.retry-detail .badge').title = '同谱同倍速已完赛 ' + count(n) + ' 局';
    write('.retry-last', '上次 V1 ' + percent(lastAcc) + '（' + formatRetryAge(ageSec) + '）');
    write('.retry-range', '常见完赛 ' + percent(loAcc) + '–' + percent(hiAcc)).title = '平时约八成完赛落在这个范围，不保证重打必涨分';
    write('.retry-base', '常规预计 ' + percent(baseAcc) + ' · ' + basePp.toFixed(1) + ' pp');
  }
  find('.official').href = 'https://osu.ppy.sh/beatmaps/' + row.bid;
  find('.official').title = '在 osu! 官网查看或下载谱面';
  const curve = find('.curve');
  const link = '../#b=' + row.bid + (row.mod === 'nm' ? '' : '&mod=' + row.mod.toUpperCase());
  if (client === 'lazer') {
    curve.href = link + '&client=lazer&od=' + row.od + (basis === 'peak' ? '&basis=peak' : '');
    // PP uses only the loaded Ranked rates. Keep its offset out of shareable URLs.
    if (state.profile) curve.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      try {
        sessionStorage.setItem('v5-curve-ratio', JSON.stringify({href:curve.href, deltaU}));
      } catch { /* The chart page can always estimate from its own local plays. */ }
    };
  } else curve.href = link + (basis === 'peak' ? '&basis=peak' : '');
  curve.title = '在四轨星图查看 ' + row.mod.toUpperCase() + ' 曲线';
  return node;
}

function failure(message) {
  // A version mismatch can leave valid but incompatible manifests cached
  // inside the worker. Retry the whole join against a fresh snapshot.
  worker?.terminate();
  worker = null;
  pendingState = state;
  const retryRates = loadRates || ratesReady;
  loadRates = ratesReady = false;
  $('pp-estimate').hidden = true;
  $('pp-estimate').setAttribute('aria-busy','false');
  results.replaceChildren();
  results.setAttribute('aria-busy','false');
  pager.hidden = true;
  $('progress').textContent = '加载失败';
  $('total').textContent = '';
  empty.hidden = false;
  empty.querySelector('p').textContent = message;
  $('retry').textContent = '重试';
  $('retry').onclick = () => { loadRates = retryRates; request(); };
}

function renderEstimate({scope, estimate, estimateMs, estimateUsesRetry}) {
  const panel = $('pp-estimate');
  const {total, weighted, bonus, top1, top100, modCounts} = estimate;
  ratesReady = scope === 'all';
  loadRates = false;
  panel.dataset.scope = scope;
  panel.dataset.estimateMode = estimateMode;
  panel.dataset.ms = estimateMs;
  $('estimate-note').hidden = estimateMode !== 'upper';
  $('estimate-scope').textContent = ratesReady ? '全 Mod 估算（同图取最高）' : '仅 NM 估算';
  const level = !state.profile ? '按试看水平' : basis === 'peak' ? '按历史巅峰' : '按当前水平';
  $('estimate-basis').textContent = level + ' · ' + client + (estimateUsesRetry ? ' · 含复打预测' : '');
  const value = count(Math.round(total));
  if ($('estimate-total').textContent !== value) $('estimate-total').textContent = value;
  $('weighted').textContent = ppDetail.format(weighted);
  $('bonus').textContent = ppDetail.format(bonus);
  $('bp1').textContent = top1 ? 'BP1 ' + Math.round(top1.pp) + ' pp (' + top1.mod.toUpperCase() + ')' : '';
  $('bp1').title = top1 ? top1.title + ' · ' + (top1.acc * 100).toFixed(2) + '%' : '';
  $('bp100').textContent = top100?.rank > 1 ? 'BP' + top100.rank + ' ' + Math.round(top100.pp) + ' pp' : '';
  $('load-rates').hidden = ratesReady;
  $('load-rates').disabled = false;
  $('mod-mix').hidden = !ratesReady || !top100;
  if (!$('mod-mix').hidden) {
    $('mix-label').textContent = '前 ' + top100.rank + ' 张';
    const {ht, nm, dt} = modCounts;
    $('mix-counts').textContent = `HT ${ht} / NM ${nm} / DT ${dt}`;
    for (const [name, n] of Object.entries(modCounts)) $('mix-' + name).style.flexGrow = n;
  }
  panel.setAttribute('aria-busy','false');
  panel.hidden = false;
}

function showRatio(ratio) {
  const note = $('profile-note'), status = $('ratio-note');
  status.textContent = '';
  note.removeAttribute('title');
  if (!ratio || !state.profile || !hasImports) return;
  if (ratio.count) {
    status.textContent = '已计入个人彩黄比（' + count(ratio.count) + ' 局）';
    // A smaller gap between ScoreV1 and 320 means more rainbow 300s.
    const points = -ratio.deltaU * 100;
    note.title = Math.abs(points) < .005 ? '你的 320 准度和同水平平均差不多'
      : '你的 320 准度比同水平平均' + (points > 0 ? '高' : '低') + '约 ' + Math.abs(points).toFixed(2) + ' 个百分点';
  } else if (missingRatio.has(client)) {
    status.textContent = '还没算进个人彩黄比（去四轨手记重拖一次成绩库就能补上）';
  } else if (pairedClients.has(client)) {
    status.textContent = '当前范围还没对上你的成绩，彩黄比先按全服平均算';
  } else {
    status.textContent = '还没有 ' + client + ' 的彩黄比记录，先按全服平均算';
  }
  status.prepend(el('span', ' · '));
}

function render(data) {
  if (data.id !== generation) return;
  if (data.error) return failure(data.error);
  renderEstimate(data);
  if (data.estimateOnly) return;
  showRatio(data.ratio);
  $('sr-version').textContent = data.officialSrVersion;
  $('cutoff').textContent = data.sourceCutoff;
  $('progress').textContent = '按预期 PP 从高到低 ↓';
  $('progress').title = '扫描 ' + count(data.scanned) + ' 项，用时 ' + data.ms.toFixed(1) + ' ms';
  $('total').textContent = count(data.total);
  page = data.page;
  $('page').textContent = count(page) + ' / ' + count(data.pages);
  $('prev').disabled = page === 1;
  $('next').disabled = page === data.pages;
  pager.hidden = data.pages < 2;
  empty.hidden = !!data.total;
  if (!data.total) {
    empty.querySelector('p').textContent = '没筛到符合条件的谱，可以把「最低预计 ACC」调低一点，或清空搜索词。';
    $('retry').textContent = '重置筛选';
    $('retry').onclick = () => {
      $('query').value = '';
      $('min-acc').value = '95';
      $('exclude-played').checked = $('boost').checked = false;
      request();
    };
  }
  results.replaceChildren(...data.results.map(row => card(row, data.ratio.deltaU)));
  Object.assign(results.dataset, {client, mod, basis, page, total:data.total, ms:data.ms, scanned:data.scanned});
  results.setAttribute('aria-busy','false');
}

function updateRetryOption() {
  const input = $('use-retry');
  const hidden = $('retry-option').hidden;
  input.disabled = hidden || basis === 'peak';
  const enabled = !input.disabled && input.checked;
  $('retry-note').textContent = !hidden && basis === 'peak' ? '历史巅峰不计复打，切回「当前水平」就能用。'
    : enabled && $('exclude-played').checked ? '排除已打谱只影响下面列表，常态总 PP 仍会算上已打过的谱。' : '';
  return enabled;
}

function request(number = 1, estimateOnly = false) {
  const id = ++generation;
  const useRetry = updateRetryOption();
  $('pp-estimate').setAttribute('aria-busy','true');
  // If a filter or page change is still in flight, keep that list request too.
  if (results.getAttribute('aria-busy') === 'true') estimateOnly = false;
  if (!estimateOnly) {
    page = number;
    results.setAttribute('aria-busy','true');
    empty.hidden = true;
    if (!ratesReady && (mod !== 'nm' || loadRates)) {
      $('load-rates').disabled = true;
      $('progress').textContent = '正在加载变速谱面数据（约 6.90 MB）…';
    } else if (!results.children.length) $('progress').textContent = '正在加载 NM 目录…';
  }
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    if (!state) return;
    if (!worker) {
      worker = new Worker(new URL('./worker.js', import.meta.url), {type:'module'});
      worker.onmessage = ({data}) => render(data);
      worker.onerror = event => {
        if (event.currentTarget === worker) failure('PP 推荐没加载出来，检查下网络再点重试。');
      };
    }
    const options = {client, mod, loadRates, page, estimateMode, estimateOnly, minAcc:Number($('min-acc').value),
      boost:$('boost').checked, excludePlayed:$('exclude-played').checked, useRetry,
      peakLevel:basis === 'peak' ? peak.level : null,
      target:$('target').valueAsNumber, query:$('query').value};
    worker.postMessage({id, options, state:pendingState});
    pendingState = null;
  });
}

function showTarget() {
  const text = $('target').valueAsNumber.toFixed(2) + '★';
  $('target-value').textContent = $('pp-level').textContent = text;
}

function showBasis() {
  const {profile, params} = state;
  const usePeak = basis === 'peak';
  for (const button of $('pp-basis').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.dataset.basis === basis);
  }
  if (!profile) {
    $('level-label').textContent = '目标 96% 水平';
    return showTarget();
  }
  $('level-label').textContent = usePeak ? '历史巅峰 96% 水平' : '当前 96% 水平';
  if (usePeak && peak.month) {
    const month = el('time', '（' + peak.month + '）');
    month.dateTime = peak.month;
    $('level-label').append(month);
  }
  $('pp-level').textContent = publicLevel(usePeak ? peak.level : profile.level, params).toFixed(2) + '★';
}

function onState({profile, params, plays, matched, demo}) {
  const pending = pendingUnranked(plays);
  $('unranked-reminder').hidden = !shouldRemindUnranked({demo, matched}, pending);
  $('unranked-count').textContent = count(pending);
  const highest = matched && profileAtPeak(profile, params);
  peak = highest && highest !== profile ? {
    level:highest.level,
    month:profile.peakMonth ?? (profile.peakDate ?? historicalPeak(profile.history, params)?.peakDate)?.slice(0,7),
  } : null;
  if (!peak) basis = 'current';
  $('pp-basis').hidden = !matched;
  $('pp-basis').querySelector('[data-basis=peak]').disabled = !peak;
  $('pp-basis-note').textContent = peak ? '' : '当前即巅峰';
  // Only the local worker needs these prediction inputs. Omit identities and judgements.
  const player = matched ? {paramsVersion:profile.paramsVersion, count:matched,
    level:profile.level, u:profile.u, beta:profile.beta} : null;
  missingRatio.clear();
  pairedClients.clear();
  const seen = [];
  for (const p of plays) {
    if (!/^[a-f0-9]{32}$/i.test(p.md5)) continue;
    const {md5, rate, source, ratioClient, ratioV1, ratioApp} = p;
    const hasSource = source === 'stable' || source === 'lazer';
    // A pending import may have valid six-count fractions for just a few
    // notes. Wait for the journal to verify a complete play at this rate.
    const eligible = hasSource && p.verifiedTotal > 0 && p.verifiedTotal === p.total &&
      !p.incomplete && !p.excluded && !p.needsReplay;
    if (eligible && ratioClient) pairedClients.add(ratioClient);
    if (eligible && ratioApp == null && (source === 'stable' ? !p.splitJudgements
      : !p.allowLegacy && (p.splitJudgements || p.sourceKind === 'lazer-rejudge'))) {
      missingRatio.add(source);
    }
    seen.push({md5, rate, ratioClient:eligible ? ratioClient : undefined, ratioV1, ratioApp, hasSource});
  }
  hasImports = seen.some(p => p.hasSource);
  const retryPlays = player ? cleanRetryPlays(plays) : [];
  state = pendingState = {params, profile:player, plays:seen, retryPlays};
  $('preview').hidden = !!player;
  $('preview-import').hidden = !!pending;
  $('preview-pending').hidden = !pending;
  showBasis();
  if (player) {
    $('profile-summary').textContent = '基于 ' + count(matched) + ' 局成绩 · ' +
      (matched < 3 ? '局数较少，仅供参考' : player.u.some(Boolean) ? '已计入你的四轴偏科' : '还没估出偏科') +
      (profile.calibration ? ' · 当前水平已校准' : '');
  } else {
    $('profile-summary').textContent = '试看模式 · 未计入个人偏科';
  }
  showRatio();
  const nowSec = Math.floor(Date.now() / 1000);
  $('retry-option').hidden = !retryPlays.some(p => p.at / 1000 < nowSec);
  $('exclude-played').disabled = !seen.length;
  $('boost').disabled = !player?.u.some(Boolean);
  for (const input of [$('boost'), $('exclude-played')]) {
    if (input.disabled) input.checked = false;
  }
  results.replaceChildren();
  $('pp-estimate').hidden = true;
  request();
}

for (const group of document.querySelectorAll('.segments')) {
  group.onclick = e => {
    const choice = e.target.closest('button');
    if (!choice || choice.disabled || choice.getAttribute('aria-pressed') === 'true') return;
    if (choice.dataset.basis) {
      basis = choice.dataset.basis;
      showBasis();
    } else {
      for (const b of group.children) b.setAttribute('aria-pressed', b === choice);
      if (choice.dataset.estimateMode) {
        estimateMode = choice.dataset.estimateMode;
        return request(page, true);
      }
      if (choice.dataset.mod) mod = choice.dataset.mod;
      else client = choice.dataset.client;
    }
    request();
  };
}
$('target').oninput = () => { showTarget(); request(); };
for (const id of ['query', 'min-acc', 'boost', 'exclude-played', 'use-retry']) $(id).oninput = () => request();
$('help').onclick = () => $('info').showModal();
$('load-rates').onclick = () => { loadRates = true; request(page); };
function turn(step) {
  if (results.getAttribute('aria-busy') === 'true') return;
  request(page + step);
  document.querySelector('.filters').scrollIntoView({block:'start'});
}
$('prev').onclick = () => turn(-1);
$('next').onclick = () => turn(1);
await setup({pp:true, onState});
