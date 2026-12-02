/* Build a synthetic stable score history from the public catalogue. */
(() => {
  "use strict";
  const TZ = globalThis.TZ ||= {};
  const text = new TextEncoder();
  const version = 20241007;
  const players = ["示例·青苔", "示例·纸鸢", "示例·雾灯"];
  const day = 86400000;
  const end = Date.UTC(2026, 10, 22, 9);
  const dotNetEpoch = 621355968000000000n;
  const sessionDays = [168, 154, 140, 112, 84, 70, 42, 28, 14, 0];
  const acceptedMods = [0, 64, 64 | 512, 256, 1 << 30, 1 << 29, 8, 1 << 20, 32, 32 | 16384];
  const ignoredMods = [1, 2, 16, 128, 2048, 1 << 22, 64 | 256];
  const axisOffset = [0.007, -0.016, 0.003, -0.011, 0.015, 0.006, -0.003, 0.009];

  class Writer {
    constructor(capacity) {
      this.view = new DataView(new ArrayBuffer(capacity));
      this.pos = 0;
    }
    u8(n) { this.view.setUint8(this.pos, n); this.pos++; }
    u16(n) { this.view.setUint16(this.pos, n, true); this.pos += 2; }
    i32(n) { this.view.setInt32(this.pos, n, true); this.pos += 4; }
    i64(n) { this.view.setBigInt64(this.pos, n, true); this.pos += 8; }
    string(value) {
      if (!value) { this.u8(0); return; }
      const bytes = text.encode(value);
      let size = bytes.length;
      this.u8(11);
      while (size >= 128) { this.u8((size & 127) | 128); size >>>= 7; }
      this.u8(size);
      new Uint8Array(this.view.buffer).set(bytes, this.pos);
      this.pos += bytes.length;
    }
    finish() { return new Uint8Array(this.view.buffer, 0, this.pos); }
  }

  function addScore(groups, chart, player, mods, at, acc, mode = 3, unitsOverride = null) {
    const units = unitsOverride ?? ((chart.n_obj || 400) + (mods & (1 << 29) ? (chart.n_ln || 0) : 0));
    const loss = Math.round(3 * units * (1 - acc));
    const miss = loss > 30 && (groups.size + player) % 6 === 0 ? 2 : 0;
    const n100 = Math.floor((loss - 3 * miss) / 7);
    const n200 = loss - 3 * miss - 2 * n100;
    const full = units - miss - n100 - n200;
    const count300 = Math.floor(full / 3);
    const counts = [count300, n100, 0, full - count300, n200, miss];
    const records = groups.get(chart.md5) ?? [];
    records.push({mode, player, mods, at, counts, combo: units - miss, score: Math.round((1 - loss / (3 * units)) * 1e6)});
    groups.set(chart.md5, records);
  }

  function packScores(groups) {
    const numScores = Array.from(groups.values()).reduce((sum, scores) => sum + scores.length, 0);
    const writer = new Writer(8 + 40 * groups.size + 144 * numScores);
    writer.i32(version);
    writer.i32(groups.size);
    let serial = 0;
    for (const [md5, scores] of groups) {
      writer.string(md5);
      writer.i32(scores.length);
      for (const row of scores) {
        serial++;
        writer.u8(row.mode);
        writer.i32(version);
        writer.string(md5);
        writer.string(players[row.player]);
        writer.string(serial.toString(16).padStart(32, "0"));
        for (const n of row.counts) writer.u16(n);
        writer.i32(row.score);
        writer.u16(row.combo);
        writer.u8(row.counts[5] ? 0 : 1);
        writer.i32(row.mods);
        writer.string("");
        writer.i64(dotNetEpoch + BigInt(row.at) * 10000n);
        writer.i32(-1);
        writer.i64(8600000000n + BigInt(serial));
      }
    }
    return writer.finish();
  }

  function makeDemoScores(catalog) {
    const groups = new Map();
    const usedMaps = new Set();
    const usedFamilies = new Set();
    const pools = new Map([1, 1.5, 0.75].map(rate => [rate, []]));
    for (const chart of catalog) {
      if (!chart.axis_ok || chart.is_sv || chart.is_sb || chart.n_obj < 80 || chart.n_obj > 8000) continue;
      for (const [rate, pool] of pools) {
        const rated = TZ.starAt(chart, rate, catalog);
        if (rated) pool.push({chart, ...rated});
      }
    }
    function choose(axis, target, rate, tryEstimated = false) {
      let best = null, bestLoss = Infinity;
      for (const candidate of pools.get(rate)) {
        const {chart, star, estimated} = candidate;
        if (tryEstimated && !estimated) continue;
        const axisWeight = chart.axes[axis];
        const loss = Math.abs(star - target) + (1 - axisWeight) * 0.25
          + (axisWeight < 0.1 ? 2 : 0) + (chart.dominant === axis ? 0 : 0.44)
          + (usedFamilies.has(chart.family) ? 1.7 : 0) + (usedMaps.has(chart.md5) ? 5 : 0);
        if (loss < bestLoss || (loss === bestLoss && chart.md5 < best.chart.md5)) {
          best = candidate;
          bestLoss = loss;
        }
      }
      return best ?? (tryEstimated ? choose(axis, target, rate) : null);
    }
    const add = (...args) => addScore(groups, ...args);
    for (let player = 0; player < players.length; player++) {
      const perSession = [13, 11, 2][player];
      for (const [session, ago] of sessionDays.entries()) {
        for (let i = 0; i < perSession; i++) {
          const axis = (i + session * 5 + player * 3) % 8;
          const serial = session * perSession + i;
          const mods = i % 3 === 0 ? acceptedMods[(session * 3 + i + player) % acceptedMods.length] : 0;
          const rate = TZ.modInfo(mods).rate;
          const target = 4.8 + (i % 5 - 2) * 0.29 + (session - 6) * 0.021;
          const picked = choose(axis, target, rate, rate === 1.5 && serial % 7 === 0);
          if (!picked) continue;
          const {chart, star} = picked;
          usedMaps.add(chart.md5);
          usedFamilies.add(chart.family);
          const dayNoise = [0, -0.009, 0.007, -0.004, 0.004, 0, 0.011, -0.007, 0.003, 0.005][session];
          const estimate = 0.962 + (4.8 - star) * 0.061 + (session - 6) * 0.0024 + dayNoise
            + axisOffset[axis] * Math.min(1, chart.axes[axis] + 0.4) - player * 0.0075 + (i % 3 - 1) * 0.005;
          const acc = serial % 19 === 0 ? 0.995 : Math.max(0.84, Math.min(0.998, estimate));
          add(chart, player, mods, end - ago * day + i * 150000 + player * 60000, acc);
        }
      }
    }
    const check = pools.get(1).find(candidate => usedMaps.has(candidate.chart.md5))?.chart;
    if (!check) throw Error("内置谱库缺少生成示例所需的排名 4K 谱面。");
    for (const [i, mods] of ignoredMods.entries()) add(check, 0, mods, end + i * 60000, 0.94);
    add(check, 2, 0, end, 0.94, 0);
    add({md5: "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"}, 2, 0, end, 0.94);
    const sv = catalog.find(chart => chart.is_sv);
    const sb = catalog.find(chart => chart.is_sb && !chart.is_sv) ?? catalog.find(chart => chart.is_sb);
    if (sv) add(sv, 2, 0, end, 0.94);
    if (sb) add(sb, 2, 0, end, 0.94);
    add(check, 2, 0, end, 0.94, 3, check.n_obj - 1);

    return packScores(groups);
  }

  function fromBase64(encoded) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(encoded);
    const raw = atob(encoded);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }

  TZ.demoFiles = async catalog => [
    new File([makeDemoScores(await catalog)], "scores.db"),
    ...TZ.demoReplayAssets.map(([name, base64]) => new File([fromBase64(base64)], name)),
  ];

  if (typeof module !== "undefined" && module.exports) {
    require("./catalog.js");
    require("./scores-db.js");
    function makeVolumeScores(catalog) {
      const families = new Map();
      for (const chart of catalog) {
        if (Number.isInteger(chart.dominant) && chart.star >= 3.7 && chart.star <= 6.2 && chart.n_obj >= 80
            && chart.n_obj <= 8000 && !families.has(chart.family)) families.set(chart.family, chart);
      }
      const familyCount = 1024;
      const candidates = [...families.values()];
      if (candidates.length < familyCount) throw Error("Volume fixture needs at least 1,024 catalogued chart families.");
      const charts = Array.from({length: familyCount}, (_, i) => candidates[Math.floor(i * candidates.length / familyCount)]);
      const groups = new Map();
      const numScores = 10000;
      for (let i = 0; i < numScores; i++) {
        const chart = charts[i * 787 % familyCount];
        const player = i % players.length;
        const ago = Math.floor((numScores - 1 - i) / 62) + 4 * Math.floor((numScores - 1 - i) / 1300);
        const mods = i % 5 ? 0 : acceptedMods[Math.floor(i / 5) % acceptedMods.length];
        const {star} = TZ.starAt(chart, TZ.modInfo(mods).rate, catalog);
        const acc = Math.max(0.85, Math.min(0.998, 0.96 + (4.85 - star) * 0.037 - ago * 0.00010
          + (i % 11 - 5) * 0.003 + axisOffset[chart.dominant] * 0.5));
        addScore(groups, chart, player, mods, end - ago * day + (i % 62) * 60000, i % 29 === 0 ? 0.996 : acc);
      }
      return packScores(groups);
    }
    module.exports.makePackedDemoScores = (packed, volume = false) => {
      const catalog = TZ.decodeCatalog(packed);
      return volume ? makeVolumeScores(catalog) : makeDemoScores(catalog);
    };
  }
})();
