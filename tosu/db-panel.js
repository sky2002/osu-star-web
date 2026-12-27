import { useDatabase } from './profiles.js';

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
  let owner = '', worker, previous, fitting, nativeTicket, ticket = 0;
  let picker = typeof globalThis.showOpenFilePicker === 'function';

  function message(text, error = false) {
    $('dbStatus').textContent = text;
    $('dbStatus').classList.toggle('error', error);
  }

  function cancel() {
    ticket++;
    worker?.terminate();
    worker = fitting = null;
    drop.classList.remove('over');
    input.value = '';
    choose.hidden = true;
    account.replaceChildren();
    message('');
  }

  function fail(text) {
    cancel();
    message(text, true);
  }

  function selectPlayer() {
    apply.disabled = !account.value;
    message(account.value ? '将「' + account.value + '」的成绩用于当前账号「' + owner + '」。'
      : '请选择自己的库内玩家名，再应用到「' + owner + '」。');
  }

  function read(file, id, handle) {
    if (!owner || ticket !== id || !file) return;
    message('正在本机解析成绩并匹配 4K 谱面…');
    try {
      const task = new Worker(new URL('./db-worker.js', import.meta.url), { type: 'module' });
      worker = task;
      task.onerror = task.onmessageerror = () => {
        if (worker === task) fail('无法加载本地成绩解析模块，请检查插件文件。');
      };
      task.onmessage = ({ data }) => {
        if (worker !== task) return;
        if (data.type === 'ready') {
          task.postMessage({ type: 'open', file });
          file = null;
          return;
        }
        if (data.type === 'error') return fail(data.message);
        if (data.type === 'accounts') {
          if (!data.accounts.length) return fail('未匹配到可用的 4K 成绩，请核对成绩库与模组。');
          if (handle?.kind === 'file' && picker) {
            previous = handle;
            reload.hidden = false;
            // Restricted browsers can still reuse this handle in this page.
            lastHandle(owner, handle).catch(() => {});
          }
          const match = data.accounts.find(a => a.name.toLowerCase() === owner.toLowerCase());
          const selected = match ?? (data.accounts.length === 1 ? data.accounts[0] : null);
          const options = document.createDocumentFragment();
          if (!selected) options.append(new Option('选择库内玩家', ''));
          for (const { name, count } of data.accounts) options.append(new Option(name + ' · ' + count + ' 局', name));
          account.replaceChildren(options);
          account.value = selected?.name ?? '';
          account.disabled = choose.hidden = false;
          selectPlayer();
        } else if (data.type === 'fit' && fitting && data.name === fitting) {
          try { useDatabase(store, owner, data.profile, data.summary); }
          catch (error) { return fail(error.message); }
          cancel();
          message('已更新「' + owner + '」的个人预测，档案不含原始成绩。');
          refresh();
        }
      };
    } catch { fail('无法启动本地成绩解析，请检查浏览器权限。'); }
  }

  account.onchange = selectPlayer;
  apply.onclick = () => {
    if (!worker || fitting || !account.value) return;
    fitting = account.value;
    apply.disabled = account.disabled = true;
    message('正在拟合个人水平与四轴偏科…');
    worker.postMessage({ type: 'fit', name: fitting });
  };

  async function chooseFile(reuse) {
    if (!owner) return;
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
        message('文件授权不可用，请重新选择或拖入成绩库。');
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
    if (!owner) return;
    cancel();
    const id = ticket, files = event.dataTransfer.files;
    if (files.length !== 1) return fail('请一次拖入一个成绩库。');
    const file = files[0];
    let handle;
    try { if (picker) handle = await event.dataTransfer.items[0]?.getAsFileSystemHandle?.(); }
    catch { /* Ordinary drops need no persistent permission. */ }
    read(file, id, handle);
  };

  function close() {
    cancel();
    owner = '';
    previous = null;
    reload.hidden = true;
  }

  function update({ owner: name, enabled, playing, summary }) {
    $('dbPanel').hidden = !enabled;
    const next = enabled && !playing ? name : '';
    if (next !== owner) {
      close();
      owner = next;
      // Restore only the handle. Permission and file contents are never
      // requested on page load, on reconnect or on a change of account.
      if (owner && picker) lastHandle(owner).then(handle => {
        if (owner !== next || previous || !picker || handle?.kind !== 'file') return;
        previous = handle;
        reload.hidden = false;
      }).catch(() => {});
    }
    pick.disabled = reload.disabled = !owner;
    reload.hidden = !previous || !picker;
    if (!owner) message(!enabled ? '' : playing ? '打歌中，返回选歌后即可导入。' : '请先连接 tosu 并登录 osu!。');
    $('dbSummary').textContent = owner && summary ? (summary.kind === 'lazer' ? 'lazer' : 'stable') +
      ' · 已采用 ' + summary.matched + ' 局 / 全库 ' + summary.total + ' 条 · 最近 ' +
      new Date(summary.lastPlayUtcMs).toLocaleDateString('zh-CN') : '';
  }
  return { update, close };
}
