import { $, notice, pickFiles } from '../../js/v5/ui.js';

// Capture every entry while the browser still grants access to the drop.
function fromDrop(transfer) {
  const items = Array.from(transfer.items ?? []).filter(i => i.kind === 'file');
  const entries = items.map(i => i.webkitGetAsEntry?.());
  const folders = entries.filter(e => e?.isDirectory);
  if (!folders.length) return {files: [...transfer.files], folders};
  const files = items.flatMap((item,i) => entries[i]?.isDirectory ? [] : [item.getAsFile()]).filter(Boolean);
  return {files, folders};
}

async function entryFile(entry) {
  const file = await new Promise((resolve,reject) => entry.file(resolve,reject));
  // Match webkitdirectory paths so external storyboards only affect their own pack.
  if (!file.webkitRelativePath && entry.fullPath && /\.(osu|osb)$/i.test(file.name)) {
    Object.defineProperty(file, 'webkitRelativePath', {value: entry.fullPath.replace(/^\//, '')});
  }
  return file;
}

// Chrome returns directory contents in pages. Bound concurrent File requests
// even when one hash bucket has thousands of assets. Bytes stay in the Worker.
async function scanFolders(folders, files, accept, signal) {
  let last = 0;
  // Advance up to twelve directory readers together. Within a directory
  // Chrome requires consecutive readEntries calls to be serialized.
  for (let i = 0; i < folders.length;) {
    const batch = folders.slice(i, i + 12);
    i += batch.length;
    const groups = batch.map(folder => ({reader:folder.createReader(), children:[], files:[]}));
    let readers = groups;
    while (readers.length) {
      signal.throwIfAborted();
      const pages = await Promise.all(readers.map(({reader}) =>
        new Promise((resolve,reject) => reader.readEntries(resolve,reject))));
      const entries = [];
      for (const [j, page] of pages.entries()) {
        const group = readers[j];
        for (const entry of page) {
          if (entry.isDirectory && entry.name !== '__MACOSX' && !/\.realm\.management$/i.test(entry.name))
            group.children.push(entry);
          if (entry.isFile && accept(entry)) entries.push({entry, group});
        }
      }
      readers = readers.filter((_, j) => pages[j].length);
      // The 24-file limit is global, not multiplied by the reader count.
      for (let j = 0; j < entries.length; j += 24) {
        signal.throwIfAborted();
        const part = entries.slice(j, j + 24);
        const loaded = await Promise.all(part.map(({entry}) => entryFile(entry)));
        loaded.forEach((file, k) => part[k].group.files.push(file));
      }
      if (performance.now() - last > 150) {
        const count = groups.reduce((n, g) => n + g.files.length, files.length);
        notice(`正在查看文件夹，已找到 ${count} 个待识别文件…`);
        last = performance.now();
      }
    }
    // Preserve the previous breadth-first order, including multi-page folders.
    for (const group of groups) {
      for (const child of group.children) folders.push(child);
      for (const file of group.files) files.push(file);
    }
  }
}

export function wireImport(context) {
  let active;
  async function start({files, folders = [], retry = false}) {
    if (active) return notice('正在处理上一批成绩，请稍候。');
    active = new AbortController();
    notice();
    function accept({name, fullPath, webkitRelativePath}) {
      // In directories, ignore auxiliary databases, locks and old backups.
      // Explicit file drops may also be renamed snapshots.
      if (/^client(?:_\d+)?\.realm$/i.test(name)) return true;
      if (/\.realm$/i.test(name) || /^client(?:_\d+)?\.realm/i.test(name))
        return !fullPath && !webkitRelativePath && !/\.realm\.(?:lock|note|management)\b/i.test(name);
      return !name.includes('.') || /^(?:scores\.db|.*\.(?:osu|osz|osr|osb|zip|json))$/i.test(name);
    }
    try {
      const selected = files.filter(accept);
      if (folders.length) await scanFolders(folders, selected, accept, active.signal);
      active.signal.throwIfAborted();
      if (selected.length || retry) await context.history(selected, retry);
      else notice('没找到能导入的文件。stable 请拖 scores.db 或 .osr；lazer 请先退出游戏再拖 client.realm（可连同 files/ 一起拖）。',true);
    } catch (err) {
      if (!active.signal.aborted) notice('读取文件夹失败，请用「选文件夹」重试。' + err.message,true);
    } finally {
      active = null;
    }
  }
  context.store.subscribe(({type}) => { if (type === 'clear') active?.abort(); });
  $('retry').onclick = () => start({files:[],retry:true});
  pickFiles('folder','folders',files => start({files}));
  pickFiles('choose-files','local-files',files => start({files}));
  // The profile dialog has its own picker in the shared V5 shell.
  $('history-files').accept = $('local-files').accept;
  $('history-files').onchange = $('local-files').onchange;
  // Handle directories before the shared file-only listener consumes the drop.
  document.addEventListener('drop', event => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    $('drop').hidden = true;
    if ($('profile').open) $('profile').close();
    start(fromDrop(event.dataTransfer));
  }, true);
}
