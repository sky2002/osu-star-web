// Load only for a history import or rematch. The empty journal needs neither dialog.
import {$, el, notice} from './ui.js?v=20270101b';

export function choosePlayer(players, warning, {owner, count, details, preselected} = {}) {
  const dialog = $('choose');
  const box = $('players');
  $('choose-owner').textContent = owner ? `当前档案「${owner}」· ${count} 局` : '';
  $('choose-warning').textContent = warning || '';
  $('choose-mode').hidden = !owner;
  $('choose-merge').checked = true;
  box.replaceChildren();
  const checks = players.map(({name, count}, i) => {
    const {source, userId} = details?.get(name) ?? {};
    const label = el('label', '', 'row'), input = el('input');
    input.type = 'checkbox';
    input.value = name;
    input.checked = preselected ? preselected.has(name) : i === 0;
    const who = el('span', name);
    if (userId && name !== 'osu! #' + userId) who.append(el('small', ' #' + userId));
    label.append(input, who);
    if (source) label.append(el('small', source, 'badge'));
    label.append(el('b', count + ' 局'));
    box.append(label);
    return input;
  });
  function update() {
    const n = checks.filter(c => c.checked).length;
    const total = players.reduce((sum, p, i) => sum + (checks[i].checked ? p.count : 0), 0);
    $('choose-total').textContent = `已选 ${n} 个账号 · 共 ${total} 局`;
    $('choose-confirm').disabled = !n;
  }
  box.onchange = update;
  for (const id of ['choose-all', 'choose-none']) $(id).onclick = () => {
    for (const input of checks) input.checked = id === 'choose-all';
    update();
  };
  update();
  return new Promise(resolve => {
    let choice;
    $('choose-confirm').onclick = () => {
      const names = checks.filter(c => c.checked).map(c => c.value);
      if (!names.length) return;
      choice = {players:names, mode:owner && $('choose-replace').checked ? 'replace' : 'merge'};
      dialog.close();
    };
    dialog.onclose = () => {
      box.replaceChildren();
      box.onchange = dialog.onclose = null;
      for (const id of ['choose-all', 'choose-none', 'choose-confirm']) $(id).onclick = null;
      $('choose-owner').textContent = $('choose-warning').textContent = '';
      resolve(choice);
    };
    dialog.showModal();
    box.scrollTop = 0;
  });
}

// Only after screening, matching and fitting do we know what will survive.
export function confirmReplace({owner, player, counts}) {
  const dialog = $('confirm-replace');
  $('replace-summary').textContent = `用「${player}」替换「${owner}」？${counts}`;
  return new Promise(resolve => {
    let confirmed = false;
    $('replace-approve').onclick = () => { confirmed = true; dialog.close(); };
    dialog.onclose = () => {
      $('replace-approve').onclick = dialog.onclose = null;
      $('replace-summary').textContent = '';
      resolve(confirmed);
    };
    dialog.showModal();
  });
}

export function showImportResult(outcome, {workerFailed, offerReload, warning, retry}) {
  const text = outcome.total ? '已匹配 ' + outcome.matched + ' / ' + outcome.total + ' 局'
    : '已读入 ' + outcome.importedCharts.length + ' 张谱面，接着拖入成绩文件或回放即可。';
  if (outcome.workerFailed || workerFailed) {
    notice([text, ...outcome.warnings].join(' '), true);
    offerReload();
  } else if (outcome.catalogFailed && outcome.pending > 0) {
    if (warning) warning.hidden = true;
    const [reason, ...other] = outcome.warnings;
    notice(text + '。' + reason, true);
    const button = el('button', '重新匹配', 'text');
    button.id = 'match-retry';
    button.type = 'button';
    button.onclick = retry;
    $('status').append(' ', button);
    if (other.length) {
      const more = el('details', '');
      more.append(el('summary','查看其他导入提示'), ...other.map(note => el('p', note)));
      $('status').append(more);
    }
  } else notice([text, ...outcome.warnings].join(' '), outcome.catalogFailed);
}
