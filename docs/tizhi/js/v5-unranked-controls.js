import { $, notice } from '../../js/v5/ui.js?v=20261231j';

const phases = {scan:'扫描目录', compute:'算星中', fit:'更新档案', done:'全部算完', stopped:'已停止'};
const get = name => $('unranked-' + name);

function remaining(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.ceil(seconds);
  if (s < 60) return s + ' 秒';
  if (s < 3600) return Math.floor(s / 60) + ' 分 ' + s % 60 + ' 秒';
  return Math.floor(s / 3600) + ' 小时 ' + Math.floor(s / 60) % 60 + ' 分';
}

// Only the static layout is created here. Never render a directory name,
// a filename or a message from the engine as HTML.
export function controls(context) {
  $('unranked').insertAdjacentHTML('beforeend', `
    <div id="unranked-progress" hidden>
      <div class="row heading">
        <div class="row">
          <strong id="unranked-phase" role="status"></strong>
          <span id="unranked-visited" class="small muted"></span>
        </div>
        <div id="unranked-actions" class="row">
          <button id="unranked-pause">暂停</button>
          <button id="unranked-stop" class="warn">停止</button>
        </div>
      </div>
      <progress id="unranked-meter" aria-label="本地批算进度"></progress>
      <div id="unranked-stats" class="small muted">
        <span>找到 4K 谱 <b id="unranked-found"></b></span>
        <span>已缓存 <b id="unranked-cached"></b></span>
        <span>已算 <b id="unranked-computed"></b></span>
        <span>速度 <b id="unranked-speed"></b> 谱/秒</span>
        <span>预计还要 <b id="unranked-eta"></b></span>
      </div>
      <p id="unranked-skipped" class="small muted"></p>
      <p id="unranked-warnings" class="small warn"></p>
    </div>`);
  const choose = get('choose'), input = get('files'), error = get('error');
  const pending = get('pending'), all = get('all'), progress = get('progress');
  const pause = get('pause'), stop = get('stop'), meter = get('meter');
  const running = get('running');
  let count, active;

  function update(n = count) {
    count = n;
    pending.disabled = all.disabled = !!active;
    const empty = !count && pending.checked;
    choose.disabled = !!active || empty;
    const hint = active ? '随时可以点停止，算完的会留着，下次再选同一目录接着算。'
      : empty ? '目前没有缺星成绩。如果想提前算星，可以选右边「提前算完目录里的未收录 4K 谱」。'
      : '算过的星数会留着，SV 变速谱和故事板谱会自动跳过；只在本地存结果，不复制原谱。';
    get('hint').textContent = hint + (context.store.persistent ? '' : '本地存储不可用，关闭此页后结果将丢失。');
  }
  get('modes').onchange = () => {
    progress.hidden = error.hidden = true;
    update();
  };

  function paint(stats) {
    const {phase, found = 0, visited = 0, computed = 0, cached = 0, total = 0,
      failed = 0, official = 0, invalid = 0, sv = 0, sb = 0, missing = 0, speed, eta} = stats;
    const calculating = phase === 'compute';
    const scanning = phase === 'scan' || (calculating && stats.scanning);
    const interactive = phase === 'scan' || calculating;
    const waiting = interactive && active.barrier, stopping = interactive && active.signal.aborted;
    const label = stopping ? '正在停止' : waiting ? '已暂停'
      : calculating && scanning ? '边扫描边算星' : phases[phase];
    if (get('phase').textContent !== label) get('phase').textContent = label;
    running.hidden = phase === 'done' || phase === 'stopped';
    const count = scanning ? String(computed) : computed + ' / ' + total;
    running.textContent = label + (calculating ? ' · 已算 ' + count : '');
    progress.hidden = false;
    progress.dataset.phase = phase;
    get('actions').hidden = !interactive;
    pause.disabled = stop.disabled = !!stopping;
    pause.textContent = waiting ? '继续' : '暂停';
    get('visited').textContent = `已查看 ${visited} 个文件`;
    meter.max = total || 1;
    if (scanning) meter.removeAttribute('value');
    else meter.value = phase === 'done' ? meter.max : computed + failed;
    get('found').textContent = found;
    get('cached').textContent = cached;
    get('computed').textContent = count;
    get('speed').textContent = !waiting && speed > 0 ? speed.toFixed(2) : '—';
    get('eta').textContent = phase === 'done' ? '0 秒' : calculating && !waiting ? remaining(eta) : '—';
    const notes = [`跳过官方目录 ${official}`, `SV ${sv}`, `故事板 ${sb}`];
    if (invalid) notes.push('非 4K 或无效文件 ' + invalid);
    if (phase === 'done') {
      if (missing) notes.push('未找到原谱 ' + missing);
      if (!found && !cached && !official) notes.push('未发现原生 4K 谱，请检查所选目录。');
    }
    if (failed) notes.push('计算失败 ' + failed);
    if (phase === 'stopped') notes.push('已保留本次结果');
    get('skipped').textContent = notes.join(' · ');
    get('warnings').textContent = stats.warnings?.join(' ') ?? '';
  }

  function resume() {
    active.resume?.();
    active.barrier = active.resume = null;
  }
  pause.onclick = () => {
    if (active.barrier) resume();
    else active.barrier = new Promise(resolve => { active.resume = resolve; });
    paint(active.stats);
  };
  stop.onclick = () => {
    active.controller.abort();
    resume();
    paint(active.stats);
  };
  context.store.subscribe(({type, replaced}) => {
    if (type !== 'clear' && !replaced) return;
    if (active) {
      active.cleared = true;
      active.controller.abort();
      resume();
    }
    progress.hidden = running.hidden = error.hidden = true;
  });

  function fail(message) {
    error.textContent = message;
    error.hidden = false;
  }

  async function run(source) {
    if (active || choose.disabled) return;
    const controller = new AbortController(), signal = controller.signal;
    active = {controller, signal, stats:{phase:'scan'}};
    if ($('status').textContent.startsWith('已匹配 ')) notice();
    error.hidden = true;
    update();
    paint(active.stats);
    try {
      const {runUnranked} = await import('./v5-unranked.js?v=20261231j');
      signal.throwIfAborted();
      const result = await runUnranked(source, {
        store:context.store, params:context.params, mode:pending.checked ? 'pending' : 'all', signal,
        async checkpoint() {
          while (active.barrier) await active.barrier;
          signal.throwIfAborted();
        },
        onProgress(stats) {
          if (active.cleared || stats.phase === 'done' || stats.phase === 'stopped') return;
          active.stats = stats;
          paint(stats);
        },
      });
      await context.refresh();
      if (!active.cleared) paint(result);
    } catch (err) {
      if (active.cleared) return;
      paint({...active.stats, phase:'stopped'});
      if (!signal.aborted) fail('批算已中断。' + err.message);
    } finally {
      active = null;
      update();
    }
  }

  // Chromium blocks osu! directories under AppData in its handle picker.
  // Open the same directory input as the importer, within the user gesture.
  choose.onclick = () => {
    error.hidden = true;
    input.click();
  };
  input.onchange = () => {
    const files = Array.from(input.files);
    input.value = '';
    if (files.length) run(files);
    else fail('所选目录为空，请重新选择。');
  };
  return update;
}
