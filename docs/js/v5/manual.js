import { $, el, notice } from './ui.js';
import { rateBounds, selectableRates } from './rates.js';

export function wireManual(context, getSelection) {
  const box = $('entries'), dialog = $('manual-dialog');
  const search = $('entry-search'), results = $('entry-results');
  let options, timer;
  const name = c => c.title + ' · ' + c.version;
  function add(chart) {
    if (box.childElementCount >= 5) return;
    const {selected,rate} = getSelection();
    const row = el('div','','entry');
    row.innerHTML = `<label>谱面<select></select></label>
      <label class="speed">倍速<input type="number" inputmode="decimal" min="0.25" max="4" step="0.01" required></label>
      <label class="stars">V5 公共星<input type="number" inputmode="decimal" step="any" min="0.001" required placeholder="5.20"></label>
      <label>准度 %<input class="accuracy" type="number" inputmode="decimal" min="0" max="100" step="any" placeholder="96.00" required></label>
      <button type="button" class="close" aria-label="删除该局">×</button>`;
    const select = row.querySelector('select');
    select.append(new Option('直接填星数',''));
    for (const c of options.values()) select.append(new Option(name(c),c.chartId));
    const speed = row.querySelector('.speed'), stars = row.querySelector('.stars');
    speed.firstElementChild.value = rate.toFixed(2);
    select.onchange = () => {
      const manual = !select.value;
      speed.hidden = speed.firstElementChild.disabled = manual;
      stars.hidden = stars.firstElementChild.disabled = !manual;
      const chart = options.get(select.value);
      const grid = chart?.curve && selectableRates(chart.curve);
      const input = speed.firstElementChild;
      Object.assign(input,rateBounds(grid));
      if (grid && !grid.includes(input.valueAsNumber)) input.value = '1.00';
    };
    if (chart) select.value = chart.chartId;
    else if (selected && !selected.example && !box.childElementCount) select.value = selected.chartId;
    select.onchange();
    row.querySelector('button').onclick = () => {
      if (box.childElementCount > 1) row.remove();
      else row.querySelectorAll('input:not(.speed input)').forEach(input => input.value = '');
      $('add').disabled = false;
    };
    box.append(row);
    $('add').disabled = box.childElementCount >= 5;
    return row;
  }
  function resetSearch() {
    clearTimeout(timer);
    context.client.cancel('entry-local');
    context.client.cancel('entry-directory');
    results.hidden = true;
    search.value = '';
  }
  function choose(chart) {
    const row = Array.from(box.children).find(r => !r.querySelector('.accuracy').value
      && !r.querySelector('.stars input').value);
    if (!row && box.childElementCount >= 5) {
      results.replaceChildren(el('p','每次最多记录 5 局，请先保存或移除一局。'));
      return;
    }
    resetSearch();
    options.set(chart.chartId,chart);
    const target = row ?? add(chart);
    const select = target.querySelector('select');
    if (![...select.options].some(o=>o.value === chart.chartId)) select.append(new Option(name(chart),chart.chartId));
    select.value = chart.chartId;
    select.onchange();
    target.querySelector('.speed input').value = '1.00';
    target.querySelector('.accuracy').focus();
  }
  search.oninput = () => {
    clearTimeout(timer);
    const query = search.value.trim();
    results.hidden = !query;
    if (!query) return;
    results.replaceChildren(el('p','正在搜索…'));
    timer = setTimeout(async () => {
      const lists = await Promise.all(['entry-local','entry-directory'].map(scope=>
        context.client.search(query,{scope,catalog:scope==='entry-directory',withCurve:true,limit:12}).catch(()=>[])));
      if (search.value.trim() !== query || !dialog.open) return;
      const matches = new Map();
      for (const c of lists.flat()) if (c.chartId !== 'example' && !matches.has(c.md5)) matches.set(c.md5,c);
      results.replaceChildren(...Array.from(matches.values(),c=>{
        const button = el('button',name(c));
        button.type = 'button';
        button.onclick = () => choose(c);
        return button;
      }));
      if (!matches.size) results.append(el('p','暂未收录，请导入对应谱面或直接填星数。'));
    },160);
  };
  search.onkeydown = e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      results.querySelector('button')?.click();
    }
  };
  dialog.addEventListener('click', e => { if (!e.target.closest('.search')) resetSearch(); });
  $('manual').onclick = $('shortcut').onclick = () => {
    $('profile').close();
    $('entry-status').textContent = '';
    const {charts,selected} = getSelection();
    options = new Map([selected,...charts.slice(0,100)].filter(c=>c && !c.example).map(c=>[c.chartId,c]));
    resetSearch();
    box.replaceChildren();
    add();
    dialog.showModal();
  };
  $('add').onclick = () => add();
  $('entry-form').onsubmit = async event => {
    event.preventDefault();
    $('save').disabled = true;
    $('entry-status').textContent = '正在拟合…';
    const {selected, rating, rate} = getSelection();
    try {
      const rows = [];
      for (const row of box.children) {
        const id = row.querySelector('select').value, acc = row.querySelector('.accuracy').valueAsNumber;
        if (!id) {
          rows.push({acc, rating:{star_pub:row.querySelector('.stars input').valueAsNumber}});
          continue;
        }
        const chart = options.get(id);
        const speed = row.querySelector('.speed input').valueAsNumber;
        const features = chart === selected && speed === rate && rating
          ? rating : await context.client.infer(id,speed,{scope:'manual',catalog:chart.source === 'catalog'});
        rows.push({acc, rate:speed, md5:chart.md5, title:chart.title + ' · ' + chart.version, rating:features});
      }
      const {addManualPlays} = await import('../../tizhi/js/v5-import.js');
      if (!dialog.open) return;
      const result = await addManualPlays(rows,context);
      await context.refresh();
      dialog.close();
      notice([`已记录 ${rows.length} 局，个人预测已更新。`,...result.warnings].join(' '));
    } catch (err) { $('entry-status').textContent = err.message; }
    finally { $('save').disabled = false; }
  };
  dialog.onclose = () => { resetSearch(); context.client.cancel('manual'); };
  if (location.hash === '#manual') $('manual').click();
}
