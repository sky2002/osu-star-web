import { $, notice } from '../../js/v5/ui.js?v=20261231j';
import { pendingUnranked, shouldRemindUnranked } from '../../js/v5/unranked-reminder.js';

export function wireUnranked(context) {
  const panel = $('unranked'), guide = $('unranked-guide');
  let update, pending = 0, rescan = false;
  // A matched local chart may predate key-pattern storage. Allow a targeted
  // rescan without counting these completed plays in the missing-star banner.
  context.setDan5Rescan = needed => {
    rescan = needed;
    update?.(pending || rescan);
  };
  async function loadControls() {
    try {
      const {controls} = await import('./v5-unranked-controls.js?v=20261231j');
      update ??= controls(context);
      update(pending || rescan);
    } catch { notice('无法加载本地批算面板，请刷新后重试。', true); }
  }
  panel.ontoggle = () => {
    if (panel.open && !update) loadControls();
  };

  async function openPending() {
    panel.open = true;
    if (!update) await loadControls();
    if (!panel.open || !update) return;
    const mode = $('unranked-pending'), choose = $('unranked-choose');
    if (!mode.checked && !mode.disabled) mode.click();
    panel.scrollIntoView({block:'start', behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
    (choose.disabled ? $('unranked-summary') : choose).focus({preventScroll:true});
  }
  $('unranked-start').onclick = openPending;
  const followHash = () => {
    if (location.hash === '#unranked') openPending();
  };
  window.addEventListener('hashchange', followHash);
  followHash();

  return state => {
    pending = state.demo ? 0 : pendingUnranked(state.plays);
    $('unranked-banner').hidden = !shouldRemindUnranked(state, pending);
    $('unranked-count').textContent = pending;
    guide.hidden = !pending;
    guide.textContent = pending ? `还有 ${pending} 局待匹配。重新匹配后仍缺星数的，可以用原谱补算。` : '';
    rescan = false;
    update?.(pending);
  };
}
