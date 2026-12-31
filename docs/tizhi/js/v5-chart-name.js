import {el} from '../../js/v5/ui.js?v=20261231j';

// Both strings can come straight from an untrusted .osu file.
export function chartName(tag, {title, version}) {
  const name = title?.trim() || '';
  const diff = version?.trim();
  if (!diff) return el(tag, name || '本地谱面');
  const suffix = '[' + diff + ']';
  const base = name.endsWith(suffix) ? name.slice(0, -suffix.length).trimEnd() : name;
  const node = el(tag, base ? base + ' ' : '');
  node.append(el('span', suffix, 'chart-diff'));
  return node;
}
