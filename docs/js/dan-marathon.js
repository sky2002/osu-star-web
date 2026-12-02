import { decodeText, isMania4K, listOsz, parseOsuHeader } from './ui-lib.js';
import { md5Hex } from './md5.js';
import { V4_REFERENCES } from './v4-star.js';
import { validateDanReferences } from './dan-reference.js';
import { LIMIT, moveTrack, removeTracks, runTracks, shareText, summarize, titleOf, withDensity } from './dan-marathon-core.js';
import { button, el, showResults } from './dan-marathon-view.js';
import { demoFiles } from './dan-marathon-demo.js';

export async function readFiles(files) {
  const tracks = [], skipped = [];
  for (const file of files) {
    const name = file.name;
    if (!/\.(osu|osz)$/i.test(name)) { skipped.push(name); continue; }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let entries, hasOsb = false;
    if (/\.osz$/i.test(name)) {
      const archive = listOsz(bytes);
      entries = archive.entries;
      hasOsb = archive.hasOsb;
    } else entries = [{ bytes, name, path: name, header: parseOsuHeader(decodeText(bytes)) }];
    for (const entry of entries) {
      if (!isMania4K(entry.header)) { skipped.push(entry.name); continue; }
      tracks.push({ id: md5Hex(entry.bytes), path: entry.path, name: entry.name, header: entry.header,
        bytes: entry.bytes, oszHasOsb: hasOsb });
    }
  }
  return { tracks, skipped };
}

function validRate(value) {
  return Number.isFinite(value) && value >= 0.50 && value <= 2;
}
let referenceData;
async function loadReferences() {
  if (!referenceData) {
    const response = await fetch(new URL('../data/dan-references-v4.json', import.meta.url));
    if (!response.ok) throw Error('无法载入段位参照。');
    referenceData = validateDanReferences(await response.json(), V4_REFERENCES);
  }
  return referenceData;
}

export function mountMarathon(root, { score, inspect }) {
  root.classList.add('dm-workbench');
  root.innerHTML = `
    <section class="dm-panel">
      <h2>整套段位联排</h2>
      <div class="dm-import" id="dan-drop">
        <div><strong>拖入段位谱包或多首曲目</strong><p>选一个 .osz，或分批加入 2 至 8 首 4K .osu。</p></div>
        <label class="btn dm-file-label">选择谱面<input type="file" accept=".osu,.osz" multiple id="dan-files"></label>
      </div>
      <div class="dm-list-head"><h3>曲序</h3><button type="button" class="btn small" id="dan-demo">载入 4 曲演示样例</button></div>
      <div id="dan-choose" hidden></div>
      <ol id="dan-order"></ol>
      <div class="dm-tail"><span id="dan-count"></span><button type="button" id="dan-remove" class="btn small">删除勾选曲目</button></div>
      <div class="dm-controls">
        <label>统一倍速 <input id="dan-rate" type="number" min="0.50" max="2" step="0.01" value="1.00"> ×</label>
        <label>目标准确率 <select id="dan-target"><option value="v1">米段位 · 96% ScoreV1</option><option value="v2">面段位 · 97% ScoreV2</option></select></label>
        <button type="button" class="btn primary" id="dan-run">开始联排</button>
        <button type="button" class="btn small" id="dan-cancel" hidden>取消计算</button>
      </div>
      <div class="dm-status"><progress id="dan-progress" max="1" value="0" hidden aria-label="联排进度"></progress><span id="dan-status" role="status" aria-live="polite"></span></div>
    </section>
    <section id="dan-results" class="dm-panel" hidden></section>`;
  const by = id => root.querySelector('#dan-' + id);
  const order = by('order'), status = by('status'), out = by('results'), picker = by('choose');
  let tracks = [], selected = new Set(), readings = new Map(), references, summary;
  let loading = false, job = null, dragging = null, candidates = null;
  const opts = () => ({ rate: Number(by('rate').value), target: by('target').value });
  function controls() {
    const locked = loading || Boolean(job) || Boolean(candidates);
    for (const id of ['demo', 'files', 'rate', 'target']) by(id).disabled = locked;
    by('run').disabled = locked || tracks.length < 2 || !validRate(opts().rate) || !by('rate').validity.valid;
    by('remove').disabled = locked || !selected.size;
    by('cancel').hidden = !job;
    by('count').textContent = tracks.length + ' / ' + LIMIT + ' 首';
  }
  function copy() {
    if (!summary) return;
    const text = shareText(summary);
    const fallback = () => {
      const area = el('textarea');
      area.value = text; area.readOnly = true;
      area.setAttribute('aria-label', '联排摘要');
      out.prepend(area); area.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { /* Allow manual copy. */ }
      if (copied) area.remove();
      status.textContent = copied ? '已复制联排摘要。' : '已选中摘要，请复制。';
    };
    if (!navigator.clipboard?.writeText) { fallback(); return; }
    navigator.clipboard.writeText(text).then(() => { status.textContent = '已复制联排摘要。'; }, fallback);
  }
  function renderResults() {
    summary = null;
    out.hidden = true;
    out.replaceChildren();
    if (tracks.length < 2 || !tracks.every(t => readings.has(t.id)) || !references) return;
    const options = opts();
    summary = summarize(tracks, tracks.map(t => readings.get(t.id)), options, references);
    showResults(out, summary, { onCopy: copy, onInspect: (row, root) => inspect(row.track,
      { ...options, result: row.result, segment: row.hardest, root }) });
    out.hidden = false;
  }
  function reorder(from, to) {
    if (loading || job || candidates) return;
    tracks = moveTrack(tracks, from, to);
    updateList();
    renderResults();
  }
  function updateList() {
    order.replaceChildren();
    const locked = loading || Boolean(job) || Boolean(candidates);
    for (const [i, t] of tracks.entries()) {
      const li = el('li'), checkbox = el('input'), name = el('div', undefined, 'dm-title');
      li.draggable = !locked;
      li.dataset.id = t.id;
      checkbox.type = 'checkbox'; checkbox.disabled = locked;
      checkbox.checked = selected.has(t.id);
      checkbox.setAttribute('aria-label', '勾选第 ' + (i + 1) + ' 首 ' + titleOf(t));
      checkbox.onchange = () => { if (checkbox.checked) selected.add(t.id); else selected.delete(t.id); controls(); };
      name.append(el('strong', (i + 1) + '. ' + titleOf(t)), el('small', [t.header.artist, t.header.version].filter(Boolean).join(' · ')));
      li.append(checkbox, name);
      for (const [direction, step, label] of [['up', -1, '上移'], ['down', 1, '下移']]) {
        const b = button(label);
        b.dataset.move = direction;
        b.disabled = locked || !tracks[i + step];
        b.setAttribute('aria-label', label + '第 ' + (i + 1) + ' 首');
        b.onclick = () => { reorder(i, i + step); order.children[i + step]?.querySelector('input')?.focus(); };
        li.append(b);
      }
      li.ondragstart = e => {
        if (locked) { e.preventDefault(); return; }
        dragging = t.id; e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', t.id);
      };
      li.ondragover = e => { if (dragging) e.preventDefault(); };
      li.ondrop = e => {
        if (!dragging) return;
        e.preventDefault(); e.stopPropagation();
        const from = tracks.findIndex(track => track.id === dragging);
        dragging = null; reorder(from, i);
      };
      li.ondragend = () => { dragging = null; };
      order.append(li);
    }
    controls();
  }
  function append(items, note = '') {
    tracks = [...tracks, ...items];
    selected.clear();
    updateList(); renderResults();
    by('progress').hidden = true;
    status.textContent = '曲单现有 ' + tracks.length + ' 首。' + note;
  }
  function choose(items, room, note) {
    candidates = items;
    picker.hidden = false;
    picker.replaceChildren(el('p', '曲单还可加入 ' + room + ' 首，请勾选要演奏的难度。'));
    const list = el('div', undefined, 'dm-options');
    const checks = items.map(t => {
      const label = el('label'), box = el('input');
      box.type = 'checkbox';
      label.append(box, document.createTextNode(titleOf(t) + ' [' + (t.header.version || t.name) + ']'));
      list.append(label);
      return box;
    });
    const ok = button('加入所选曲目'), back = button('取消选择');
    ok.disabled = true;
    list.onchange = () => {
      const count = checks.filter(c => c.checked).length;
      ok.disabled = !count || count > room;
      checks.forEach(c => { c.disabled = !c.checked && count >= room; });
    };
    const close = () => { candidates = null; picker.hidden = true; picker.replaceChildren(); };
    ok.onclick = () => { const chosen = items.filter((_, i) => checks[i].checked); close(); append(chosen, note); };
    back.onclick = () => { close(); updateList(); status.textContent = '已取消选择。'; };
    picker.append(list, ok, back);
  }
  async function importFiles(files) {
    if (loading || job || candidates) return;
    const room = LIMIT - tracks.length;
    if (!room) { status.textContent = '曲单已有 8 首，可先勾选移除曲目。'; return; }
    loading = true; updateList();
    try {
      const loaded = await readFiles(files), known = new Set(tracks.map(t => t.id));
      const added = loaded.tracks.filter(t => {
        if (known.has(t.id)) return false;
        known.add(t.id); return true;
      });
      const note = (loaded.skipped.length ? '已跳过 ' + loaded.skipped.length + ' 个非 4K 谱面或其他文件。' : '') +
        (loaded.tracks.length > added.length ? '已略过重复谱面。' : '');
      if (!added.length) status.textContent = '没有可追加的 4K 曲目。' + note;
      else if (added.length > room) { choose(added, room, note); status.textContent = note; }
      else append(added, note);
    } catch (err) { status.textContent = '导入失败。' + err.message; }
    finally { loading = false; updateList(); by('files').value = ''; }
  }
  by('files').onchange = e => importFiles(Array.from(e.target.files));
  by('demo').onclick = () => importFiles(demoFiles());
  root.addEventListener('dragover', e => {
    if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.stopPropagation(); }
  });
  root.addEventListener('drop', e => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault(); e.stopPropagation(); importFiles(Array.from(e.dataTransfer.files));
  });
  by('remove').onclick = () => {
    tracks = removeTracks(tracks, selected);
    for (const id of selected) readings.delete(id);
    selected.clear(); by('progress').hidden = true; status.textContent = '曲单已更新。';
    updateList(); renderResults();
  };
  function settingsChanged() {
    readings.clear(); renderResults(); controls();
    by('progress').hidden = true;
    status.textContent = '当前设置已更新，请开始联排。';
  }
  by('rate').oninput = settingsChanged;
  by('target').onchange = settingsChanged;
  async function run() {
    if (job || loading || candidates || by('run').disabled) return;
    const controller = new AbortController();
    job = controller; updateList();
    const options = { ...opts(), signal: controller.signal };
    by('progress').hidden = false;
    try {
      const measured = await runTracks(tracks, options, async (track, settings) => {
        if (readings.has(track.id)) return readings.get(track.id);
        const value = await score(track, settings);
        settings.signal.throwIfAborted();
        if (!Number.isFinite(value?.star)) throw Error('《' + titleOf(track) + '》暂时无法计算。');
        return withDensity(track, value, settings.rate);
      }, (n, total) => {
        by('progress').max = total; by('progress').value = n;
        status.textContent = '已完成 ' + n + ' / ' + total + ' 首';
      });
      references = await loadReferences();
      options.signal.throwIfAborted();
      readings = new Map(tracks.map((t, i) => [t.id, measured[i]]));
      renderResults();
    } catch (err) {
      status.textContent = options.signal.aborted ? '已取消联排。' : '联排未完成。' + err.message;
    } finally { job = null; updateList(); }
  }
  by('run').onclick = run;
  const cancel = () => { if (job) { job.abort(); status.textContent = '正在取消联排…'; } };
  by('cancel').onclick = cancel;
  updateList();
  return { cancel, importFiles };
}
