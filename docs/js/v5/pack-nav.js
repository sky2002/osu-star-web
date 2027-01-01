import { $, el, notice, starTier } from './ui.js?v=20270101b';

const normalize = text => text.normalize('NFKC').toLowerCase();
const packName = path => path.replace(/\.osz$/i, '');

// The import order is immutable. All views and the foreground cache point at
// the same entries, even when an arriving star changes the sorted position.
export class Pack {
  constructor(charts, client) {
    this.client = client;
    this.count = 0;
    this.running = false;
    this.revision = 0;
    this.groups = new Map();
    const paths = new Set(charts.map(c => c.packPath || ''));
    const roots = new Set([...paths].map(path => path.split('/')[0]));
    const labels = new Set();
    this.items = charts.map((chart, index) => {
      const {title, artist, version, creator, beatmapSetId, packPath = ''} = chart;
      // Multiple archives and subfolders keep their own identities. Within
      // one flat collection, split sets by ID (or artist + song for edits).
      const usePath = packPath && paths.size > 1;
      const group = usePath ? 'path:' + packPath : 'set:' + (beatmapSetId || normalize([artist,title].join('\n')));
      if (!this.groups.has(group)) {
        let label = usePath ? packName(packPath.split('/').at(-1)) : title || '未命名谱集';
        if (labels.has(label)) label = usePath ? packName(packPath) : [artist, title, beatmapSetId].filter(Boolean).join(' · ');
        labels.add(label);
        this.groups.set(group, label);
      }
      const words = normalize([title, artist, '[' + version + ']', creator].join(' '));
      return {chart, index, group, words, rate:1, dual:false, points:new Map(), details:new Map()};
    });
    this.byId = new Map(this.items.map(item => [item.chart.chartId, item]));
    const root = roots.size === 1 && [...roots][0];
    this.title = root ? packName(root) : this.groups.size === 1 ? this.groups.values().next().value
      : this.groups.size + (paths.has('') ? ' 个谱集' : ' 个曲包');
  }

  view({query = '', group = '', sort = 'original'} = {}) {
    const terms = normalize(query).trim().split(/\s+/).filter(Boolean);
    const rows = this.items.filter(item => (!group || item.group === group) && terms.every(t => item.words.includes(t)));
    if (sort !== 'original') {
      const key = sort === 'acc' ? 'acc' : 'star', sign = sort === 'asc' ? 1 : -1;
      rows.sort((a,b) => {
        if (a[key] == null || b[key] == null) return Number(a[key] == null) - Number(b[key] == null);
        return sign * (a[key] - b[key]);
      });
    }
    return rows;
  }

  step(item, delta, view) {
    if (!view.length) return;
    const index = view.indexOf(item);
    if (index < 0) return delta > 0 ? view[0] : view.at(-1);
    return view[(index + delta + view.length) % view.length];
  }

  total(item, rating) {
    if (item.star == null) this.count++;
    item.original = rating;
    item.star = rating.star_pub;
    item.error = null;
    item.points.set(1, {rate:1, star_pub:item.star});
    this.change?.(item);
  }

  cached(item, speed, dual = false) {
    return item.details.get(dual ? speed + ':dual' : speed);
  }

  async read(item, speed, dual = false) {
    const hit = this.cached(item, speed, dual);
    if (hit) return hit;
    // infer is the resident worker's foreground queue. Never await batch or
    // cancel the helper pool on a selection. A batch total lacks local windows.
    const original = speed === 1 && !dual;
    if (original) {
      item.pending = true;
      this.change?.(item);
    }
    try {
      const result = await this.client.infer(item.chart.chartId, speed, {detail:!dual, dual});
      item.details.set(dual ? speed + ':dual' : speed, result);
      if (original) {
        item.pending = false;
        this.total(item, result);
      }
      return result;
    } catch (err) {
      if (original) {
        item.pending = false;
        if (err.name !== 'AbortError') item.error = err.message;
        this.change?.(item);
      }
      throw err;
    }
  }

  async start() {
    if (this.running || this.count === this.items.length) return;
    const rev = ++this.revision;
    this.running = true;
    // Keep an in-flight first selection at the tail in case it gets cancelled.
    const missing = this.items.filter(item => item.star == null)
      .sort((a,b) => Number(Boolean(a.pending)) - Number(Boolean(b.pending)));
    this.change?.();
    try {
      await this.client.batch(missing.map(item => item.chart.chartId), 1, {onPoint:({chartId, rating, error}) => {
        const item = this.byId.get(chartId);
        if (rev !== this.revision || item.star != null) return;
        if (rating) return this.total(item, rating);
        item.error = error || '计算失败';
        this.change?.(item);
      }});
    } catch (err) {
      if (rev === this.revision && err.name !== 'AbortError') throw err;
    } finally {
      if (rev === this.revision) {
        this.running = false;
        this.change?.();
      }
    }
  }

  stop() {
    if (!this.running) return;
    ++this.revision;
    this.running = false;
    this.client.cancel('batch');
    this.change?.();
  }
}

function makeRow({chart, index}, multiSong) {
  const button = el('button', '');
  const version = '[' + (chart.version || '未命名难度') + ']';
  const label = [chart.title, version, chart.creator].filter(Boolean).join(' · ');
  button.title = label;
  button.dataset.index = index;
  button.setAttribute('aria-pressed', 'false');
  const info = el('span', '', 'pack-info'), name = el('span', '', 'pack-name');
  name.append(el('span', version));
  if (multiSong) name.append(el('span', chart.title || '未命名谱面'));
  const meta = [chart.notes.toLocaleString() + ' 物件', chart.bpm && Math.round(chart.bpm) + ' BPM'];
  info.append(name, el('span', meta.filter(Boolean).join(' · '), 'pack-track-info'));
  const stats = el('span', '', 'pack-stats'), stars = el('b', '', 'pack-stars'), acc = el('span', '', 'pack-acc');
  stats.append(stars, acc);
  const number = el('span', String(index+1).padStart(2,'0'), 'pack-index');
  number.setAttribute('aria-hidden','true');
  button.append(number, info, stats);
  return {button, stars, acc, label, option:new Option(label, chart.chartId)};
}

export function createPackNav(client, select) {
  const panel = $('pack'), tabs = $('diff-tabs'), body = $('pack-body'), toggle = $('pack-toggle');
  const search = $('pack-search'), sort = $('pack-sort'), groups = $('pack-groups'), group = $('pack-group');
  const prev = $('pack-prev'), next = $('pack-next'), batch = $('pack-batch');
  const mobile = matchMedia('(max-width: 720px)');
  let pack, active, rows = [], view = [], estimate, frame;

  function reveal() {
    if (!active || body.hidden || panel.hidden) return;
    const row = rows[active.index].button;
    if (row.isConnected) row.scrollIntoView({block:'nearest', inline:'nearest', container:'nearest'});
  }

  function position() {
    const index = view.indexOf(active);
    const pos = $('pack-position');
    pos.textContent = index < 0 ? '匹配 ' + view.length + ' 张' : (index + 1) + ' / ' + view.length;
    pos.setAttribute('aria-label', index < 0 ? '匹配 ' + view.length + ' 张' : '当前第 ' + (index + 1) + ' 张，共 ' + view.length + ' 张');
    prev.disabled = next.disabled = !view.length || (view.length === 1 && index === 0);
  }

  function expand(open) {
    panel.toggleAttribute('data-collapsed', !open);
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', open);
    toggle.querySelector('span').textContent = open ? '收起清单' : mobile.matches ? '点击选难度' : '展开全部';
    if (open) reveal();
  }

  // Move existing buttons only when the filtered/sorted order actually changes.
  // Batch results in original order only patch the affected row and counter.
  function filter() {
    cancelAnimationFrame(frame);
    frame = 0;
    view = pack.view({query:search.value, sort:sort.value, group:group.value});
    const focused = tabs.contains(document.activeElement) && document.activeElement;
    const buttons = view.map(item => rows[item.index].button);
    if (tabs.childElementCount !== buttons.length || buttons.some((b,i) => tabs.children[i] !== b)) {
      tabs.replaceChildren(...buttons);
      if (focused?.isConnected) focused.focus({preventScroll:true});
      if (!view.includes(active)) tabs.scrollTop = 0;
    }
    for (const b of groups.children) b.setAttribute('aria-pressed', b.value === group.value);
    $('pack-empty').hidden = !!view.length;
    position();
    reveal();
  }

  function render(item) {
    const {button, stars, acc, label, option} = rows[item.index];
    const known = item.star != null;
    const pending = !known && item.pending === true;
    button.toggleAttribute('data-pending', pending);
    button.title = label + (item.error ? ' · ' + item.error : '');
    if (known) {
      button.dataset.star = item.star;
      button.dataset.tier = starTier(item.star);
      option.text = label + '　' + item.star.toFixed(2) + '★';
    } else if (button.dataset.star != null) {
      delete button.dataset.star;
      delete button.dataset.tier;
      option.text = label;
    }
    stars.textContent = known ? '★ ' + item.star.toFixed(2) : pending ? '计算中'
      : item.error ? '点击重试' : pack.running ? '点此优先' : '点此算星';
    item.acc = known && estimate ? estimate(item.original, item.chart) : undefined;
    acc.hidden = item.acc == null;
    acc.textContent = acc.hidden ? '' : 'ACC ' + (item.acc * 100).toFixed(2) + '%';
  }

  function changed(item) {
    if (item) render(item);
    else for (const row of pack.items) if (row.star == null) render(row);
    const total = pack.items.length;
    $('progress').textContent = '原速已算 ' + pack.count + ' / ' + total;
    panel.style.setProperty('--done', pack.count / total * 100 + '%');
    batch.toggleAttribute('data-running', pack.running);
    batch.disabled = pack.count === total;
    batch.querySelector('span').textContent = batch.disabled ? '全包已算完' : pack.running ? '停止计算' : '算完全包星数';
    if (sort.value !== 'original' && !frame) frame = requestAnimationFrame(filter);
  }

  function setEstimate(fn) {
    estimate = fn;
    sort.querySelector('[value="acc"]').hidden = !fn;
    if (!fn && sort.value === 'acc') sort.value = 'original';
    if (pack) {
      pack.items.forEach(render);
      filter();
    }
  }

  function open(charts) {
    cancelAnimationFrame(frame);
    frame = 0;
    if (pack) {
      pack.stop();
      pack.change = null;
    }
    active = pack = undefined;
    view = rows = [];
    panel.hidden = charts.length < 2;
    tabs.replaceChildren();
    $('diff').replaceChildren();
    if (panel.hidden) {
      if (charts.length) $('diff').add(new Option(charts[0].title, charts[0].chartId));
      return;
    }
    pack = new Pack(charts, client);
    pack.change = changed;
    $('pack-title').textContent = $('pack-title').title = pack.title;
    const multiSong = charts.some(c => c.title !== charts[0].title);
    rows = pack.items.map(item => makeRow(item, multiSong));
    $('diff').replaceChildren(...rows.map(r => r.option));
    search.value = '';
    sort.value = 'original';
    const small = charts.length <= 6;
    sort.hidden = search.parentElement.hidden = small;
    const counts = new Map([['',charts.length]]);
    for (const item of pack.items) counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
    const sets = [['',pack.groups.size > 4 ? '全部谱集' : '全部'], ...pack.groups];
    group.replaceChildren(...sets.map(([key,name]) => new Option(name + ' · ' + counts.get(key), key)));
    group.hidden = pack.groups.size <= 4;
    groups.hidden = !group.hidden || pack.groups.size < 2;
    groups.replaceChildren();
    if (!groups.hidden) {
      for (const [key, name] of sets) {
        const b = el('button','');
        b.value = key;
        b.title = name;
        b.append(el('span', name), el('b', counts.get(key)));
        groups.append(b);
      }
    }
    groups.parentElement.hidden = small && groups.hidden && group.hidden;
    groups.parentElement.querySelector('.pack-hint').hidden = !groups.hidden || !group.hidden;
    changed();
    filter();
    expand(!mobile.matches);
    // A drop can start anywhere, even at the diagnostics footer. The sticky
    // mobile bar may already be visible while its song card is far above it.
    requestAnimationFrame(() => {
      if (panel.hidden) return;
      const card = document.querySelector('.cover');
      if (mobile.matches && card.getBoundingClientRect().top < panel.getBoundingClientRect().bottom) {
        card.scrollIntoView({block:'start'});
      } else if (panel.getBoundingClientRect().top < 0 || panel.getBoundingClientRect().bottom > innerHeight) {
        panel.scrollIntoView({block:'start'});
      }
    });
  }

  // Keep the same list, filters and selected speeds. Outstanding requests
  // still point to the old Pack and cannot repopulate the new model's rows.
  function resetRatings() {
    if (!pack) return;
    pack.stop();
    pack.change = null;
    const old = pack.items;
    pack = new Pack(old.map(item => item.chart), client);
    for (const item of pack.items) item.rate = old[item.index].rate;
    pack.change = changed;
    active = active && pack.items[active.index];
    changed();
  }

  function activate(chart) {
    if (!pack) return;
    if (active) rows[active.index].button.setAttribute('aria-pressed','false');
    active = chart.source === 'catalog' ? undefined : pack.byId.get(chart.chartId);
    $('diff').value = active?.chart.chartId ?? '';
    if (!active) expand(false);
    else {
      const row = rows[active.index].button;
      row.setAttribute('aria-pressed','true');
      if (!view.includes(active)) clearFilters();
      if (tabs.contains(document.activeElement)) row.focus({preventScroll:true});
    }
    position();
    reveal();
    return active;
  }

  function clearFilters() {
    search.value = group.value = '';
    filter();
  }

  function choose(item) {
    if (!item) return;
    if (item !== active || item.error) select(item.chart);
    if (mobile.matches) {
      expand(false);
      document.querySelector('.cover').scrollIntoView({block:'start',
        behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    }
  }

  function page(delta) { choose(pack.step(active, delta, view)); }
  tabs.onclick = e => {
    const button = e.target.closest('button');
    if (button) choose(pack.items[button.dataset.index]);
  };
  groups.onclick = e => {
    const button = e.target.closest('button');
    if (button) {
      group.value = button.value;
      filter();
    }
  };
  $('pack-empty').querySelector('button').onclick = clearFilters;
  $('diff').onchange = e => choose(pack.byId.get(e.target.value));
  search.oninput = sort.onchange = group.onchange = filter;
  search.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) choose(view[0]);
  };
  toggle.onclick = () => expand(body.hidden);
  prev.onclick = () => page(-1);
  next.onclick = () => page(1);
  batch.onclick = () => pack.running ? pack.stop() : pack.start().catch(err => notice(err.message, true));
  mobile.addEventListener('change', () => { if (pack) expand(!mobile.matches); });
  document.addEventListener('keydown', e => {
    if (panel.hidden || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
        e.target.isContentEditable || e.target.closest('input, textarea, select, [role="slider"], dialog, .menu') ||
        document.querySelector('dialog[open]')) return;
    const delta = {ArrowLeft:-1, ArrowRight:1, '[':-1, ']':1}[e.key];
    if (delta) {
      e.preventDefault();
      page(delta);
    }
  });
  return {open, activate, setEstimate, resetRatings, get pack() { return pack; }};
}
