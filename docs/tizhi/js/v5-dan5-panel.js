import {$, el} from '../../js/v5/ui.js';
import {pendingUnranked} from '../../js/v5/unranked-reminder.js';
import {needsDan5Scan} from './v5-chart-flags.js';
import {chartName} from './v5-chart-name.js';
import {loadDan5Catalog, loadDan5Model} from './v5-dan5-catalog.js';
import {calculateDan5, formatDan} from './v5-dan5-engine.js';
import {withDan5Ratings} from './v5-import.js';

const names = ['叠', '技', '乱', '切', '长条'];

function passBadge(clear) {
  const badge = el('span', `实过 ${clear.label} · ${(100 * clear.acc).toFixed(1)}%`, 'badge dan5-pass');
  if (Number.isFinite(clear.at)) badge.title = new Date(clear.at).toISOString().slice(0, 10);
  return badge;
}

function card({grade, have, status, official}, k) {
  const button = el('button', '', 'dan5-card');
  button.setAttribute('aria-controls', 'dan5-details');
  const head = el('span', '', 'row');
  const sample = status === 'sparse' ? '不足 4 首 · 粗估'
    : status === 'rough' ? `粗估 · ${have}/20` : `计入 ${have}/20 首`;
  head.append(el('b', names[k]), el('span', sample, 'badge ' + status));
  button.append(head, el('strong', formatDan(grade, k === 4)),
    el('small', Number.isFinite(grade) ? `约 ${grade.toFixed(2)} 段` : '—'));
  if (official) button.append(passBadge(official));
  return button;
}

function showRows({rows, status}, k) {
  const list = $('dan5-list');
  list.replaceChildren();
  if (status === 'sparse')
    list.append(el('p', '这科还没攒够 4 首，先按历史巅峰水平和偏科粗估。', 'small muted'));
  if (!rows.length) return;
  const table = el('table', ''), head = el('thead', ''), body = el('tbody', '');
  const header = el('tr', '');
  for (const label of ['序号', '谱面', '倍速', '准度', '原谱 → 本局段位'])
    header.append(el('th', label));
  head.append(header);
  rows.forEach(({play, acc, usedV1Fallback, base, credited}, i) => {
    const tr = el('tr', '');
    const mode = k === 4 && !usedV1Fallback ? 'V2' : 'V1';
    tr.append(el('td', String(i + 1)), chartName('td', play),
      el('td', play.rate.toFixed(2) + '×'), el('td', (100 * acc).toFixed(2) + '% ' + mode),
      el('td', base.toFixed(2) + ' → ' + credited.toFixed(2)));
    body.append(tr);
  });
  table.append(head, body);
  list.append(table);
}

function showHint(plays, {course, skills}, catalog, context) {
  let ranked = false, local = false, rescan = false;
  for (const p of plays) {
    if (p.source === 'manual' || p.incomplete || p.excluded || p.needsReplay ||
        !Number.isFinite(p.rating?.star_pub)) continue;
    const known = catalog.md5Index.has(p.md5);
    if (known) ranked = true;
    else local = true;
    if (needsDan5Scan(p, catalog)) rescan = true;
  }
  context.setDan5Rescan?.(rescan);
  const speed = skills[2];
  const suggest = ranked && !local &&
    (course.grade >= 10 || speed.status === 'sparse' || speed.grade <= course.grade - 1);
  $('dan5-tip').hidden = !rescan && !suggest;
  $('dan5-scan').hidden = !rescan && !(suggest && pendingUnranked(plays));
  if (rescan || suggest) $('dan5-tip-text').textContent = rescan
    ? '有些本地谱还缺键型，重扫一遍谱面文件夹就能补进五科。'
    : '高段乱键和段位练习谱很多没进官方目录，打过的话补算一下会更准。';
}

export function createDan5Panel(context) {
  const box = $('dan5'), details = $('dan5-details'), help = $('dan5-help'), info = $('dan5-info');
  let revision = 0, selected = 0, result, cards = [];
  help.onclick = () => {
    info.hidden = !info.hidden;
    help.setAttribute('aria-expanded', String(!info.hidden));
  };
  $('dan5-scan').onclick = () => $('unranked-start').click();

  function select(k) {
    selected = k;
    $('dan5-summary').textContent = details.open ? '收起各科计入的谱' : '展开各科计入的谱';
    cards.forEach((card, i) => card.setAttribute('aria-expanded', String(details.open && k === i)));
    tabs.forEach((tab, i) => tab.setAttribute('aria-pressed', String(k === i)));
    if (details.open && result) showRows(result.skills[k], k);
  }
  const tabs = names.map((name, i) => {
    const tab = el('button', name);
    tab.setAttribute('aria-controls', 'dan5-list');
    tab.onclick = () => select(i);
    return tab;
  });
  $('dan5-tabs').replaceChildren(...tabs);
  details.ontoggle = () => select(selected);

  return async (state, view) => {
    const ticket = ++revision;
    box.hidden = true;
    result = null;
    cards = [];
    $('dan5-cards').replaceChildren();
    $('dan5-course').replaceChildren();
    $('dan5-list').replaceChildren();
    $('dan5-tip').hidden = true;
    if (!state.matched) {
      details.open = false;
      selected = 0;
      return;
    }
    try {
      // The demo contains its own descriptions, so it needs no public chart table.
      const [model, catalog] = await Promise.all([loadDan5Model(), state.demo ? null : loadDan5Catalog()]);
      if (ticket !== revision) return;
      const plays = state.demo ? state.plays :
        await (view ?? withDan5Ratings(state.plays, context, catalog, () => ticket !== revision));
      if (ticket !== revision) return;
      result = calculateDan5(plays, state.profile, model, catalog, state.params);
      const {course, skills} = result;
      $('dan5-course').append(el('span', '综合整段参考 ' + formatDan(course.grade), 'badge dan5-estimate'));
      if (course.official) $('dan5-course').append(passBadge(course.official));
      cards = skills.map(card);
      cards.forEach((node, i) => {
        node.onclick = () => {
          details.open = !details.open || i !== selected;
          select(i);
        };
      });
      $('dan5-cards').replaceChildren(...cards);
      details.hidden = false;
      $('dan5-error').hidden = true;
      select(selected);
      if (!state.demo) showHint(plays, result, catalog, context);
    } catch {
      if (ticket !== revision) return;
      details.hidden = true;
      $('dan5-error').hidden = false;
    }
    box.hidden = false;
  };
}
