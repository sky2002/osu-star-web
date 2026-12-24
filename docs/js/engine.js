// Tree star v1 (P1h) for one .osu: 22 hand features + s29 theta* -> HistGBDT -> star = a + b * reading.
// Reference: analysis/tree-topend-r3/score_osu.py (research repository), Scorer('P1h').score.
import { metadata, decodeOsu, primaryBpm, loadChart, parseOsuFeat, svFrac, sbLines, ChartError } from './osu.js';
import { tokensFromNotes } from './tokens.js';
import { buildTable } from './tdist.js';
import { prepareFeatureNotes, feats } from './features.js';
import { predictTree } from './tree.js';
import { Reader, RATE_MIN, RATE_MAX } from './reader.js';
import { canDeferLegacy } from './legacy-phase.js';
import { CancelledError, checkpoint, untilCancelled } from './task-control.js';
import { md5Hex } from './md5.js';
import { classifyNotes, calibInputs, itemReadouts } from './pattern-items.js';
import { cnnGrid, Cnn36 } from './cnn36.js';
// new star (test, experimental switch only): the P1h recipe refitted with one more column, the CNN36 reading (research repo
// docs/cnn36-web-r1 results; tree = mean of the 20 seeds of stack_eval arm ctrl+new@s29). Checked at NoMod and DT, file OD.
import { CNN_RATES } from './new-star.js';
// star v3 (test): computed from the same action tokens; model files load on first use
import { V3, V3_RATES } from './v3.js';

export const VERSION = '树星数 v1 (P1h)';
export const FROZEN = '2026-10-14';
export const JACK_HEAVY = 0.42;   // jack180 share (same column, < 180 ms) at the ranked-chart 90th percentile
export const JACK_MAX_LN = 0.3;   // the 'about one dan low' finding is from rice (REFORM) charts; no hint on LN-heavy charts
export const SV_LIMIT = 0.10;
export const MOD_NAME = { 1: 'NoMod', 0.75: 'HT', 1.5: 'DT' };
export const V3_POOL_MIN_LN = 200;     // star v3: long notes dominate its time, so LN-heavy charts use the helpers too
export const POOL_MIN_ACTIONS = 3000;   // shorter charts are fast enough on one thread     // research rule: > 10 % of notes with scroll speed off the main speed by > 10 %
// rice / face items and the OD8 reading (research repo docs/rice-ln-od-r1-protocol-2026-10-15.md): conventions read off the
// same reference player, not crowd answers; the total star is unchanged.
//   item star = star + b * SUB_C * (theta*_item - theta*_all), b = tree star scale (1.6089), SUB_C = DT rule b_1.5
export const SUB_C = 1.1013;
export const SUB_MIN_ACTIONS = 50, SUB_MIN_SHARE = 0.05;   // subset actions, subset notes / all notes
export const FACE_LINE = 0.97;                               // face item: ScoreV2 at 97 % on LN heads + tails
export const OD9_FROM = 6.3;                                 // total star >= 6.3 (REFORM ALPHA) -> OD9, else OD8

export function subStar(star, thetaAll, thetaItem, b) {
  const k = b * SUB_C;
  return star + k * (thetaItem - thetaAll);
}

const FEATURE_LABEL = {
  od: 'OD', log_dur: '时长', n: '物件数', nps: '平均密度', ln_frac: '长条比例', nps_max_1000: '1 秒最高密度',
  nps_q95_1000: '1 秒密度（95% 分位）', nps_q75_1000: '1 秒密度（75% 分位）', nps_max_4000: '4 秒最高密度',
  nps_q95_4000: '4 秒密度（95% 分位）', nps_q75_4000: '4 秒密度（75% 分位）', nps_max_15000: '15 秒最高密度',
  nps_q95_15000: '15 秒密度（95% 分位）', nps_q75_15000: '15 秒密度（75% 分位）', chord_frac: '和弦比例', chord_size: '平均和弦大小',
  jack180: 'jack 比例（<180 ms）', jack120: 'jack 比例（<120 ms）', gap_same_q10: '同列最短间隔', gap_any_q10: '最短间隔',
  gap_any_med: '间隔中位数', col_imbalance: '列分布不均',
};

function legacyFiles(loadJson, loadBytes) {
  const files = Promise.all([loadJson('model/reader.json'), loadJson('model/tree.json'),
    loadJson('model/support.json'), loadJson('model/support-dt.json'), loadBytes('model/encoder.onnx'), loadJson('model/pattern-items.json')]);
  return files;
}

export async function createEngine({ ort, getOrt = null, loadBytes, loadJson, makePool = null, loadRuntime = null }) {
  const t0 = performance.now();
  const eng = new Engine(null, null, null, null, 0);
  let ortReady;
  const runtime = () => {
    if (!ortReady) {
      ortReady = Promise.all([getOrt ? getOrt() : ort, loadRuntime?.()]).then(([api, binary]) => {
        if (!api) throw new Error('无法加载推理模块');
        api.env.wasm.numThreads = 1;
        api.env.wasm.proxy = false;
        if (binary) api.env.wasm.wasmBinary = binary;
        return api;
      }).catch(e => { ortReady = null; throw e; });
    }
    return ortReady;
  };
  eng.assets = { getOrt: runtime, loadBytes, loadJson };
  eng.loadLegacy = async () => {
    const [api, [R, tree, support, supportDt, onnx, patternItems]] = await Promise.all([runtime(), legacyFiles(loadJson, loadBytes)]);
    const session = await api.InferenceSession.create(onnx, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    const reader = new Reader(R, buildTable(R.t_nus, R.t_grid, R.t_c), session, api);
    const pool = makePool ? await makePool(R) : null;
    Object.assign(eng, { R, tree, support, supportDt, patternItems, reader, pool });
  };
  eng.loadMs = performance.now() - t0;
  return eng;
}

function v4Failure(e, reason) {
  if (e instanceof CancelledError) throw e;
  const detail = e?.message || String(e);
  const memory = /out of memory|insufficient memory|memory access out of bounds|cannot enlarge memory|allocation failed|allocate memory|failed to allocate|array buffer allocation|invalid (typed )?array length/i.test(detail);
  const cause = memory ? '浏览器可用内存不足' : reason === 'load_error' ? '计算资源加载失败' : '谱面计算异常';
  const text = '星数 v4 ' + cause + '：' + detail;
  console.warn(text, e);
  return { ok: false, reason, text, ...(e?.file && { file: e.file }) };
}

function appliedRepairs(chart, parsed, odOverride) {
  const repairs = [...new Set([...chart.repairs, ...parsed.repairs])];
  if (odOverride === null) return repairs;
  return repairs.map(note => note.startsWith('缺少 OD 定义') ? `缺少 OD 定义，本次已按自定义 OD ${odOverride.toFixed(1)} 计算` : note);
}

export class Engine {
  constructor(R, tree, support, reader, loadMs) {
    Object.assign(this, { R, tree, support, reader, loadMs });
  }

  ensureLegacy() {
    if (!this.reader && !this.legacyLoad) {
      this.legacyLoad = this.loadLegacy().catch(e => { this.legacyLoad = null; throw e; });
    }
    return this.legacyLoad;
  }

  // rate: 1 (NoMod), 0.75 (HT) or 1.5 (DT); see analysis/web-rate-r1/score_rate.py for the reference. Other constant rates
  // (0.5-2), hit 'hr' / 'ez' (windows / or x 1.4) and odOverride (lazer Difficulty Adjust: replaces the file OD in the
  // windows and the od feature) follow the same rules; reference analysis/web-tosu-r1/score_mods.py. The tree has seen
  // NoMod and 1.5x answers only.
  // withV2: the whole-chart 97 % ScoreV2 reading (LN dan estimate; ScoreV2 of every action, no re-judging) -> result.v2.
  // withSub: the experimental items (rice / face / OD8-OD9 re-judge) -> result.sub; implies withV2.
  // withItems: the key-pattern items (beta; NoMod 1.0x, no hit mod, file OD only) -> result.items, else result.items = null.
  // withCnn: the new star (test) -> result.cnn ({ ok, star, ... } or { ok: false, reason, text }); never changes result.star.
  // withV3: star v3 (test) -> result.v3 (same object as v3Only); never changes result.star.
  async scoreBytes(bytes, { oszHasOsb = false, onProgress = null, withSegments = true, rate = 1, withSub = true, withV2 = true, hit = '',
    odOverride = null, withItems = true, withCnn = false, withV3 = false, withV4 = false, isCancelled = null,
    deferLegacy = true } = {}) {
    const t0 = performance.now();
    const text = decodeOsu(bytes);
    const meta = metadata(text);
    const base = { title: meta.title, artist: meta.artist, version: meta.version, creator: meta.creator, beatmapId: meta.beatmapId,
      beatmapSetId: meta.beatmapSetId, md5: md5Hex(bytes), mode: meta.mode, keys: meta.keys };
    try {
      if (!Number.isFinite(rate) || rate < RATE_MIN || rate > RATE_MAX) throw new Error(`rate must be between ${RATE_MIN} and ${RATE_MAX}`);
      const options = { oszHasOsb, onProgress, withSegments, rate, withSub, withV2: withV2 || withSub, hit,
        odOverride, withItems, withCnn, withV3, withV4, isCancelled };
      let r;
      if (deferLegacy && canDeferLegacy(options)) {
        r = await this.firstV4(text, options);
        if (!r.v4.ok) {
          const legacy = await this.score(text, { ...options, withV4: false });
          r = { ...legacy, v4: r.v4 };
        }
      } else r = await this.score(text, options);
      return { ok: true, ...base, ...r, seconds: (performance.now() - t0) / 1000 };
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      const reason = e instanceof ChartError ? e.reason : 'parse_error';
      const msg = {
        not_mania: '不是 osu!mania 谱面，无法计算。', not_4k: '不是 4K 谱面，无法计算（只支持 4 键）。',
        too_few_notes: '物件少于 20 个，无法计算。',
      }[reason] || ('谱面文件解析失败：' + (e && e.message ? e.message : String(e)));
      return { ok: false, reason, message: msg, detail: String(e && e.message || e), rate, ...base };
    }
  }

  async completeLegacy(bytes, options, first) {
    const r = await this.scoreBytes(bytes, { ...options, deferLegacy: false, withV4: false });
    if (r.ok && (first?.md5 !== r.md5 || r.rate !== first.rate || r.hit !== first.hit ||
        r.odOverride !== first.odOverride || r.flags.oszHasOsb !== first.flags.oszHasOsb || !first?.v4?.ok)) {
      throw new Error('旧模型与首屏谱面或设置不匹配');
    }
    return r.ok ? { ...r, v4: first.v4 } : r;
  }

  async firstV4(text, { oszHasOsb, onProgress, rate, hit, odOverride, isCancelled }) {
    const pf = parseOsuFeat(text);
    if (odOverride !== null) pf.od = odOverride;
    const fn = prepareFeatureNotes(pf);
    if (rate !== 1) for (let i = 0; i < fn.s.length; i++) {
      fn.s[i] /= rate;
      fn.e[i] = fn.e[i] >= 0 ? fn.e[i] / rate : -1;
    }
    const features = feats(fn.s, fn.c, fn.e, fn.od);
    const chart = loadChart(text);
    const od = odOverride ?? chart.od;
    const tk = tokensFromNotes(chart.notes, rate);
    const flags = { ...chartFlags(text, oszHasOsb), jackHeavy: features.jack180 >= JACK_HEAVY && features.ln_frac < JACK_MAX_LN,
      jackShare: features.jack180 };
    const v4 = await this.v4Star(chart.notes, { od, rate, hit, odOverride, flags, onProgress, tokens: tk, isCancelled });
    let tmax = 0;
    for (const note of chart.notes) tmax = Math.max(tmax, note[1], note[0]);
    return { rate, hit, odOverride, od, nNotes: tk.nNotes, nActions: tk.nActions, nLongNotes: tk.lnH.length,
      durationS: tmax / 1000 / rate, repairs: appliedRepairs(chart, pf, odOverride), bpm: primaryBpm(text),
      features, flags, v4, legacyPending: true };
  }

  async score(text, { oszHasOsb, onProgress, withSegments, rate, withSub = true, withV2 = true, hit = '', odOverride = null, withItems = true,
    withCnn = false, withV3 = false, withV4 = false, isCancelled = null }) {
    // 1. hand features (same order as the reference: parse_osu checks mode / keys / note count first); times / rate, file OD
    const pf = parseOsuFeat(text);
    if (odOverride !== null) pf.od = odOverride;
    const fn = prepareFeatureNotes(pf);
    // the CNN grid takes the unscaled times (it rounds times / rate to the ms itself), so build it before the division below
    const cnnUntested = !CNN_RATES.includes(rate) || hit !== '' || odOverride !== null;
    const grid = withCnn && !cnnUntested ? cnnGrid(fn.s, fn.c, fn.e, fn.od, rate) : null;
    if (rate !== 1) for (let i = 0; i < fn.s.length; i++) { fn.s[i] /= rate; fn.e[i] = fn.e[i] >= 0 ? fn.e[i] / rate : -1; }
    const F = feats(fn.s, fn.c, fn.e, fn.od);
    // 2. theta* from the encoder + reference-path second layer
    const chart = loadChart(text);
    const notes = chart.notes, od = odOverride !== null ? odOverride : chart.od;
    const tk = tokensFromNotes(notes, rate);
    await untilCancelled(this.ensureLegacy(), isCancelled);
    const usePool = this.pool && tk.nActions >= POOL_MIN_ACTIONS;
    const { acc, v1a, lnV2, tapV2, ls } = await this.reader.perAction(tk, od, onProgress ? p => onProgress('encode', p) : null,
      usePool ? this.pool : null, rate, withSub || withV2, hit, isCancelled);
    const { theta, flag } = this.reader.theta(acc);
    // 3. tree
    const row = this.tree.columns.map(c => (c === 's29' ? theta : F[c]));
    const reading = predictTree(this.tree, row);
    const star = this.tree.star_scale.a + this.tree.star_scale.b * reading;
    const cnn = !withCnn ? null
      : cnnUntested ? { ok: false, reason: 'untested', text: '新星数只核过 NoMod 和 DT（谱面文件 OD），这个设置下不给' }
        : await this.cnnStar({ grid, F, theta, rate, onProgress, isCancelled });
    // 4. whole-chart 97 % ScoreV2 reading (LN dan estimate), then the experimental rice / face items and the OD8 (OD9) reading
    const v2 = withSub || withV2 ? this.v2Reading({ tk, lnV2, tapV2, theta, star }) : null;
    const sub = withSub ? await this.subReadings({ tk, od, v1a, lnV2, tapV2, ls, theta, flag, star, rate, hit, pool: usePool ? this.pool : null, v2, isCancelled }) : null;
    // 5. key-pattern items (beta): only where they were checked (NoMod 1.0x, file OD)
    const items = withItems && rate === 1 && hit === '' && odOverride === null
      ? await this.patternItemReadings({ tk, notes, od, v1a, ls, star, pool: usePool ? this.pool : null, isCancelled }) : null;
    // 6. star v3 (test): its own reading of the same tokens, independent of the steps above
    const v3 = withV3 ? await this.v3Star({ tk, od, rate, hit, odOverride, onProgress, isCancelled }) : null;
    // flags
    const baseFlags = chartFlags(text, oszHasOsb);
    const reasons = [];
    // DT: ranges of the ranked charts played at 1.5x (support-dt.json); HT has no rate-specific answers -> the 1.0x ranges.
    // Other rates take the nearer of the two answered rates (above 1.25x -> the DT ranges).
    const dtRanges = rate > 1.25;
    const S = dtRanges ? this.supportDt : this.support;
    const onWhat = dtRanges ? '排名谱 DT 读数' : '排名谱';
    if (star > S.star.max) reasons.push(`星数高于所有${onWhat}的最高读数（${S.star.max.toFixed(2)}）`);
    if (flag.startsWith('censored')) reasons.push('难度超出参照水平路径的两端（读数被截断）');
    else if (theta < S.s29.min || theta > S.s29.max) reasons.push(`参照水平读数（θ*）超出${onWhat}范围`);
    for (const c of this.tree.columns) {
      if (c === 's29') continue;
      const r = S.features[c];
      const v = F[c];
      if (r && Number.isFinite(v) && (v < r.min || v > r.max)) reasons.push(`${FEATURE_LABEL[c] || c} 超出${onWhat}范围`);
    }
    const flags = { ...baseFlags, outOfRange: reasons.length > 0, outOfRangeReasons: reasons, jackHeavy: F.jack180 >= JACK_HEAVY && F.ln_frac < JACK_MAX_LN,
      jackShare: F.jack180, thetaFlag: flag };
    const v4 = withV4 ? await this.v4Star(notes, { od, rate, hit, odOverride, flags, onProgress, tokens: tk, isCancelled }) : null;
    let segments = [], hardest = null;
    if (withSegments) {
      segments = this.reader.segments(v1a, tk);
      const use = segments.filter(s => !s.sparse && s.star !== null);
      const pool = use.length ? use : segments.filter(s => s.star !== null);
      for (const s of pool) if (!hardest || s.star > hardest.star) hardest = { startS: s.startS, endS: s.endS, star: s.star };
    }
    let tmax = 0;
    for (const n of notes) tmax = Math.max(tmax, n[1], n[0]);
    return { rate, hit, odOverride, star, reading, theta, thetaFlag: flag, nNotes: tk.nNotes, nActions: tk.nActions, od, durationS: tmax / 1000 / rate,
      repairs: appliedRepairs(chart, pf, odOverride), bpm: primaryBpm(text), nLongNotes: tk.lnH.length,
      features: F, acc: Array.from(acc), reliable: !(flags.sv || flags.storyboard || flags.outOfRange), flags, segments, hardest, v2, sub, items,
      cnn, v3, ...(withV4 ? { v4 } : {}) };
  }

  async v4Only(bytes, { oszHasOsb = false, onProgress = null, rate = 1, hit = '', odOverride = null, isCancelled = null, totalOnly = false, backend } = {}) {
    try {
      if (!Number.isFinite(rate) || rate < RATE_MIN || rate > RATE_MAX) throw new Error('rate out of range');
      const text = decodeOsu(bytes);
      const parsed = parseOsuFeat(text);
      prepareFeatureNotes(parsed);
      const chart = loadChart(text);
      const r = await this.v4Star(chart.notes, { od: odOverride ?? chart.od, rate, hit, odOverride, flags: chartFlags(text, oszHasOsb), onProgress, isCancelled, totalOnly, backend });
      return { ...r, repairs: appliedRepairs(chart, parsed, odOverride) };
    } catch (e) {
      return v4Failure(e, e instanceof ChartError ? e.reason : 'run_error');
    }
  }

  ensureV4() {
    if (!this.v4Load) {
      const { loadJson } = this.assets;
      this.v4Load = (async () => {
        const modulePath = './v4.js';
        const { V4 } = await import(modulePath);
        const [model, support, supportDt] = await Promise.all([
          V4.create(this.assets), loadJson('model/support-v4.json'), loadJson('model/support-v4-dt.json'),
        ]);
        return { model, support, supportDt };
      })();
      const load = this.v4Load;
      load.catch(() => { if (this.v4Load === load) this.v4Load = null; });
    }
    return this.v4Load;
  }

  async dispose() {
    // Take ownership of this generation before yielding. A new request may
    // immediately start a fresh load while the old one is still settling.
    const load = this.v4Load;
    this.v4Load = null;
    const settings = await load?.catch(() => null);
    await settings?.model.dispose();
  }

  async v4Star(notes, { od, rate, hit, odOverride, flags, onProgress, tokens = null, isCancelled = null, totalOnly = false, backend }) {
    const t0 = performance.now();
    const report = onProgress && (p => onProgress('星数 v4', p));
    let settings;
    try {
      if (report) report(0);
      const load = this.ensureV4();
      const generation = this.v4Load;
      settings = await untilCancelled(load, isCancelled);
      await checkpoint(isCancelled);
      // dispose() owns the detached model, including a load that completed late.
      if (generation !== this.v4Load) return { ok: false, reason: 'cancelled', text: '计算已取消。' };
    } catch (e) {
      return v4Failure(e, 'load_error');
    }
    try {
      const { model, support, supportDt } = settings;
      const r = await model.run(notes, { od, rate, hit, odOverride, flags, pool: this.pool, onProgress: report, tokens, isCancelled, backend }, totalOnly ? 'star' : null);
      if (!Number.isFinite(r.star) || !Number.isFinite(r.theta)) throw new Error('invalid result');
      const dt = rate > 1.25;
      const range = dt ? supportDt : support;
      let check = r;
      if (r.backend === 'webgpu' || r.fastRoot) {
        await checkpoint(isCancelled);
        check = await model.checkSupport(r, range, { od, rate, hit, odOverride, flags, tokens, isCancelled }, notes);
      }
      const scope = dt ? '排名谱的 DT 读数' : '排名谱读数';
      const reasons = [];
      if (check.star > range.star.max) reasons.push(`星数高于${scope}的最高值（${range.star.max.toFixed(2)}）`);
      if (check.theta < range.th.min || check.theta > range.th.max || String(check.flag || '').startsWith('censored')) {
        reasons.push(`难度超出${scope}的范围`);
      }
      const outOfRange = reasons.length > 0;
      return { ...r, ok: true, thetaFlag: r.flag, outOfRange, outOfRangeReasons: reasons, timing: r.ms,
        reliable: !(flags.sv || flags.storyboard || outOfRange), ms: performance.now() - t0 };
    } catch (e) {
      return v4Failure(e, 'run_error');
    }
  }

  // only the new star, for a chart whose P1h result (theta*) the page already has: the same hand features and CNN grid as
  // score(), without the encoder. -> the result.cnn object.
  async cnnOnly(bytes, { rate = 1, theta, hit = '', odOverride = null, isCancelled = null }) {
    if (!CNN_RATES.includes(rate) || hit !== '' || odOverride !== null) {
      return { ok: false, reason: 'untested', text: '新星数只核过 NoMod 和 DT（谱面文件 OD），这个设置下不给' };
    }
    try {
      const fn = prepareFeatureNotes(parseOsuFeat(decodeOsu(bytes)));
      const grid = cnnGrid(fn.s, fn.c, fn.e, fn.od, rate);
      if (rate !== 1) for (let i = 0; i < fn.s.length; i++) { fn.s[i] /= rate; fn.e[i] = fn.e[i] >= 0 ? fn.e[i] / rate : -1; }
      return await this.cnnStar({ grid, F: feats(fn.s, fn.c, fn.e, fn.od), theta, rate, isCancelled });
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return { ok: false, reason: 'parse_error', text: '新星数计算出错：' + String(e && e.message || e) };
    }
  }

  // only star v3, from the chart bytes (no other model runs). -> the result.v3 object
  async v3Only(bytes, { rate = 1, hit = '', odOverride = null, isCancelled = null } = {}) {
    let tk, od;
    try {
      if (!Number.isFinite(rate) || rate < RATE_MIN || rate > RATE_MAX) throw new Error(`rate must be between ${RATE_MIN} and ${RATE_MAX}`);
      const chart = loadChart(decodeOsu(bytes));
      od = odOverride !== null ? odOverride : chart.od;
      tk = tokensFromNotes(chart.notes, rate);
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return { ok: false, reason: 'run_error', text: '星数 v3 计算出错：' + String(e && e.message || e) };
    }
    return this.v3Star({ tk, od, rate, hit, odOverride, isCancelled });
  }

  ensureV3() {
    if (!this.v3Load) {
      const { loadBytes, loadJson } = this.assets;
      this.v3Load = (async () => {
        const ort = this.assets.ort ?? await this.assets.getOrt();
        const [model, support, supportDt] = await Promise.all([V3.create({ ort, loadBytes, loadJson }), loadJson('model/support-v3.json'),
          loadJson('model/support-v3-dt.json')]);
        let pool = null;   // helpers get the tables once; without them everything runs here
        if (this.pool && this.pool.size) {
          try { await this.pool.broadcast({ type: 'v3init', J: model.J, tab: model.tab }); pool = this.pool; } catch (e) { pool = null; }
        }
        return { model, support, supportDt, pool };
      })();
      this.v3Load.catch(() => { this.v3Load = null; });   // a failed download may be retried with the next chart
    }
    return this.v3Load;
  }

  // star v3 (test) of tokens tk at the OD used for the windows
  async v3Star({ tk, od, rate = 1, hit = '', odOverride = null, onProgress = null, isCancelled = null }) {
    const t0 = performance.now();
    const untested = !V3_RATES.includes(rate) || hit !== '' || odOverride !== null;
    let C, r;
    try {
      if (onProgress) onProgress('星数 v3', 0);
      C = await untilCancelled(this.ensureV3(), isCancelled);
      await checkpoint(isCancelled);
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return { ok: false, reason: 'load_error', file: e?.file, text: '星数 v3 模型加载失败：' + String(e && e.message || e) };
    }
    try {
      const usePool = C.pool && (tk.nActions >= POOL_MIN_ACTIONS || tk.lnH.length >= V3_POOL_MIN_LN);
      r = await C.model.run(tk, { od, rate, hit, pool: usePool ? C.pool : null, isCancelled, onProgress: onProgress ? p => onProgress('星数 v3', p) : null });
      if (!Number.isFinite(r.star)) throw new Error('reading is not a number');
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return { ok: false, reason: 'run_error', text: '星数 v3 计算出错：' + String(e && e.message || e) };
    }
    // DT ranges above 1.25x, the 1.0x ranges otherwise (same rule as the total star)
    const dt = rate > 1.25;
    const S = dt ? C.supportDt : C.support;
    const reasons = [];
    if (r.star > S.star.max) reasons.push(`v3 星数超过${dt ? '排名谱 DT 读数的最高值' : '排名谱最高读数'}（${S.star.max.toFixed(2)}）`);
    if (r.flag.startsWith('censored')) reasons.push('v3 难度超出参照水平路径的两端（θ* 被截断）');
    else if (r.theta < S.th.min || r.theta > S.th.max) reasons.push(`v3 的参照水平读数（θ*）超出${dt ? '排名谱 DT 读数' : '排名谱'}范围`);
    return { ok: true, star: r.star, reading: r.mean, theta: r.theta, thetaFlag: r.flag, untested, outOfRange: reasons.length > 0,
      outOfRangeReasons: reasons, ms: performance.now() - t0 };
  }

  ensureCnn36() {
    if (!this.cnnLoad) {
      const { loadBytes, loadJson } = this.assets;
      this.cnnLoad = (async () => {
        const ort = this.assets.ort ?? await this.assets.getOrt();
        const [onnx, tree, support, supportDt] = await Promise.all([loadBytes('model/cnn36.onnx'), loadJson('model/tree-cnn36.json'),
          loadJson('model/support-cnn36.json'), loadJson('model/support-cnn36-dt.json')]);
        const session = await ort.InferenceSession.create(onnx, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        return { model: new Cnn36(session, ort), tree, support, supportDt };
      })();
      this.cnnLoad.catch(() => { this.cnnLoad = null; });   // a failed download may be retried with the next chart
    }
    return this.cnnLoad;
  }

  // new star (test): the 20-tree mean on the 22 hand features, theta* and the CNN36 reading (mean of 10 models x original / mirrored)
  async cnnStar({ grid, F, theta, rate, onProgress, isCancelled }) {
    const t0 = performance.now();
    let C, cnnReading;
    try {
      if (onProgress) onProgress('新星数', 0);
      C = await untilCancelled(this.ensureCnn36(), isCancelled);
      await checkpoint(isCancelled);
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return { ok: false, reason: 'load_error', file: e?.file, text: '新星数模型加载失败：' + String(e && e.message || e) };
    }
    try {
      cnnReading = await C.model.reading(grid);
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return { ok: false, reason: 'run_error', text: '新星数计算出错：' + String(e && e.message || e) };
    }
    if (onProgress) onProgress('新星数', 100);
    const row = C.tree.columns.map(c => (c === 's29' ? theta : c === 'cnn36' ? cnnReading : F[c]));
    const reading = predictTree(C.tree, row);
    const star = C.tree.star_scale.a + C.tree.star_scale.b * reading;
    const S = rate > 1.25 ? C.supportDt : C.support;
    const onWhat = rate > 1.25 ? '排名谱 DT 读数' : '排名谱';
    const reasons = [];
    if (star > S.star.max) reasons.push(`新星数高于所有${onWhat}的最高读数（${S.star.max.toFixed(2)}）`);
    if (cnnReading < S.cnn36.min || cnnReading > S.cnn36.max) reasons.push(`CNN36 读数超出${onWhat}范围`);
    return { ok: true, star, reading, cnnReading, outOfRange: reasons.length > 0, outOfRangeReasons: reasons, ms: performance.now() - t0 };
  }

  // key-pattern items (route A, arm C2; research repo analysis/web-items-r1/wi_ref.py): a second pass of the second layer with
  // the jack and burst-trill calibration terms on the same encoder outputs, then per-class readouts (pattern-items.js)
  async patternItemReadings({ tk, notes, od, v1a, ls, star, pool, isCancelled }) {
    const t0 = performance.now();
    const PI = this.patternItems;
    const cls = classifyNotes(notes);
    const cal = calibInputs(tk, PI);
    const v1c = new Float64Array(this.reader.P * tk.nActions);
    for (const l of ls) await this.reader.secondLayer(l, tk, od, v1c, pool, 1, '', cal, isCancelled);
    const r = itemReadouts({ PI, reader: this.reader, tk, cls, v1a, v1c, star });
    return { ...r, version: PI.version, ms: performance.now() - t0 };
  }

  // research repo analysis/rice-ln-od-r1/rlo_core.readings: rice = taps (not LN head, not release) on the ScoreV1 curve at 96 %;
  // face = LN heads + tails on the ScoreV2 curve at 97 %; OD = whole chart re-judged at OD8 (OD9 from 6.3 stars) at 96 % ScoreV1
  // LN line: the whole chart (taps + LN heads + tails) on the ScoreV2 curve at 97 %, file OD (ps_engine acc_v2 / rlo_core theta_v2_all)
  v2Reading({ tk, lnV2, tapV2, theta, star }) {
    const P = this.reader.P, A = tk.nActions, L = tk.lnH.length, b = this.tree.star_scale.b;
    const accV2 = new Float64Array(P);
    for (let p = 0; p < P; p++) {
      let s = tapV2[p];
      for (let j = 0; j < 2 * L; j++) s += lnV2[p * 2 * L + j];
      accV2[p] = s / A;
    }
    const { theta: v2Theta, flag: v2Flag } = this.reader.theta(accV2, FACE_LINE);
    return { theta: v2Theta, flag: v2Flag, star: subStar(star, theta, v2Theta, b) };
  }

  async subReadings({ tk, od, v1a, lnV2, tapV2, ls, theta, flag, star, rate, hit = '', pool, v2 = null, isCancelled }) {
    const t0 = performance.now();
    const P = this.reader.P, A = tk.nActions, L = tk.lnH.length, b = this.tree.star_scale.b;
    const head = new Uint8Array(A);
    for (const x of tk.lnH) head[x] = 1;
    let nRice = 0;
    for (let a = 0; a < A; a++) if (!tk.comp[a] && !head[a]) nRice++;
    const item = (ok, n, accFn, thr) => {
      if (!n) return { ok: false, n, theta: null, flag: 'empty', star: null };
      const { theta: t, flag: f } = this.reader.theta(accFn(), thr);
      return { ok, n, theta: t, flag: f, star: ok ? subStar(star, theta, t, b) : null };
    };
    const rice = item(nRice >= SUB_MIN_ACTIONS && nRice / tk.nNotes >= SUB_MIN_SHARE, nRice, () => {
      const acc = new Float64Array(P);
      for (let p = 0; p < P; p++) {
        let s = 0;
        for (let a = 0; a < A; a++) if (!tk.comp[a] && !head[a]) s += v1a[p * A + a];
        acc[p] = s / nRice;
      }
      return acc;
    });
    const face = item(2 * L >= SUB_MIN_ACTIONS && L / tk.nNotes >= SUB_MIN_SHARE, L, () => {
      const acc = new Float64Array(P);
      for (let p = 0; p < P; p++) {
        let s = 0;
        for (let j = 0; j < 2 * L; j++) s += lnV2[p * 2 * L + j];
        acc[p] = s / (2 * L);
      }
      return acc;
    }, FACE_LINE);
    if (!v2) v2 = this.v2Reading({ tk, lnV2, tapV2, theta, star });
    const odUsed = star >= OD9_FROM ? 9 : 8;
    let odTheta = theta, odFlag = flag;
    if (odUsed !== od) ({ theta: odTheta, flag: odFlag } = this.reader.theta(await this.reader.accAtOd(ls, tk, odUsed, pool, rate, hit, isCancelled)));
    const odItem = { od: odUsed, fileOd: od, theta: odTheta, flag: odFlag, star: subStar(star, theta, odTheta, b), changed: odUsed !== od };
    return { rice, face, od: odItem, v2, ms: performance.now() - t0 };
  }
}

function chartFlags(text, oszHasOsb) {
  const sv = svFracSafe(text);
  const sb = sbLines(text);
  return { sv: sv !== null && sv > SV_LIMIT, svFrac: sv ?? 0, storyboard: sb >= 1 || !!oszHasOsb, sbLines: sb,
    oszHasOsb: !!oszHasOsb };
}

function svFracSafe(text) {
  try { return svFrac(text); } catch (e) { return null; }
}
