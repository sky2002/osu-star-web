/* Parse local stable replay, beatmap and beatmap archive bytes. */
(() => {
  "use strict";
  const TZ=globalThis.TZ;
  const {Reader,readScoreHeader,readTrailer,toBytes,md5Pattern}=TZ.binary;
  const MB=1024*1024, maxMap=16*MB;
  const decode=new TextDecoder("utf-8");
  const md5Constants=Uint32Array.from({length:64},(_,i)=>Math.floor(Math.abs(Math.sin(i+1))*2**32));
  const shifts=[7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
  function md5(input) {
    const bytes=toBytes(input), total=Math.ceil((bytes.length+9)/64)*64;
    const pad=new Uint8Array(total);
    pad.set(bytes); pad[bytes.length]=128;
    const view=new DataView(pad.buffer);
    view.setBigUint64(total-8,BigInt(bytes.length)*8n,true);
    const state=[0x67452301,0xefcdab89,0x98badcfe,0x10325476];
    for (let block=0;block<total;block+=64) {
      let [a,b,c,d]=state;
      for (let i=0;i<64;i++) {
        let f,g;
        if (i<16) { f=(b&c)|(~b&d); g=i; }
        else if (i<32) { f=(d&b)|(~d&c); g=(5*i+1)&15; }
        else if (i<48) { f=b^c^d; g=(3*i+5)&15; }
        else { f=c^(b|~d); g=(7*i)&15; }
        const n=(a+f+md5Constants[i]+view.getUint32(block+4*g,true))>>>0;
        const s=shifts[(i>>4)*4+(i&3)], rot=(n<<s)|(n>>>(32-s));
        a=d; d=c; c=b; b=(b+rot)>>>0;
      }
      [a,b,c,d].forEach((word,i)=>{state[i]=(state[i]+word)>>>0;});
    }
    const digest=new DataView(new ArrayBuffer(16));
    state.forEach((word,i)=>digest.setUint32(i*4,word,true));
    return Array.from(new Uint8Array(digest.buffer),b=>b.toString(16).padStart(2,"0")).join("");
  }
  function parseFrames(bytes,validateOnly=false) {
    const text=decode.decode(bytes), frames=[];
    const maxManiaMask=(1<<18)-1; // Two nine-key playfields.
    let time=0, pos=0, raw=0, count=0, observable=false, wider=false;
    while (pos<text.length) {
      const comma=text.indexOf(",",pos), end=comma<0 ? text.length : comma;
      if (end-pos>256) throw Error("回放帧的字段长度无效。");
      const row=text.slice(pos,end).trim();
      pos=end+1;
      const index=raw++;
      if (!row || row.startsWith("-12345|")) continue;
      if (++count>1000000) throw Error("回放超过一百万帧。");
      const fields=row.split("|");
      if (fields.length!==4 || fields.some(x=>!x.trim())) throw Error("回放帧的字段不完整。");
      const [delta,x,y,other]=fields.map(Number);
      if (!Number.isSafeInteger(delta) || !Number.isFinite(y) || !Number.isFinite(other))
        throw Error("回放帧的时间或字段有误。");
      const placeholder=index<2 && x===256 && y===-500;
      if (!placeholder) {
        if (!Number.isInteger(x) || x<0 || x>maxManiaMask) throw Error("回放的按键字段无效。");
        if (x>15) wider=true;
        observable=true;
      }
      time+=delta;
      if (!Number.isSafeInteger(time)) throw Error("回放时间超出范围。");
      if (!validateOnly) frames.push({time,keys:placeholder ? 0 : x,observable:!placeholder});
    }
    if (!observable) throw Error("回放没有可用的按键帧。");
    // A valid wider mania mask is an eligibility filter, even without a key mod.
    if (validateOnly) return !wider;
    if (wider) throw Error("回放含有四轨以外的按键。");
    if (frames.length>=2 && frames[1].time<frames[0].time) {
      frames[1].time=frames[0].time; frames[0].time=0;
    }
    if (frames.length>=3 && frames[0].time>frames[2].time)
      frames[0].time=frames[1].time=frames[2].time;
    frames[0].keys=0;
    return frames;
  }
  const payloads=new WeakMap();
  function decodeReplayFrames(payload) {
    return parseFrames(TZ.decodeLzma(payload));
  }
  // Validate the entire stream without retaining up to a million frame objects.
  function checkReplay4K(payload) {
    return parseFrames(TZ.decodeLzma(payload),true);
  }
  function parseReplay(input,{lazy=false}={}) {
    const r=new Reader(input), s=readScoreHeader(r);
    if (s.mode!==3 || !md5Pattern.test(s.md5) || !s.player.trim()) throw Error("回放缺少有效的 mania 谱面或玩家信息。");
    if (s.version<20070101 || s.version>30000019) throw Error("回放版本尚未支持。");
    const source=s.version>=30000000 ? "lazer" : "stable";
    const length=r.i32();
    if (length<=0 || length>32*MB) throw Error("回放的压缩数据为空或过大。");
    const payload=r.slice(length);
    let scoreInfo=null;
    if (source==="lazer") {
      r.i64();
      const size=r.i32();
      if (size<=0 || size>4*MB) throw Error("lazer 扩展长度无效。");
      try { scoreInfo=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(TZ.decodeLzma(r.slice(size)))); }
      catch (error) { throw Error("lazer 扩展数据无效："+error.message); }
    } else readTrailer(r,s.version,s.mods);
    if (r.pos!==r.bytes.length) throw Error("回放含有未识别的扩展数据。");
    const info=source==="lazer" ? TZ.lazerConditions(scoreInfo) : TZ.modInfo(s.mods);
    if (!info.allowed) throw Error("这个回放的模组组合不支持深度分析。");
    const replay={...s,source,scoreInfo,rate:info.rate,mirror:info.mirror};
    if (lazy) {
      payloads.set(replay,payload);
      let frames;
      Object.defineProperty(replay,"frames",{get(){return frames ||= decodeReplayFrames(payload);},configurable:true});
      replay.releaseFrames=()=>{frames=null;};
    } else replay.frames=decodeReplayFrames(payload);
    return replay;
  }
  function for4K() { const err=Error("此谱面没有声明为 mania 四轨。"); err.code="non4k"; return err; }
  function scrollDeviation(notes,reds,greens) {
    if (!reds.length) return null;
    const order=(a,b)=>a[0]-b[0] || a[1]-b[1];
    reds.sort(order); greens.sort(order);
    const logs=[];
    let red=0, green=-1;
    for (const n of notes) {
      while (red+1<reds.length && reds[red+1][0]<=n.time) red++;
      while (green+1<greens.length && greens[green+1][0]<=n.time) green++;
      const scroll=green>=0 && greens[green][0]>=reds[red][0] ? greens[green][1] : 1;
      // Dividing by the map's main BPM adds a constant to all logarithms.
      logs.push(Math.log(Math.min(100,Math.max(.01,scroll))*60000/reds[red][1]));
    }
    logs.sort((a,b)=>a-b);
    const median=(logs[(logs.length-1)>>1]+logs[logs.length>>1])/2;
    let outliers=0;
    for (const v of logs) if (Math.abs(v-median)>Math.log(1.1)) outliers++;
    return outliers/logs.length;
  }
  function parseMap(input) {
    const bytes=toBytes(input);
    if (bytes.length>maxMap) throw Error("单张谱面超过 16 MiB。");
    const enc=bytes[0]===255 && bytes[1]===254 ? "utf-16le" :
      bytes[0]===254 && bytes[1]===255 ? "utf-16be" : "utf-8";
    const text=new TextDecoder(enc).decode(bytes);
    const fields=Object.create(null), notes=[];
    if (!/^\s*osu file format v\d+/i.test(text)) throw Error("未找到 .osu 格式标记。");
    const reds=[],greens=[];
    let section="", repairs=0, embeddedStoryboard=false;
    for (const raw of text.split(/\r\n|\n|\r/)) {
      const line=raw.trim();
      if (!line || line.startsWith("//")) continue;
      if (line[0]==="[") { section=line; continue; }
      if (section==="[HitObjects]") {
        if (fields.Mode!=="3" || Number(fields.CircleSize)!==4) throw for4K();
        const p=line.split(","), kind=Number(p[3]);
        if (!Number.isInteger(kind)) throw Error("谱面物件的类型有误。");
        if (!(kind & (128|1))) { repairs++; continue; }
        const x=Number(p[0]), time=Number(p[2]);
        if (!p[0].trim() || !p[2]?.trim() || !Number.isFinite(x) || !Number.isFinite(time))
          throw Error("谱面物件的坐标或时间有误。");
        const lane=Math.min(3,Math.max(0,Math.floor(x/128)));
        let end=time;
        if (kind & 128) {
          const tail=p[5]?.split(":")[0].trim();
          const value=tail ? Number(tail) : time;
          if (!Number.isFinite(value)) throw Error("长条尾部时间无效。");
          if (value>time) end=value; else repairs++;
        }
        notes.push({time,end,lane});
      } else if (section==="[TimingPoints]") {
        const p=line.split(","), time=Number(p[0]), value=Number(p[1]), red=Number(p[6]??1);
        if (Number.isFinite(time) && Number.isFinite(value)) {
          if (red===1 && value>0) reds.push([time,value]);
          else if (red===0 && value<0) greens.push([time,-100/value]);
        }
      } else if (section==="[Events]" && !/^[ _]/.test(raw) && /^(Sprite|Animation|4|6)\s*,/.test(line)) {
        embeddedStoryboard=true;
      } else if (["[General]","[Metadata]","[Difficulty]"].includes(section)) {
        const i=line.indexOf(":");
        if (i>0) fields[line.slice(0,i).trim()]=line.slice(i+1).trim();
      }
    }
    if (fields.Mode!=="3" || Number(fields.CircleSize)!==4) throw for4K();
    if (!notes.length) throw Error("谱面没有可分析的音符。");
    notes.sort((a,b)=>a.time-b.time || a.lane-b.lane || Number(b.end>b.time)-Number(a.end>a.time));
    const kept=[], last=Array(4);
    for (const note of notes) {
      const previous=last[note.lane];
      if (previous?.time===note.time) { repairs++; continue; }
      if (previous && previous.end>note.time) {
        previous.end=Math.max(previous.time,note.time-1); repairs++;
      }
      kept.push(note); last[note.lane]=note;
    }
    const od=fields.OverallDifficulty?.trim() ? Number(fields.OverallDifficulty) : NaN;
    const svFrac=scrollDeviation(notes,reds,greens);
    return {md5:md5(bytes),bytes:bytes.slice(),mode:3,keys:4,od:Number.isFinite(od)?od:5,notes:kept,
      is_sv:svFrac!==null && svFrac>.10,is_sb:embeddedStoryboard,
      title:fields.TitleUnicode || fields.Title || "", difficulty:fields.Version || "",
      set:Number(fields.BeatmapSetID)||null,id:Number(fields.BeatmapID)||null,
      warnings:repairs ? [`解析时已修复或略过 ${repairs} 个异常物件。`] : []};
  }
  const crcTable=Uint32Array.from({length:256},(_,n)=>{
    for (let j=0;j<8;j++) n=(n>>>1)^((n&1)?0xedb88320:0);
    return n>>>0;
  });
  function crc32(bytes) {
    let crc=0xffffffff;
    for (const b of bytes) crc=(crc>>>8)^crcTable[(crc^b)&255];
    return (crc^0xffffffff)>>>0;
  }
  async function inflateBounded(bytes,size) {
    if (typeof DecompressionStream!=="function") throw Error("当前浏览器缺少离线解压功能，请使用新版浏览器。");
    const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    const reader=stream.getReader(), result=new Uint8Array(size);
    let pos=0;
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        if (pos+value.length>size) { await reader.cancel(); throw Error("实际解压体积大于声明值。"); }
        result.set(value,pos); pos+=value.length;
      }
    } catch { throw Error("谱面条目的压缩数据有误。"); }
    finally { reader.releaseLock(); }
    if (pos!==size) throw Error("谱面条目被截断。");
    return result;
  }
  async function parseArchive(input, {onInvalidMap} = {}) {
    const bytes=toBytes(input), d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    const u16=p=>d.getUint16(p,true), u32=p=>d.getUint32(p,true);
    if (bytes.length<22 || bytes.length>512*MB) throw Error("谱面包为空、被截断或超过 512 MiB。");
    let e=bytes.length-22;
    const min=Math.max(0,e-65535);
    for (;e>=min;e--) if (u32(e)===0x06054b50 && e+22+u16(e+20)===bytes.length) break;
    if (e<min || u16(e+4) || u16(e+6) || u16(e+8)!==u16(e+10)) throw Error("谱面包的 ZIP 目录损坏或使用了分卷。");
    const count=u16(e+10), start=u32(e+16), limit=start+u32(e+12);
    if (count>16000 || limit>e) throw Error("谱面包目录超出安全范围。");
    let pos=start, total=0, skipped=0,externalStoryboard=false;
    const entries=[];
    for (let i=0;i<count;i++) {
      if (pos+46>limit || u32(pos)!==0x02014b50) throw Error("谱面包目录不完整。");
      const flags=u16(pos+8), method=u16(pos+10), crc=u32(pos+16);
      const compressed=u32(pos+20), size=u32(pos+24), n=u16(pos+28), local=u32(pos+42);
      const next=pos+46+n+u16(pos+30)+u16(pos+32);
      if (next>limit) throw Error("谱面包条目名称被截断。");
      const name=decode.decode(bytes.subarray(pos+46,pos+46+n)); pos=next;
      if (/\.osb$/i.test(name) && size>0) externalStoryboard=true;
      if (!/\.osu$/i.test(name)) continue;
      if (flags & 1 || ![0,8].includes(method)) throw Error("谱面条目使用了加密或不支持的压缩方式。");
      total+=size;
      if (size>maxMap || total>64*MB || entries.length>=512) throw Error("谱面包中 .osu 条目超出数量或解压体积限制。");
      if (local+30>start || u32(local)!==0x04034b50 || u16(local+8)!==method) throw Error("谱面包的本地条目有误。");
      const data=local+30+u16(local+26)+u16(local+28);
      if (data+compressed>start || (method===0 && compressed!==size)) throw Error("谱面包条目长度无效。");
      entries.push({data,compressed,size,crc,method});
    }
    const maps=[];
    for (const ent of entries) {
      const src=bytes.subarray(ent.data,ent.data+ent.compressed);
      const out=ent.method===0 ? src : await inflateBounded(src,ent.size);
      if (crc32(out)!==ent.crc) throw Error("谱面包的内容校验失败。");
      try {
        const map=parseMap(out);
        if (externalStoryboard) map.is_sb=true;
        maps.push(map);
      }
      catch (err) {
        if (err.code==="non4k") skipped++;
        else if (onInvalidMap) onInvalidMap(err);
        else throw err;
      }
    }
    maps.warnings=skipped ? [`谱面包中的 ${skipped} 张非四轨谱已跳过。`] : [];
    if (!maps.length) maps.warnings.push("谱面包中没有可用的 mania 四轨谱面。");
    return maps;
  }
  Object.assign(TZ,{md5,parseReplay,parseMap,parseArchive,decodeReplayFrames,checkReplay4K,replayPayload:replay=>payloads.get(replay)});
})();
