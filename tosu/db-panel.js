import { useDatabase } from './profiles.js';
import { accountSummary } from './local-db.js';
import { createUnrankedPanel } from './unranked-panel.js';

// One revocable handle per signed-in player. Never persist a File, the
// parsed rows or the list of other players found in the same database.
function lastHandle(owner, handle) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('osu-star-tosu-v5-files', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('handles');
    open.onerror = open.onblocked = reject;
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('handles', handle ? 'readwrite' : 'readonly');
        const files = tx.objectStore('handles');
        const key = owner.trim().toLowerCase();
        const request = handle ? files.put(handle, key) : files.get(key);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = reject;
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

export function createDbPanel({ store, refresh }) {
  const $ = id => document.getElementById(id);
  const pick = $('dbPick'), input = $('dbFile'), reload = $('dbReload'), drop = $('dbDrop');
  const choose = $('dbChoose'), account = $('dbAccount'), apply = $('dbApply');
  const merge = $('dbMerge'), checks = $('dbChecks'), combined = $('dbCombined');
  let owner = '', worker, previous, fitting, nativeTicket, ticket = 0, savedCount = 0;
  let library, selected, names, applied, scanning = false, submitted = false;
  const stopping = new Map();
  let picker = typeof globalThis.showOpenFilePicker === 'function';
  const scan = createUnrankedPanel({
    send(data) {
      worker.postMessage(data.type === 'scan' ? { ...data, names } : data);
      if (data.type === 'scan') submitted = true;
    },
    message,
    busy(active) {
      scanning = active;
      if (!active) submitted = false;
      pick.disabled = reload.disabled = account.disabled = checks.disabled = active;
      apply.disabled = active || !selected?.count;
    },
  });

  function message(text, error = false) {
    $('dbStatus').textContent = text;
    $('dbStatus').classList.toggle('error', error);
  }

  function clearChoices() {
    choose.hidden = true;
    merge.open = false;
    account.replaceChildren();
    checks.replaceChildren();
  }

  function cancel() {
    ticket++;
    worker?.terminate();
    worker = fitting = null;
    library = selected = names = applied = null;
    scanning = submitted = false;
    scan.reset();
    pick.disabled = reload.disabled = !owner;
    drop.classList.remove('over');
    input.value = '';
    clearChoices();
    message('');
  }

  function fail(text) {
    cancel();
    message(text, true);
  }

  // On play or an account switch, stop inference immediately. Let the
  // database worker finish accepted cache writes and fit only the old owner.
  function stopImport() {
    const task = worker, target = owner, key = owner.trim().toLowerCase();
    const refit = applied === selected.name;
    worker = null;
    function finish() {
      if (stopping.get(key) !== finish) return;
      clearTimeout(timer);
      stopping.delete(key);
      task.terminate();
    }
    const timer = setTimeout(finish, 10000);
    stopping.set(key, finish);
    task.onerror = task.onmessageerror = finish;
    task.onmessage = ({ data }) => {
      if (data.type === 'progress' || stopping.get(key) !== finish) return;
      finish();
      if (data.type !== 'done' || !data.fit || !data.stats.resolved) return;
      try { useDatabase(store, target, data.fit.profile, data.fit.summary, { refit }); }
      catch { return; }
      if (owner === target) refresh();
    };
    try { task.postMessage({ type: 'stop' }); }
    catch { finish(); }
  }

  function selectPlayers(items) {
    scan.reset();
    selected = accountSummary(items);
    names = items.map(item => item.name);
    account.hidden = names.length > 1;
    account.value = names[0] ?? '';
    combined.hidden = !account.hidden;
    combined.textContent = account.hidden ? '已选 ' + names.length + ' 个账号 · ' + selected.count + ' 局' : '';
    scan.show(selected, library.kind, library.cacheFailed);
    apply.disabled = !selected?.count;
    const action = selected ? '当前账号「' + owner + '」旧档 ' + savedCount + ' 局。所选「' + selected.name +
      '」完整 ' + (selected.count + selected.missing) + ' 局，可拟合 ' + selected.count + ' 局，待匹配 ' +
      selected.missing + ' 局。应用后将替换精准预测档案。'
      : '请先勾上你自己的库内账号，再应用到「' + owner + '」。';
    message([...(library.warnings ?? []), action].join(' '));
  }

  function save(fit) {
    try { useDatabase(store, owner, fit.profile, fit.summary, { refit: applied === fit.name }); }
    catch (error) { fail(error.message); return false; }
    applied = fit.name;
    fitting = null;
    clearChoices();
    library.accounts = [selected];
    scan.show(selected, library.kind, library.cacheFailed);
    // Keep only an actionable import open for directory retries.
    if ($('unranked').hidden) cancel();
    message('已更新「' + owner + '」的个人预测，档案不含原始成绩。');
    refresh();
    return true;
  }

  function read(file, id, handle) {
    if (!owner || ticket !== id || !file) return;
    stopping.get(owner.trim().toLowerCase())?.();
    message('正在本机读取成绩并匹配 4K 谱面…');
    try {
      const task = new Worker(new URL('./db-worker.js', import.meta.url), { type: 'module' });
      worker = task;
      task.onerror = task.onmessageerror = () => {
        if (worker === task) fail('本地成绩读取模块没加载出来，请检查插件文件是否完整。');
      };
      task.onmessage = ({ data }) => {
        if (worker !== task) return;
        if (data.type === 'ready') {
          task.postMessage({ type: 'open', file });
          file = null;
          return;
        }
        if (data.type === 'error') {
          const detail = data.integrity === 'partial' ? ' 旧档 ' + savedCount + ' 局，已读完整 ' +
            data.completeCount + ' 局，未替换。' + (data.stopOffset == null ? '' : '中止位置 ' + data.stopOffset + ' 字节。') : '';
          return fail(data.message + detail);
        }
        if (data.type === 'accounts') {
          if (!data.accounts.length) return fail('没找到能用的 4K 成绩，确认一下没选错成绩库，且打的是常规 Mod。');
          library = data;
          if (handle?.kind === 'file' && picker) {
            previous = handle;
            reload.hidden = false;
            // Restricted browsers can still reuse this handle in this page.
            lastHandle(owner, handle).catch(() => {});
          }
          const match = data.accounts.find(a => a.name.toLowerCase() === owner.toLowerCase());
          const initial = match ?? (data.accounts.length === 1 ? data.accounts[0] : null);
          const options = document.createDocumentFragment();
          const boxes = document.createDocumentFragment();
          merge.hidden = data.accounts.length === 1;
          if (!initial) options.append(new Option('选择库内玩家', ''));
          for (const { name, count, missing } of data.accounts) {
            const extra = missing ? ' · 待补算 ' + missing + ' 局' : '';
            const text = name + ' · ' + count + ' 局' + extra;
            options.append(new Option(text, name));
            if (merge.hidden) continue;
            const label = document.createElement('label'), box = document.createElement('input');
            box.type = 'checkbox';
            box.value = name;
            box.checked = name === initial?.name;
            label.append(box, text);
            boxes.append(label);
          }
          account.replaceChildren(options);
          checks.replaceChildren(boxes);
          account.disabled = checks.disabled = choose.hidden = false;
          selectPlayers(initial ? [initial] : []);
        } else if (data.type === 'fit' && fitting && data.name === fitting) {
          save(data);
        } else if (data.type === 'progress') {
          scan.progress(data.stats);
        } else if (data.type === 'done' && scanning && data.name === selected.name) {
          Object.assign(selected, data.item);
          scan.progress(data.stats, true);
          if (!data.fit) return message('目录里没找到能用的 4K 谱，原档案没动。确认一下是不是选对了目录，或谱面版本对不对。', true);
          if (!save(data.fit)) return;
          if (!data.stats.resolved && (selected?.missing || selected?.custom)) {
            message('这次没多算出新成绩，已按现有成绩重新估算。' + (data.stats.stopped ? '' : '可以核对一下谱面目录和版本。'));
          }
        }
      };
    } catch { fail('没法在本地读成绩，检查一下浏览器权限或刷新重试。'); }
  }

  account.onchange = () => {
    if (choose.hidden || !library || scanning || fitting) return;
    for (const box of checks.elements) box.checked = box.value === account.value;
    selectPlayers(library.accounts.filter(item => item.name === account.value));
  };
  checks.onchange = () => {
    if (choose.hidden || merge.hidden || !library || scanning || fitting) return;
    selectPlayers(library.accounts.filter((item, i) => checks.elements[i].checked));
  };
  apply.onclick = () => {
    if (!worker || fitting || scanning || !selected?.count) return;
    fitting = selected.name;
    $('scanPick').disabled = $('scanOptions').disabled = true;
    apply.disabled = account.disabled = checks.disabled = true;
    message('正在估算个人水平与四轴偏科…');
    worker.postMessage({ type: 'fit', name: fitting, names });
  };

  async function chooseFile(reuse) {
    if (!owner || scanning) return;
    cancel();
    const id = ticket;
    if (picker) {
      try {
        const handle = reuse ? previous : (await globalThis.showOpenFilePicker({
          multiple: false, types: [{ description: 'osu! 本地成绩库', accept: { 'application/octet-stream': ['.db', '.realm'] } }],
        }))[0];
        if (ticket !== id) return;
        if (reuse && handle.requestPermission && await handle.requestPermission({ mode: 'read' }) !== 'granted') {
          throw new Error();
        }
        if (ticket === id) read(await handle.getFile(), id, handle);
        return;
      } catch (error) {
        if (ticket !== id || error?.name === 'AbortError') return;
        // A CEF host or a frame can expose the API but forbid its use.
        // Keep the next direct click usable even if user activation expired.
        if (!reuse) picker = false;
        reload.hidden = true;
        message('没法直接重读上次的文件，请重新选一次或拖进来。');
      }
    }
    nativeTicket = id;
    input.click();
  }

  pick.onclick = () => chooseFile(false);
  reload.onclick = () => chooseFile(true);
  input.onchange = () => {
    const file = input.files[0];
    input.value = '';
    if (file && owner && (nativeTicket == null || nativeTicket === ticket)) {
      cancel();
      read(file, ticket);
    }
    nativeTicket = null;
  };
  drop.ondragover = event => {
    event.preventDefault();
    if (owner) drop.classList.add('over');
  };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = async event => {
    event.preventDefault();
    if (!owner || scanning) return;
    cancel();
    const id = ticket, files = event.dataTransfer.files;
    if (files.length !== 1) return fail('请一次拖入一个成绩库。');
    const file = files[0];
    let handle;
    try { if (picker) handle = await event.dataTransfer.items[0]?.getAsFileSystemHandle?.(); }
    catch { /* Ordinary drops need no persistent permission. */ }
    read(file, id, handle);
  };

  function close(keepResults = false) {
    if (keepResults && submitted) stopImport();
    if (!keepResults) for (const finish of stopping.values()) finish();
    cancel();
    owner = '';
    previous = null;
    reload.hidden = true;
  }

  function update({ owner: name, enabled, playing, summary }) {
    savedCount = summary?.completeCount ?? summary?.matched ?? 0;
    $('dbPanel').hidden = !enabled;
    const next = enabled && !playing ? name : '';
    if (next !== owner) {
      close(enabled);
      owner = next;
      // Restore only the handle. Permission and file contents are never
      // requested on page load, on reconnect or on a change of account.
      if (owner && picker) lastHandle(owner).then(handle => {
        if (owner !== next || previous || !picker || handle?.kind !== 'file') return;
        previous = handle;
        reload.hidden = false;
      }).catch(() => {});
    }
    pick.disabled = reload.disabled = !owner || scanning;
    reload.hidden = !previous || !picker;
    if (!owner) message(!enabled ? '' : playing ? '打歌中，返回选歌后即可导入。' : '请先连接 tosu 并登录 osu!。');
    $('dbSummary').textContent = owner && summary ? (summary.kind === 'lazer' ? 'lazer' : 'stable') +
      ' · 已采用 ' + summary.matched + ' 局' +
      (summary.unranked ? '（含本地 Unranked ' + summary.unranked + ' 局）' : '') +
      (summary.refined ? ' · 自定义倍速实算 ' + summary.refined + ' 局' : '') +
      ' / 全库 ' + summary.total + ' 条 · 最近 ' +
      new Date(summary.lastPlayUtcMs).toLocaleDateString('zh-CN') : '';
  }
  return { update, close };
}
