// dan-references-v5.json: { groups: [{ id, entries: [{ id, label, z_dan_pub }] }] }.
// A single scale can instead be passed as [{ position, label, z_dan_pub }].
// z_dan_pub is the only difficulty coordinate used on BOTH sides of the comparison.
const GREEK = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta']
const MERGE_GAP = 0.05 // W4 v5-catalog-r1/dan.py audit

function entriesFor(refs, group) {
  if (Array.isArray(refs)) return refs
  const groups = refs?.groups
  const groupData = Array.isArray(groups) ? groups.find(g => g?.id === group) : groups?.[group]
  const section = groupData ?? refs?.[group] ?? refs
  if (Array.isArray(section)) return section
  return section?.entries ?? section?.references ?? []
}

function rank(entry, index) {
  const id = String(entry.dan ?? entry.id ?? '').toLowerCase().replace(/^(?:reform|ln)-/, '')
  if (id.includes('intro')) return null
  const ordinal = id.match(/^(\d+)(?:st|nd|rd|th)?$/)
  const greekIndex = GREEK.indexOf(id)
  const position = entry.position ?? entry.pos ?? (ordinal ? Number(ordinal[1])
    : greekIndex >= 0 ? 11 + greekIndex : index + 1)
  if (!Number.isFinite(position)) return null
  const label = entry.dan ? `REFORM ${entry.dan}` : String(entry.label || id || position)
  return { position, label: label.replace(/^(LN \d+\w*) Dan.*$/, '$1') }
}

/** Equal-weight PAV by rank. Repeated references for one rank get a single vote. */
export function buildDanScale(references, group = 'reform') {
  const rows = entriesFor(references, group)
  if (!Array.isArray(rows)) return []
  const ranks = new Map()
  rows.forEach((row, index) => {
    if (!Number.isFinite(row?.z_dan_pub) || (row.group && row.group !== group)) return
    const point = rank(row, index)
    if (!point) return
    const item = ranks.get(point.position) ?? { ...point, sum: 0, count: 0 }
    item.sum += row.z_dan_pub
    item.count++
    ranks.set(point.position, item)
  })

  const stack = []
  const average = rows => rows.reduce((sum, row) => sum + row.sum / row.count, 0) / rows.length
  for (const row of [...ranks.values()].sort((a, b) => a.position - b.position)) {
    let block = [row]
    while (stack.length && average(stack[stack.length - 1]) > average(block)) block = stack.pop().concat(block)
    stack.push(block)
  }
  // Keep the audit's order: first resolve inversions, then tie nearby levels
  // from left to right. Always average over original ranks, not pooled means.
  const merged = []
  for (const block of stack) {
    const prior = merged[merged.length - 1]
    if (prior && average(block) - average(prior) < MERGE_GAP) prior.push(...block)
    else merged.push(block)
  }
  return merged.map(block => ({
    position: block.reduce((sum, row) => sum + row.position, 0) / block.length,
    z_dan_pub: average(block),
    label: block.length === 1 ? block[0].label : `${block[0].label}–${block[block.length - 1].label}`,
    count: block.length,
  }))
}

/** Interpolate between PAV tiers. Outside supported levels, keep extrapolation explicit. */
export function estimateDan(rating, references, group = 'reform') {
  const z = rating?.z_dan_pub
  if (!Number.isFinite(z)) return null
  const tiers = buildDanScale(references, group)
  const upper = tiers.findIndex(t => t.z_dan_pub >= z)
  if (tiers[upper]?.z_dan_pub === z) {
    const { position, label } = tiers[upper]
    return { group, kind: 'at', label, position, extrapolated: false }
  }
  if (tiers.length < 2) return null
  const kind = upper < 0 ? 'above' : upper === 0 ? 'below' : 'between'
  const right = upper < 0 ? tiers.length - 1 : Math.max(1, upper)
  const lo = tiers[right - 1], hi = tiers[right]
  const gap = hi.z_dan_pub - lo.z_dan_pub
  const f = (z - lo.z_dan_pub) / gap
  const position = lo.position + f * (hi.position - lo.position)
  if (!Number.isFinite(position)) return null
  let label
  if (kind === 'below') {
    const dist = (lo.z_dan_pub - z) / gap
    label = dist <= 0.5 ? `${lo.label} 偏下（超范围）` : `低于 ${lo.label}（超范围）`
  } else if (kind === 'above') {
    const dist = (z - hi.z_dan_pub) / gap
    label = dist <= 0.5 ? `${hi.label} 偏上（超范围）` : `高于 ${hi.label}（超范围）`
  } else if (f <= 0.15) label = `≈ ${lo.label}`
  else if (f >= 0.85) label = `≈ ${hi.label}`
  else label = f < 0.5 ? `${lo.label} 高` : `${hi.label} 低`
  return { group, kind, label, position, extrapolated: kind !== 'between' }
}
