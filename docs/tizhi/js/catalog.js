(() => {
  "use strict";
  const api = globalThis.TZ ||= {};
  const source = value => value === 4 ? "v4" : value === 3 ? "v3" : null;
  const stars = value => value === null ? null : value / 10000;
  let pending;

  function decodeCatalog(data) {
    if (![1, 2].includes(data.v) || !Array.isArray(data.rows) || !Array.isArray(data.excluded)) {
      throw new Error("离线谱库格式有误，请重新解压应用。");
    }
    const result = data.rows.map(row => {
      const [md5,id,set,title,difficulty,od,n_obj,n_ln,nm,fast,src,weights,group,dtSrc] = row;
      const bucketed = data.v === 2 && group !== null;
      const code = bucketed ? Math.floor(group / 32) : group;
      const familyBucket = bucketed ? group % 32 : null;
      if (bucketed && (!Number.isSafeInteger(group) || group < 0 || familyBucket >= 20)) {
        throw new Error("离线谱库的谱族标记有误，请重新解压应用。");
      }
      const axes = weights ? weights.map(x => x / 65535) : Array(8).fill(0);
      const dominant = weights && axes.some(x => x > 0) ? axes.indexOf(Math.max(...axes)) : null;
      return {md5, id, set, title, difficulty, od, n_obj, n_ln,
        ln_frac:n_obj > 0 && n_ln !== null ? n_ln / n_obj : null,
        star:stars(nm), dt:stars(fast), src:source(src), dt_src:source(dtSrc),
        axis_ok:weights !== null, axes, dominant, is_sv:false, is_sb:false,
        family:code !== null ? "f"+code : set > 0 ? "s"+set : md5, familyBucket};
    });
    for (const [md5, flags] of data.excluded) {
      result.push({md5, id:null, set:null, title:"", difficulty:"", od:null, n_obj:null, n_ln:null,
        ln_frac:null, star:null, dt:null, src:null, dt_src:null, axis_ok:false, axes:Array(8).fill(0),
        dominant:null, is_sv:!!(flags & 1), is_sb:!!(flags & 2), family:md5, familyBucket:null});
    }
    return result;
  }

  async function load() {
    const response = await fetch("./data/ranked-4k-catalog.json.gz", {mode: "same-origin"});
    if (!response.ok) throw new Error("谱库加载失败，请重试。");
    const blob = await response.blob();
    // Some static hosts set Content-Encoding and the browser has already inflated the body.
    const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    if (magic[0] !== 0x1f || magic[1] !== 0x8b) return decodeCatalog(JSON.parse(await blob.text()));
    if (!globalThis.DecompressionStream) throw new Error("请使用支持 gzip 解压的新版浏览器。");
    const decoded = blob.stream().pipeThrough(new DecompressionStream("gzip"));
    return decodeCatalog(await new Response(decoded).json());
  }

  api.decodeCatalog = decodeCatalog;
  api.catalog = () => pending ||= load().catch(error => {
    pending = undefined;
    throw error;
  });
})();
