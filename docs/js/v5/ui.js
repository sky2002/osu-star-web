import { paintSky } from './skyline.js';
import { V5WorkerClient } from './worker-client.js?v=20270101b';
import { openProfileStore } from './profile-store.js?v=20270101b';
import { AXES, DEFAULT_PARAMS, needsSolverUpgrade, normalizeParams, SOLVER_VERSION } from './personal-predictor.js';
import { fetchCachedBytes } from './wasm-loader.js';

export const $ = id => document.getElementById(id);
export const signed = n => Math.abs(n) < .005 ? '0.00' : (n > 0 ? '+' : '') + n.toFixed(2);
export const starTier = n => !Number.isFinite(n) ? '' : n >= 9 ? 'extreme' : n >= 6.5 ? 'high' : n >= 4 ? 'mid' : 'low';

// Both views use a zero-centred bar. Each chart supplies its own unit and scale.
export function paintBar(bar, value, max) {
  const fill = bar.firstElementChild;
  fill.className = value > 0 ? 'pos' : value < 0 ? 'neg' : '';
  fill.style.width = Math.abs(value) / max * 50 + '%';
  return fill.className;
}
export const el = (tag, text, css) => {
  const node = document.createElement(tag);
  node.textContent = text;
  if (css) node.className = css;
  return node;
};
const paths = {
  sun: 'M17 12a5 5 0 11-10 0 5 5 0 0110 0ZM12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5M18.5 18.5L20 20M4 20l1.5-1.5m13-13L20 4',
  moon: 'M21 14A9.3 9.3 0 0110 3 9.4 9.4 0 1021 14ZM18 3v5m-2.5-2.5h5',
  help: 'M22 12a10 10 0 11-20 0 10 10 0 0120 0ZM9 9a3 3 0 116 0c0 2.4-3 2.3-3 4.5M12 17h.01',
  drop: 'M8 18H6A5 5 0 016 8a6.5 6.5 0 0112.6 1A4.6 4.6 0 0118 18h-2m-4 3V10m-4 4 4-4 4 4',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  axes: 'M12 2v20M12 5H4v3h8m0 3h8v3h-8m0 3H7v3h5',
  folder: 'M2 18V6a2 2 0 012-2h5l2 3h9a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2Z M2 10h20',
  upload: 'M3 15v4a2 2 0 002 2h14a2 2 0 002-2v-4M12 15V3m-5 5 5-5 5 5',
  download: 'M3 15v4a2 2 0 002 2h14a2 2 0 002-2v-4M12 3v12m-5-5 5 5 5-5',
  shield: 'M12 2 3 6v6q0 5.5 9 10 9-4.5 9-10V6ZM8 12l3 3 5-6',
  search: 'M18 10a8 8 0 11-16 0 8 8 0 0116 0Zm-2 6 6 6',
  star: 'm12 2 3.1 6.3 7 .98-5.1 4.96 1.23 7-6.23-3.3-6.23 3.3 1.23-7L1.9 9.28l7-.98Z',
  speed: 'M3 18A10 10 0 1121 18ZM12 14l5-6M6 12l1 1M10 8l1 1',
  pulse: 'M1 12h5l3-9 5 18 3-9h6',
  target: 'M22 12a10 10 0 11-20 0 10 10 0 0120 0Zm-4.5 0a5.5 5.5 0 11-11 0 5.5 5.5 0 0111 0zm-5.5 0h.1',
  pen: 'M3 21l5-1L21 7l-4-4L4 16Zm11-15 4 4',
  database: 'M21 5a9 3 0 11-18 0 9 3 0 1118 0ZM3 5v14a9 3 0 0018 0V5M3 12a9 3 0 0018 0',
  layers: 'm2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  tune: 'M3 7h10m4 0h4M3 17h3m4 0h11M13 5h4v4h-4zM6 15h4v4H6z',
  user: 'M16 8a4 4 0 11-8 0 4 4 0 018 0ZM4 21v-1a8 6 0 0116 0v1',
  file: 'M5 2h9l5 5v15H5ZM14 2v6h5M9 12h6M9 16h6',
  clock: 'M22 12a10 10 0 11-20 0 10 10 0 0120 0Zm-10-6v6l4 2',
  music: 'M9 18a3.6 3 0 11-7 0 3.6 3 0 017 0V6l12-3v12a3.6 3 0 11-7 0 3.6 3 0 017 0M9 10l12-3',
  notes: 'M4 5v14M9 8v8M14 2v20M19 5v14',
};
export function icon(name) {
  return `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="${name==='star'?'currentColor':'none'}" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${paths[name]}"/></svg>`;
}

export function download(name, data) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], {type:'application/json'}));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
export function notice(text = '', error = false) {
  $('status').textContent = text;
  $('status').hidden = !text;
  $('status').classList.toggle('warn', error);
}

// Local hits stay selectable while the directory retries. Append new buttons
// without replacing an existing selection or stealing its keyboard focus.
export function createChartSearch(client, input, menu, {dialog, buttonFor, empty, footer}) {
  const localScope = dialog ? 'entry-local' : 'search';
  const directoryScope = dialog ? 'entry-directory' : 'catalogSearch';
  const limit = dialog ? 12 : 25;
  let timer, revision = 0;
  function closeResults() {
    clearTimeout(timer);
    revision++;
    menu.hidden = true;
    input.setAttribute('aria-expanded','false');
    client.cancel(localScope);
    client.cancel(directoryScope);
  }
  function search() {
    closeResults();
    const query = input.value.trim(), rev = revision;
    if (!query) return;
    menu.hidden = false;
    input.setAttribute('aria-expanded','true');
    const pending = el('p','正在搜索…');
    menu.replaceChildren(pending);
    const current = () => rev === revision && input.value.trim() === query &&
      (!dialog || dialog.open) && pending.parentElement === menu;
    timer = setTimeout(async () => {
      const local = client.search(query,{scope:localScope,limit}).catch(() => null);
      const directory = client.search(query,{
        scope:directoryScope, catalog:true, withCurve:true, limit, throwOnFailure:true,
      }).catch(() => null);
      const seen = new Set();
      function append(rows) {
        for (const chart of rows) {
          if ((dialog && chart.chartId === 'example') || seen.has(chart.md5)) continue;
          seen.add(chart.md5);
          pending.before(buttonFor(chart));
        }
      }
      const localRows = await local;
      if (!current()) return;
      if (localRows) append(localRows);
      pending.textContent = '正在搜索目录…';
      const rows = await directory;
      if (!current()) return;
      if (rows) append(rows);
      pending.remove();
      if (!rows || !localRows) {
        const retry = el('button','重新搜索');
        retry.type = 'button';
        retry.onclick = event => { event.stopPropagation(); search(); };
        const message = localRows ? '谱面目录没下载成功，只搜了本机的谱。联网后可以再试一次。'
          : '本机谱面搜索失败，请重试或刷新页面。';
        menu.append(el('p',message), retry);
      } else {
        if (!seen.size) menu.append(el('p',empty));
        if (footer) menu.append(el('p',footer));
      }
    },160);
  }
  input.oninput = search;
  return {search, closeResults};
}

export function pickFiles(button, input, handler) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (files.length) handler(files);
  };
}

// Folder picks and dragged entries have different path properties. Only
// allow renamed databases and backups when explicitly picked as files.
export function acceptHistoryFile({name, fullPath, webkitRelativePath}) {
  const path = fullPath || webkitRelativePath;
  if (path && /(?:^|[\\/])__MACOSX[\\/]|\.realm\.management[\\/]/i.test(path)) return false;
  if (/\.realm\.(?:lock|note|management)\b/i.test(name)) return false;
  if (/^client(?:_\d+)?\.realm$/i.test(name)) return true;
  if (/\.realm(?:\.(?:bak|backup))?$/i.test(name)) return !path;
  return !name.includes('.') || /^(?:scores\.db|.*\.(?:osu|osz|osr|osb|zip|json))$/i.test(name);
}

function choosePlayer(players, warning, {owner, count, details, preselected} = {}) {
  const dialog = $('choose');
  const box = $('players');
  $('choose-owner').textContent = owner ? `当前档案「${owner}」· ${count} 局` : '';
  $('choose-warning').textContent = warning || '';
  $('choose-mode').hidden = !owner;
  $('choose-merge').checked = true;
  box.replaceChildren();
  const checks = players.map(({name, count}, i) => {
    const {source, userId} = details?.get(name) ?? {};
    const label = el('label', '', 'row'), input = el('input');
    input.type = 'checkbox';
    input.value = name;
    input.checked = preselected ? preselected.has(name) : i === 0;
    const who = el('span', name);
    if (userId && name !== 'osu! #' + userId) who.append(el('small', ' #' + userId));
    label.append(input, who);
    if (source) label.append(el('small', source, 'badge'));
    label.append(el('b', count + ' 局'));
    box.append(label);
    return input;
  });
  function update() {
    const n = checks.filter(c => c.checked).length;
    const total = players.reduce((sum, p, i) => sum + (checks[i].checked ? p.count : 0), 0);
    $('choose-total').textContent = `已选 ${n} 个账号 · 共 ${total} 局`;
    $('choose-confirm').disabled = !n;
  }
  box.onchange = update;
  for (const id of ['choose-all', 'choose-none']) $(id).onclick = () => {
    for (const input of checks) input.checked = id === 'choose-all';
    update();
  };
  update();
  return new Promise(resolve => {
    let choice;
    $('choose-confirm').onclick = () => {
      const names = checks.filter(c => c.checked).map(c => c.value);
      if (!names.length) return;
      choice = {players:names, mode:owner && $('choose-replace').checked ? 'replace' : 'merge'};
      dialog.close();
    };
    dialog.onclose = () => {
      box.replaceChildren();
      box.onchange = dialog.onclose = null;
      for (const id of ['choose-all', 'choose-none', 'choose-confirm']) $(id).onclick = null;
      $('choose-owner').textContent = $('choose-warning').textContent = '';
      resolve(choice);
    };
    dialog.showModal();
    box.scrollTop = 0;
  });
}

function wireTheme() {
  const button = $('theme');
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => root.dataset.theme === 'dark' || (root.dataset.theme !== 'light' && system.matches);
  function reflect() {
    const dark = isDark();
    button.title = dark ? '切换到浅色主题' : '切换到深色主题';
    button.setAttribute('aria-label', button.title);
    button.innerHTML = icon(dark ? 'sun' : 'moon');
  }
  button.onclick = () => {
    root.dataset.theme = isDark() ? 'light' : 'dark';
    try { localStorage.setItem('v5-theme', root.dataset.theme); } catch { /* Session only. */ }
    reflect();
  };
  window.addEventListener('storage', e => {
    if (e.key === 'v5-theme' || e.key === null) {
      root.dataset.theme = e.newValue || '';
      reflect();
    }
  });
  window.addEventListener('pageshow', e => {
    if (e.persisted) {
      try { root.dataset.theme = localStorage.getItem('v5-theme') || ''; } catch { return; }
      reflect();
    }
  });
  system.addEventListener('change', reflect);
  reflect();
}

function shell(journal, pp) {
  const home = journal || pp ? '../' : './';
  const history = journal ? './' : home + 'tizhi/';
  $('header').innerHTML = `<div class="wrap row">
    <a class="brand" href="${home}"><span class="mark" aria-hidden="true"><b></b><b></b><b></b><b></b></span>四轨星图<span class="version">V5</span></a>
    <nav aria-label="主导航"><a href="${home}" ${journal||pp?'':'aria-current="page"'}>谱面评星</a>
    <a href="${history}" ${journal?'aria-current="page"':''}>四轨手记</a>
    <a href="${pp ? './' : home+'pp/'}" ${pp?'aria-current="page"':''}>PP 推荐</a></nav>
    <button data-profile class="account"><i data-icon="user"></i><span id="account">个人档案</span></button>
    <button id="theme" aria-label="切换主题"></button>
  </div>`;
  wireTheme();
  document.querySelector('footer').innerHTML = `
    <span>osu!mania 4K · V5${journal ? ' · <a href="./legacy.html">旧版四轨手记</a>' : ''}</span>
    <span class="row"><i data-icon="shield"></i>本地计算不上传 · <span id="storage">档案只存在当前浏览器</span></span>`;
  document.body.insertAdjacentHTML('beforeend', `
    <div id="drop" hidden><div class="row"><i data-icon="drop"></i>松开即可导入本地文件</div></div>
    <input type="file" multiple hidden accept=".realm,.realm.bak,.realm.backup,.osr,.json,.db,.zip,.osu,.osz,.osb" id="history-files">
    <input type="file" multiple webkitdirectory hidden id="history-folder-files">
    <dialog id="profile">
      <div class="row heading"><h2>个人档案</h2><button class="close" data-close aria-label="关闭">×</button></div>
      <p id="owner"></p>
      <p class="muted" id="local-info"></p>
      <div class="actions">
        <button class="primary" data-history>导入成绩</button>
        <button id="history-folder"><i data-icon="folder"></i>选文件夹</button>
        ${journal||pp?`<a class="button" href="${home}#manual">手填准度</a>`:'<button id="shortcut">手填准度</button>'}
      </div>
      <p class="small muted">支持 stable 的 scores.db、退出 lazer 后的 client.realm，以及 .osr 回放、成绩 JSON 或采集包 ZIP；也能直接选游戏目录，把 Songs/ 或 files/ 里的原谱一起导进来。</p>
      <p class="small muted">导出的匿名档案只含估算参数和历史巅峰（星数与月份），不含账号名、谱面和成绩明细。</p>
      <button id="export" data-export disabled><i data-icon="download"></i>导出给 tosu（匿名 profile.json）</button>
      <div class="row manage"><a href="${journal ? home : history}">${journal ? '查看谱面评星' : '查看四轨手记'} ↗</a><button class="text warn" id="clear">清空档案 / 换号</button></div>
      <p class="warn" id="profile-status" role="status"></p>
    </dialog>
    <dialog id="confirm-clear"><h2>清空本机档案？</h2><p>会删掉当前浏览器里所有 V5 成绩、档案和本地算星缓存，三个页面同步清空，删了找不回来。</p>
      <div class="actions"><button data-close>取消</button><button id="erase" class="warn">确认清空</button></div>
    </dialog>
    <dialog id="choose" aria-labelledby="choose-title"><div class="row heading"><h2 id="choose-title">选择要导入的账号</h2><button class="close" data-close aria-label="取消">×</button></div>
      <p id="choose-owner"></p>
      <p class="muted small">请只勾选你自己的号，别把别人的成绩混进来。官服、私服，或者 stable 和 lazer 的号可以勾到一起算。</p>
      <p class="warn small" id="choose-warning"></p>
      <div id="players" role="group" aria-label="文件中的账号"></div>
      <div class="row choose-tools"><button class="text" id="choose-all">全选</button><button class="text" id="choose-none">取消全选</button>
        <span id="choose-total" role="status"></span></div>
      <div id="choose-mode" role="radiogroup" aria-label="如何处理当前档案" hidden>
        <label class="row"><input type="radio" name="choose-mode" id="choose-merge" value="merge" checked><span>合并到当前档案<small>把选中的账号和现有成绩算到一起</small></span></label>
        <label class="row"><input type="radio" name="choose-mode" id="choose-replace" value="replace"><span>替换现有档案<small class="warn">清掉旧记录，只留这次选的号</small></span></label>
      </div>
      <div class="actions"><button data-close>取消</button><button id="choose-confirm" class="primary" disabled>确认导入</button></div>
    </dialog>`);
  for (const i of document.querySelectorAll('[data-icon]')) i.outerHTML = icon(i.dataset.icon);
  for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
  paintSky(document.querySelector('.sky'));
}

// All pages use the same model key. A changed calibration must never reuse a
// profile fit with different coefficients, even under the same public label.
async function calibration() {
  const url = new URL('./model/frozen_v5_plugin_params.json', import.meta.url);
  const key = 'e86e7802cd6ab1f8ab5c9a27a84062ccbd4bca3e47a98add928f80cc581980f2';
  try {
    const bytes = await fetchCachedBytes(url, {version:'future-plugin-v5-r1',sha256:key});
    const raw = JSON.parse(new TextDecoder().decode(bytes));
    if (raw.weights_sha256 !== 'da70da5a76bb01d3ec0caa6c230723e55676fc82a4dd4348d6ba640fa9537591'
      || !AXES.every((axis,i) => raw.axes[i] === axis)) {
      throw new Error('预测参数与当前 s17 版本不相符');
    }
    return {params:normalizeParams(raw),key};
  } catch {
    notice('个人预测参数加载失败，暂时切到备用预览模式，不影响你原来的 V5 档案。',true);
  }
  return {params:DEFAULT_PARAMS, key:'future-plugin-r1'};
}

export async function setup({journal = false, pp = false, deferCatalog = false, onState, onDrop, getCharts, onCharts}) {
  shell(journal, pp);
  let client;
  const warning = $('catalog-warning'), retryButton = $('catalog-retry');
  let workerFailed = false;
  function offerReload() {
    const button = retryButton ?? el('button','','text');
    button.type = 'button';
    button.textContent = '刷新页面';
    button.disabled = false;
    button.onclick = () => location.reload();
    if (warning) {
      warning.replaceChildren('算星功能没能正常运行，请检查网络后刷新页面。', button);
      warning.hidden = false;
    } else $('status').append(' ', button);
  }
  function getClient() {
    if (!client) {
      client = new V5WorkerClient();
      client.onCatalogReady = () => { if (warning && !workerFailed) warning.hidden = true; };
      // A dead worker also held any locally opened charts. A catalog-only
      // retry cannot restore that state, so offer an actual page reload.
      client.onWorkerFailure = () => {
        workerFailed = true;
        if (!warning || $('match-retry') || $('rate-retry') || $('linked-retry'))
          notice('算星功能没能正常运行，请联网后刷新页面。', true);
        offerReload();
      };
    }
    return client;
  }
  // PP already loads its own NM list on startup. Other pages reuse the
  // chart worker for search and imports. Never hold up the page or the form.
  async function preload() {
    if (retryButton) retryButton.disabled = true;
    try {
      await getClient().preloadCatalog();
    } catch (error) {
      if (error.name === 'AbortError') return;
      if ($('match-retry') || workerFailed) return;
      if (warning) warning.hidden = false;
      else notice('谱面目录没下载成功，请检查网络后刷新页面。', true);
    } finally {
      if (retryButton) retryButton.disabled = false;
    }
  }
  if (!pp && typeof Worker !== 'undefined') {
    if (retryButton) retryButton.onclick = preload;
    if (!deferCatalog) void preload();
  }
  const {params, key} = await calibration();
  const store = await openProfileStore({modelVersion:'s17-da70da5a/' + key});
  let revision = 0, latestRefresh, busy = false;
  const local = store.persistent ? '数据只存在当前浏览器，不会上传；评星、手记、PP 推荐共用这份档案。'
    : '当前浏览器禁用了本地存储（如无痕模式），关掉页面后数据会清空，也无法跨页同步。';
  $('local-info').textContent = local;
  if (!store.persistent) $('storage').textContent = local;
  if (key === 'future-plugin-r1') $('storage').append(' · 个人预测暂用备用参数');
  const context = {store, params, get client() { return getClient(); },
    choosePlayer, reviewIdConflicts:true, onProgress: msg => notice(msg)};
  // A save notification can supersede the initial read. Keep setup waiting
  // until the latest snapshot has actually reached onState.
  function refresh() {
    latestRefresh = readState(++revision);
    return latestRefresh;
  }
  async function readState(rev) {
    // Use the very rows that validated the slot. Cached stores expose only
    // the two separate reads.
    const history = store.getSnapshot ? store.getSnapshot() :
      Promise.all([store.getProfile(), store.listPlays()]).then(([profile, plays]) => ({profile, plays}));
    const [player, accounts, {profile, plays}] = await Promise.all([store.getPlayer(), store.getAccounts?.(), history]);
    if (rev !== revision) return latestRefresh;
    const upgrade = store.solverIsolation === SOLVER_VERSION &&
      (profile?.solverVersion === 'stale-plays' || needsSolverUpgrade(profile, {isolated:true}));
    // Older previews could fit imported plays without an object count. Check
    // their cached counts locally before displaying or exporting that fit.
    if ((rev === 1 || upgrade) && plays.some(p => p.source !== 'manual' && p.rating && !p.verifiedTotal)) {
      const {refreshHistory} = await import('../../tizhi/js/v5-import.js?v=20270101b');
      await refreshHistory({store, params, verifyCounts:true});
      return rev === revision ? refresh() : latestRefresh;
    }
    if (upgrade && plays.some(p => p.rating)) {
      try {
        const {upgradeProfile} = await import('../../tizhi/js/v5-import.js?v=20270101b');
        const updated = await upgradeProfile({store, params});
        if (rev !== revision) return latestRefresh;
        if (updated) return refresh();
      } catch (error) {
        // A blocked worker or failed write must not hide the existing profile.
        console.warn('V5 profile upgrade deferred', error);
        if (rev !== revision) return latestRefresh;
      }
    }
    const total = plays.length, matched = profile?.count ?? 0;
    $('owner').textContent = (player || (total ? '本机手填' : '尚未建档')) + ' · 已匹配 ' + matched + ' / ' + total + ' 局';
    $('account').textContent = player || (total ? '我的档案' : '个人档案');
    $('account').parentElement.classList.toggle('connected', !!matched);
    const names = accounts?.map(a => a.name + (a.suffix || '')).join('、');
    $('owner').title = $('account').parentElement.title = accounts?.length > 1
      ? names + ' · 已匹配 ' + matched + ' / ' + total + ' 局' : $('owner').textContent;
    if (journal) $('name').title = names || '';
    $('account').parentElement.setAttribute('aria-label', '个人档案，' + $('owner').textContent);
    for (const b of document.querySelectorAll('[data-export]')) b.disabled = !matched;
    const incomplete = plays.filter(p => p.incomplete).length;
    onState({player, profile, plays, total, matched, incomplete, pending:total-matched-incomplete, params,
      hasAxes:plays.some(p=>p.rating?.v)});
  }
  async function history(files, retry = false) {
    if (busy) return notice('上一批成绩还没读完，稍等一下。');
    busy = true;
    notice('正在本地读取成绩…');
    try {
      const api = await import('../../tizhi/js/v5-import.js?v=20270101b');
      const options = {...context, charts:getCharts?.() ?? []};
      const outcome = await (retry ? api.refreshHistory(options) : api.importHistory(files, options));
      if (outcome.importedCharts?.length) onCharts?.(outcome.importedCharts);
      await refresh();
      const text = outcome.total ? '已匹配 ' + outcome.matched + ' / ' + outcome.total + ' 局'
        : '已读入 ' + outcome.importedCharts.length + ' 张谱面，接着拖入成绩文件或回放即可。';
      if (outcome.workerFailed || workerFailed) {
        notice([text, ...outcome.warnings].join(' '), true);
        offerReload();
      } else if (outcome.catalogFailed && outcome.pending > 0) {
        if (warning) warning.hidden = true;
        const [reason, ...other] = outcome.warnings;
        notice(text + '。' + reason, true);
        const button = el('button', '重新匹配', 'text');
        button.id = 'match-retry';
        button.type = 'button';
        button.onclick = () => history([], true);
        $('status').append(' ', button);
        if (other.length) {
          const more = el('details', '');
          more.append(el('summary','查看其他导入提示'), ...other.map(note => el('p', note)));
          $('status').append(more);
        }
      } else notice([text, ...outcome.warnings].join(' '), outcome.catalogFailed);
    } catch (err) { notice(err.name === 'AbortError' ? '导入已取消' : err.message, true); }
    finally { busy = false; }
  }
  for (const b of document.querySelectorAll('[data-profile]')) b.onclick = () => {
    $('profile-status').textContent = '';
    $('profile').showModal();
  };
  for (const b of document.querySelectorAll('[data-history]')) b.onclick = () => {
    $('profile').close();
    $('history-files').click();
  };
  $('history-folder').onclick = () => {
    $('profile').close();
    $('history-folder-files').click();
  };
  for (const id of ['history-files', 'history-folder-files']) $(id).onchange = e => {
    const files = Array.from(e.target.files).filter(acceptHistoryFile);
    const picked = e.target.files.length;
    e.target.value = '';
    if (files.length) history(files);
    else if (picked) notice('没找到能导入的文件，请选择 scores.db、client.realm 或含成绩的文件夹。', true);
  };
  for (const b of document.querySelectorAll('[data-export]')) b.onclick = async () => {
    try { download('profile.json', await store.exportProfile()); }
    catch (err) { if ($('profile').open) $('profile-status').textContent = err.message; else notice(err.message,true); }
  };
  $('clear').onclick = () => {
    if (busy) { $('profile-status').textContent = '上一批还在导入，等一下再清。'; return; }
    $('confirm-clear').showModal();
  };
  $('erase').onclick = async () => {
    $('confirm-clear').close();
    try {
      await store.clear();
      $('profile').close();
      notice('本机档案已清空。');
    } catch (err) { $('profile-status').textContent = err.message; }
  };
  store.subscribe(() => refresh().catch(err => notice(err.message,true)));
  // Also resync when BroadcastChannel is unavailable or returning from bfcache.
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  if (!globalThis.BroadcastChannel) window.addEventListener('focus', refresh);
  document.addEventListener('dragover', e => {
    if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); $('drop').hidden = false; }
  });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').hidden = true; });
  document.addEventListener('drop', e => {
    e.preventDefault();
    $('drop').hidden = true;
    const files = [...e.dataTransfer.files];
    if (journal || pp || files.some(f => /\.(zip|db|osr|json|realm(?:\.(bak|backup))?)$/i.test(f.name))) history(files);
    else Promise.resolve(onDrop(e.dataTransfer)).catch(err => notice(err.message,true));
  });
  await refresh();
  return Object.assign(context, {history, refresh});
}
