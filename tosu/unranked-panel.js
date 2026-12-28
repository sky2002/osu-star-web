// Directory permission lives only for this action. A stale chooser must never
// supply files to another account, a newer import or a disabled panel.
export function createUnrankedPanel({ send, busy, message }) {
  const $ = id => document.getElementById(id);
  const panel = $('unranked'), pick = $('scanPick'), stop = $('scanStop'), files = $('scanFiles');
  const scope = $('scanOptions'), all = $('scanAll'), threads = $('scanThreads');
  const report = $('scanReport'), bar = $('scanProgress'), status = $('scanStatus');
  let session = 0, fallback, selected, kind, running = false, preparing = false, native = true;

  function controls() {
    const complete = selected && !selected.missing && !selected.custom;
    scope.disabled = threads.disabled = running;
    pick.disabled = running || (complete && !all.checked);
    stop.hidden = !running;
    stop.disabled = false;
    const path = kind === 'lazer' ? 'files/' : 'Songs/';
    $('scanNote').textContent = complete && !all.checked
      ? '已匹配全部候选成绩。选择第二项可继续缓存未打过的谱面。'
      : '请选择 ' + path + ' 目录。仅读取本次授权的文件，' +
        (all.checked ? '额外缓存未收录谱的原速星数。' : '随时可停止并保留已算结果。') +
        '完成或停止后自动应用至当前账号。';
  }
  scope.onchange = controls;

  function reset() {
    session++;
    selected = fallback = null;
    preparing = running = false;
    files.value = '';
    panel.hidden = report.hidden = true;
    $('scanPlayed').checked = true;
    controls();
  }
  function show(item, dbKind, cacheFailed = false) {
    kind = dbKind;
    selected = item;
    panel.hidden = !item || !(item.missing || item.custom || item.unranked || item.refined);
    if (panel.hidden) return;
    $('unrankedCount').textContent = item.missing
      ? '还有 ' + item.missing + ' 局未收录（Unranked）谱面的成绩没算进来'
      : item.custom ? '有 ' + item.custom + ' 局改速成绩可以补算原谱' : '本地未收录谱补算';
    const hints = [];
    if (item.missing && kind === 'stable') hints.push('stable 成绩库没记录具体键数，读一下原谱才能确认是不是 4K。');
    if (item.custom) hints.push('有 ' + item.custom + ' 局改速成绩目前是估算的，补算原谱后会换成实算星数。');
    if (item.unranked + item.refined && report.hidden) hints.push('已复用本地缓存 ' + (item.unranked + item.refined) + ' 局。');
    if (cacheFailed) hints.push('浏览器缓存受限。');
    hints.push('跳过非原生 4K、SV 和故事板谱。');
    $('unrankedHint').textContent = hints.join('');
    controls();
  }
  function begin(request) {
    if (session !== request.id || !selected || running || pick.disabled) return false;
    running = true;
    busy(true);
    controls();
    report.hidden = false;
    bar.removeAttribute('value');
    status.textContent = '正在本机定位谱面…';
    message('正在为「' + selected.name + '」补算本地星数…');
    return true;
  }
  function start(source, request) {
    preparing = false;
    try {
      send({ type: 'scan', source, name: selected.name, all: request.all, threads: request.threads });
    } catch {
      running = false;
      busy(false);
      controls();
      report.hidden = true;
      native = false;
      message('此浏览器无法传递目录授权，请再次点击使用兼容选择器。', true);
    }
  }
  pick.onclick = async () => {
    if (running || !selected) return;
    const request = { id: ++session, all: all.checked, threads: Number(threads.value) };
    if (native && typeof globalThis.showDirectoryPicker === 'function') {
      try {
        const dir = await globalThis.showDirectoryPicker({ mode: 'read' });
        if (begin(request)) start(dir, request);
        return;
      } catch (error) {
        if (request.id !== session || error?.name === 'AbortError') return;
        native = false;
        message('目录授权不可用，请用兼容选择器选择同一目录。');
      }
    }
    fallback = request;
    files.click();
  };
  files.onchange = async () => {
    const request = fallback;
    fallback = null;
    const list = files.files;
    if (!request || !list.length || !begin(request)) return;
    preparing = true;
    // Chromium versions differ in whether structured cloning retains
    // webkitRelativePath. Carry it explicitly for sibling .osb checks.
    const source = { files: [], paths: [] };
    for (let i = 0; i < list.length; i++) {
      if (i && i % 4096 === 0) {
        status.textContent = '正在整理目录 ' + i + ' / ' + list.length;
        await new Promise(resolve => setTimeout(resolve, 0));
        if (session !== request.id) return;
      }
      const file = list[i];
      if (kind === 'stable' && !/\.os[ub]$/i.test(file.name)) continue;
      source.files.push(file);
      source.paths.push(file.webkitRelativePath);
    }
    files.value = '';
    start(source, request);
  };
  stop.onclick = () => {
    if (!running) return;
    if (preparing) {
      session++;
      preparing = running = false;
      files.value = '';
      report.hidden = true;
      busy(false);
      controls();
      message('已停止整理目录，原档案已保留。');
      return;
    }
    send({ type: 'stop' });
    stop.disabled = true;
    status.textContent = '正在停止并合并已算结果…';
  };

  function progress(stats, done = false) {
    if (!running) return;
    const { target, resolved, scanned, computed, cached, filtered, errors, cacheFailed, stopped } = stats;
    if (done && !stopped) { bar.max = 1; bar.value = 1; }
    else if (target) { bar.max = target; bar.value = resolved; }
    else if (done) { bar.max = 1; bar.value = 0; }
    else bar.removeAttribute('value');
    const parts = [done ? stopped ? '已停止' : '补算完成' : '补算中', '已检查 ' + scanned + ' 个文件',
      '实算 ' + computed + (target ? ' / ' + target : '') + ' 项'];
    if (cached) parts.push('命中缓存 ' + cached + ' 项');
    if (filtered) parts.push('过滤 ' + filtered + ' 项');
    if (errors) parts.push('读取或计算失败 ' + errors + ' 项');
    if (computed) parts.push(stats.speed.toFixed(1) + ' 项/秒');
    else if (scanned) parts.push(stats.scanSpeed.toFixed(1) + ' 文件/秒');
    if (computed) parts.push('最近 ' + stats.lastStar.toFixed(2) + '★（' + stats.lastRate + '×）');
    if (cacheFailed) parts.push('缓存受限，部分结果仅本次有效');
    status.textContent = parts.join(' · ');
    if (done) {
      running = false;
      busy(false);
      controls();
    }
  }
  return { reset, show, progress };
}
