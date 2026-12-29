import { AXES, DEFAULT_PARAMS, JACK_DESCRIPTION } from './predictor.js';
import { playerName } from './score.js';
import { localStore } from './storage.js';
import { listen } from './connection.js';
import { createPreview } from './preview.js';
import { createDbPanel } from './db-panel.js';
import { createCalibrationPanel } from './calibration-panel.js';
import { activeProfile, configure, settings, parseProfile, directoryProfile, directoryBinding, useProfile,
  downloadText, isProfileChange, PROFILE_LIMIT } from './profiles.js';

const $ = id => document.getElementById(id);
const store = localStore();
const bind = directoryBinding(store);
const preview = createPreview($('preview'), $('preview-mode'), store);
const database = createDbPanel({ store, refresh });
const calibration = createCalibrationPanel({ store, refresh, preview });
const switches = ['showPrediction', 'autoRecord', 'showCurve', 'precisionMode'];
let owner = '', player, profile, file, close, playing = false;

const themeKey = 'osu-star-tosu|v5|appearance';
const root = document.documentElement;
const saved = store.get(themeKey);
root.dataset.theme = saved === 'light' || saved === 'dark' ? saved :
  matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
$('theme').onclick = () => {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  store.set(themeKey, root.dataset.theme);
};

for (const sky of ['dark', 'bright']) $(sky).onclick = () => {
  document.querySelector('.scene').dataset.sky = sky;
  for (const id of ['dark', 'bright']) $(id).setAttribute('aria-pressed', String(id === sky));
};

function cardUrl(directory = false) {
  const url = new URL('./index.html', location.href);
  if (directory) url.searchParams.set('profile', '1');
  url.searchParams.set('curve', $('showCurve').checked ? '1' : '0');
  return url.href;
}

let copyTimer;
$('copy').onclick = async () => {
  const url = cardUrl();
  const label = $('copy').querySelector('span');
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(url);
    $('address').hidden = true;
    label.textContent = '已复制 OBS 地址';
  } catch {
    // Clipboard access may be disabled in CEF and on non-secure LAN hosts.
    $('address').hidden = false;
    $('address').value = url;
    $('address').select();
    label.textContent = '地址已选中，请手动复制';
  }
  copyTimer = setTimeout(() => { label.textContent = '复制 OBS 地址'; }, 2500);
};

function message(text, error = false) {
  $('message').textContent = text;
  $('message').classList.toggle('error', error);
}

// Same 1.00× catalogue standard deviations as the journal. Display only.
const V_DISPLAY_SD = [0.5061, 0.1912, 0.3886, 0.1879];
function showAxes() {
  const toStar = DEFAULT_PARAMS?.star_field === 'star_pub' ? 1 : DEFAULT_PARAMS?.pub_scale_a;
  const stars = player && DEFAULT_PARAMS ? V_DISPLAY_SD.map((sd, i) => player.u[i] * sd * toStar) : [];
  const max = Math.max(.03, ...stars.map(Math.abs));
  $('axes').replaceChildren(...AXES.map((label, i) => axis(label, i, stars[i], max)));
}

function axis(label, i, v, max) {
  const row = document.createElement('div');
  row.className = 'axis';
  const name = document.createElement('span');
  name.textContent = label;
  const track = document.createElement('i');
  const fill = document.createElement('span');
  const value = document.createElement('b');
  value.textContent = v == null ? '—' : Math.abs(v) < .005 ? '0.00★' : (v > 0 ? '+' : '') + v.toFixed(2) + '★';
  if (v != null) {
    const u = player.u[i];
    row.title = '原始系数 u = ' + (u > 0 ? '+' : '') + u.toFixed(3);
    if (label === '四连振指') name.title = JACK_DESCRIPTION + '\n' + row.title;
    row.classList.add(v >= 0 ? 'positive' : 'negative');
    fill.style.width = 50 * Math.abs(v) / max + '%';
    fill.style[v >= 0 ? 'left' : 'right'] = '50%';
  }
  track.append(fill);
  row.append(name, track, value);
  return row;
}

function refresh() {
  const opts = settings(store);
  for (const key of switches) $(key).checked = opts[key];
  $('awayDays').value = opts.awayDays;
  $('directory').href = cardUrl(true);
  $('address').value = cardUrl();
  if (!store.persistent || !DEFAULT_PARAMS) {
    $('persistence').textContent = !DEFAULT_PARAMS ? '预测参数加载失败，请检查插件文件。' : '浏览器存储受限，更改仅在当前页面有效。';
    $('persistence').classList.add('error');
  }
  if (playing) {
    database.update({ owner, enabled: opts.precisionMode, playing });
    calibration.update(owner, null, playing);
    $('export').disabled = $('local').hidden = true;
    $('source').textContent = '打歌中，返回选歌后更新档案';
    $('advice').textContent = '';
    profile = player = null;
    showAxes();
    preview.update(opts, player);
    return;
  }
  try { profile = activeProfile(store, owner); }
  catch { profile = { source: 'local', plays: 0 }; message('无法读取本机记录，请检查档案。', true); }
  player = profile.player;
  database.update({ owner, enabled: opts.precisionMode, playing, summary: profile.summary });
  calibration.update(owner, profile, playing);
  const imported = profile.source !== 'local';
  $('export').disabled = !player;
  $('local').hidden = !imported;
  $('source').textContent = !owner ? '登录 osu! 后即可查看当前账号'
    : profile.source === 'database' ? '本地成绩库 · ' + player.n + ' 局样本　/　本机记录 · ' + profile.plays + ' 局'
    : imported ? '匿名档案 · ' + player.n + ' 局样本　/　本机记录 · ' + profile.plays + ' 局'
    : '使用本机记录 · ' + profile.plays + ' 局';
  $('advice').textContent = player
    ? '遇到主打这类键型的常见谱，偏科大约相当于加减多少星。向右擅长，向左偏弱。只影响预计 ACC，谱面星数不变。' + (player.n < 3 ? '局数还少，目前只是初估，多打几局会更稳。' : '')
    : opts.autoRecord ? '保持卡片开启，打完 1–2 局即可查看个人偏科。' : '导入匿名档案或开启自动记局，查看个人偏科。';
  showAxes();
  preview.update({ ...opts, reminder: profile.calibration?.active ? '校准 ' + profile.calibration.samples.length + '/3'
    : profile.away ? '可校准' : '' }, player);
}

function attachDirectory() {
  if (bind(owner, file)) message('已载入插件目录中的匿名档案。');
}

function changeOwner(name, status, live, inPlay = false) {
  $('state').textContent = status;
  $('state').classList.toggle('live', live);
  if (owner === name && playing === inPlay) return;
  playing = inPlay;
  owner = name;
  message('');
  attachDirectory();
  refresh();
}

function connect() {
  close?.();
  preview.frame(null);
  changeOwner('', '正在查找 tosu…', false);
  close = listen({
    offline() {
      preview.frame(null);
      changeOwner('', 'tosu 未连接，正在重试…', false);
    },
    online: () => changeOwner('', 'tosu 已连接 · 等待游戏数据', true),
    frame(data) {
      const name = playerName(data);
      const status = name ? 'tosu 已连接 · ' + name : 'tosu 已连接 · 请先登录 osu!';
      const inPlay = (data.state?.number ?? data.state) === 2;
      preview.frame(data);
      if ($('state').textContent !== status || playing !== inPlay) changeOwner(name, status, true, inPlay);
      calibration.frame(data);
    },
  });
}

async function importFile(input) {
  if (!input) return;
  const target = owner;
  try {
    if (!target) throw new Error('请先连接 tosu 并登录 osu!，再导入当前账号。');
    if (input.size > PROFILE_LIMIT) throw new Error('文件过大，请选择匿名 profile.json。');
    const data = parseProfile(await input.text());
    if (target !== owner) throw new Error('当前账号已变化，请重新选择文件。');
    useProfile(store, target, data);
    configure(store, { precisionMode: false });
    message('档案已用于 ' + target + '，本机成绩仍单独保存。');
    refresh();
  } catch (error) {
    message(error instanceof SyntaxError ? '无法解析 JSON，请重新导出档案。' : error.message, true);
  }
}

for (const key of switches) $(key).onchange = () => {
  configure(store, { [key]: $(key).checked });
  refresh();
};
$('awayDays').onchange = event => {
  const input = event.target;
  if (input.value && input.validity.valid) configure(store, { awayDays: input.valueAsNumber });
  refresh();
};
$('file').onchange = event => {
  importFile(event.target.files[0]);
  event.target.value = '';
};
$('drop').ondragover = event => { event.preventDefault(); $('drop').classList.add('over'); };
$('drop').ondragleave = () => $('drop').classList.remove('over');
$('drop').ondrop = event => {
  event.preventDefault();
  $('drop').classList.remove('over');
  importFile(event.dataTransfer.files[0]);
};
$('local').onclick = () => {
  if (!owner) return;
  useProfile(store, owner, null);
  configure(store, { precisionMode: false });
  message('已切换到本机记录。');
  refresh();
};
$('export').onclick = () => {
  if (!player) return;
  const a = document.createElement('a');
  a.download = 'profile.json';
  a.href = URL.createObjectURL(new Blob([downloadText(player, profile)], { type: 'application/json' }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('connect').onclick = connect;
window.addEventListener('storage', e => { if (isProfileChange(e.key)) refresh(); });
window.addEventListener('pagehide', () => { database.close(); calibration.close(); close(); }, { once: true });
refresh();
connect();
if (new URLSearchParams(location.search).get('profile') === '1') directoryProfile().then(data => {
  file = data;
  attachDirectory();
  refresh();
}).catch(() => message('目录档案读取失败，可在这里直接导入 profile.json。', true));
