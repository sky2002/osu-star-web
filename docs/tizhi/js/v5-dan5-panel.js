import {$, el} from '../../js/v5/ui.js?v=20261231j';
import {pendingUnranked} from '../../js/v5/unranked-reminder.js';
import {needsDan5Scan} from './v5-chart-flags.js?v=20261231j';
import {chartName} from './v5-chart-name.js?v=20261231j';
import {loadDan5Catalog, loadDan5Model} from './v5-dan5-catalog.js?v=20261231j';
import {calculateDan5, formatDan} from './v5-dan5-engine.js';
import {withDan5Ratings} from './v5-import.js?v=20261231j';

const names = ['叠', '技', '乱', '切', '长条'];
const previewSize = 50;
const percent = weight => (weight * 100).toFixed(2) + '%';
const lnLabels = {counted:'计入', same_song_rate:'同歌另速', stray:'偏低未计',
  outside_top20:'榜外参考', sparse:'未计入'};

function passBadge(clear) {
  const badge = el('span', `实过 ${clear.label} · ${(100 * clear.acc).toFixed(1)}%`, 'badge dan5-pass');
  if (Number.isFinite(clear.at)) badge.title = new Date(clear.at).toISOString().slice(0, 10);
  return badge;
}

function sampleLabel({mode, have, status, tailWeight, fallbackGrade}) {
  if (mode === 'top20_equal')
    return status === 'reference' ? `计入 ${have}/20 首` : `粗估 · ${have}/20`;
  if (status === 'sparse') {
    const baseline = fallbackGrade == null ? '暂无段位' : '巅峰托底';
    return have ? `${have} 首 · ${baseline}` : baseline;
  }
  const tail = fallbackGrade != null && tailWeight >= .01 ? ` · 托底 ${Math.round(tailWeight * 100)}%` : '';
  return `计入 ${have} 首` + tail;
}

function card(skill, k) {
  const {grade, status, official} = skill;
  const button = el('button', '', 'dan5-card');
  button.setAttribute('aria-controls', 'dan5-details');
  const head = el('span', '', 'row');
  head.append(el('b', names[k]), el('span', sampleLabel(skill), 'badge ' + status));
  button.append(head, el('strong', formatDan(grade, k === 4)),
    el('small', Number.isFinite(grade) ? `约 ${grade.toFixed(2)} 段` : '—'));
  if (official) button.append(passBadge(official));
  return button;
}

function summary({mode, have, status, songWeight, tailWeight, fallbackGrade}) {
  if (mode === 'top20_equal') {
    const sparse = status !== 'sparse' ? '' : fallbackGrade == null
      ? '不足 4 首，暂无段位。' : '不足 4 首，先按历史巅峰水平和偏科粗估。';
    return '算分按同歌最高前 20 首直接平均，下表按不同倍速列出全部合格长条谱。' + sparse;
  }
  if (fallbackGrade == null) return status === 'sparse'
    ? '暂无历史巅峰档案，攒够 4 首代表曲后可估算段位。'
    : `暂无历史巅峰档案，当前完全按这 ${have} 首代表曲计算。`;
  return `${have} 首代表曲占 ${percent(songWeight)}，历史巅峰托底 ${percent(tailWeight)}（约 ${fallbackGrade.toFixed(2)} 段）。`;
}

function showRows(skill) {
  const {eligibleRows, eligibleCount, tailWeight, fallbackGrade} = skill;
  const ln = skill.mode === 'top20_equal';
  const showTail = !ln && tailWeight > .0001 && fallbackGrade != null;
  const list = $('dan5-list');
  list.replaceChildren(el('p', summary(skill), 'small muted'));
  if (!eligibleCount && !showTail) return;
  const table = el('table', ''), head = el('thead', ''), body = el('tbody', '');
  const header = el('tr', '');
  for (const label of ['序号', '谱面', '倍速', '准度', '原谱 → 本局段位', ln ? '状态' : '权重'])
    header.append(el('th', label));
  head.append(header);
  table.append(head, body);
  if (showTail) {
    const foot = el('tfoot', ''), tr = el('tr', '');
    tr.append(el('td', '托底'), el('td', '历史巅峰档案'), el('td', ''), el('td', ''),
      el('td', fallbackGrade.toFixed(2) + ' 段'), el('td', percent(tailWeight)));
    foot.append(tr);
    table.append(foot);
  }
  list.append(table);
  const more = eligibleCount > previewSize ? el('button', '', 'text dan5-more') : null;
  if (more) list.append(more);
  const divisor = !ln && fallbackGrade == null && skill.status !== 'sparse' ? skill.songWeight : 1;
  function renderRows(expanded) {
    const rows = expanded ? eligibleRows : eligibleRows.slice(0, previewSize);
    body.replaceChildren();
    rows.forEach(({play, acc, usedV1Fallback, base, credited, counted, weight, reason}, i) => {
      const tr = el('tr', '', counted ? '' : 'dan5-uncounted');
      const mode = ln && !usedV1Fallback ? 'V2' : 'V1';
      const label = ln ? lnLabels[reason] : counted ? percent(weight / divisor)
        : reason === 'stray' ? '偏低未计' : '百首外';
      tr.append(el('td', String(i + 1)), chartName('td', play),
        el('td', play.rate.toFixed(2) + '×'), el('td', (100 * acc).toFixed(2) + '% ' + mode),
        el('td', base.toFixed(2) + ' → ' + credited.toFixed(2)), el('td', label));
      body.append(tr);
    });
    if (more) {
      more.textContent = expanded ? `收起至前 ${previewSize} 首` : `展开全部 ${eligibleCount} 首`;
      more.setAttribute('aria-expanded', String(expanded));
      more.onclick = () => renderRows(!expanded);
    }
  }
  renderRows(false);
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
    $('dan5-summary').textContent = details.open ? '收起各科合格谱面' : '展开各科合格谱面';
    cards.forEach((card, i) => card.setAttribute('aria-expanded', String(details.open && k === i)));
    tabs.forEach((tab, i) => tab.setAttribute('aria-pressed', String(k === i)));
    if (details.open && result) showRows(result.skills[k]);
  }
  const tabs = names.map((name, i) => {
    const tab = el('button', name);
    tab.setAttribute('aria-controls', 'dan5-list');
    tab.onclick = () => select(i);
    return tab;
  });
  $('dan5-tabs').replaceChildren(...tabs);
  details.ontoggle = () => select(selected);

  return async (state, view, partialView = () => false) => {
    const ticket = ++revision;
    box.hidden = true;
    const warning = $('dan5-partial');
    if (warning) warning.hidden = true;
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
      let partial = false;
      const plays = state.demo ? state.plays :
        await (view ?? withDan5Ratings(state.plays, context, catalog,
          () => ticket !== revision, () => { partial = true; }));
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
      if (warning) warning.hidden = !(partial || partialView());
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
