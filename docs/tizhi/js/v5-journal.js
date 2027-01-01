import { $, el, paintBar, signed, starTier } from '../../js/v5/ui.js?v=20270101b';
import { AXES, JACK_DESCRIPTION, historicalPeak, publicLevel } from '../../js/v5/personal-predictor.js';
import { createCalibrationPanel } from './v5-calibration-panel.js?v=20270101b';
import { catalogIndex } from './v5-chart-flags.js?v=20270101b';
import { chartName } from './v5-chart-name.js?v=20270101b';
import { withDan5Ratings } from './v5-import.js?v=20270101b';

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

// Standard deviations of v over the 22,668 V5 charts at 1.00×. Display only.
const V_DISPLAY_SD = [0.5061, 0.1912, 0.3886, 0.1879];
export function affinityStars(u, params) {
  const toStar = params.star_field === 'star_pub' ? 1 : params.pub_scale_a;
  return V_DISPLAY_SD.map((sd, i) => u[i] * sd * toStar);
}

function affinities({profile,plays,params}) {
  const bars = $('affinity-bars');
  const available = plays.some(p => p.rating?.v);
  bars.hidden = !available;
  $('affinity-note').textContent = available
    ? '遇到主打这类键型的常见谱，你的偏科大概相当于加减多少星。绿条擅长，红条偏弱；只用来预测个人 ACC，不改谱面星数。'
    : '只手填星数算不出偏科，导入成绩或选具体谱面后就会显示。';
  if (!available) return;
  const stars = affinityStars(profile.u, params);
  const max = Math.max(0.03, ...stars.map(Math.abs));
  bars.replaceChildren(...AXES.map((label,i) => {
    const value = stars[i], u = profile.u[i];
    const row = el('div','','impact'), bar = el('i','');
    const name = el('span',label);
    row.title = '原始系数 u = ' + (u > 0 ? '+' : '') + u.toFixed(3);
    if (label === '四连振指') name.title = JACK_DESCRIPTION + '\n' + row.title;
    bar.append(el('em',''));
    const color = paintBar(bar,value,max);
    row.append(name,bar,el('b',signed(value) + '★',color));
    return row;
  }));
}

function showPeak(peak, level) {
  const box = $('level-peak');
  box.hidden = !peak;
  if (!peak) return;
  const {peakLevelPub,peakDate} = peak;
  const month = peakDate.slice(0,7);
  box.title = `历史巅峰 ${peakLevelPub.toFixed(2)}★（约 ${peakDate}）`;
  if (Math.abs(level - peakLevelPub) < .005) box.textContent = '当前即巅峰';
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
    box.replaceChildren(el('p','在不同两周里都有成绩后，这里会画出你的水平走势。','muted'));
    $('trend-note').textContent = '每 14 天合算一个点，没打歌的时段会自动跳过。';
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
  $('trend-note').textContent = '五角星是历史巅峰；临时水平校准不会改动历史曲线。';
}
let recent = [];
function more(count = pageSize) {
  const start = $('rows').childElementCount;
  for (const p of recent.slice(start,start+count)) {
    const row = el('div','','record');
    const title = el('div','');
    const source = sourceNames[sourceKind(p)] ?? p.source;
    title.append(chartName('strong', p),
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

function showRecent(plays, count) {
  recent = [...plays].sort((a,b) => b.at-a.at);
  $('rows').replaceChildren();
  more(count);
}

function render(state, calibration) {
  current = null;
  const {demo,profile,matched,pending,incomplete,total,player,plays,params} = state;
  $('tosu').disabled = !matched || !!demo;
  $('demo').textContent = demo ? '退出示例' : '示例体验 ↗';
  $('name').textContent = player || (total ? '本机手填' : '我的档案');
  $('summary').textContent = total ? `共 ${total} 局 · 已匹配 ${matched} 局 · 待匹配 ${pending} 局`
    : '导入后，谱面评星和 PP 推荐都会自动用这份档案';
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
    $('level-notes').textContent = (matched < 3 ? '目前只有 ' + matched + ' 局，估得还不稳。' : '') +
      (profile.calibration ? '按校准后的水平估算：不挑谱的话，你现在大概能稳打 96% ACC 的星数。'
        : '不挑谱的话，你最近大概能稳打 96% ACC 的星数。');
    affinities(state);
    current = {profile, params, peakIndex:peak?.peakIndex};
    trend(current);
  } else if (incomplete && !pending) {
    $('starter-title').textContent = '还需要常规 4K 的完整过关成绩';
    $('starter-copy').textContent = special
      ? 'SV 变速谱、故事板谱和未打完的局不会算进水平，请导入常规 4K 谱的完整过关成绩。'
      : '现有成绩的判定数与整谱对不上，未算进水平。请导入完整成绩或手填准度。';
  } else {
    $('starter-title').textContent = total ? '成绩已读入，还没匹配到星数' : '从一局成绩开始';
    $('starter-copy').textContent = !total
      ? '只要有 1 局有效成绩，就能在评星页看单谱预计 ACC。手头没有成绩文件，也可以直接手填几局最近打的谱。'
      : plays.some(p => p.needsReplay)
        ? '旧档案里的待重判成绩需要重新导入 .osr 回放，搭配对应的 .osu / .osz 原谱就能重算准度。'
        : '联网后先点「最近成绩」旁的「重新匹配」。如果目录里没有这张谱或这个倍速，再用上方的「补算未收录谱与改速谱」。';
  }
  showRecent(plays);
}

export function createJournal(context) {
  const calibration = createCalibrationPanel(context);
  let dan5, revision = 0;
  $('affinity-jack').textContent = JACK_DESCRIPTION;
  $('more').onclick = () => more();
  if (globalThis.ResizeObserver) {
    let width;
    new ResizeObserver(([entry])=>{
      if (entry.contentRect.width !== width && current) {
        width = entry.contentRect.width;
        trend(current);
      }
    }).observe($('trend'));
  }
  return state => {
    render(state, calibration);
    const ticket = ++revision;
    // Share one read with the optional panel. Keep the visible page count
    // if the user already opened more rows while the catalog was loading.
    const stale = () => ticket !== revision;
    let partial = false;
    const view = !state.demo && state.matched && state.plays.some(p => !p.version)
      ? catalogIndex().catch(() => null)
        .then(index => withDan5Ratings(state.plays, context, index, stale, () => { partial = true; }))
        .catch(() => state.plays)
        .then(plays => {
          if (!stale() && plays !== state.plays) showRecent(plays, $('rows').childElementCount);
          return plays;
        }) : undefined;
    // Keep history, calibration and export usable if only the optional
    // five-skill module failed to download. Retry on the next snapshot.
    if (dan5) return dan5(state, view, () => partial);
    $('dan5').hidden = true;
    if (!state.matched) return view;
    return import('./v5-dan5-panel.js?v=20270101b').then(({createDan5Panel}) => {
      if (ticket !== revision) return;
      dan5 = createDan5Panel(context);
      return dan5(state, view, () => partial);
    }).catch(() => {
      if (ticket !== revision) return;
      $('dan5-details').hidden = true;
      $('dan5-error').hidden = false;
      $('dan5').hidden = false;
    });
  };
}
