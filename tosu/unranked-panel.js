// Directory permission lives only for this action. A stale chooser must never
// supply files to another account, a newer import or a disabled panel.
export function createUnrankedPanel({ send, busy, message }) {
  const $ = id => document.getElementById(id);
  const panel = $('unranked'), pick = $('scanPick'), stop = $('scanStop'), files = $('scanFiles');
  const scope = $('scanOptions'), all = $('scanAll'), threads = $('scanThreads');
  const report = $('scanReport'), bar = $('scanProgress'), status = $('scanStatus');
  let session = 0, pending, selected, kind, running = false, preparing = false;

  function controls() {
    const complete = selected && !selected.missing && !selected.custom;
    scope.disabled = threads.disabled = running;
    pick.disabled = running || (complete && !all.checked);
    stop.hidden = !running;
    stop.disabled = false;
    const path = kind === 'lazer' ? 'files/' : 'Songs/';
    $('scanNote').textContent = complete && !all.checked
      ? '打过的谱都匹配完了。选第二项可以把目录里没打过的 4K 谱也提前算好存起来。'
      : '选 ' + path + ' 目录就行。浏览器弹窗写着「上传」只是本机读文件，绝不上传；文件多时稍等一下。' +
        (all.checked ? '顺便把没打过的未收录谱也算好存进缓存。' : '中途随时能点停止，算完的会留着。') +
        '算完或停下后会自动更新当前账号。';
  }
  scope.onchange = controls;

  function reset() {
    session++;
    selected = pending = null;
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
    if (cacheFailed) hints.push('浏览器存不了缓存，这次算完的结果关掉页面不会留存。');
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
      message('没能读取这批文件，请重新选择谱面目录。', true);
    }
  }
  // Chromium blocks the handle picker for osu! folders under AppData.
  // Open the directory input directly while the click is still active.
  pick.onclick = () => {
    if (running || !selected) return;
    pending = { id: ++session, all: all.checked, threads: Number(threads.value) };
    files.value = '';
    files.click();
  };
  files.oncancel = () => { pending = null; };
  files.onchange = async () => {
    const request = pending;
    pending = null;
    const list = files.files;
    if (!request) return;
    if (!list.length) return message('所选目录为空，请重新选择。', true);
    if (!begin(request)) return;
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
