import { $, notice } from '../../js/v5/ui.js';

export function wireUnranked(context) {
  const panel = $('unranked'), guide = $('unranked-guide');
  let update, pending = 0;
  panel.ontoggle = async () => {
    if (!panel.open || update) return;
    try {
      const {controls} = await import('./v5-unranked-controls.js');
      update ??= controls(context);
      update(pending);
    } catch { notice('无法加载本地批算面板，请刷新后重试。', true); }
  };
  return state => {
    if (state.demo) return;
    pending = state.plays.filter(p => !p.incomplete && !p.excluded && !p.needsReplay &&
      p.source !== 'manual' && !Number.isFinite(p.rating?.star_pub)).length;
    guide.hidden = !pending;
    guide.textContent = pending ? `还有 ${pending} 局待算星。选择原谱目录，将匹配的成绩纳入水平和四轴偏科估算。` : '';
    update?.(pending);
  };
}
