import {$, el, icon, setup, signed, starTier} from '../js/v5/ui.js?v=20270101b';
import {AXES, historicalPeak, impactLabel, JACK_DESCRIPTION, profileAtPeak, publicLevel} from '../js/v5/personal-predictor.js';
import {pendingUnranked, shouldRemindUnranked} from '../js/v5/unranked-reminder.js';
import {performanceSigma} from './spread.js';
import {buildPpHistory, verifiedImport} from './history.js?v=20270101b';

let worker, state, pendingState, generation = 0, frame, ratesReady = false, loadRates = false;
let mod = 'nm', client = 'stable', page = 1, basis = 'current', peak;
let estimateMode = 'typical', sort = 'pp', hasImports;
const missingRatio = new Set(), pairedClients = new Set();
const results = $('results'), empty = $('empty'), pager = document.querySelector('.pagination');
const boost = $('boost'), excludePlayed = $('exclude-played'), loadRatesButton = $('load-rates');
const query = $('query'), minAcc = $('min-acc'), target = $('target');
const targetLevel = () => target?.valueAsNumber ?? 4.5;
const count = n => n.toLocaleString('en-US');
const ppDetail = new Intl.NumberFormat('en-US', {maximumFractionDigits:2});
const template = $('card').content.firstElementChild;
template.querySelector('.curve').insertAdjacentHTML('afterbegin', icon('pulse'));
$('pp-jack')?.replaceChildren(JACK_DESCRIPTION);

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
    label.title = '这一项键型单独把 V5 预计 ACC 拉高或拉低了多少（百分点，不含复打修正）' +
      (impact.label === AXES[2] ? '\n' + JACK_DESCRIPTION : '');
  } else write('.influence b', '影响不大');
  write('.expected strong', row.pp.toFixed(1));
  write('.expected b', (row.acc * 100).toFixed(2) + '%');
  const {pb, bidPb, netGain} = row;
  if (pb) {
    const record = el('div', '已有 PB ' + pb.pp.toFixed(1) + ' pp · ', 'pb');
    record.append(el('span', (pb.acc * 100).toFixed(2) + '%'));
    record.title = '已导入的同端同速最高 PP 和该局 ACC';
    find('.map').append(record);
  }
  if (netGain >= .05 || (sort === 'gain' && netGain > 0)) {
    const gain = el('span', netGain < .05 ? '总PP 涨幅 <0.05' : '总PP +' + netGain.toFixed(1), 'gain');
    gain.title = '把这张谱的预计成绩单独计入当前范围的已获榜，总 PP 能涨多少';
    find('.expected').append(gain);
  } else if (bidPb && row.pp <= bidPb.pp) {
    const other = bidPb.mod !== row.mod && (!pb || bidPb.pp > pb.pp);
    const label = other ? ' ' + bidPb.mod.toUpperCase() + ' PB' : '已有 PB';
    const note = el('span', (row.pp < bidPb.pp ? '低于' : '持平') + label, 'pb-note');
    if (other) note.append(' ', el('span', bidPb.pp.toFixed(1) + ' pp'));
    note.title = '同图取最高 PP，本次预计不涨总分。常态是随手一把的表现，冲分可切「发挥上沿」。';
    find('.expected').append(note);
  }
  find('.official').href = 'https://osu.ppy.sh/beatmaps/' + row.bid;
  find('.official').title = '在 osu! 官网查看或下载谱面';
  const curve = find('.curve');
  const link = '../#b=' + row.bid + (row.mod === 'nm' ? '' : '&mod=' + row.mod.toUpperCase());
  if (client === 'lazer') {
    curve.href = link + '&client=lazer&od=' + row.od + (basis === 'peak' ? '&basis=peak' : '');
    // The PP retry rule and upper estimate can change V1 itself. Capture the
    // rendered card's mode even if the next worker request is already in flight.
    const upper = estimateMode === 'upper';
    curve.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      try {
        sessionStorage.setItem('v5-curve-ratio', JSON.stringify({
          href:curve.href, deltaU, ratioS1:row.ratioS1 ? Array.from(row.ratioS1) : null,
          v1:row.v1, upper,
        }));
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
  if (pager) pager.hidden = true;
  $('progress').textContent = '加载失败';
  $('total').textContent = '';
  empty.hidden = false;
  empty.querySelector('p').textContent = message;
  $('retry').textContent = '重试';
  $('retry').onclick = () => { loadRates = retryRates; request(); };
}

function renderEstimate({scope, estimate, estimateMs, earned}) {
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
  $('estimate-basis').textContent = level + ' · ' + client;
  const value = count(Math.round(total));
  if ($('estimate-total').textContent !== value) $('estimate-total').textContent = value;
  const current = $('estimate-earned');
  if (current) {
    current.hidden = !earned?.count;
    current.textContent = current.hidden ? '' : '已获 ' + count(Math.round(earned.total)) + ' pp（当前范围）';
    current.title = current.hidden ? '' : client + ' 已导入的 ' + count(earned.count) +
      ' 张正分谱 · 加权 ' + ppDetail.format(earned.weighted) + ' + Bonus ' + ppDetail.format(earned.bonus);
  }
  $('weighted').textContent = ppDetail.format(weighted);
  $('bonus').textContent = ppDetail.format(bonus);
  $('bp1').textContent = top1 ? 'BP1 ' + Math.round(top1.pp) + ' pp (' + top1.mod.toUpperCase() + ')' : '';
  $('bp1').title = top1 ? top1.title + ' · ' + (top1.acc * 100).toFixed(2) + '%' : '';
  $('bp100').textContent = top100?.rank > 1 ? 'BP' + top100.rank + ' ' + Math.round(top100.pp) + ' pp' : '';
  if (loadRatesButton) {
    loadRatesButton.hidden = ratesReady;
    loadRatesButton.disabled = false;
  }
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

// Availability comes from the joined Ranked inventory, not the raw import count.
function showSort(value, canGain) {
  sort = canGain && value === 'gain' ? 'gain' : 'pp';
  for (const button of document.querySelectorAll('#pp-sort button')) {
    button.setAttribute('aria-pressed', button.dataset.sort === sort);
    if (button.dataset.sort === 'gain') {
      button.disabled = !canGain;
      button.title = canGain ? '仅看预计能涨总 PP 的谱，每张按当前已获榜单独计算'
        : '需先导入当前客户端和已加载范围内的有效 Ranked 成绩';
    }
  }
}

function render(data) {
  if (data.id !== generation) return;
  if (data.error) return failure(data.error);
  renderEstimate(data);
  showSort(data.sort, data.earned?.count > 0);
  showRatio(data.ratio);
  $('sr-version')?.replaceChildren(data.officialSrVersion);
  $('cutoff')?.replaceChildren(data.sourceCutoff);
  $('progress').textContent = sort === 'gain' ? '按预计涨总 PP 从高到低 ↓' : '按预计 PP 从高到低 ↓';
  $('progress').title = '扫描 ' + count(data.scanned) + ' 项，用时 ' + data.ms.toFixed(1) + ' ms';
  $('total').textContent = count(data.total);
  page = data.page;
  $('page')?.replaceChildren(count(page) + ' / ' + count(data.pages));
  $('prev')?.toggleAttribute('disabled', page === 1);
  $('next')?.toggleAttribute('disabled', page === data.pages);
  if (pager) pager.hidden = data.pages < 2;
  empty.hidden = !!data.total;
  if (!data.total) {
    empty.querySelector('p').textContent = sort === 'gain'
      ? (estimateMode === 'typical' ? '常态下暂无可涨分谱，试试切到「发挥上沿」或调低最低预计 ACC。'
        : '当前条件下暂无可涨分谱，试试调低最低预计 ACC 或清空搜索词。')
      : '没筛到符合条件的谱，可以把「最低预计 ACC」调低一点，或清空搜索词。';
    $('retry').textContent = '重置筛选';
    $('retry').onclick = () => {
      if (query) query.value = '';
      if (minAcc) minAcc.value = '95';
      if (excludePlayed) excludePlayed.checked = false;
      if (boost) boost.checked = false;
      showSort('pp', data.earned?.count > 0);
      request();
    };
  }
  results.replaceChildren(...data.results.map(row => card(row, data.ratio.deltaU)));
  Object.assign(results.dataset, {client, mod, basis, sort, page, total:data.total, ms:data.ms, scanned:data.scanned});
  results.setAttribute('aria-busy','false');
}

function request(number = 1) {
  const id = ++generation;
  $('pp-estimate').setAttribute('aria-busy','true');
  page = number;
  results.setAttribute('aria-busy','true');
  empty.hidden = true;
  if (!ratesReady && (mod !== 'nm' || loadRates)) {
    if (loadRatesButton) loadRatesButton.disabled = true;
    $('progress').textContent = '正在加载变速谱面数据（约 6.90 MB）…';
  } else if (!results.children.length) $('progress').textContent = '正在加载 NM 目录…';
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    if (!state) return;
    if (!worker) {
      worker = new Worker(new URL('./worker.js?v=20270101b', import.meta.url), {type:'module'});
      worker.onmessage = ({data}) => render(data);
      worker.onerror = event => {
        if (event.currentTarget === worker) failure('PP 推荐没加载出来，检查下网络再点重试。');
      };
    }
    // A cached entry can outlive a filter. Missing controls keep the initial defaults.
    const options = {client, mod, loadRates, page, estimateMode, sort, minAcc:Number(minAcc?.value ?? 95),
      boost:boost?.checked ?? false, excludePlayed:excludePlayed?.checked ?? false,
      peakLevel:basis === 'peak' ? peak.level : null,
      target:targetLevel(), query:query?.value ?? ''};
    worker.postMessage({id, options, state:pendingState});
    pendingState = null;
  });
}

function showTarget() {
  const text = targetLevel().toFixed(2) + '★';
  $('target-value')?.replaceChildren(text);
  $('pp-level').textContent = text;
}

function showBasis() {
  const {profile, params} = state;
  const usePeak = basis === 'peak';
  for (const button of document.querySelectorAll('#pp-basis button')) {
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
  const basisGroup = $('pp-basis'), peakButton = basisGroup?.querySelector('[data-basis=peak]');
  if (basisGroup) basisGroup.hidden = !matched;
  if (peakButton) peakButton.disabled = !peak;
  $('pp-basis-note')?.replaceChildren(peak ? '' : '当前即巅峰');
  // Never forward raw scores or identities, even to the local ranking worker.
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
    const eligible = verifiedImport(p);
    if (eligible && ratioClient) pairedClients.add(ratioClient);
    if (eligible && ratioApp == null && (source === 'stable' ? !p.splitJudgements
      : !p.allowLegacy && (p.splitJudgements || p.sourceKind === 'lazer-rejudge'))) {
      missingRatio.add(source);
    }
    seen.push({md5, rate, ratioClient:eligible ? ratioClient : undefined, ratioV1, ratioApp, hasSource});
  }
  hasImports = seen.some(p => p.hasSource);
  const liftStars = 0.8 * performanceSigma(plays, matched ? profile : null, params);
  for (const node of document.querySelectorAll('[data-lift-stars]')) node.textContent = liftStars.toFixed(2);
  const history = player ? buildPpHistory(plays) : null;
  if (!history?.size) showSort('pp', false);
  state = pendingState = {params, profile:player, plays:seen, liftStars, history};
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
  if (excludePlayed) excludePlayed.disabled = !seen.length;
  if (boost) boost.disabled = !player?.u.some(Boolean);
  for (const input of [boost, excludePlayed]) {
    if (input?.disabled) input.checked = false;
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
        return request(page);
      }
      if (choice.dataset.sort) sort = choice.dataset.sort;
      else if (choice.dataset.mod) mod = choice.dataset.mod;
      else client = choice.dataset.client;
    }
    request();
  };
}
target?.addEventListener('input', () => { showTarget(); request(); });
for (const input of [query, minAcc, boost, excludePlayed]) input?.addEventListener('input', () => request());
$('help')?.addEventListener('click', () => $('info')?.showModal());
loadRatesButton?.addEventListener('click', () => { loadRates = true; request(page); });
function turn(step) {
  if (results.getAttribute('aria-busy') === 'true') return;
  request(page + step);
  document.querySelector('.filters').scrollIntoView({block:'start'});
}
$('prev')?.addEventListener('click', () => turn(-1));
$('next')?.addEventListener('click', () => turn(1));
await setup({pp:true, onState});
