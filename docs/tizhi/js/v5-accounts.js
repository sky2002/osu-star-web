// RealmUser and APIUser default to 1. Guest/system is 0. Only IDs above
// 1 identify an account, including in legacy exports and saved histories.
export function onlineId(value) {
  const id = typeof value === 'string' ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 1 ? id : null;
}

// The index in this list is stable across appends. Old histories implicitly
// belong to index zero, including plays with no online ID of their own.
export function localAccounts(owner, saved, plays) {
  if (saved?.length) return saved.map(a => ({...a}));
  if (!owner) return [];
  const suffix = plays.find(p => p.accountSuffix)?.accountSuffix || '';
  const userId = onlineId(plays.find(p => onlineId(p.userId))?.userId);
  return [{name:owner.slice(0, owner.length - suffix.length), suffix, userId}];
}

export function displayName(accounts) {
  const names = accounts.map(a => a.name + a.suffix);
  return names.length > 2 ? names[0] + ' 等 ' + names.length + ' 个账号' : names.join(' + ');
}

const synthetic = (name, id) => id && name === 'osu! #' + id;
const idSuffix = id => id ? ' (#' + id + ')' : ' (离线/无ID)';

// Use the original name, never a generated display label, to find a
// binding. In particular a literal "Name (#2)" cannot claim "Name".
function matchAccount({name, userId, suffix}, accounts, uniqueId) {
  const same = accounts.filter(a => a.name.toLowerCase() === name.toLowerCase());
  const exact = same.find(a => a.userId === userId);
  if (exact) return exact;
  if (same.length === 1 && !suffix && !same[0].suffix && !same[0].split) {
    const [a] = same;
    if (!userId || !a.userId) return a;
  }
  if (!same.length && userId && uniqueId) {
    const byId = accounts.filter(a => a.userId === userId);
    if (byId.length === 1 && (synthetic(name, userId) || synthetic(byId[0].name, userId))) return byId[0];
  }
}

export function accountCandidates(scores, accounts, warnings) {
  // A later subset of a split database can have just one real ID left.
  // Keep its offline group separate even when the reader saw no conflict.
  const split = new Set(accounts.filter(a => a.split || a.suffix).map(a => a.name.toLowerCase()));
  if (split.size && scores.some(p => !p.userId && !p.accountSuffix && split.has(p.player.toLowerCase()))) {
    const unsplit = scores.filter(p => !p.accountSuffix);
    groupPlayers(unsplit, warnings, split);
  }
  // Alias ID-only API exports only when there is one unambiguous spelling.
  // Two private servers can assign the same number to different people.
  const names = new Map();
  for (const {player, userId} of scores) {
    if (!userId || synthetic(player, userId)) continue;
    if (!names.has(userId)) names.set(userId, player);
    else if (names.get(userId) !== player) names.set(userId, null);
  }
  const groups = new Map();
  for (const row of scores) {
    const label = synthetic(row.player, row.userId) ? names.get(row.userId) ?? row.player : row.player;
    const key = label.toLowerCase();
    if (!groups.has(key)) groups.set(key, {label, rows:[], ids:new Set(), sources:new Set()});
    const group = groups.get(key);
    group.rows.push(row);
    group.ids.add(row.id);
    group.sources.add(row.source);
    group.suffix ??= row.accountSuffix;
    const id = onlineId(row.userId);
    if (id && group.userId && group.userId !== id) throw Error('发现同名但不是同一个号（账号编号对不上），没法自动合并。');
    group.userId ??= id;
  }
  for (const g of groups.values()) {
    // A loose lazer replay and a hash-less API row can describe one play.
    // Count the same aliases as addScores, retaining distinct replay hashes.
    for (const p of g.rows) {
      if (p.source === 'lazer' && p.id.startsWith('replay:')) g.ids.delete('lazer:' + [p.md5, p.at, p.rate].join(':'));
    }
    const suffix = g.suffix || '';
    g.account = {name:g.label.slice(0, g.label.length - suffix.length), suffix, userId:g.userId};
    g.match = matchAccount(g.account, accounts, names.get(g.userId) !== null);
    g.source = ['stable', 'lazer'].filter(s => g.sources.has(s)).join(' + ');
  }
  return groups;
}

export function bindAccount(accounts, group, replace) {
  const account = !replace && group.match ? group.match : group.account;
  let index = accounts.indexOf(account);
  if (index < 0) {
    // Two single-ID imports may introduce a namesake across separate drops.
    const sibling = accounts.find(a => a.name.toLowerCase() === account.name.toLowerCase());
    if (sibling) {
      sibling.suffix ||= idSuffix(sibling.userId);
      account.suffix ||= idSuffix(account.userId);
    }
    index = accounts.push(account) - 1;
  } else if (synthetic(account.name, account.userId)) {
    // A later named Realm supplies the name needed for linked replay checks.
    Object.assign(account, group.account);
  }
  if (group.suffix && !account.suffix) account.split = true;
  account.userId ??= group.userId;
  for (const row of group.rows) {
    if (index) row.account = index;
    if (account.suffix) row.accountSuffix = account.suffix;
    else delete row.accountSuffix;
  }
  return group.rows;
}

// Group eligible plays before deduplication. A later row can turn an
// apparently unambiguous name into two accounts plus an offline group.
export function groupPlayers(scores, warnings, knownSplits) {
  const groups = new Map();
  for (const {player, userId} of scores) {
    const key = player.toLowerCase(), id = onlineId(userId);
    let group = groups.get(key);
    if (!group) {
      group = {name: player, first: Infinity, ids: new Set()};
      groups.set(key, group);
    }
    // Prefer the spelling of the lowest real ID, even if it arrived last.
    const rank = id ?? Infinity;
    if (rank < group.first || (rank === group.first && player < group.name)) {
      group.name = player;
      group.first = rank;
    }
    group.ids.add(id);
  }
  let conflicts = 0, offline = false;
  for (const group of groups.values()) {
    const hasOffline = group.ids.has(null);
    if (group.ids.size - Number(hasOffline) < 2 &&
        !(hasOffline && group.ids.size > 1 && knownSplits?.has(group.name.toLowerCase()))) continue;
    conflicts++;
    offline ||= group.ids.has(null);
    group.labels = new Map();
    for (const id of group.ids) {
      let label = group.name + idSuffix(id);
      // A literal username in an imported replay can itself look like a label.
      while (groups.has(label.toLowerCase())) label += '·';
      group.labels.set(id, label);
    }
  }
  for (const score of scores) {
    const group = groups.get(score.player.toLowerCase());
    if (group.labels) {
      score.player = group.labels.get(onlineId(score.userId));
      score.accountSuffix = score.player.slice(group.name.length);
    } else score.player = group.name;
  }
  if (conflicts) warnings.unshift('发现 ' + conflicts + ' 组同名但不是同一个号（在线 ID 不同），已帮你分开列出。' +
    (offline ? '没有编号的离线成绩单列在「离线/无ID」。' : '') + '请在列表中选择你自己的号。');
}
