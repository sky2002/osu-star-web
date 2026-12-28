import { $, el, paintBar, starTier } from '../../js/v5/ui.js';
import { AXES, historicalPeak, publicLevel } from '../../js/v5/personal-predictor.js';
import { createCalibrationPanel } from './v5-calibration-panel.js';

const dayMs = 86400000, pageSize = 12;
let current;
const date = ms => new Date(ms).toISOString().slice(0,10);

const sourceNames = {
  'lazer-rejudge':'lazer 重判', 'lazer-counts':'lazer 换算',
  stable:'stable', manual:'手填', demo:'示例',
};
// In older journals only a successfully rejudged lazer play had a rating.
function sourceKind(play) {
  return play.sourceKind ?? (play.source === 'lazer' && !play.needsReplay ? 'lazer-rejudge' : play.source);
}
function showSources(plays) {
  const counts = new Map();
  let official = 0, local = 0;
  for (const play of plays) {
    if (play.incomplete || !Number.isFinite(play.rating?.star_pub)) continue;
    const kind = sourceKind(play);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (play.ratingSource === 'catalog') official++;
    if (play.ratingSource === 'unranked') local++;
  }
  const badges = Object.entries(sourceNames).filter(([kind]) => counts.has(kind))
    .map(([kind,name]) => el('span', name + ' ' + counts.get(kind) + ' 局', 'badge ' + kind));
  if (official) badges.push(el('span', '官方目录 ' + official + ' 局', 'badge'));
  if (local) badges.push(el('span', '本地 Unranked 实算 ' + local + ' 局', 'badge lazer-rejudge'));
  $('sources').replaceChildren(...badges);
  $('sources').hidden = !badges.length;
}

function affinities({profile,plays}) {
  const bars = $('affinity-bars');
  const available = plays.some(p => p.rating?.v);
  bars.hidden = !available;
  $('affinity-note').textContent = available
    ? '中线为零，向右为正。每项系数与对应的谱面特征 v[0..3] 相乘，影响单谱预计准度。'
    : '仅凭公共星还无法估计偏科。请先为成绩匹配谱面。';
  if (!available) return;
  const max = Math.max(.005,...profile.u.map(Math.abs));
  bars.replaceChildren(...AXES.map((label,i) => {
    const value = profile.u[i];
    const row = el('div','','impact'), bar = el('i','');
    bar.append(el('em',''));
    const color = paintBar(bar,value,max);
    const delta = Math.abs(value) < .0005 ? '0.000' : (value > 0 ? '+' : '') + value.toFixed(3);
    row.append(el('small','v[' + i + ']'),el('span',label),bar,el('b',delta,color));
    return row;
  }));
}

function showPeak(peak, level) {
  const box = $('level-peak');
  box.hidden = !peak;
  if (!peak) return;
  const {peakLevelPub,peakDate} = peak;
  const month = peakDate.slice(0,7);
  box.title = `历史巅峰 ${peakLevelPub.toFixed(2)}★（${peakDate}，UTC 节点）`;
  if (Math.abs(level - peakLevelPub) <= 1e-10) box.textContent = '当前即巅峰';
  else {
    const time = el('time', '（' + month + '）');
    time.dateTime = month;
    box.replaceChildren('历史巅峰 ' + peakLevelPub.toFixed(2) + '★', time);
  }
}

function trend({profile,params,peakIndex}) {
  const history = (profile.history ?? []).map(({day,level}) => ({day,star:publicLevel(level,params)}));
  const box = $('trend');
  if (history.length < 2 || !history[peakIndex]) {
    box.replaceChildren(el('p','积累两个时间节点后，这里会显示变化曲线。','muted'));
    $('trend-note').textContent = '每 14 天为一个时间段，只统计有匹配成绩的时间段。';
    return;
  }
  const start = history[0].day, end = history.at(-1).day;
  const width = Math.max(220,box.clientWidth);
  const min = Math.floor(Math.min(...history.map(h=>h.star))*2)/2;
  const max = Math.max(min+1,Math.ceil(Math.max(...history.map(h=>h.star))*2)/2);
  const xy = ({day,star}) => [48+(width-62)*(day-start)/(end-start), 133-111*(star-min)/(max-min)];
  const line = history.map(h=>xy(h).join(',')).join(' ');
  const grid = [0,.5,1].map(i=>{
    const y = 133-111*i;
    return `<path d="M42 ${y}h${width-50}" stroke="var(--line)" stroke-dasharray="3 4"/>
      <text x="0" y="${y+4}">${(min+(max-min)*i).toFixed(2)}</text>`;
  }).join('');
  const dots = history.map(h=>{
    const [x,y] = xy(h);
    return `<circle cx="${x}" cy="${y}" r="${history.length>50?2:4}" fill="var(--surface)" stroke="var(--accent)" stroke-width="2"><title>${date(h.day*dayMs)} · ${h.star.toFixed(2)}★</title></circle>`;
  }).join('');
  const [x,y] = xy(history[peakIndex]);
  const label = `历史巅峰 ${history[peakIndex].star.toFixed(2)}★ · ${date(history[peakIndex].day*dayMs)}`;
  box.innerHTML = `<svg viewBox="0 0 ${width} 167" role="img" aria-label="14 天节点的个人水平估计，${label}" fill="var(--muted)" font-size="12">
    <defs><linearGradient id="shade" x2="0" y2="1"><stop stop-color="var(--accent)" stop-opacity=".25"/><stop offset="1" stop-color="var(--accent)" stop-opacity="0"/></linearGradient></defs>
    ${grid}<polygon points="48,133 ${line} ${width-14},133" fill="url(#shade)"/>
    <polyline points="${line}" stroke="var(--accent)" fill="none" stroke-width="2.5" stroke-linejoin="round"/>${dots}
    <g id="trend-peak" fill="var(--mid)" transform="translate(${x} ${y})">
      <title>${label}</title>
      <circle r="13" opacity=".2"/>
      <path d="M0 -10 3 -3 10 -3 5 2 6 9 0 6 -6 9 -5 2 -10 -3 -3 -3Z"
        stroke="var(--surface)" stroke-width="1.7" stroke-linejoin="round"/>
    </g>
    <text x="40" y="158">${date(start*dayMs)}</text><text x="${width-5}" y="158" text-anchor="end">${date(end*dayMs)}</text>
  </svg>`;
  $('trend-note').textContent = '星标为历史巅峰。节点日期按 UTC 计算，水平校准不改变历史曲线。';
}
let recent = [];
function more() {
  const start = $('rows').childElementCount;
  for (const p of recent.slice(start,start+pageSize)) {
    const row = el('div','','record');
    const title = el('div','');
    const source = sourceNames[sourceKind(p)] ?? p.source;
    title.append(el('strong',p.title || '本地谱面'),
      el('div',date(p.at) + ' · ' + p.rate.toFixed(2) + '× · ' + source +
        (p.rating && p.ratingSource === 'unranked' ? ' · 本地实算' : ''),'muted small'));
    const star = p.rating?.star_pub;
    row.dataset.tier = starTier(star);
    const status = p.excluded ? '特殊谱' : p.incomplete ? '未完局' : Number.isFinite(star) ? star.toFixed(2)+'★' : '待匹配';
    row.append(title, el('span',status,'muted'),
      el('b',p.needsReplay || !Number.isFinite(p.acc) ? '待重判' : p.acc.toFixed(2)+'%'));
    $('rows').append(row);
  }
  $('more').hidden = $('rows').childElementCount >= recent.length;
}

function render(state, calibration) {
  current = null;
  const {demo,profile,matched,pending,incomplete,total,player,plays,params} = state;
  $('tosu').disabled = !matched || !!demo;
  $('demo').textContent = demo ? '退出示例' : '示例体验 ↗';
  $('name').textContent = player || (total ? '本机手填' : '我的档案');
  $('summary').textContent = total ? `共 ${total} 局 · 已匹配 ${matched} 局 · 待匹配 ${pending} 局`
    : '导入后可在谱面评星和 PP 推荐中使用这份档案';
  // The shared profile shell includes historically excluded charts in incomplete.
  const special = plays.filter(p => p.excluded).length;
  if (incomplete > special) $('summary').textContent += ` · 未完局 ${incomplete - special} 局`;
  if (special) $('summary').textContent += ` · 特殊谱 ${special} 局`;
  showSources(plays);
  calibration(state);
  $('starter').hidden = !!matched;
  $('overview').hidden = !matched;
  $('log').hidden = !total;
  $('retry').hidden = !pending || !!demo;
  if (matched) {
    const level = publicLevel(profile.level,params);
    $('level').textContent = level.toFixed(2);
    $('level').parentElement.dataset.tier = starTier(level);
    const peak = profile.peakIndex == null ? historicalPeak(profile.history, params) : profile;
    showPeak(peak, level);
    $('level-notes').textContent = (matched < 3 ? '仅有 ' + matched + ' 局，置信度低。' : '') +
      (profile.calibration ? '按校准后的水平估计，' : '按最近节点估计，') +
      '在偏科影响中性的谱面上，达到约 96% 准度对应的 V5 公共星数。';
    affinities(state);
    current = {profile, params, peakIndex:peak?.peakIndex};
    trend(current);
  } else if (incomplete && !pending) {
    $('starter-title').textContent = '还需要完整的 4K 成绩';
    $('starter-copy').textContent = special
      ? 'SV、故事板等特殊谱及未完局不参与水平估算。请导入常规 4K 谱的完整成绩。'
      : '现有成绩的判定数与整谱不符，未参与水平估计。请导入完整成绩或手填准度。';
  } else {
    $('starter-title').textContent = total ? '还需要配对谱面' : '从一局成绩开始';
    $('starter-copy').textContent = !total
      ? '有一局可匹配的成绩，就能在谱面评星页查看预计准度。没有成绩文件，也可以手动记录最近打过的谱。'
      : plays.some(p => p.needsReplay)
        ? '旧档案中的待重判成绩需要重新导入 .osr 回放。搭配 .osu 或 .osz 原谱即可按键重判。'
        : '请补充对应的 .osu 或 .osz，或点击「重新匹配」。自定义倍速缺少目录读数时，需要原谱才可计算。';
  }
  recent = [...plays].sort((a,b) => b.at-a.at);
  $('rows').replaceChildren();
  more();
}

export function createJournal(context) {
  const calibration = createCalibrationPanel(context);
  $('more').onclick = more;
  if (globalThis.ResizeObserver) {
    let width;
    new ResizeObserver(([entry])=>{
      if (entry.contentRect.width !== width && current) {
        width = entry.contentRect.width;
        trend(current);
      }
    }).observe($('trend'));
  }
  return state => render(state, calibration);
}
