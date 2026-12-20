// Interactive "PP 选谱" workbench with 3 sub-tabs, offline calibration drawer,
// local play checklist, shareable filter URLs, and fast 50-item paginated rendering.
import {
  DURATION_SLIDER_MAX_S,
  DURATION_SLIDER_STEP_S,
  PERSONAL_RATIO_CLAMP,
  PP_DIFF_VIEWS,
  PP_MOD_LABEL,
  PP_MOD_RATE,
  PP_MODS,
  PP_SKILL_MAX,
  PP_SKILL_MIN,
  PP_TARGET_PRESETS,
  SHORT_CHART_MAX_S,
  aggregateCalibration,
  buildPpCandidates,
  clampSkillStar,
  decodePpQueryParams,
  defaultPpState,
  encodePpQueryParams,
  loadPpIndex,
  parseSixJudgements,
  queryPpCandidates,
} from './pp-math.js';
import { getLoadedSearchIndex, loadSearchIndex, metaFromIndexEntry, searchCatalogIndex } from './v4-search.js';
import { fmtStar, fmtTime } from './ui-lib.js';

const MARKS_STORAGE_KEY = 'osu-star-web.pp.marks.v1';
const CALIB_STORAGE_KEY = 'osu-star-web.pp.calib.v2';
const MAX_CALIB_PLAYS = 5;

const DIFF_VIEW_LABELS = [
  ['off_higher', '官方更高 (off − v4)'],
  ['v4_higher', 'v4 更高 (v4 − off)'],
  ['abs_diff', '绝对差最大 (|off − v4|)'],
  ['ratio_high', '比值最高 (off / v4 · v4≥2★)'],
  ['band_residual', '同星段偏差'],
];

const SUBTAB_LABELS = [
  ['target', '目标 PP'],
  ['skill', '我的实力'],
  ['diff', '星数差异'],
];

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'value') el.value = String(v);
      else if (k === 'checked') el.checked = Boolean(v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function safeStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function loadMarks() {
  const store = safeStorage();
  if (!store) return {};
  try {
    const parsed = JSON.parse(store.getItem(MARKS_STORAGE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!/^[1-9]\d*:(?:ht|nm|dt)$/.test(k) || !v || typeof v !== 'object') continue;
      const entry = {};
      if (v.done) entry.done = true;
      if (v.fav) entry.fav = true;
      if (v.hidden) entry.hidden = true;
      if (Object.keys(entry).length) clean[k] = entry;
    }
    return clean;
  } catch {
    return {};
  }
}

function saveMarks(marks) {
  const store = safeStorage();
  if (!store) return;
  try { store.setItem(MARKS_STORAGE_KEY, JSON.stringify(marks)); } catch { /* ignore quota */ }
}

function sanitizeCalibPlay(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const bid = Number(raw.bid);
  if (!Number.isSafeInteger(bid) || bid <= 0) return null;
  const rawMap = raw.v4Map;
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return null;
  const v4Map = {
    ht: typeof rawMap.ht === 'number' && Number.isFinite(rawMap.ht) && rawMap.ht > 0 ? rawMap.ht : null,
    nm: typeof rawMap.nm === 'number' && Number.isFinite(rawMap.nm) && rawMap.nm > 0 ? rawMap.nm : null,
    dt: typeof rawMap.dt === 'number' && Number.isFinite(rawMap.dt) && rawMap.dt > 0 ? rawMap.dt : null,
  };
  const availMod = PP_MODS.find(m => Number.isFinite(v4Map[m]));
  if (!availMod) return null;
  const mod = PP_MODS.includes(raw.mod) && Number.isFinite(v4Map[raw.mod]) ? raw.mod : availMod;
  const nObj = Number(raw.nObj);
  const nLn = Number(raw.nLn ?? 0);
  if (!Number.isInteger(nObj) || nObj < 0 || !Number.isInteger(nLn) || nLn < 0 || nLn > nObj) return null;
  const od = typeof raw.od === 'number' && Number.isFinite(raw.od) && raw.od >= 0 && raw.od <= 15 ? raw.od : 8;
  const inputMode = raw.inputMode === 'counts' ? 'counts' : 'pct';
  const accPct = raw.accPct === null || raw.accPct === undefined ? '96.00' : String(raw.accPct).slice(0, 16);
  const countsRaw = typeof raw.countsRaw === 'string' ? raw.countsRaw.slice(0, 80) : '';
  const countsArr = Array.isArray(raw.countsArr) && raw.countsArr.length === 6
    ? raw.countsArr.map(v => (v === null || v === undefined ? '' : String(v).slice(0, 12)))
    : ['', '', '', '', '', ''];
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.slice(0, 200) : `谱面 #${bid}`;
  const id = typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 64) : `${bid}:saved`;
  return {
    id, bid, title, mod, v4Map, v4Star: v4Map[mod], od, nObj, nLn,
    inputMode, accPct, countsRaw, countsArr,
  };
}

function loadCalib() {
  const empty = { plays: [], appliedSkill: null, appliedDeltaU: 0, client: null };
  const store = safeStorage();
  if (!store) return empty;
  try {
    const parsed = JSON.parse(store.getItem(CALIB_STORAGE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const plays = [];
    if (Array.isArray(parsed.plays)) {
      for (let i = 0; i < parsed.plays.length && plays.length < MAX_CALIB_PLAYS; i++) {
        const clean = sanitizeCalibPlay(parsed.plays[i]);
        if (clean) plays.push(clean);
      }
    }
    const appliedSkill = typeof parsed.appliedSkill === 'number' && Number.isFinite(parsed.appliedSkill)
      ? clampSkillStar(parsed.appliedSkill)
      : null;
    const appliedDeltaU = typeof parsed.appliedDeltaU === 'number' && Number.isFinite(parsed.appliedDeltaU)
      ? Math.max(-PERSONAL_RATIO_CLAMP, Math.min(PERSONAL_RATIO_CLAMP, parsed.appliedDeltaU))
      : 0;
    const client = parsed.client === 'lazer' || parsed.client === 'stable' ? parsed.client : null;
    return { plays, appliedSkill, appliedDeltaU, client };
  } catch {
    return empty;
  }
}

function saveCalib(calib) {
  const store = safeStorage();
  if (!store) return;
  try { store.setItem(CALIB_STORAGE_KEY, JSON.stringify(calib)); } catch { /* ignore */ }
}

function fmtDurBound(sec, isMax = false) {
  if (isMax && sec >= DURATION_SLIDER_MAX_S) return '10:00+（不限）';
  return fmtTime(sec);
}

function fmtRatioOffsetLabel(deltaU) {
  if (!Number.isFinite(deltaU) || Math.abs(deltaU) < 0.00005) return '个人彩率接近平均（0.00%）';
  const ppShiftPct = -deltaU * 100;
  if (ppShiftPct > 0) return `个人彩率偏高（PP准度 +${ppShiftPct.toFixed(2)}%）`;
  return `个人彩率偏低（PP准度 −${Math.abs(ppShiftPct).toFixed(2)}%）`;
}

function fmtSigned(val, digits = 2, suffix = '') {
  if (!Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : val < 0 ? '−' : '';
  return `${sign}${Math.abs(val).toFixed(digits)}${suffix}`;
}

function countMarks(marks) {
  let done = 0, fav = 0, hidden = 0;
  for (const v of Object.values(marks)) {
    if (v.done) done++;
    if (v.fav) fav++;
    if (v.hidden) hidden++;
  }
  return { done, fav, hidden };
}

async function copyTextSafe(text, fallbackHost) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  const ta = h('textarea', { class: 'manual', readonly: true, rows: '2' });
  ta.value = text;
  fallbackHost.append(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  if (ok) ta.remove();
  return ok;
}

export function mountPpWorkbench(root, {
  getLadder,
  getLadderPhase = () => (getLadder?.() ? 'ready' : 'loading'),
  retryLadder = null,
  switchToSingle = null,
  openBeatmapDetail,
  initialSearch = '',
} = {}) {
  root.classList.add('pp-workbench');

  const decodedUrl = decodePpQueryParams(initialSearch);
  const calibStore = loadCalib();
  const st = {
    ...defaultPpState(),
    ...(decodedUrl.isPpTab ? decodedUrl.state : {}),
    deltaU: calibStore.appliedDeltaU || 0,
  };
  if (!decodedUrl.isPpTab && Number.isFinite(calibStore.appliedSkill)) {
    st.mySkill = clampSkillStar(calibStore.appliedSkill);
  }
  if (!(decodedUrl.isPpTab && decodedUrl.hasExplicitClient) && (calibStore.client === 'stable' || calibStore.client === 'lazer')) {
    st.client = calibStore.client;
  }

  let marks = loadMarks();
  let calibPlays = calibStore.plays;
  let lastUndo = null;
  let dataset = null;
  let searchIndex = null;
  let ppIndex = null;
  let loadStatus = 'loading'; // loading | ready | unavailable | error
  let loadMessage = '正在加载全站 PP 索引与谱面目录…';
  let visiblePages = 1;
  let lastQueryOut = null;

  function persistCalib() {
    saveCalib({
      plays: calibPlays,
      appliedSkill: calibStore.appliedSkill,
      appliedDeltaU: st.deltaU,
      client: calibStore.client,
    });
  }

  // Build static scaffold once
  const statusBanner = h('div', { class: 'pp-banner muted', role: 'status' });
  const subtabBar = h('div', { class: 'pp-subtabs', role: 'tablist', 'aria-label': 'PP 选谱子页' });
  const primaryBar = h('div', { class: 'pp-primary-bar' });
  const filterBar = h('div', { class: 'pp-filters' });
  const calibDrawer = h('details', { class: 'pp-calib-drawer' });
  const methodNotes = h('details', { class: 'pp-method-notes' },
    h('summary', { text: '口径与已知边界说明' }),
    h('ul', { class: 'pp-notes-list muted' },
      h('li', { text: '准度与彩率换算：默认基于真实成绩标定的 gap_sqrt 模型将 ScoreV1 换算为官方 320-PP 准度；填入 1–5 首六档判定后启用个人彩率偏移（中位数聚合 + 经验贝叶斯收缩 k0 = 3.0，限幅 ±1.20%）。' }),
      h('li', { text: 'HT 阶梯边界：在接入逐谱准度曲线前，HT（0.75×）的达成水平阶梯沿用 NoMod 斜率（经实测优于 DT 曲线，但 3–4★ 段可能偏低约 0.3★）。' }),
      h('li', { text: 'Stable 与 Lazer CL 区别：官网标 CL 的旧 Stable 成绩长条合并 1 判（总判 = 物件数）、准度按 300/300 计；而在 Lazer 内开 CL（Classic）mod 时，长条通常仍头尾分判（总判 = 物件数 + 长条数）且界面准度按 305 计。' })));
  const toolbar = h('div', { class: 'pp-toolbar' });
  const undoBar = h('div', { class: 'pp-undo', hidden: true });
  const summaryLine = h('div', { class: 'pp-summary muted', role: 'status' });
  const listHost = h('div', { class: 'pp-list' });
  const pagerHost = h('div', { class: 'pp-pager' });

  root.replaceChildren(
    h('section', { class: 'pp-shell' },
      h('div', { class: 'pp-head' },
        h('div', null,
          h('h2', { text: 'PP 选谱' }),
          h('p', { class: 'muted pp-head-sub', text: '全站 4K 上架谱离线筛选与排序，支持 HT / NM / DT 与本地水平标定。' })),
        subtabBar),
      statusBanner,
      primaryBar,
      filterBar,
      calibDrawer,
      methodNotes,
      toolbar,
      undoBar,
      summaryLine,
      listHost,
      pagerHost)
  );

  // ---------------------------------------------------------------- Sub-tab buttons
  const subtabButtons = new Map();
  for (const [id, label] of SUBTAB_LABELS) {
    const btn = h('button', {
      type: 'button',
      class: 'mod pp-subtab-btn',
      role: 'tab',
      'aria-selected': String(st.subtab === id),
      'aria-pressed': String(st.subtab === id),
      text: label,
    });
    btn.addEventListener('click', () => {
      if (st.subtab === id) return;
      st.subtab = id;
      st.page = 1;
      visiblePages = 1;
      renderAll();
    });
    subtabButtons.set(id, btn);
    subtabBar.append(btn);
  }

  function syncSubtabs() {
    for (const [id, btn] of subtabButtons) {
      const on = st.subtab === id;
      btn.setAttribute('aria-selected', String(on));
      btn.setAttribute('aria-pressed', String(on));
    }
  }

  // ---------------------------------------------------------------- Primary controls (per sub-tab)
  function renderPrimaryBar() {
    primaryBar.replaceChildren();

    const makeClientToggle = () => {
      const wrap = h('div', { class: 'pp-inline-group', role: 'group', 'aria-label': '计分客户端' },
        h('span', { class: 'mods-label', text: '客户端' }));
      const clientSpecs = [
        ['stable', 'Stable', 'Stable（含官网标 CL 的旧客户端成绩，长条合并 1 判）'],
        ['lazer', 'Lazer', 'Lazer 原生（含 Lazer 内开 CL mod，长条头尾分判、界面按 305 计）'],
      ];
      for (const [cid, label, tip] of clientSpecs) {
        const b = h('button', {
          type: 'button',
          class: 'mod pp-mini-pill',
          'aria-pressed': String(st.client === cid),
          title: tip,
          text: label,
        });
        b.addEventListener('click', () => {
          if (st.client === cid) return;
          st.client = cid;
          if (calibPlays.length || st.deltaU !== 0 || calibStore.appliedSkill !== null) {
            calibStore.client = st.client;
            persistCalib();
          }
          st.page = 1;
          visiblePages = 1;
          renderAll();
        });
        wrap.append(b);
      }
      return wrap;
    };

    const makeStressToggle = () => {
      const chk = h('input', { type: 'checkbox', checked: st.stressMinusOne });
      chk.addEventListener('change', () => {
        st.stressMinusOne = chk.checked;
        st.page = 1;
        visiblePages = 1;
        runAndRenderList();
      });
      return h('label', { class: 'pp-check-pill', title: '按准确率少打 1% 时的表现重新排序，优先推荐更稳的谱' },
        chk, h('span', { text: '发挥差一点（−1%）' }));
    };

    const makeRatioBadge = () => {
      if (!st.deltaU) return null;
      return h('span', {
        class: 'setting-badge pp-ratio-badge',
        text: fmtRatioOffsetLabel(st.deltaU),
        title: `来自离线六档判定标定（gap_sqrt 偏移 δ = ${fmtSigned(st.deltaU * 100, 2, '%')}，经验贝叶斯收缩 k0 = 3.0）`,
      });
    };

    if (st.subtab === 'target') {
      const ppInput = h('input', {
        type: 'number', class: 'pp-num-input', min: 10, max: 5000, step: 10,
        value: st.targetPp, 'aria-label': '目标 PP',
      });
      ppInput.addEventListener('change', () => {
        const val = Number(ppInput.value);
        if (Number.isFinite(val) && val >= 10 && val <= 5000) {
          st.targetPp = Math.round(val);
          st.page = 1;
          visiblePages = 1;
          renderPrimaryBar();
          runAndRenderList();
        } else {
          ppInput.value = String(st.targetPp);
        }
      });
      const presets = h('div', { class: 'pp-inline-group', role: 'group', 'aria-label': '目标 PP 快捷档' });
      for (const preset of PP_TARGET_PRESETS) {
        const b = h('button', {
          type: 'button',
          class: 'mod pp-mini-pill',
          'aria-pressed': String(st.targetPp === preset),
          text: `${preset} pp`,
        });
        b.addEventListener('click', () => {
          st.targetPp = preset;
          st.page = 1;
          visiblePages = 1;
          renderPrimaryBar();
          runAndRenderList();
        });
        presets.append(b);
      }
      primaryBar.append(
        h('div', { class: 'pp-primary-row' },
          h('label', { class: 'pp-field-label' }, h('span', { text: '目标 PP' }), ppInput),
          presets,
          makeClientToggle(),
          makeStressToggle(),
          makeRatioBadge()),
        h('p', { class: 'muted pp-sub-note', text: '仅展示 Ranked / Approved 谱（Loved 无 PP），按达到目标 PP 所需最低实力从低到高排序。' })
      );
    } else if (st.subtab === 'skill') {
      const skillRange = h('input', {
        type: 'range', class: 'pp-skill-range', min: PP_SKILL_MIN, max: PP_SKILL_MAX, step: 0.01,
        value: clampSkillStar(st.mySkill).toFixed(2), 'aria-label': '我的实力星数滑块',
      });
      const skillNum = h('input', {
        type: 'number', class: 'pp-num-input', min: PP_SKILL_MIN, max: PP_SKILL_MAX, step: 0.01,
        value: clampSkillStar(st.mySkill).toFixed(2), 'aria-label': '我的实力星数',
      });
      const applySkill = (v, syncNum = true) => {
        if (!Number.isFinite(v) || v < PP_SKILL_MIN || v > PP_SKILL_MAX) return;
        st.mySkill = clampSkillStar(v);
        skillRange.value = st.mySkill.toFixed(2);
        if (syncNum) skillNum.value = st.mySkill.toFixed(2);
        st.page = 1;
        visiblePages = 1;
        runAndRenderList();
      };
      skillRange.addEventListener('input', () => applySkill(Number(skillRange.value), true));
      skillNum.addEventListener('change', () => {
        const v = Number(skillNum.value);
        if (Number.isFinite(v) && v >= PP_SKILL_MIN && v <= PP_SKILL_MAX) applySkill(v, true);
        else skillNum.value = clampSkillStar(st.mySkill).toFixed(2);
      });
      const openCalibBtn = h('button', {
        type: 'button',
        class: 'btn small',
        text: '离线标定我的实力',
      });
      openCalibBtn.addEventListener('click', () => {
        calibDrawer.open = true;
        calibDrawer.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      });

      primaryBar.append(
        h('div', { class: 'pp-primary-row' },
          h('label', { class: 'pp-field-label' }, h('span', { text: '我的实力 ★' }), skillRange, skillNum),
          openCalibBtn,
          makeClientToggle(),
          makeStressToggle(),
          makeRatioBadge()),
        h('p', { class: 'muted pp-sub-note', text: '实力刻度同 v4 星数（96% ScoreV1 门槛）；仅展示 Ranked / Approved 谱，按预计 PP 从高到低排序。' })
      );
    } else {
      const viewGroup = h('div', { class: 'pp-inline-group', role: 'group', 'aria-label': '星数差异视角' });
      for (const [vid, label] of DIFF_VIEW_LABELS) {
        const b = h('button', {
          type: 'button',
          class: 'mod pp-mini-pill',
          'aria-pressed': String(st.diffView === vid),
          text: label,
        });
        b.addEventListener('click', () => {
          st.diffView = vid;
          st.page = 1;
          visiblePages = 1;
          renderPrimaryBar();
          runAndRenderList();
        });
        viewGroup.append(b);
      }
      const lovedChk = h('input', { type: 'checkbox', checked: st.includeLoved });
      lovedChk.addEventListener('change', () => {
        st.includeLoved = lovedChk.checked;
        st.page = 1;
        visiblePages = 1;
        runAndRenderList();
      });
      primaryBar.append(
        h('div', { class: 'pp-primary-row' },
          viewGroup,
          h('label', { class: 'pp-check-pill' }, lovedChk, h('span', { text: '包含 Loved（无 PP）' }))),
        h('p', { class: 'muted pp-sub-note', text: '比较官方 20241007 星数与 v4 社区星数的差异；默认隐藏 Loved 谱面。' })
      );
    }
  }

  // ---------------------------------------------------------------- Shared Filters (persistent across sub-tabs)
  const durMinInput = h('input', {
    type: 'range', class: 'pp-dual-input pp-dual-min', min: 0, max: DURATION_SLIDER_MAX_S, step: DURATION_SLIDER_STEP_S,
    value: st.durMin, 'aria-label': '最短时长（秒）',
  });
  const durMaxInput = h('input', {
    type: 'range', class: 'pp-dual-input pp-dual-max', min: 0, max: DURATION_SLIDER_MAX_S, step: DURATION_SLIDER_STEP_S,
    value: st.durMax, 'aria-label': '最长时长（秒）',
  });
  const durFill = h('div', { class: 'pp-dual-fill' });
  const durReadout = h('span', { class: 'pp-dur-readout' });

  const riceChk = h('input', { type: 'checkbox', checked: st.riceOnly });
  const shortChk = h('input', { type: 'checkbox', checked: st.shortOnly });
  const searchBox = h('input', {
    type: 'search', class: 'pp-search-input', value: st.query,
    placeholder: '筛选歌名 / 曲师 / 难度 / 谱师 / ID…', 'aria-label': '筛选榜单谱面', spellcheck: 'false',
  });

  const moreDetails = h('details', { class: 'pp-more-filters' });
  const unrelChk = h('input', { type: 'checkbox', checked: st.includeUnreliable });
  const hideDoneChk = h('input', { type: 'checkbox', checked: st.hideDone });
  const offMinIn = h('input', { type: 'number', class: 'pp-bound-in', min: 0, max: 50, step: 0.1, placeholder: '最低', 'aria-label': '官方星数下限' });
  const offMaxIn = h('input', { type: 'number', class: 'pp-bound-in', min: 0, max: 50, step: 0.1, placeholder: '最高', 'aria-label': '官方星数上限' });
  const v4MinIn = h('input', { type: 'number', class: 'pp-bound-in', min: 0, max: 50, step: 0.1, placeholder: '最低', 'aria-label': 'v4 星数下限' });
  const v4MaxIn = h('input', { type: 'number', class: 'pp-bound-in', min: 0, max: 50, step: 0.1, placeholder: '最高', 'aria-label': 'v4 星数上限' });
  const odMinIn = h('input', { type: 'number', class: 'pp-bound-in', min: 0, max: 10, step: 0.5, placeholder: '0', 'aria-label': 'OD 下限' });
  const odMaxIn = h('input', { type: 'number', class: 'pp-bound-in', min: 0, max: 10, step: 0.5, placeholder: '10', 'aria-label': 'OD 上限' });

  const modButtons = new Map();
  const modAllBtn = h('button', { type: 'button', class: 'mod pp-mini-pill', text: '全部' });

  function syncFilterControls() {
    const allSelected = PP_MODS.every(m => st.mods.includes(m));
    modAllBtn.setAttribute('aria-pressed', String(allSelected));
    for (const m of PP_MODS) {
      modButtons.get(m).setAttribute('aria-pressed', String(st.mods.includes(m)));
    }
    durMinInput.value = String(st.durMin);
    durMaxInput.value = String(st.durMax);
    const pMin = (st.durMin / DURATION_SLIDER_MAX_S) * 100;
    const pMax = (st.durMax / DURATION_SLIDER_MAX_S) * 100;
    durFill.style.left = pMin + '%';
    durFill.style.width = Math.max(0, pMax - pMin) + '%';
    durReadout.textContent = `${fmtDurBound(st.durMin, false)} – ${fmtDurBound(st.durMax, true)}`;
    riceChk.checked = st.riceOnly;
    shortChk.checked = st.shortOnly;
    unrelChk.checked = st.includeUnreliable;
    hideDoneChk.checked = st.hideDone;
    if (document.activeElement !== searchBox) searchBox.value = st.query;
    offMinIn.value = st.offMin ?? '';
    offMaxIn.value = st.offMax ?? '';
    v4MinIn.value = st.v4Min ?? '';
    v4MaxIn.value = st.v4Max ?? '';
    odMinIn.value = st.odMin ?? '';
    odMaxIn.value = st.odMax ?? '';
  }

  function buildFilterBar() {
    const modGroup = h('div', { class: 'pp-inline-group', role: 'group', 'aria-label': '倍速筛选' },
      h('span', { class: 'mods-label', text: '倍速' }), modAllBtn);
    modAllBtn.addEventListener('click', () => {
      st.mods = [...PP_MODS];
      st.page = 1;
      visiblePages = 1;
      syncFilterControls();
      runAndRenderList();
    });
    for (const m of PP_MODS) {
      const b = h('button', { type: 'button', class: 'mod pp-mini-pill', text: PP_MOD_LABEL[m] });
      b.addEventListener('click', () => {
        const has = st.mods.includes(m);
        if (has && st.mods.length === 1) {
          st.mods = [...PP_MODS];
        } else if (has) {
          st.mods = st.mods.filter(x => x !== m);
        } else {
          st.mods = PP_MODS.filter(x => x === m || st.mods.includes(x));
        }
        st.page = 1;
        visiblePages = 1;
        syncFilterControls();
        runAndRenderList();
      });
      modButtons.set(m, b);
      modGroup.append(b);
    }

    durMinInput.addEventListener('input', () => {
      let lo = Number(durMinInput.value);
      if (lo > st.durMax) lo = st.durMax;
      st.durMin = lo;
      st.page = 1;
      visiblePages = 1;
      syncFilterControls();
      runAndRenderList();
    });
    durMaxInput.addEventListener('input', () => {
      let hi = Number(durMaxInput.value);
      if (hi < st.durMin) hi = st.durMin;
      st.durMax = hi;
      if (hi > SHORT_CHART_MAX_S && st.shortOnly) st.shortOnly = false;
      st.page = 1;
      visiblePages = 1;
      syncFilterControls();
      runAndRenderList();
    });

    riceChk.addEventListener('change', () => {
      st.riceOnly = riceChk.checked;
      st.page = 1;
      visiblePages = 1;
      runAndRenderList();
    });
    shortChk.addEventListener('change', () => {
      st.shortOnly = shortChk.checked;
      if (st.shortOnly) {
        st.durMax = Math.min(st.durMax, SHORT_CHART_MAX_S);
        if (st.durMin > st.durMax) st.durMin = st.durMax;
      } else {
        st.durMax = DURATION_SLIDER_MAX_S;
      }
      st.page = 1;
      visiblePages = 1;
      syncFilterControls();
      runAndRenderList();
    });

    let qTimer = null;
    searchBox.addEventListener('input', () => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => {
        st.query = searchBox.value;
        st.page = 1;
        visiblePages = 1;
        runAndRenderList();
      }, 80);
    });

    const wireBound = (inputEl, key, lo, hi) => {
      inputEl.addEventListener('change', () => {
        const raw = inputEl.value.trim();
        if (!raw) {
          st[key] = null;
        } else {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= lo && n <= hi) st[key] = n;
          else inputEl.value = st[key] ?? '';
        }
        st.page = 1;
        visiblePages = 1;
        runAndRenderList();
      });
    };
    wireBound(offMinIn, 'offMin', 0, 50);
    wireBound(offMaxIn, 'offMax', 0, 50);
    wireBound(v4MinIn, 'v4Min', 0, 50);
    wireBound(v4MaxIn, 'v4Max', 0, 50);
    wireBound(odMinIn, 'odMin', 0, 10);
    wireBound(odMaxIn, 'odMax', 0, 10);

    unrelChk.addEventListener('change', () => {
      st.includeUnreliable = unrelChk.checked;
      st.page = 1;
      visiblePages = 1;
      runAndRenderList();
    });
    hideDoneChk.addEventListener('change', () => {
      st.hideDone = hideDoneChk.checked;
      st.page = 1;
      visiblePages = 1;
      runAndRenderList();
    });

    const resetBtn = h('button', { type: 'button', class: 'btn small', text: '重置筛选' });
    resetBtn.addEventListener('click', () => {
      const keepSub = st.subtab;
      const keepClient = st.client;
      const keepDeltaU = st.deltaU;
      const keepSkill = st.mySkill;
      const keepPp = st.targetPp;
      Object.assign(st, defaultPpState(), {
        subtab: keepSub,
        client: keepClient,
        deltaU: keepDeltaU,
        mySkill: keepSkill,
        targetPp: keepPp,
      });
      visiblePages = 1;
      renderAll();
    });

    moreDetails.append(
      h('summary', { text: '更多筛选（星数区间 / OD / 不可靠谱 / 已刷隐藏）' }),
      h('div', { class: 'pp-more-grid' },
        h('div', { class: 'pp-bound-group' }, h('span', { class: 'mods-label', text: '官方星数' }), offMinIn, h('span', { text: '–' }), offMaxIn),
        h('div', { class: 'pp-bound-group' }, h('span', { class: 'mods-label', text: 'v4 星数' }), v4MinIn, h('span', { text: '–' }), v4MaxIn),
        h('div', { class: 'pp-bound-group' }, h('span', { class: 'mods-label', text: 'OD' }), odMinIn, h('span', { text: '–' }), odMaxIn),
        h('label', { class: 'pp-check-pill' }, unrelChk, h('span', { text: '包含外推 / 不可靠谱' })),
        h('label', { class: 'pp-check-pill' }, hideDoneChk, h('span', { text: '隐藏已刷谱' })),
        resetBtn)
    );

    const durBox = h('div', { class: 'pp-dur-box' },
      h('div', { class: 'pp-dur-head' },
        h('span', { class: 'mods-label', text: '图长（该倍速实际时长）', title: '按当前倍速实际游玩时长 dur_s / rate 筛选，右端拉满不限上限' }),
        durReadout),
      h('div', { class: 'pp-dual-slider' },
        h('div', { class: 'pp-dual-track' }, durFill),
        durMinInput,
        durMaxInput));

    filterBar.append(
      h('div', { class: 'pp-filter-row' },
        modGroup,
        durBox,
        h('div', { class: 'pp-quick-switches' },
          h('label', { class: 'pp-check-pill', title: '与面段位长条门槛一致：仅保留长条占比 ≤ 15% 的米图' }, riceChk, h('span', { text: '米图（长条 ≤15%）' })),
          h('label', { class: 'pp-check-pill', title: '仅保留该倍速实际游玩时长 ≤ 3:00 的短谱' }, shortChk, h('span', { text: '短谱（≤3:00）' })))),
      h('div', { class: 'pp-filter-row pp-search-row' }, searchBox),
      moreDetails
    );
    syncFilterControls();
  }

  // ---------------------------------------------------------------- Offline personal calibration drawer
  function renderCalibDrawer() {
    const ladderParams = getLadder?.() || null;
    const playsWithClient = calibPlays.map(p => ({ ...p, client: st.client }));
    const agg = ladderParams ? aggregateCalibration(playsWithClient, ladderParams) : { ok: false, playResults: [] };

    const aggSkillSummary = agg.ok
      ? (agg.belowScale ? '低于刻度' : `★ ${agg.skillStar.toFixed(2)}`)
      : '';
    const summaryText = agg.ok
      ? `离线个人水平标定（已选 ${calibPlays.length}/${MAX_CALIB_PLAYS} 首 · 估测 ${aggSkillSummary}）`
      : '离线个人水平标定（零 API · 挑 1–5 首打过的谱反推实力与个人彩率）';

    const wasOpen = calibDrawer.open;
    calibDrawer.replaceChildren(h('summary', { text: summaryText }));
    calibDrawer.open = wasOpen;

    const body = h('div', { class: 'pp-calib-body' });

    // Search picker to add 1-5 charts
    const pickerInput = h('input', {
      type: 'search',
      class: 'pp-search-input',
      placeholder: calibPlays.length >= MAX_CALIB_PLAYS
        ? `已达上限 ${MAX_CALIB_PLAYS} 首，移除一首后可继续添加`
        : '搜索你打过的 4K 上架谱添加到标定（歌名 / 谱师 / ID）…',
      disabled: calibPlays.length >= MAX_CALIB_PLAYS || !searchIndex || !ppIndex,
      'aria-label': '搜索谱面添加到离线标定',
    });
    const pickerList = h('ul', { class: 'search-results pp-calib-results', hidden: true });

    pickerInput.addEventListener('input', () => {
      const q = pickerInput.value.trim();
      if (!q || !searchIndex || !ppIndex) {
        pickerList.hidden = true;
        pickerList.replaceChildren();
        return;
      }
      const res = searchCatalogIndex(searchIndex, q, { limit: 12 });
      const items = res.items.filter(entry => ppIndex.byBid.has(entry.bid));
      pickerList.replaceChildren();
      if (!items.length) {
        pickerList.hidden = true;
        return;
      }
      for (const entry of items) {
        const ppRow = ppIndex.byBid.get(entry.bid);
        const li = h('li', { class: 'search-option', tabindex: '0' },
          h('div', { class: 'search-option-main' },
            h('div', { class: 'search-option-title', text: `${entry.displayTitle} [${entry.version}]` }),
            h('div', { class: 'search-option-sub muted', text: `${entry.displayArtist} · ${entry.creator} · OD ${ppRow.od.toFixed(1)}` })),
          h('div', { class: 'search-option-stars' },
            h('span', { class: 'search-star-nm', text: Number.isFinite(ppRow.v4Nm) ? `v4 ★${fmtStar(ppRow.v4Nm)}` : '—' })));
        const addThis = () => {
          if (calibPlays.length >= MAX_CALIB_PLAYS) return;
          const defaultMod = Number.isFinite(ppRow.v4Nm) ? 'nm' : Number.isFinite(ppRow.v4Dt) ? 'dt' : 'ht';
          const v4Map = { ht: ppRow.v4Ht, nm: ppRow.v4Nm, dt: ppRow.v4Dt };
          calibPlays.push({
            id: `${entry.bid}:${Date.now()}:${Math.random().toString(16).slice(2, 6)}`,
            bid: entry.bid,
            title: `${entry.displayTitle} [${entry.version}]`,
            mod: defaultMod,
            v4Map,
            v4Star: v4Map[defaultMod],
            od: ppRow.od,
            nObj: ppRow.nObj,
            nLn: ppRow.nLn,
            inputMode: 'pct',
            accPct: '96.00',
            countsRaw: '',
            countsArr: ['', '', '', '', '', ''],
          });
          calibStore.client = st.client;
          persistCalib();
          pickerInput.value = '';
          pickerList.hidden = true;
          renderCalibDrawer();
        };
        li.addEventListener('click', addThis);
        li.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); addThis(); } });
        pickerList.append(li);
      }
      pickerList.hidden = false;
    });

    body.append(
      h('p', { class: 'muted pp-sub-note', text: '选择 1–5 张你实际打过的谱；填入总准度 % 可反推实力星数，切换到「精确：六档判定」还能额外估算你的个人彩率（320/300 比例）偏移。所有记录仅保存在本机浏览器。' }),
      h('div', { class: 'pp-calib-picker' }, pickerInput, pickerList)
    );

    if (calibPlays.length) {
      const cardsWrap = h('div', { class: 'pp-calib-plays' });
      calibPlays.forEach((play, idx) => {
        const res = agg.playResults[idx];
        const card = h('div', { class: 'pp-calib-play' });
        const removeBtn = h('button', { type: 'button', class: 'btn small', text: '移除' });
        removeBtn.addEventListener('click', () => {
          calibPlays.splice(idx, 1);
          persistCalib();
          renderCalibDrawer();
        });

        const modWrap = h('div', { class: 'pp-inline-group' });
        for (const m of PP_MODS) {
          const avail = Number.isFinite(play.v4Map?.[m]);
          const b = h('button', {
            type: 'button',
            class: 'mod pp-mini-pill',
            'aria-pressed': String(play.mod === m),
            disabled: !avail,
            text: PP_MOD_LABEL[m],
          });
          b.addEventListener('click', () => {
            if (!avail) return;
            play.mod = m;
            play.v4Star = play.v4Map[m];
            persistCalib();
            renderCalibDrawer();
          });
          modWrap.append(b);
        }

        const modeWrap = h('div', { class: 'pp-inline-group' });
        for (const [mid, mlabel] of [['pct', '填总准度 %'], ['counts', '精确：六档判定']]) {
          const b = h('button', {
            type: 'button',
            class: 'mod pp-mini-pill',
            'aria-pressed': String(play.inputMode === mid),
            text: mlabel,
          });
          b.addEventListener('click', () => {
            play.inputMode = mid;
            persistCalib();
            renderCalibDrawer();
          });
          modeWrap.append(b);
        }

        const inputArea = h('div', { class: 'pp-calib-inputs' });
        if (play.inputMode === 'counts') {
          const pasteIn = h('input', {
            type: 'text',
            class: 'pp-paste-input',
            value: play.countsRaw || '',
            placeholder: '快速粘贴六个判定（斜杠/空格/逗号分隔）：MAX / 300 / 200 / 100 / 50 / Miss',
            'aria-label': '快速粘贴六档判定',
          });
          const grid = h('div', { class: 'pp-six-grid' });
          const labels = ['MAX', '300', '200', '100', '50', 'Miss'];
          const fields = labels.map((lbl, j) => {
            const inp = h('input', {
              type: 'number', min: 0, max: 10000000, step: 1,
              class: 'pp-six-in',
              value: play.countsArr?.[j] ?? '',
              placeholder: '0',
              'aria-label': `${lbl} 判定数`,
            });
            inp.addEventListener('change', () => {
              play.countsArr = fields.map(f => f.value.trim());
              play.countsRaw = play.countsArr.join(' / ');
              persistCalib();
              renderCalibDrawer();
            });
            grid.append(h('label', { class: 'pp-six-cell' }, h('small', { text: lbl }), inp));
            return inp;
          });
          pasteIn.addEventListener('change', () => {
            play.countsRaw = pasteIn.value;
            const parsed = parseSixJudgements(pasteIn.value);
            if (parsed) {
              play.countsArr = [
                String(parsed.cMax), String(parsed.c300), String(parsed.c200),
                String(parsed.c100), String(parsed.c50), String(parsed.cMiss),
              ];
            }
            persistCalib();
            renderCalibDrawer();
          });
          inputArea.append(pasteIn, grid);
        } else {
          const pctIn = h('input', {
            type: 'number', min: 50, max: 100, step: 0.01,
            class: 'pp-num-input',
            value: play.accPct ?? '96.00',
            'aria-label': '总准度百分比',
          });
          pctIn.addEventListener('change', () => {
            play.accPct = pctIn.value;
            persistCalib();
            renderCalibDrawer();
          });
          inputArea.append(
            h('label', { class: 'pp-field-label' },
              h('span', { text: st.client === 'lazer' ? 'Lazer 准度（%）' : 'ScoreV1 准度（%）' }),
              pctIn)
          );
        }

        const outLine = h('div', { class: 'pp-calib-out' });
        if (res?.ok) {
          const skillText = res.belowScale
            ? `反推实力 低于刻度（< ${PP_SKILL_MIN.toFixed(2)}★）`
            : `反推实力 ★ ${res.skillStar.toFixed(2)}`;
          const parts = [
            `ScoreV1 ${res.accPctV1.toFixed(2)}%`,
            Number.isFinite(res.accPp) ? `320口径 ${(res.accPp * 100).toFixed(2)}%` : null,
            skillText,
          ].filter(Boolean);
          if (res.maRatio !== null) {
            parts.push(`彩比 ${Number.isFinite(res.maRatio) ? res.maRatio.toFixed(2) + ':1' : '全彩'}`);
          }
          outLine.append(h('span', { text: parts.join(' · ') }));
          if (res.hitCheck) {
            const cls = res.hitCheck.level === 'info' ? 'pp-calib-info muted' : 'pp-calib-warn';
            const rowMsg = h('div', { class: 'pp-calib-hit-row' }, h('span', { class: cls, text: res.hitCheck.text }));
            if (res.hitCheck.level === 'switch' && res.hitCheck.suggestedClient) {
              const targetClient = res.hitCheck.suggestedClient;
              const swBtn = h('button', {
                type: 'button',
                class: 'btn small pp-switch-client-btn',
                text: targetClient === 'lazer' ? '切换为 Lazer' : '切换为 Stable',
              });
              swBtn.addEventListener('click', () => {
                st.client = targetClient;
                calibStore.client = st.client;
                persistCalib();
                st.page = 1;
                visiblePages = 1;
                renderAll();
              });
              rowMsg.append(swBtn);
            }
            outLine.append(rowMsg);
          }
          if (res.reverseWarning) outLine.append(h('p', { class: 'pp-calib-warn muted', text: res.reverseWarning }));
        } else if (res?.error) {
          outLine.append(h('span', { class: 'muted', text: res.error }));
        }

        card.append(
          h('div', { class: 'pp-calib-play-head' },
            h('div', null,
              h('strong', { text: play.title }),
              h('small', { class: 'muted', text: ` · v4 ★${fmtStar(play.v4Star)} · OD ${Number(play.od).toFixed(1)} · 物件 ${play.nObj}${play.nLn ? '（长条 ' + play.nLn + '）' : ''}` })),
            removeBtn),
          h('div', { class: 'pp-calib-controls' }, modWrap, modeWrap),
          inputArea,
          outLine
        );
        cardsWrap.append(card);
      });
      body.append(cardsWrap);
    }

    const summaryBox = h('div', { class: 'pp-calib-summary' });
    if (!ladderParams && getLadderPhase?.() === 'error') {
      const retryBtn = h('button', { type: 'button', class: 'btn small pp-retry-ladder-btn', text: '重试加载' });
      retryBtn.addEventListener('click', () => { void retryLadder?.(); });
      summaryBox.append(h('span', { class: 'pp-calib-warn', text: '准确率阶梯参数加载失败，暂无法计算实力。' }), retryBtn);
    } else if (agg.ok) {
      const ratioDesc = agg.nWithCounts > 0
        ? `${fmtRatioOffsetLabel(agg.deltaU)}（基于 ${agg.nWithCounts} 首六档判定，中位数 + 经验贝叶斯收缩）`
        : '个人彩率偏移 0.00%（填入六档判定后可启用）';
      const applyTarget = agg.clampedSkillStar;
      const skillHeadline = agg.belowScale
        ? `估测综合实力（${agg.nValid} 首中位数）：低于刻度（回填将落界至 ★ ${applyTarget.toFixed(2)}）`
        : agg.aboveScale
          ? `估测综合实力（${agg.nValid} 首中位数）：★ ${agg.skillStar.toFixed(2)}（回填将落界至 ★ ${applyTarget.toFixed(2)}）`
          : `估测综合实力（${agg.nValid} 首中位数）：★ ${agg.skillStar.toFixed(2)}`;
      const applyLabel = agg.belowScale
        ? `回填到「我的实力」（★ ${applyTarget.toFixed(2)}，低于刻度）`
        : agg.aboveScale
          ? `回填到「我的实力」（★ ${applyTarget.toFixed(2)}，上限）`
          : `回填到「我的实力」（★ ${applyTarget.toFixed(2)}）`;
      const applyBtn = h('button', { type: 'button', class: 'btn primary small', text: applyLabel });
      applyBtn.addEventListener('click', () => {
        st.mySkill = applyTarget;
        st.deltaU = agg.deltaU;
        calibStore.appliedSkill = st.mySkill;
        calibStore.appliedDeltaU = st.deltaU;
        calibStore.client = st.client;
        persistCalib();
        st.subtab = 'skill';
        st.page = 1;
        visiblePages = 1;
        renderAll();
      });
      summaryBox.append(
        h('div', { class: 'pp-calib-stat' },
          h('strong', { text: skillHeadline }),
          h('span', { class: 'muted', text: ratioDesc })),
        applyBtn
      );
    } else {
      summaryBox.append(h('span', { class: 'muted', text: '添加至少 1 首有效成绩后即可计算实力中位数并一键回填。' }));
    }

    if (calibPlays.length || st.deltaU !== 0 || calibStore.client !== null) {
      const clearBtn = h('button', { type: 'button', class: 'btn small', text: '清除标定' });
      clearBtn.addEventListener('click', () => {
        calibPlays = [];
        st.deltaU = 0;
        calibStore.appliedSkill = null;
        calibStore.appliedDeltaU = 0;
        calibStore.client = null;
        persistCalib();
        renderAll();
      });
      summaryBox.append(clearBtn);
    }

    body.append(summaryBox);
    calibDrawer.append(body);
  }

  // ---------------------------------------------------------------- Toolbar (marks filter + share + clear)
  function renderToolbar() {
    const counts = countMarks(marks);
    const totalMarks = counts.done + counts.fav + counts.hidden;
    toolbar.replaceChildren();

    const filterGroup = h('div', { class: 'pp-inline-group', role: 'group', 'aria-label': '本地刷图清单筛选' });
    const tabs = [
      ['all', '全部候选'],
      ['todo', '未刷'],
      ['done', `已刷 (${counts.done})`],
      ['fav', `收藏 (${counts.fav})`],
      ['hidden', `已隐藏 (${counts.hidden})`],
    ];
    for (const [id, label] of tabs) {
      const b = h('button', {
        type: 'button',
        class: 'mod pp-mini-pill',
        'aria-pressed': String(st.markFilter === id),
        text: label,
      });
      b.addEventListener('click', () => {
        st.markFilter = id;
        st.page = 1;
        visiblePages = 1;
        renderToolbar();
        runAndRenderList();
      });
      filterGroup.append(b);
    }

    const actions = h('div', { class: 'pp-inline-group' });
    const shareBtn = h('button', { type: 'button', class: 'btn small', text: '复制筛选链接' });
    shareBtn.addEventListener('click', async () => {
      const url = new URL(location.href);
      url.search = encodePpQueryParams(st);
      url.hash = '';
      const ok = await copyTextSafe(url.href, toolbar);
      if (ok) {
        shareBtn.textContent = '已复制筛选链接';
        shareBtn.disabled = true;
        setTimeout(() => { shareBtn.textContent = '复制筛选链接'; shareBtn.disabled = false; }, 2000);
      }
    });
    actions.append(shareBtn);

    if (totalMarks > 0) {
      const clearMarksBtn = h('button', { type: 'button', class: 'btn small', text: '清空清单' });
      clearMarksBtn.addEventListener('click', () => {
        if (typeof window.confirm === 'function' && !window.confirm(`确定清空全部本地刷图标记（已刷 ${counts.done}、收藏 ${counts.fav}、隐藏 ${counts.hidden}）吗？`)) {
          return;
        }
        const prev = structuredClone(marks);
        marks = {};
        saveMarks(marks);
        showUndo('已清空本地刷图清单', () => {
          marks = prev;
          saveMarks(marks);
          renderToolbar();
          runAndRenderList();
        });
        renderToolbar();
        runAndRenderList();
      });
      actions.append(clearMarksBtn);
    }

    toolbar.append(filterGroup, actions);
  }

  function showUndo(message, undoFn) {
    lastUndo = undoFn;
    undoBar.replaceChildren(
      h('span', { text: message }),
      h('button', { type: 'button', class: 'btn small', text: '撤销' })
    );
    undoBar.querySelector('button').addEventListener('click', () => {
      const fn = lastUndo;
      lastUndo = null;
      undoBar.hidden = true;
      fn?.();
    });
    undoBar.hidden = false;
  }

  function toggleMark(candidate, field) {
    const key = candidate.key;
    const prev = Object.hasOwn(marks, key) ? { ...marks[key] } : null;
    const next = prev ? { ...prev } : {};
    const willSet = !next[field];
    if (willSet) next[field] = true;
    else delete next[field];
    if (Object.keys(next).length) marks[key] = next;
    else delete marks[key];
    saveMarks(marks);

    const actionWord = field === 'hidden'
      ? (willSet ? '已隐藏' : '已取消隐藏')
      : field === 'done'
        ? (willSet ? '已标记为已刷' : '已取消已刷')
        : (willSet ? '已加入收藏' : '已取消收藏');
    showUndo(`${actionWord}：${candidate.displayTitle} [${candidate.version}] (${PP_MOD_LABEL[candidate.mod]})`, () => {
      if (prev) marks[key] = prev;
      else delete marks[key];
      saveMarks(marks);
      renderToolbar();
      runAndRenderList();
    });
    renderToolbar();
    runAndRenderList();
  }

  // ---------------------------------------------------------------- Results rendering
  function renderStatusBanner() {
    if (loadStatus === 'ready') {
      statusBanner.hidden = true;
      return;
    }
    statusBanner.hidden = false;
    statusBanner.className = 'pp-banner ' + (loadStatus === 'error' ? 'error' : 'notice');
    statusBanner.replaceChildren(h('span', { text: loadMessage }));
    if (loadStatus === 'error') {
      const retry = h('button', { type: 'button', class: 'btn small', text: '重试加载' });
      retry.addEventListener('click', () => { void loadData(true); });
      statusBanner.append(retry);
    }
  }

  function renderRowCard(item, rankNum) {
    const c = item.c;
    const m = Object.hasOwn(marks, c.key) ? marks[c.key] : {};

    let heroLabel = '';
    let heroVal = '';
    let subMetricText = '';
    const accTag = st.client === 'lazer' ? ' (Lazer)' : '';
    if (st.subtab === 'target') {
      heroLabel = st.stressMinusOne ? '稳拿所需实力（−1%）' : '最低所需实力';
      heroVal = item.belowScale ? '低于刻度' : `★ ${fmtStar(item.primaryValue)}`;
      const dispNeed = Number.isFinite(item.reqDisplayAcc) ? item.reqDisplayAcc : item.reqAccV1;
      const dispEff = Number.isFinite(item.effDisplayAcc) ? item.effDisplayAcc : item.effAccV1;
      const needPct = (dispNeed * 100).toFixed(2);
      const aimSuffix = st.stressMinusOne ? `（稳拿瞄准 ${(dispEff * 100).toFixed(2)}%${accTag}）` : '';
      subMetricText = `需要 ${needPct}%${accTag}${aimSuffix} · 少打 1% 约剩 ${Math.round(item.ppMinus1)} pp`;
    } else if (st.subtab === 'skill') {
      heroLabel = st.stressMinusOne ? '发挥 −1% 预计 PP' : '预计 PP';
      heroVal = `${Math.round(item.primaryValue)} pp`;
      const dispExp = Number.isFinite(item.expDisplayAcc) ? item.expDisplayAcc : item.expAccV1;
      const dispEff = Number.isFinite(item.effDisplayAcc) ? item.effDisplayAcc : item.effAccV1;
      if (st.stressMinusOne) {
        const normPp = Number.isFinite(item.normalPp) ? item.normalPp : item.primaryValue;
        subMetricText = `发挥 −1% 约 ${(dispEff * 100).toFixed(2)}%${accTag} · 正常预计 ${Math.round(normPp)} pp · 少打 1% 约 ${Math.round(item.ppMinus1)} pp`;
      } else {
        subMetricText = `预计 ${(dispExp * 100).toFixed(2)}%${accTag} · 少打 1% 约剩 ${Math.round(item.ppMinus1)} pp`;
      }
    } else {
      if (st.diffView === 'ratio_high') {
        heroLabel = '官方 / v4 比值';
        heroVal = Number.isFinite(item.primaryValue) ? `${item.primaryValue.toFixed(2)}×` : '—';
        subMetricText = `差值 ${fmtSigned(item.diffOffMinusV4, 2, '★')} · 官方 ★${fmtStar(c.offStar)} vs v4 ★${fmtStar(c.v4Star)}`;
      } else if (st.diffView === 'band_residual') {
        heroLabel = '同星段偏差';
        heroVal = fmtSigned(item.primaryValue, 2, '★');
        const bLo = (c.band * 0.5).toFixed(1);
        const bHi = ((c.band + 1) * 0.5).toFixed(1);
        subMetricText = `[${bLo}–${bHi}★] 星段中位差 ${fmtSigned(item.bandMed, 2, '★')} · 本谱差 ${fmtSigned(item.diffOffMinusV4, 2, '★')}`;
      } else if (st.diffView === 'v4_higher') {
        heroLabel = 'v4 高于官方';
        heroVal = fmtSigned(item.primaryValue, 2, '★');
        subMetricText = `v4 ★${fmtStar(c.v4Star)} vs 官方 ★${fmtStar(c.offStar)}`;
      } else if (st.diffView === 'abs_diff') {
        heroLabel = '绝对星差';
        heroVal = `${item.primaryValue.toFixed(2)}★`;
        subMetricText = `官方 − v4 = ${fmtSigned(item.diffOffMinusV4, 2, '★')}`;
      } else {
        heroLabel = '官方高于 v4';
        heroVal = fmtSigned(item.primaryValue, 2, '★');
        subMetricText = `官方 ★${fmtStar(c.offStar)} vs v4 ★${fmtStar(c.v4Star)}`;
      }
    }

    const badges = [
      h('span', { class: 'pp-rank', text: `#${rankNum}` }),
      h('span', { class: `mod-tag pp-mod-${c.mod}`, text: PP_MOD_LABEL[c.mod] }),
      c.isRanked
        ? h('span', { class: 'approved-badge ranked', text: 'Ranked' })
        : h('span', { class: 'approved-badge loved', text: 'Loved' }),
    ];
    if (item.extrap) badges.push(h('span', { class: 'ladder-tag extrap', text: '外推' }));
    if (!c.reliable) badges.push(h('span', { class: 'beta-tag', text: '不可靠' }));

    const osuLink = h('a', {
      class: 'btn small pp-osu-link',
      href: `https://osu.ppy.sh/b/${c.bid}`,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: '官网 ↗',
    });

    const detailBtn = h('button', { type: 'button', class: 'btn small', text: '详情' });
    detailBtn.addEventListener('click', () => {
      const idxEntry = searchIndex?.byBid.get(c.bid) || null;
      openBeatmapDetail?.({
        beatmapId: c.bid,
        md5: c.md5,
        meta: idxEntry ? metaFromIndexEntry(idxEntry) : null,
        rate: c.rate,
      });
    });

    const makeMarkBtn = (field, label) => {
      const btn = h('button', {
        type: 'button',
        class: 'pp-mark-btn',
        'aria-pressed': String(Boolean(m[field])),
        text: label,
      });
      btn.addEventListener('click', () => toggleMark(c, field));
      return btn;
    };

    return h('article', { class: 'pp-row' + (m.done ? ' is-done' : '') },
      h('div', { class: 'pp-row-main' },
        h('div', { class: 'pp-row-badges' }, ...badges),
        h('h3', { class: 'pp-row-title', text: `${c.displayTitle} [${c.version}]` }),
        h('p', { class: 'pp-row-sub muted', text: `${c.displayArtist} · 谱师 ${c.creator} · #${c.bid}` }),
        h('p', { class: 'pp-row-tol', text: subMetricText }),
        h('div', { class: 'pp-row-meta muted' },
          h('span', { text: `官方 ★${fmtStar(c.offStar)}` }),
          h('span', { text: `v4 ★${fmtStar(c.v4Star)}` }),
          h('span', { text: `OD ${c.od.toFixed(1)}` }),
          h('span', { text: `时长 ${fmtTime(c.durS)}` }),
          h('span', { text: `长条 ${Math.round(c.lnFrac * 100)}%` }),
          h('span', { text: `物件 ${c.nObj}` }))),
      h('div', { class: 'pp-row-side' },
        h('div', { class: 'pp-hero' },
          h('small', { class: 'muted', text: heroLabel }),
          h('strong', { class: 'pp-hero-val', text: heroVal })),
        h('div', { class: 'pp-row-actions' },
          osuLink,
          detailBtn,
          makeMarkBtn('done', '已刷'),
          makeMarkBtn('fav', '收藏'),
          makeMarkBtn('hidden', m.hidden ? '取消隐藏' : '隐藏')))
    );
  }

  function runAndRenderList() {
    listHost.replaceChildren();
    pagerHost.replaceChildren();
    if (loadStatus !== 'ready' || !dataset) {
      summaryLine.textContent = '';
      return;
    }
    const ladderParams = getLadder?.() || null;
    if (st.subtab !== 'diff' && !ladderParams) {
      const lPhase = getLadderPhase?.() || 'loading';
      if (lPhase === 'error') {
        summaryLine.textContent = '准确率阶梯参数（acc-ladder.json）加载失败，暂无法计算 PP 推荐。';
        const retryBtn = h('button', { type: 'button', class: 'btn small pp-retry-ladder-btn', text: '重试加载' });
        retryBtn.addEventListener('click', () => { void retryLadder?.(); });
        listHost.append(h('div', { class: 'pp-banner error' },
          h('span', { text: '准确率阶梯参数加载失败，请检查网络后重试。' }), retryBtn));
      } else {
        summaryLine.textContent = '正在等待准确率阶梯参数加载…';
      }
      return;
    }

    const effPageSize = st.pageSize;
    let startOffset = (st.page - 1) * effPageSize;
    let out = queryPpCandidates(
      dataset,
      { ...st, page: 1, startOffset, pageSize: effPageSize * visiblePages },
      ladderParams,
      { marks }
    );
    const totalPages = Math.max(1, Math.ceil(out.total / effPageSize));
    // Auto-clamp page when result set shrinks (e.g., removing last item on the final page)
    if (st.page > totalPages) {
      st.page = totalPages;
      visiblePages = 1;
      startOffset = (st.page - 1) * effPageSize;
      out = queryPpCandidates(
        dataset,
        { ...st, page: 1, startOffset, pageSize: effPageSize },
        ladderParams,
        { marks }
      );
    }
    lastQueryOut = out;
    let loadedRows = out.rows.length;
    const shownStart = out.total ? startOffset + 1 : 0;

    const updateSummaryAndPager = (elapsedMs) => {
      const shownEnd = out.total ? Math.min(out.total, startOffset + loadedRows) : 0;
      summaryLine.textContent = out.total
        ? `共 ${out.total.toLocaleString('zh-CN')} 条匹配（显示第 ${shownStart}–${shownEnd} 条 · 本地筛选 ${elapsedMs.toFixed(1)} ms）`
        : `没有符合当前条件的谱面（本地筛选 ${elapsedMs.toFixed(1)} ms），可放宽时长、星数或外推开关。`;

      pagerHost.replaceChildren();
      if (!out.total) return;
      const prevBtn = h('button', { type: 'button', class: 'btn small', text: '上一页', disabled: st.page <= 1 });
      prevBtn.addEventListener('click', () => {
        if (st.page > 1) {
          st.page--;
          visiblePages = 1;
          runAndRenderList();
          listHost.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }
      });
      const nextBtn = h('button', { type: 'button', class: 'btn small', text: '下一页', disabled: st.page >= totalPages });
      nextBtn.addEventListener('click', () => {
        if (st.page < totalPages) {
          st.page++;
          visiblePages = 1;
          runAndRenderList();
          listHost.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        }
      });
      const canLoadMore = shownEnd < out.total;
      pagerHost.append(
        prevBtn,
        h('span', { class: 'muted pp-page-info', text: `第 ${st.page} / ${totalPages} 页` }),
        nextBtn
      );
      if (canLoadMore) {
        const moreBtn = h('button', { type: 'button', class: 'btn small pp-load-more-btn', text: `加载更多（+${effPageSize}）` });
        moreBtn.addEventListener('click', () => {
          const nextOffset = startOffset + loadedRows;
          const nextOut = queryPpCandidates(
            dataset,
            { ...st, page: 1, startOffset: nextOffset, pageSize: effPageSize },
            ladderParams,
            { marks }
          );
          if (nextOut.rows.length) {
            const fragMore = document.createDocumentFragment();
            for (let i = 0; i < nextOut.rows.length; i++) {
              fragMore.append(renderRowCard(nextOut.rows[i], nextOffset + 1 + i));
            }
            listHost.append(fragMore);
            loadedRows += nextOut.rows.length;
            visiblePages++;
            lastQueryOut = { ...out, rows: [...(lastQueryOut?.rows || []), ...nextOut.rows], elapsedMs: nextOut.elapsedMs };
          }
          updateSummaryAndPager(nextOut.elapsedMs);
        });
        pagerHost.append(moreBtn);
      }
    };

    if (!out.rows.length) {
      updateSummaryAndPager(out.elapsedMs);
      listHost.append(h('p', { class: 'card muted', text: '暂无匹配结果，请尝试放宽筛选条件。' }));
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < out.rows.length; i++) {
      frag.append(renderRowCard(out.rows[i], shownStart + i));
    }
    listHost.append(frag);
    updateSummaryAndPager(out.elapsedMs);
  }

  function renderAll() {
    syncSubtabs();
    renderStatusBanner();
    renderPrimaryBar();
    syncFilterControls();
    renderCalibDrawer();
    renderToolbar();
    runAndRenderList();
  }

  async function loadData(forceRetry = false) {
    if (loadStatus === 'ready' && !forceRetry) return;
    loadStatus = 'loading';
    loadMessage = '正在加载全站 PP 索引与谱面目录…';
    renderStatusBanner();

    const [ppRes, idx] = await Promise.all([
      loadPpIndex(),
      getLoadedSearchIndex() ? Promise.resolve(getLoadedSearchIndex()) : loadSearchIndex(),
    ]);

    if (ppRes.status !== 'ok') {
      loadStatus = ppRes.status === 'unavailable' ? 'unavailable' : 'error';
      loadMessage = ppRes.message || 'PP 索引暂不可用。';
      searchIndex = idx || null;
      renderAll();
      return;
    }
    if (!idx) {
      loadStatus = 'error';
      loadMessage = '全站谱面目录索引加载失败，请重试。';
      renderAll();
      return;
    }
    ppIndex = ppRes.index;
    searchIndex = idx;
    dataset = buildPpCandidates(ppIndex, searchIndex);
    loadStatus = 'ready';
    loadMessage = '';
    renderAll();
  }

  buildFilterBar();
  renderAll();
  void loadData();

  return {
    notifyLadderReady() {
      renderCalibDrawer();
      runAndRenderList();
    },
    notifyFileDropBlocked() {
      lastUndo = null;
      const goBtn = h('button', { type: 'button', class: 'btn small', text: '切到单谱分析' });
      goBtn.addEventListener('click', () => {
        undoBar.hidden = true;
        switchToSingle?.();
      });
      undoBar.replaceChildren(
        h('span', { text: '当前在「PP 选谱」页，如需本地解析 .osu / .osz 谱面请切回「单谱分析」。' }),
        goBtn
      );
      undoBar.hidden = false;
    },
    applySearchQuery(search) {
      const decoded = decodePpQueryParams(search);
      if (!decoded.isPpTab) return;
      Object.assign(st, decoded.state, { deltaU: st.deltaU });
      if (!decoded.hasExplicitClient && (calibStore.client === 'stable' || calibStore.client === 'lazer')) {
        st.client = calibStore.client;
      }
      visiblePages = 1;
      renderAll();
    },
    getState() { return { ...st }; },
    getLastQuery() { return lastQueryOut; },
  };
}
