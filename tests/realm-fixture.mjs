// Small in-memory Realm 24 snapshots. Exercise the actual binary reader and
// embedded users, including nullable legacy IDs and malformed JSON payloads.
export function scoreRealm(rows) {
  const db = Buffer.alloc(32768);
  db.write('T-DB', 16);
  db[20] = 24;
  let pos = 24;
  function node(flags, data, count = data.length) {
    const ref = pos;
    db[ref + 4] = flags;
    db.writeUIntBE(count, ref + 5, 3);
    pos += 8;
    if (Buffer.isBuffer(data)) pos += data.copy(db, pos);
    else for (const n of data) pos = db.writeInt32LE(n, pos);
    pos = (pos + 7) & ~7;
    return ref;
  }
  const ints = values => node(0x06, values), refs = (...values) => node(0x46, values);
  function strings(values) {
    let end = 0;
    return refs(ints(values.map(s => end += Buffer.byteLength(s) + 1)),
      node(0x10, Buffer.from(values.join('\0') + '\0')));
  }
  function table(index, count, columns) {
    const fields = Object.values(columns);
    const spec = refs(ints(fields.map(([type]) => type)), strings(Object.keys(columns)),
      ints(fields.map(([, , attr = 0]) => attr)), 0, 0,
      ints(fields.map(([type, , attr = 0], i) => i | type << 16 | attr << 22)));
    return refs(spec, 0, refs(2 * count + 1, ...fields.map(([, ref]) => ref)), 2 * index + 1, 0, 0, 0, 0);
  }
  const acc = Buffer.alloc(8 * rows.length);
  rows.forEach((r, i) => acc.writeDoubleLE(r.accuracy ?? 1, i * 8));
  const score = table(0, rows.length, {
    RulesetID: [0, ints(rows.map(() => 3))],
    BeatmapInfo: [12, ints(rows.map(() => 1))],
    User: [12, ints(rows.map((r, i) => r.userLink ?? i + 1))],
    Date: [8, refs(ints([-1, ...rows.map((r, i) => 1735689600 + (r.time ?? i))]), ints(rows.map(() => 0)))],
    Passed: [1, ints(rows.map(r => r.passed === false ? 0 : 1))],
    ...(rows.some(r => r.legacy != null) ? {IsLegacyScore: [1, ints(rows.map(r => r.legacy ? 1 : 0))]} : {}),
    Accuracy: [10, node(0x0c, acc, rows.length)],
    ModsJson: [2, strings(rows.map(r => r.mods ?? '[]'))],
    StatisticsJson: [2, strings(rows.map(r => r.stats ?? '{"perfect":454}'))],
    MaximumStatisticsJson: [2, strings(rows.map(r => r.max ?? ''))],
  });
  const users = table(1, rows.length, {
    Username: [2, strings(rows.map(r => r.name ?? 'Name'))],
    OnlineID: [0, ints([-2147483648, ...rows.map(r => r.id ?? -2147483648)]), 16],
  });
  const beatmap = table(2, 1, {
    RulesetID: [0, ints([3])], Keys: [0, ints([4])],
    MD5Hash: [2, strings(['2af9474cdc00229d9cbc30b7a5d9dd57'])],
  });
  db.writeUInt32LE(refs(strings(['Score', 'RealmUser', 'Beatmap']), refs(score, users, beatmap), 2 * db.length + 1), 0);
  return new File([db], 'client.realm');
}
