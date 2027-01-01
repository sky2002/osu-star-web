/* Binary readers for osu!stable local files. Times are UTC milliseconds. */
(() => {
  "use strict";
  const TZ = globalThis.TZ ||= {};
  const utf8 = new TextDecoder("utf-8", {fatal: true});
  const md5Pattern = /^[0-9a-f]{32}$/i;
  const epochTicks = 621355968000000000n;
  const modsList = [[1,"NF"],[2,"EZ"],[4,"TD"],[8,"HD"],[16,"HR"],[32,"SD"],
    [64,"DT"],[128,"RX"],[256,"HT"],[512,"NC"],[1024,"FL"],[2048,"AT"],
    [4096,"SO"],[8192,"AP"],[16384,"PF"],[32768,"4K"],[65536,"5K"],
    [131072,"6K"],[262144,"7K"],[524288,"8K"],[1048576,"FI"],[2097152,"RD"],
    [4194304,"CN"],[8388608,"TP"],[16777216,"9K"],[33554432,"CO"],
    [67108864,"1K"],[134217728,"3K"],[268435456,"2K"],[536870912,"V2"],[1073741824,"MR"]];
  const allowed = 8|32|64|256|512|16384|1048576|536870912|1073741824;
  function modInfo(mods) {
    const fast = !!(mods & (64|512)), slow = !!(mods & 256);
    const names = modsList.filter(([bit]) => (mods & bit) &&
      !(bit === 64 && (mods & 512)) && !(bit === 32 && (mods & 16384))).map(([,name]) => name);
    return {rate: fast ? 1.5 : slow ? 0.75 : 1, mirror: !!(mods & 1073741824),
      allowed: !(mods & ~allowed) && !(fast && slow), names: names.length ? names : ["NM"]};
  }
  function lazerConditions(info) {
    if (!info || !Array.isArray(info.mods)) throw Error("lazer 回放缺少模组设置。");
    const supported=new Set(["NM","NF","HD","FI","SD","PF","DT","NC","HT","DC","MR","4K","AC","CL"]);
    let rate=1, mirror=false, speed=false;
    const names=[];
    for (const mod of info.mods) {
      if (!mod || typeof mod.acronym!=="string" || !supported.has(mod.acronym))
        throw Error("暂不支持此 lazer 模组："+(mod?.acronym || "未知")+"。");
      const name=mod.acronym, settings=mod.settings ?? {};
      if (!settings || typeof settings!=="object" || Array.isArray(settings)) throw Error("lazer 模组设置无效。");
      if (["DT","NC","HT","DC"].includes(name)) {
        if (speed) throw Error("lazer 回放含有冲突的速度模组。");
        speed=true;
        rate=Object.hasOwn(settings,"speed_change") ? settings.speed_change : (["DT","NC"].includes(name) ? 1.5 : .75);
        if (!Number.isFinite(rate) || rate<.5 || rate>2) throw Error("lazer 速度须在 0.5× 至 2× 之间。");
        if (Object.keys(settings).some(key=>!["speed_change","adjust_pitch"].includes(key)))
          throw Error("lazer 速度模组含有未支持的设置。");
      } else if (name==="AC") {
        if (Object.keys(settings).some(key=>!["restart","minimum_accuracy","accuracy_judge_mode"].includes(key)))
          throw Error("Accuracy Challenge 含有未支持的设置。");
      } else if (Object.keys(settings).length && !["SD","PF"].includes(name)) {
        throw Error(name+" 含有未支持的自定义设置。");
      }
      if (name==="MR") mirror=true;
      names.push(name);
    }
    return {rate,mirror,allowed:true,names:names.length?names:["NM"]};
  }
  function scoreConditions(score) {
    return score.source==="lazer" ? lazerConditions(score.scoreInfo) : modInfo(score.mods);
  }
  const countNames=["n300","n100","n50","ngeki","nkatu","nmiss"];
  function judgementSummary(counts) {
    if (!counts || countNames.some(key=>!Number.isSafeInteger(counts[key]) || counts[key]<0))
      throw Error("成绩判定数无效。");
    const {n300,n100,n50,ngeki,nkatu,nmiss}=counts, total=n300+n100+n50+ngeki+nkatu+nmiss;
    return {total,acc:total ? (300*(n300+ngeki)+200*nkatu+100*n100+50*n50)/(3*total) : null};
  }
  function parseCardScores(data) {
    if (!data || data.schema_version!==1 || !Array.isArray(data.scores)) throw Error("scores.json 格式无效。");
    const scores=[], warnings=[];
    for (const row of data.scores) {
      try {
        if (!row || row.source!=="lazer" || row.mode!==3 || !md5Pattern.test(row.md5) ||
            !Number.isInteger(row.version) || row.version<30000000 || typeof row.player!=="string" ||
            !row.player.trim() || !Number.isFinite(row.at) || !Number.isInteger(row.mods) ||
            !Number.isFinite(row.score) || !Number.isInteger(row.combo)) throw Error("lazer 成绩字段无效。");
        const summary=judgementSummary(row.counts), info=lazerConditions(row.scoreInfo);
        if (!summary.total) throw Error("lazer 成绩没有判定。");
        scores.push({...row,md5:row.md5.toLowerCase(),...summary,rate:info.rate,mirror:info.mirror});
      } catch (error) { warnings.push((row?.sha256 || row?.replayHash || "lazer 成绩")+" · "+error.message); }
    }
    return {scores,warnings};
  }
  function toBytes(input) {
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer,input.byteOffset,input.byteLength);
    throw Error("请选择本地二进制文件。");
  }
  class Reader {
    constructor(input) {
      this.bytes = toBytes(input);
      this.view = new DataView(this.bytes.buffer,this.bytes.byteOffset,this.bytes.byteLength);
      this.pos = 0;
    }
    take(size) {
      if (!Number.isSafeInteger(size) || size < 0 || size > this.bytes.length - this.pos)
        throw Error("文件在记录中途结束，或字段长度有误。");
      const start = this.pos;
      this.pos += size;
      return start;
    }
    u8()  { return this.view.getUint8(this.take(1)); }
    u16() { return this.view.getUint16(this.take(2),true); }
    i32() { return this.view.getInt32(this.take(4),true); }
    i64() { return this.view.getBigInt64(this.take(8),true); }
    slice(length) { const start = this.take(length); return this.bytes.subarray(start,start+length); }
    string() {
      const tag = this.u8();
      if (!tag) return "";
      if (tag !== 11) throw Error("字符串标记无效。");
      let length = 0;
      for (let shift = 0; shift < 35; shift+=7) {
        const byte = this.u8();
        length += (byte & 127) * 2**shift;
        if (length > 1024*1024) throw Error("字符串超过 1 MiB 限制。");
        if (!(byte & 128)) {
          try { return utf8.decode(this.slice(length)); }
          catch { throw Error("字符串被截断或含有无效的 UTF-8 字节。"); }
        }
      }
      throw Error("字符串长度的编码有误。");
    }
  }
  function readScoreHeader(r) {
    const mode = r.u8(), version = r.i32(), md5 = r.string().toLowerCase();
    const player = r.string(), replayHash = r.string().toLowerCase();
    const n300=r.u16(), n100=r.u16(), n50=r.u16(), ngeki=r.u16(), nkatu=r.u16(), nmiss=r.u16();
    const total = n300+n100+n50+ngeki+nkatu+nmiss;
    const score = r.i32(), combo = r.u16(), perfect = r.u8() !== 0, mods = r.i32();
    r.string(); // HP history is optional and is never retained.
    const ticks = r.i64();
    const at = ticks > 0n && ticks <= 3155378975999999999n ? Number((ticks-epochTicks)/10000n) : null;
    const acc = total ? (300*(n300+ngeki)+200*nkatu+100*n100+50*n50)/(3*total) : null;
    return {mode,version,md5,player,replayHash,at,mods,score,combo,perfect,total,acc,
      counts:{n300,n100,n50,ngeki,nkatu,nmiss}};
  }
  function trailerLength(version,mods) {
    const id=version>=20140721 ? 8 : version>=20121008 ? 4 : 0;
    return id+((mods & 8388608) ? 8 : 0); // Target Practice extra accuracy.
  }
  function readTrailer(r, version, mods) {
    r.take(trailerLength(version,mods));
  }
  function scoreBoundary(r,pos,next) {
    if (next==="end") return pos===r.bytes.length;
    if (next==="score") {
      if (pos+7>r.bytes.length || r.bytes[pos]>3) return false;
      const version=r.view.getInt32(pos+1,true);
      if (version<20070101 || version>=30000000) return false;
      pos+=5;
    }
    if (pos+34>r.bytes.length || r.bytes[pos]!==11 || r.bytes[pos+1]!==32) return false;
    for (let i=pos+2;i<pos+34;i++) {
      const c=r.bytes[i];
      if (!((c>=48 && c<=57) || (c>=65 && c<=70) || (c>=97 && c<=102))) return false;
    }
    return true;
  }
  function readDatabaseTrailer(r,version,s,next) {
    // Migrated databases can retain the shorter ID of an old replay. Prefer the
    // container's width unless only the older width lands on a record boundary.
    const standard=trailerLength(version,s.mods), historical=trailerLength(s.version,s.mods);
    const old=historical<standard && !scoreBoundary(r,r.pos+standard,next) && scoreBoundary(r,r.pos+historical,next);
    const start=r.take(old ? historical : standard);
    // Only a following record can corroborate a shorter migrated ID. EOF
    // could also be a truncated standard ID, even in a mixed-width database.
    return old && next==="end" ? start : null;
  }
  function scoreKey(s) {
    if (md5Pattern.test(s.replayHash || "")) return JSON.stringify([s.player,s.replayHash]);
    return JSON.stringify([s.player,s.md5,s.at,s.mods,s.score,s.combo,s.counts]);
  }
  function parseScores(input) {
    const scores=[], warnings=[];
    const skipped={mode:0,invalid:0};
    let r, stopOffset=null, confirmedPrefix;
    try {
      r = new Reader(input);
      const version = r.i32(), maps = r.i32();
      if (version < 20070101 || version >= 30000000 || maps < 0 || maps > 2000000)
        throw Error("文件头不符合稳定版 scores.db 格式。");
      for (let i=0;i<maps;i++) {
        const group = r.string().toLowerCase(), count = r.i32();
        if (count < 0 || count > 2000000) throw Error("分谱成绩条数无效。");
        for (let j=0;j<count;j++) {
          const s = readScoreHeader(r);
          const size = r.i32();
          if (size < -1) throw Error("成绩的回放长度无效。");
          if (size > 0) r.take(size);
          const next = j+1<count ? "score" : i+1<maps ? "map" : "end";
          stopOffset = readDatabaseTrailer(r,version,s,next);
          // The legacy viewer can display the historical interpretation.
          // Only the confirmed prefix may be counted by the V5 importer.
          if (stopOffset !== null) confirmedPrefix = scores.length;
          if (s.mode > 3 || !md5Pattern.test(group) || group !== s.md5 ||
              s.version < 20070101 || s.version >= 30000000 ||
              s.at === null || s.at < Date.UTC(2007,0,1) || s.at > Date.now()) {
            skipped.invalid++;
            continue;
          }
          if (s.mode !== 3) { skipped.mode++; continue; }
          if (!s.player.trim() || !s.total) { skipped.invalid++; continue; }
          scores.push(s);
        }
      }
      if (r.pos !== r.bytes.length) throw Error("已读取声明的成绩条数，文件尾部还有未识别的数据。");
    } catch (err) {
      // take() advances only after an entire field fits. Never expose a score
      // until its timestamp, replay and trailing ID have all been consumed.
      stopOffset = r?.pos ?? 0;
      warnings.push(`成绩库读取中止（字节 ${stopOffset}），已读完 ${scores.length} 局。` + err.message);
    }
    if (skipped.mode) warnings.push(`已跳过其他模式成绩 ${skipped.mode} 局。`);
    if (skipped.invalid) warnings.push(`已跳过谱面、时间、玩家或判定信息异常的成绩 ${skipped.invalid} 局。`);
    const completeCount = confirmedPrefix ?? scores.length;
    const integrity = stopOffset === null && !skipped.invalid ? "complete" : completeCount ? "partial" : "failed";
    const result = {scores,warnings,integrity,stopOffset,completeCount,damagedCount:skipped.invalid};
    if (confirmedPrefix != null)
      result.integrityWarning = `末局可能保留了旧式短编号，也可能被截断（字节 ${stopOffset}）。仅能确认前 ${completeCount} 局，未替换。请退出游戏后重新复制 scores.db，或选择完整备份。`;
    return result;
  }
  const publicLifts = new WeakMap();
  function publicLift(catalog) {
    if (publicLifts.has(catalog)) return publicLifts.get(catalog);
    const diffs = [];
    for (const c of catalog)
      if (!c.is_sv && !c.is_sb && Number.isFinite(c.dt) && Number.isFinite(c.star)) diffs.push(c.dt-c.star);
    diffs.sort((a,b)=>a-b);
    const n = diffs.length;
    const lift = n ? (diffs[(n-1)>>1]+diffs[n>>1])/2 : null;
    publicLifts.set(catalog,lift);
    return lift;
  }
  function starAt(chart,rate,catalog) {
    if (!chart || !Number.isFinite(rate)) return null;
    if (Number.isFinite(chart.ratings?.[String(rate)])) return {star:chart.ratings[String(rate)],estimated:false};
    if (![1,1.5,0.75].includes(rate)) return null;
    if (rate===1.5 && Number.isFinite(chart.dt)) return {star:chart.dt,estimated:false};
    if (!Number.isFinite(chart.star)) return null;
    if (rate===1) return {star:chart.star,estimated:false};
    const lift = Number.isFinite(chart.dt) ? chart.dt-chart.star : publicLift(catalog);
    return lift===null ? null : {star:chart.star+lift*Math.log(rate)/Math.log(1.5),estimated:true};
  }
  function matchScores(scores,catalog,asOf=Date.now()) {
    const byMd5 = new Map(catalog.map(c=>[c.md5,c]));
    const nByPlayer=new Map(), seen=new Set(), skipped=new Map(), plays=[];
    const skip = reason => skipped.set(reason,(skipped.get(reason)||0)+1);
    for (const s of scores) {
      if (!Number.isFinite(s.at) || s.at<Date.UTC(2007,0,1) || s.at>asOf) {
        skip("日期无效或晚于当前时间"); continue;
      }
      const chart = byMd5.get(s.md5);
      if (!chart) { skip("没有对应的内置或本地 4K 谱面读数"); continue; }
      if (chart.is_sv || chart.is_sb || (chart.keys != null && chart.keys!==4)) { skip("特殊谱面或非 4K"); continue; }
      let info;
      try { info=scoreConditions(s); } catch (error) { skip(error.message); continue; }
      if (!info.allowed) { skip("使用不支持的模组组合"); continue; }
      const native=s.source==="lazer";
      if (native && !s.commonCounts) { skip("lazer 成绩需要对应回放和谱面以统一重判"); continue; }
      const summary=native ? judgementSummary(s.commonCounts) : {total:s.total,acc:s.acc};
      const units = Number(chart.n_obj) + (!native && s.mods & 536870912 ? Number(chart.n_ln) : 0);
      if (units > 0 && summary.total !== units) { skip("判定数与整谱不符"); continue; }
      const rating = starAt(chart,info.rate,catalog);
      if (!rating) { skip("缺少相应速度的星数依据"); continue; }
      const key = scoreKey(s);
      if (seen.has(key)) { skip("重复成绩"); continue; }
      seen.add(key);
      const play = {...s,...summary,chart,rate:info.rate,...rating};
      plays.push(play);
      nByPlayer.set(s.player,(nByPlayer.get(s.player)||0)+1);
    }
    const players=Array.from(nByPlayer,([name,count])=>({name,count}))
      .sort((a,b)=>b.count-a.count || (a.name<b.name?-1:a.name>b.name?1:0));
    let selected=players.filter(p=>p.count>50).map(p=>p.name);
    if (!selected.length && players.length) selected=[players[0].name];
    return {plays,players,selected,warnings:Array.from(skipped,([reason,n])=>`${reason}，已跳过 ${n} 局。`)};
  }
  Object.assign(TZ,{parseScores,parseCardScores,matchScores,scoreKey,starAt,modInfo,lazerConditions,scoreConditions,judgementSummary,
    binary:{Reader,readScoreHeader,readTrailer,toBytes,md5Pattern}});
})();
