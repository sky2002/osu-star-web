// RealmUser and APIUser default to 1. Guest/system is 0. Only IDs above
// 1 identify an account, including in legacy exports and saved histories.
export function onlineId(value) {
  const id = typeof value === 'string' ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 1 ? id : null;
}

// Group eligible plays before deduplication. A later row can turn an
// apparently unambiguous name into two accounts plus an offline group.
export function groupPlayers(scores, warnings) {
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
    if (group.ids.size - Number(group.ids.has(null)) < 2) continue;
    conflicts++;
    offline ||= group.ids.has(null);
    group.labels = new Map();
    for (const id of group.ids) {
      let label = group.name + (id ? ' (#' + id + ')' : ' (离线/无ID)');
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
  if (conflicts) warnings.unshift('发现 ' + conflicts + ' 个同名玩家对应多个在线 ID，已按账号分开。' +
    (offline ? '这些玩家的无 ID 成绩单列为「离线/无ID」。' : '') + '请在玩家列表中选择自己的档案。');
}
