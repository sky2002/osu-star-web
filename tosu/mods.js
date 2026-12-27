// Only the clock rate changes the input sent to V5. Refresh notes from each
// websocket frame even when the corresponding map + rate stays in the cache.
const SPEED = new Map([['DT', 1.5], ['NC', 1.5], ['HT', 0.75], ['DC', 0.75]]);
const CHART = new Set(['RD', 'IN', 'HO', 'NR', 'DS', 'CO', 'TP']);
const VARIABLE_SPEED = new Set(['WU', 'WD', 'AS']);
const IGNORED = new Set(['HD', 'FL', 'FI', 'NF', 'SD', 'PF', 'MR', 'TD', 'CL', 'BL', 'MU',
  'V2', 'SV2', 'AT', 'CN', 'AP', 'RX', 'SO']);
const UNRECORDED = new Set(['V2', 'SV2', 'AT', 'CN', 'AP', 'RX', 'SO', 'MR', 'CL']);
const LEGACY = 'NF EZ TD HD HR SD DT RX HT NC FL AT SO AP PF 4K 5K 6K 7K 8K FI RD CN TP 9K CO 1K 3K 2K V2 MR'.split(' ');
const invalid = why => ({ ok: false, why });
const validRate = n => Number.isFinite(n) && n >= 0.25 && n <= 4;
const badRate = () => invalid('倍速须在 0.25×–4.00× 范围内');
const number = x => typeof x === 'string' && x.trim() ? Number(x) : x;

function entries(mods) {
  if (Array.isArray(mods)) return mods;
  if (Array.isArray(mods?.array) && mods.array.length) return mods.array;
  // Earlier v2 versions only sent a bitmask and a concatenated name.
  if (Number.isInteger(mods?.number) && mods.number) {
    return LEGACY.filter((_, bit) => mods.number & (1 << bit));
  }
  const name = typeof mods === 'string' ? mods : mods?.name;
  if (!name || /^no\s*mod$/i.test(name)) return [];
  return String(name).toUpperCase().replace(/[\s,+]/g, '').match(/SV2|\d+K|.{1,2}/g) ?? [];
}

export function readMods(mods) {
  const reported = number(mods?.rate);
  let custom = number(mods?.speed_change);
  if (reported != null && !validRate(reported) || custom != null && !validRate(custom)) return badRate();
  const names = new Set(), ignored = [], notes = [];
  let standard, odAdjusted = false;
  for (const mod of entries(mods)) {
    const ac = String(mod?.acronym ?? (typeof mod === 'string' ? mod : '')).trim().toUpperCase();
    const settings = mod?.settings ?? mod ?? {};
    const change = number(settings.speed_change);
    if (change != null) {
      if (!validRate(change) || custom != null && change !== custom) return badRate();
      custom = change;
    }
    if (!ac && mod != null && typeof mod === 'object' && change == null) return invalid('无法识别 Mod');
    if (!ac || ac === 'NM' || ac === 'NOMOD') continue;
    if (SPEED.has(ac)) {
      if (standard && standard !== SPEED.get(ac)) return invalid('变速 Mod 冲突');
      standard = SPEED.get(ac);
    } else if (ac === 'DA' || ac === 'HR' || ac === 'EZ') {
      const keys = number(settings.circle_size);
      if (keys != null && keys !== 4) return invalid('DA 改了键数，仅支持 4K');
      if (ac !== 'DA' || settings.overall_difficulty != null) odAdjusted = true;
    } else if (/^\d+K$/.test(ac)) {
      if (ac !== '4K') return invalid(`${ac} 不支持，仅支持 4K`);
    } else if (CHART.has(ac)) {
      return invalid(`${ac} 会改变谱面或判定，暂不支持`);
    } else if (VARIABLE_SPEED.has(ac)) {
      return invalid(`${ac} 倍速随时间变化，暂不支持`);
    } else if (IGNORED.has(ac)) {
      if (!names.has(ac)) ignored.push(ac);
    } else return invalid(`不支持的 Mod（${ac}）`);
    names.add(ac);
  }

  // Some tosu frames report a default rate of 1 alongside DT/HT. An explicit
  // lazer speed setting (including 1.00) always describes the chosen clock.
  const rate = custom ?? (reported != null && reported !== 1 ? reported : standard ?? 1);
  if (odAdjusted) notes.push('V5 按文件 OD 计算，Mod 判定窗仅供参考');
  if (ignored.length) notes.push(`已忽略 ${ignored.join(' ')}`);
  const recordable = !odAdjusted && !ignored.some(ac => UNRECORDED.has(ac));
  // The legacy bit mask includes the DT bit for NC.
  const speedMod = names.has('NC') ? 'NC' : names.has('DC') ? 'DC' : [...names].find(ac => SPEED.has(ac)) ?? '';
  return { ok: true, rate, key: String(rate), speedMod, notes, ignored, acronyms: [...names], odAdjusted, recordable };
}
