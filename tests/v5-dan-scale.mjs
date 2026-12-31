import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildDanScale, estimateDan } from '../docs/js/v5/dan-scale.js'

const references = {
  groups: [
    { id: 'reform', entries: [
      { id: 'reform-intro-1st', z_dan_pub: -10 },
      { id: 'reform-3rd', z_dan_pub: 3, star_pub: 6 },
      { id: 'reform-2nd', z_dan_pub: 5, star_pub: 7 },
      { id: 'reform-1st', z_dan_pub: 1, star_pub: 8 },
      { id: 'reform-4th', z_dan_pub: 7, star_pub: 9 },
    ] },
    { id: 'ln', entries: [
      { id: 'ln-6', label: '六段', z_dan_pub: 3 },
      { id: 'ln-7', label: '七段', z_dan_pub: 5 },
    ] },
  ],
}

test('V5 段位只由两端 z_dan_pub 决定，拒绝旧星、公共星和原始 z_dan 代填', () => {
  const rating = { z_dan_pub: 4, star_pub: 1, z_dan: 0 }
  const result = estimateDan(rating, references)
  assert.deepEqual(result, { kind: 'at', position: 2.5, label: '2nd–3rd', group: 'reform', extrapolated: false })
  assert.deepEqual(estimateDan({ ...rating, star_pub: 80, z_dan: 50 }, references), result)
  assert.equal(estimateDan({ star_pub: 4, z_dan: 4 }, references), null)
  assert.equal(estimateDan(rating, [{ star: 4 }, { star_pub: 5 }, { z_dan: 1 }]), null)
  assert.equal(estimateDan(rating, references, 'ln').position, 6.5)
  assert.equal(estimateDan(rating, references, 'missing'), null)
})

test('相邻违序、同值档位归并，按段等权，输入不变', () => {
  const rows = [1, 6, 3, 3, 4, 8].map((z_dan_pub, i) => ({ position: i + 1, z_dan_pub }))
  rows.push({ position: 2, z_dan_pub: 6 })
  const before = structuredClone(rows)
  assert.deepEqual(buildDanScale(rows).map(t => [t.position, t.z_dan_pub, t.count]),
    [[1, 1, 1], [3.5, 4, 4], [6, 8, 1]])
  assert.deepEqual(rows, before)
})

test('REFORM 精确命中保留原名，15% 和 85% 含等号，中点归上档低', () => {
  const tiers = [
    { id: 'reform-alpha', label: 'REFORM Alpha', z_dan_pub: 0 },
    { id: 'reform-beta', label: 'REFORM Beta', z_dan_pub: 2 },
  ]
  for (const [f, label] of [
    [0, 'REFORM Alpha'],
    [0.10, '≈ REFORM Alpha'],
    [0.15, '≈ REFORM Alpha'],
    [0.16, 'REFORM Alpha 高'],
    [0.30, 'REFORM Alpha 高'],
    [0.49, 'REFORM Alpha 高'],
    [0.50, 'REFORM Beta 低'],
    [0.70, 'REFORM Beta 低'],
    [0.84, 'REFORM Beta 低'],
    [0.85, '≈ REFORM Beta'],
    [0.90, '≈ REFORM Beta'],
    [1, 'REFORM Beta'],
  ]) {
    assert.deepEqual(estimateDan({ z_dan_pub: 2 * f }, tiers), {
      group: 'reform', kind: f === 0 || f === 1 ? 'at' : 'between',
      label, position: 11 + f, extrapolated: false,
    }, `f = ${f}`)
  }
})

test('LN 和并档在完整段位名后标高低', () => {
  const ln = [
    { id: 'ln-8', label: 'LN 8th Dan', z_dan_pub: 4 },
    { id: 'ln-9', label: 'LN 9th Dan', z_dan_pub: 5 },
  ]
  assert.equal(estimateDan({ z_dan_pub: 4.3 }, ln, 'ln').label, 'LN 8th 高')
  assert.equal(estimateDan({ z_dan_pub: 4.7 }, ln, 'ln').label, 'LN 9th 低')
  assert.equal(estimateDan({ z_dan_pub: 3.1 }, references).label, '2nd–3rd 低')
  assert.equal(estimateDan({ z_dan_pub: 4.9 }, references).label, '2nd–3rd 高')
})

test('两端外推在半档以内（含）标高低，超过半档标高于或低于', () => {
  // The merged scale has z = 1, 4, 7, so one tier spans 3 units at either end.
  for (const [dist, below, above] of [
    [0.3, '1st 偏下（超范围）', '4th 偏上（超范围）'],
    [0.5, '1st 偏下（超范围）', '4th 偏上（超范围）'],
    [0.8, '低于 1st（超范围）', '高于 4th（超范围）'],
  ]) {
    for (const [kind, z_dan_pub, label] of [['below', 1 - 3 * dist, below], ['above', 7 + 3 * dist, above]]) {
      const result = estimateDan({ z_dan_pub }, references)
      assert.equal(result.kind, kind)
      assert.equal(result.extrapolated, true)
      assert.equal(result.label, label, `${kind} ${dist}`)
    }
  }
})

test('插值和两端外推连续、单调，明确标记越界', () => {
  const at = z_dan_pub => estimateDan({ z_dan_pub }, references)
  assert.equal(at(2.5).position, 1.75)
  assert.equal(at(7).extrapolated, false)
  for (const z of [-1, 8]) {
    assert.equal(at(z).extrapolated, true)
    assert.match(at(z).label, /超范围/)
  }
  for (let n = -20; n < 100; n++) assert.ok(at(n / 10).position < at((n + 1) / 10).position)
})

test('无参照、异常值、唯一档位时不会虚构斜率', () => {
  const flat = [{ z_dan_pub: 2 }, { z_dan_pub: 2 }]
  assert.equal(estimateDan({ z_dan_pub: 1 }, flat), null)
  assert.equal(estimateDan({ z_dan_pub: 2 }, flat).position, 1.5)
  assert.equal(estimateDan({ z_dan_pub: NaN }, references), null)
  assert.equal(estimateDan({ z_dan_pub: 1 }, null), null)
})

test('W4 单曲按段去重等权，PAV 后以 0.05 合并相邻读数', () => {
  const data = { groups: [], reformSingles: { entries: [
    { id: 'single-1st-tech', dan: '1st', z_dan_pub: 1 },
    { id: 'single-1st-stamina', dan: '1st', z_dan_pub: 3 },
    { id: 'single-2nd-stamina', dan: '2nd', z_dan_pub: 2.04 },
    { id: 'single-3rd-tech', dan: '3rd', z_dan_pub: 2.09 },
  ] } }
  const tiers = buildDanScale(data, 'reformSingles')
  assert.deepEqual(tiers.map(t => [t.position, t.z_dan_pub]), [[1.5, 2.02], [3, 2.09]])
})

test('W4 的 97 个真实锚谱只含实验段位读数，对应 16 / 14 / 15 个独立档位', () => {
  const data = JSON.parse(readFileSync(new URL('../docs/js/v5/model/dan-references-v5.json', import.meta.url)))
  const all = [...data.groups, data.reformSingles].flatMap(group => group.entries)
  assert.equal(new Set(all.map(entry => entry.id)).size, 97)
  assert.ok(all.every(entry => Number.isFinite(entry.z_dan_pub) && !('star_pub' in entry)))
  // Grouped tiers taken from the independent v5-catalog-r1/dan.py audit.
  for (const [group, count, z, position] of [
    ['reform', 16, 2.906907146270199, 2.5],
    ['ln', 14, 3.9949558081922776, 4.5],
    ['reformSingles', 15, 2.872692991632873, 2.5],
  ]) {
    const tiers = buildDanScale(data, group)
    assert.equal(tiers.length, count)
    assert.ok(tiers.every((t, i) => i === 0 || t.z_dan_pub - tiers[i - 1].z_dan_pub >= data.audit.gap))
    assert.equal(estimateDan({ z_dan_pub: z }, data, group).position, position)
  }
})

test('the website and tosu share the same emik course and four Zeta singles', () => {
  const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
  const web = read('../docs/js/v5/model/dan-references-v5.json');
  const full = read('../tosu/dan-references-v5.json');
  const model = read('../docs/tizhi/data/dan5-model.json');
  const anchors = a => [...a.groups, a.reformSingles].flatMap(g => g.entries.map(x => [x.id, x.z_dan_pub]));
  assert.deepEqual(anchors(web), anchors(full));
  const course = full.groups.find(g => g.id === 'reform').entries.find(e => e.id === 'reform-zeta');
  assert.equal(course.beatmap_id, 4123991);
  assert.equal(model.official[course.md5].k, 5);
  const songs = full.reformSingles.entries.filter(e => e.dan === 'zeta');
  assert.deepEqual(songs.map(e => e.beatmap_id), [4689059,4689062,4689060,4689061]);
  assert.deepEqual(songs.map(e => model.official[e.md5].k), [0,1,2,3]);
  const mean = songs.reduce((sum, e) => sum + e.z_dan_pub, 0) / songs.length;
  assert.equal(buildDanScale(web,'reformSingles').at(-1).z_dan_pub, mean);
  assert.equal(full.audit.scales.reformSingles.s17.z_dan_pub.tiers.at(-1).value, mean);
  assert.equal(estimateDan(songs[2], web, 'reformSingles').position.toFixed(2), '15.83');
  assert.equal(estimateDan(songs[2], web).position.toFixed(2), '15.63');
});
