import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, statSync} from 'node:fs';
import test from 'node:test';
import {V5WorkerClient} from '../docs/js/v5/worker-client.js';

const docs = new URL('../docs/', import.meta.url);
const site = new URL('https://example.test/osu-star-web/');
const read = path => readFileSync(new URL(path, docs), 'utf8');
// Bump the entry URLs and versioned Worker imports together on each incompatible release.
const stamp = read('index.html').match(/src="js\/v5\/app\.js(\?v=\d{8}[a-z]*)"/)?.[1];
const pages = [
  ['index.html', 'js/v5/app.js', ['css/v5.css', 'css/v5-chart.css', 'css/v5-acc-curve.css']],
  ['pp/index.html', 'pp/app.js', ['css/v5.css', 'pp/pp.css']],
  ['tizhi/index.html', 'tizhi/js/v5-app.js', ['css/v5.css', 'css/v5-tizhi-lazer.css']],
];

for (const [page, entry, styles] of pages) {
  const html = read(page);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];

  test(page + ' preserves the exact theme script and its script-src hash', () => {
    const inline = scripts.filter(([, attrs]) => !/\bsrc\s*=/.test(attrs));
    assert.equal(inline.length, 1);
    const hash = createHash('sha256').update(inline[0][2]).digest('base64');
    assert.equal(hash, 'kQToJI6qsk+Kt8IOnj5OGwi2OUPyTwE+Zgic782Kj5g=');
    const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
    const scriptSrc = policy?.match(/(?:^|;)\s*script-src\s+([^;]+)/)?.[1];
    assert.deepEqual(scriptSrc?.match(/'sha256-[^']+'/g), ["'sha256-" + hash + "'"]);
  });

  test(page + ' loads the same version of local styles and module under the Pages mount', () => {
    assert.ok(stamp, 'missing ?v=YYYYMMDD<revision> on the chart entry');
    const external = scripts.filter(([, attrs]) => /\bsrc\s*=/.test(attrs));
    assert.equal(external.length, 1);
    assert.match(external[0][1], /\btype="module"/);
    const links = [...html.matchAll(/<link\b[^>]*>/gi)].map(m => m[0]).filter(tag => /\brel="stylesheet"/.test(tag));
    const refs = [...links.map(tag => tag.match(/\bhref="([^"]+)"/)?.[1]), external[0][1].match(/\bsrc="([^"]+)"/)?.[1]];
    const expected = [...styles, entry];
    assert.deepEqual(refs.map(ref => new URL(ref, new URL(page, site)).href),
      expected.map(file => new URL(file + stamp, site).href));
    for (const file of expected) assert.ok(statSync(new URL(file, docs)).isFile(), file);
  });
}

// Run the real entry, setup() and first state update with a smaller HTML control
// set. A guard on the event binding alone would still fail on the first read.
function stubPage(t, page, missing = []) {
  const ids = new Set(), nodes = new Map();
  function addIds(html) {
    for (const [, id] of html.matchAll(/\sid="([^"]+)"/g)) ids.add(id);
  }
  addIds(read(page));
  function element() {
    const node = {
      dataset:{}, children:[], clientWidth:0, classList:{toggle() {}}, style:{setProperty() {}},
      get innerHTML() { return this.html; },
      set innerHTML(html) { this.html = html; addIds(html); },
      insertAdjacentHTML(position, html) { addIds(html); },
      addEventListener() {}, append() {}, replaceChildren() {},
      setAttribute() {}, getAttribute() {}, removeAttribute() {}, toggleAttribute() {},
      querySelector:element,
    };
    node.parentElement = node;
    return node;
  }
  function get(id) {
    if (!ids.has(id) || missing.includes(id)) return null;
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  if (get('card')) get('card').content = {firstElementChild:element()};
  const workers = [], frames = [];
  class Worker {
    constructor(url, options) {
      this.url = url;
      this.type = options.type;
      workers.push(this);
    }
    postMessage(message) {
      this.message = message;
      if (message.op === 'register') this.onmessage({data:{id:message.id, value:{chartId:'example'}}});
    }
  }
  const globals = {
    Worker, window:element(), location:{hash:''}, matchMedia:element,
    document:{getElementById:get, querySelector:element, querySelectorAll:() => [], createElement:element,
      createElementNS:element, documentElement:element(), body:element(), addEventListener() {}},
    requestAnimationFrame:fn => frames.push(fn), cancelAnimationFrame() {},
    fetch:async url => new Response(readFileSync(new URL(url))),
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    globalThis[key] = value;
    t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  }
  return {get, frames, workers};
}

function checkWorker(workers, file, version = stamp) {
  assert.equal(workers.length, 1);
  assert.equal(workers[0].type, 'module');
  assert.equal(workers[0].url.href, new URL(file + version, docs).href);
  assert.ok(statSync(new URL(file, docs)).isFile());
  return workers[0].message;
}

test('The catalog manifest pin covers the exact shipped bytes', () => {
  const bytes = readFileSync(new URL('js/v5/model/catalog/manifest.json', docs));
  const helper = read('js/v5/catalog-retry.js');
  assert.ok(helper.includes("sha256:'" + createHash('sha256').update(bytes).digest('hex') + "'"));
  assert.ok(helper.includes('bytes:' + bytes.length + ','));
});

test('The chart, Dan references, journal and PP scoring modules share the release stamp', () => {
  assert.equal(stamp, '?v=20270101b');
  for (const [file, ...dependencies] of [
    ['js/v5/app.js', './model/dan-references-v5.json', './rates.js', './acc-curve.js', './chart-retry.js',
      './retry-predictor.js', './plots.js', './manual.js', './pack-nav.js', './ui.js', './catalog-retry.js'],
    ['js/v5/ui.js', './worker-client.js', './profile-store.js', './history-ui.js', '../../tizhi/js/v5-import.js'],
    ['js/v5/profile-store.js', './rating-kind.js'],
    ['js/v5/history-ui.js', './ui.js'],
    ['js/v5/pack-nav.js', './ui.js'],
    ['js/v5/catalog.js', './catalog-retry.js'],
    ['js/v5/acc-curve.js', './rates.js'],
    ['js/v5/chart-retry.js', './rates.js', './retry-predictor.js'],
    ['js/v5/plots.js', './rates.js', './ui.js'],
    ['js/v5/manual.js', './rates.js', './ui.js', '../../tizhi/js/v5-import.js'],
    ['js/v5/worker-client.js', './worker.js'],
    ['js/v5/worker.js', './worker-files.js', './catalog.js', './catalog-retry.js', './legacy.js', './spark.js',
      './worker-total.js', './worker-pool.js', '../../tizhi/js/v5-import-reader.js'],
    ['js/v5/legacy.js', './spark.js'],
    ['js/v5/spark.js', './model/weights_v5_spark_fp32.bin'],
    ['js/v5/worker-files.js', '../../tizhi/js/v5-dan5-catalog.js'],
    ['js/pp-math.js', './v5/rates.js', './v5/catalog-retry.js'],
    ['tizhi/js/v5-app.js', './v5-journal.js', './v5-unranked-panel.js', './v5-folders.js', './v5-import.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-folders.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-calibration.js', './v5-import.js'],
    ['tizhi/js/v5-calibration-panel.js', '../../js/v5/ui.js', './v5-calibration.js'],
    ['tizhi/js/v5-chart-name.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-chart-flags.js', '../../js/v5/catalog-retry.js'],
    ['tizhi/js/v5-import.js', './v5-chart-flags.js', './v5-calibration.js', './v5-import-worker.js', './v5-import-reader.js',
      '../../js/v5/rating-kind.js'],
    ['tizhi/js/v5-import-worker.js', './v5-import-reader.js'],
    ['tizhi/js/v5-import-reader.js', './v5-lazer.js', './collector-zip.js'],
    ['tizhi/js/v5-lazer.js', './scores-db.js', './lzma.js', './osr-parser.js'],
    ['tizhi/js/v5-journal.js', './v5-dan5-panel.js', './v5-import.js', './v5-chart-flags.js',
      './v5-chart-name.js', './v5-calibration-panel.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-dan5-panel.js', './v5-dan5-catalog.js', './v5-chart-flags.js', './v5-chart-name.js',
      './v5-import.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-dan5-catalog.js', './v5-dan5-geom.js', './v5-chart-flags.js', '../../js/v5/catalog-retry.js'],
    ['tizhi/js/v5-unranked-panel.js', './v5-unranked-controls.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-unranked-controls.js', './v5-unranked.js', '../../js/v5/ui.js'],
    ['tizhi/js/v5-unranked.js', './v5-unranked-worker.js', './v5-unranked-scan.js', '../../js/v5/catalog-retry.js',
      '../../js/v5/worker-client.js', './v5-import.js', './v5-chart-flags.js'],
    ['tizhi/js/v5-unranked-worker.js', './v5-unranked-scan.js'],
    ['tizhi/js/v5-unranked-scan.js', './v5-dan5-catalog.js', '../../js/v5/catalog-retry.js', './scores-db.js', './osr-parser.js'],
    ['pp/app.js', './history.js', './worker.js', '../js/v5/ui.js'],
    ['pp/history.js', '../js/v5/retry-predictor.js', './ratio.js', '../js/pp-math.js'],
    ['pp/ratio.js', '../js/v5/rates.js', '../js/v5/catalog-retry.js'],
    ['pp/recommend.js', '../js/v5/catalog.js', '../js/v5/retry-predictor.js', './ratio.js',
      '../js/pp-math.js', '../js/v5/catalog-retry.js'],
    ['pp/worker.js', './recommend.js', '../js/v5/retry-predictor.js', './ratio.js', '../js/pp-math.js'],
  ]) {
    const urls = [...read(file).matchAll(/['"](\.\.?\/[^'"\s]+)['"]/g)].map(match => match[1]);
    for (const url of urls) {
      if (url.includes('?v=')) assert.ok(url.endsWith(stamp), file + ' → ' + url);
    }
    for (const dependency of dependencies) {
      assert.ok(statSync(new URL(dependency, new URL(file,docs))).isFile(), file + ' → ' + dependency);
      const refs = urls.filter(url => url.split('?')[0] === dependency);
      assert.ok(refs.length, file + ' → ' + dependency);
      for (const ref of refs) assert.equal(ref, dependency + stamp, file + ' → ' + ref);
    }
  }
});

test('PP without optional filters still renders navigation and posts the first NM request', async t => {
  const {get, frames, workers} = stubPage(t, 'pp/index.html', ['boost', 'exclude-played', 'min-acc', 'query',
    'target', 'target-value', 'pp-basis', 'pp-basis-note', 'help', 'pp-jack', 'load-rates', 'prev', 'next',
    'pp-sort', 'estimate-earned']);
  await import(new URL('pp/app.js' + stamp, docs));
  assert.match(get('header').innerHTML, /<nav\b/);
  for (const frame of frames) frame();
  const {options} = checkWorker(workers, 'pp/worker.js');
  assert.equal(options.mod, 'nm');
  assert.equal(options.sort, 'pp');
  assert.equal(options.boost, false);
  assert.equal(options.excludePlayed, false);
  assert.equal(options.minAcc, 95);
  assert.equal(options.query, '');
  assert.equal(options.target, 4.5);
});

test('chart without retry, dual or Spark controls still starts the V5 worker and shows the example', async t => {
  const {get, workers} = stubPage(t, 'index.html', ['use-retry', 'retry-option', 'retry-note', 'dual', 'dual-result',
    'spark-mode', 'spark-info', 'spark-full', 'dan-note',
    'acc-peak', 'acc-current', 'acc-lazer', 'acc-stable', 'acc-help', 'acc-jack', 'method', 'dan-group', 'dan-help']);
  await import(new URL('js/v5/app.js' + stamp, docs));
  assert.match(get('header').innerHTML, /<nav\b/);
  assert.equal(checkWorker(workers, 'js/v5/worker.js').op, 'register');
  assert.match(get('star').textContent, /^\d+\.\d{2}$/);
});

test('a cached V5 client follows a newer page stamp without copying other parameters', t => {
  const {workers} = stubPage(t, 'tizhi/index.html');
  document.querySelector = () => ({src:new URL('tizhi/js/v5-app.js?v=20991231a&other=1', site).href});
  new V5WorkerClient();
  checkWorker(workers, 'js/v5/worker.js', '?v=20991231a');
});
