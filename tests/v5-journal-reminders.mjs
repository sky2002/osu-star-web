import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {DEFAULT_PARAMS} from '../docs/js/v5/personal-predictor.js';
import {pendingUnranked, shouldRemindUnranked} from '../docs/js/v5/unranked-reminder.js';
import {affinityStars} from '../docs/tizhi/js/v5-journal.js';
import {wireUnranked} from '../docs/tizhi/js/v5-unranked-panel.js';

test('journal compares typical star shifts on the public scale without rewriting u', () => {
  // Representative coefficients for the U2/U3 examples.
  const u = Object.freeze([.205, .29, .12, .16]);
  const stars = affinityStars(u, DEFAULT_PARAMS);
  assert.deepEqual(stars.map(n => n.toFixed(6)), ['0.159718', '0.085359', '0.071787', '0.046282']);
  assert.equal(Math.max(...stars), stars[0]);
  assert.equal(affinityStars([.1, -.05, -.4, .1], DEFAULT_PARAMS)[2].toFixed(6), '-0.239290');
  assert.deepEqual(affinityStars([1, 1, -1, 1], {star_field:'star_pub', pub_scale_a:2}),
    [.5061, .1912, -.3886, .1879]);
});

test('reminders count only valid missing plays, including repeated attempts and changed rates', () => {
  const missing = {source:'stable', md5:'a'.repeat(32), rate:1};
  assert.equal(pendingUnranked([
    missing, missing, {...missing, rate:1.17, source:'lazer'},
    {...missing, rating:{star_pub:0}}, {...missing, rating:{star_pub:6}},
    {...missing, incomplete:true}, {...missing, excluded:true},
    {...missing, needsReplay:true}, {...missing, source:'manual'},
  ]), 3);
  assert.equal(shouldRemindUnranked({matched:0}, 0), false);
  assert.equal(shouldRemindUnranked({matched:0}, 1), true);
  assert.equal(shouldRemindUnranked({matched:18}, 3), false);
  assert.equal(shouldRemindUnranked({matched:17}, 3), true);
  assert.equal(shouldRemindUnranked({matched:200}, 19), false);
  assert.equal(shouldRemindUnranked({matched:200}, 20), true);
  assert.equal(shouldRemindUnranked({matched:1, demo:true}, 20), false);
});

test('reminder opens the pending controls and Chrome uses the directory input on the first click', async t => {
  const html = await readFile(new URL('../docs/tizhi/index.html', import.meta.url), 'utf8');
  assert.match(html, /<input type="file" id="unranked-files" webkitdirectory/);
  assert.match(html, /上传 X 个文件到此网站.*本地.*绝不上传/);

  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, {});
    return nodes.get(id);
  };
  const panel = get('unranked'), mode = get('unranked-pending');
  const input = get('unranked-files'), choose = get('unranked-choose');
  panel.insertAdjacentHTML = t.mock.fn();
  panel.scrollIntoView = t.mock.fn();
  const ready = Promise.withResolvers();
  choose.focus = t.mock.fn(ready.resolve);
  input.click = t.mock.fn();
  mode.click = () => { mode.checked = true; get('unranked-modes').onchange(); };
  const window = new EventTarget();
  window.showDirectoryPicker = t.mock.fn(async () => { throw new DOMException('cancel', 'AbortError'); });
  Object.assign(globalThis, {window, document:{getElementById:get}, location:{hash:'#unranked'}, matchMedia:() => ({matches:false})});
  t.after(() => {
    for (const key of ['window', 'document', 'location', 'matchMedia']) delete globalThis[key];
  });
  const render = wireUnranked({store:{persistent:true, subscribe() {}}});
  const banner = get('unranked-banner');
  const matched = Array(17).fill({source:'stable', rating:{star_pub:6}});
  const state = {matched:17, plays:[...matched, ...Array(3).fill({source:'stable'})]};
  render(state);
  await ready.promise;
  assert.ok(panel.open && mode.checked && !choose.disabled);
  assert.equal(banner.hidden, false);
  assert.equal(Number(get('unranked-count').textContent), 3);
  panel.open = mode.checked = false;
  await get('unranked-start').onclick();
  assert.ok(panel.open && mode.checked && !choose.disabled);
  assert.equal(panel.scrollIntoView.mock.calls[1].arguments[0].behavior, 'smooth');
  assert.equal(choose.focus.mock.callCount(), 2);
  assert.equal(input.click.mock.callCount(), 0);
  await choose.onclick();
  assert.equal(input.click.mock.callCount(), 1);
  assert.equal(window.showDirectoryPicker.mock.callCount(), 0);

  panel.open = mode.checked = false;
  location.hash = '#unranked';
  window.dispatchEvent(new Event('hashchange'));
  assert.ok(panel.open && mode.checked);
  assert.equal(choose.focus.mock.callCount(), 3);
  assert.equal(panel.insertAdjacentHTML.mock.callCount(), 1);
  render({...state, demo:true});
  assert.ok(banner.hidden && get('unranked-guide').hidden);
  render(state);
  assert.equal(banner.hidden, false);
  render({matched:20, plays:Array(20).fill(matched[0])});
  assert.ok(banner.hidden && choose.disabled);
});
