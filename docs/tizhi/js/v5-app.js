import { $, notice, setup } from '../../js/v5/ui.js?v=20270101b';
import { wireImport } from './v5-folders.js?v=20270101b';
import { wireUnranked } from './v5-unranked-panel.js?v=20270101b';

const charts = new Map();
let context, local, sample, showJournal, showPending, demoRequest = 0;

// The empty journal needs neither chart rendering nor the calibration form.
// A newer store notification may arrive while the module is in flight.
async function render(state) {
  showPending?.(state);
  if (!showJournal && !state.total) return;
  try {
    if (!showJournal) {
      const {createJournal} = await import('./v5-journal.js?v=20270101b');
      if (state !== (sample ?? local)) return;
      showJournal ??= createJournal(context);
    }
    showJournal(state);
  } catch (err) { notice('档案显示失败。' + err.message, true); }
}

context = await setup({
  journal:true,
  onState(state) {
    local = state;
    sample = null;
    ++demoRequest;
    if (context) render(state);
  },
  getCharts:()=> [...charts.values()],
  onCharts:rows=>rows.forEach(c=>charts.set(c.md5,c)),
});
context.store.subscribe(({type}) => { if (type === 'clear') charts.clear(); });
for (const [btn, box] of [['ingest-help', 'ingest-info'], ['affinity-help', 'affinity-info'], ['trend-help', 'trend-info']]) {
  $(btn).onclick = () => {
    $(box).hidden = !$(box).hidden;
    $(btn).setAttribute('aria-expanded', !$(box).hidden);
  };
}
if (context.preview) {
  for (const id of ['choose-files', 'folder', 'retry']) $(id).disabled = true;
  $('unranked').hidden = true;
} else {
  wireImport(context);
  showPending = wireUnranked(context);
}
await render(local);
$('demo').onclick = async () => {
  if (sample) {
    sample = null;
    notice();
    return render(local);
  }
  $('demo').disabled = true;
  const request = ++demoRequest;
  try {
    const {previewDemo} = await import('./v5-import.js?v=20270101b');
    const result = await previewDemo({params:context.params});
    if (request !== demoRequest) return;
    sample = {...result,params:context.params};
    notice(sample.warnings.join(' '));
    await render(sample);
  } catch (err) { notice(err.message,true); }
  finally { $('demo').disabled = false; }
};
