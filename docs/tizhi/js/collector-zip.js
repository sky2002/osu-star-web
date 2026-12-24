/* Validate collector ZIPs in the browser; object bytes never leave the device. */
(() => {
  "use strict";
  const TZ=globalThis.TZ ||= {}, MB=1024*1024;
  const text=new TextDecoder("utf-8",{fatal:true});
  async function inflate(blob,size) {
    const reader=blob.stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const bytes=new Uint8Array(size);
    let position=0;
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) break;
        if (value.length>size-position) {await reader.cancel();throw Error("ZIP 条目解压体积超过声明值。");}
        bytes.set(value,position);position+=value.length;
      }
    } finally {reader.releaseLock();}
    if (position!==size) throw Error("ZIP 条目解压长度无效。");
    return bytes.buffer;
  }
  async function zipEntries(blob) {
    if (blob.size<22 || blob.size>1024*MB) throw Error("采集 ZIP 为空、被截断或超过 1 GiB。");
    const tail=new Uint8Array(await blob.slice(Math.max(0,blob.size-65557)).arrayBuffer());
    const view=new DataView(tail.buffer);
    let end=tail.length-22;
    for (;end>=0;end--) if (view.getUint32(end,true)===0x06054b50 && end+22+view.getUint16(end+20,true)===tail.length) break;
    if (end<0 || view.getUint16(end+4,true) || view.getUint16(end+6,true) ||
        view.getUint16(end+8,true)!==view.getUint16(end+10,true)) throw Error("ZIP 目录损坏或使用物理分卷。");
    const count=view.getUint16(end+10,true),length=view.getUint32(end+12,true),offset=view.getUint32(end+16,true);
    const endOffset=blob.size-tail.length+end;
    if (count===65535 || count>30000 || length>16*MB || offset+length>endOffset) throw Error("ZIP 目录过大或使用未支持的 ZIP64 格式。");
    const directory=new Uint8Array(await blob.slice(offset,offset+length).arrayBuffer());
    const d=new DataView(directory.buffer),entries=new Map();let pos=0;
    for (let i=0;i<count;i++) {
      if (pos+46>directory.length || d.getUint32(pos,true)!==0x02014b50) throw Error("ZIP 条目目录不完整。");
      const flags=d.getUint16(pos+8,true),method=d.getUint16(pos+10,true),compressed=d.getUint32(pos+20,true);
      const size=d.getUint32(pos+24,true),n=d.getUint16(pos+28,true),local=d.getUint32(pos+42,true);
      const next=pos+46+n+d.getUint16(pos+30,true)+d.getUint16(pos+32,true);
      if (next>directory.length) throw Error("ZIP 文件名或附加字段被截断。");
      const name=text.decode(directory.subarray(pos+46,pos+46+n));pos=next;
      if (entries.has(name)) throw Error("ZIP 存在重复条目："+name);
      entries.set(name,{name,flags,method,compressed,size,local});
    }
    if (pos!==directory.length) throw Error("ZIP 目录含有未识别的数据。");
    // Collector objects are usually adjacent. Reuse a bounded read window instead
    // of crossing the browser's file IO boundary twice for every small entry.
    const windowSize=4*MB;
    let windowStart=0, windowBytes=new Uint8Array(0);
    async function range(start,length) {
      if (start<windowStart || start+length>windowStart+windowBytes.length) {
        // Random reads (e.g. shuffled manifest order) must not pull in 4 MiB
        // per object. Read ahead only for neighboring ranges.
        const sequential=Math.abs(start-windowStart-windowBytes.length)<65536;
        const size=sequential ? windowSize : Math.max(65536,length);
        const bytes=await blob.slice(start,Math.min(start+size,offset)).arrayBuffer();
        windowStart=start;
        windowBytes=new Uint8Array(bytes);
      }
      return windowBytes.subarray(start-windowStart,start-windowStart+length);
    }
    async function read(entry) {
      if (entry.flags & 1 || ![0,8].includes(entry.method)) throw Error("ZIP 条目加密或压缩方式不支持："+entry.name);
      if (entry.size>64*MB || entry.local+30>offset) throw Error("ZIP 条目体积或位置无效："+entry.name);
      const raw=await range(entry.local,30);
      const header=new DataView(raw.buffer,raw.byteOffset,raw.byteLength);
      if (header.byteLength!==30 || header.getUint32(0,true)!==0x04034b50 || header.getUint16(8,true)!==entry.method)
        throw Error("ZIP 本地条目头无效："+entry.name);
      const start=entry.local+30+header.getUint16(26,true)+header.getUint16(28,true);
      if (start+entry.compressed>offset || entry.method===0 && entry.compressed!==entry.size) throw Error("ZIP 条目内容被截断："+entry.name);
      // Return independent bytes. Retaining a lazy replay must not pin a whole window.
      if (entry.method===0) return entry.size>windowSize ? blob.slice(start,start+entry.size).arrayBuffer()
        : (await range(start,entry.size)).slice().buffer;
      return inflate(blob.slice(start,start+entry.compressed),entry.size);
    }
    return {entries,read};
  }
  async function openCollectorZip(input,progress=()=>{}) {
    const blob=input instanceof Blob ? input : new Blob([input]);
    const {entries,read}=await zipEntries(blob);
    const manifest=entries.get("manifest.json");
    if (!manifest || manifest.size>16*MB) throw Error("请选择收集器导出的 ZIP：缺少有效的 manifest.json。");
    const data=JSON.parse(text.decode(await read(manifest)));
    if (!data || data.schema_version!==1 || !Array.isArray(data.objects)) throw Error("采集清单格式或版本无效。");
    const seen=new Set(),files=[];let total=0;
    for (const object of data.objects) {
      if (!object || typeof object.sha256!=="string" || !/^[0-9a-f]{64}$/.test(object.sha256) ||
          seen.has(object.sha256) || !["replay","beatmap"].includes(object.kind) ||
          !Number.isSafeInteger(object.size) || object.size<0 || object.size>64*MB)
        throw Error("采集清单含有无效或重复对象。");
      seen.add(object.sha256);total+=object.size;
      if (total>1024*MB) throw Error("采集对象总大小超过 1 GiB。");
      const entry=entries.get("objects/"+object.sha256);
      if (!entry || entry.size!==object.size) throw Error("采集对象缺失或大小不符："+object.sha256);
      files.push({entry,sha256:object.sha256,name:object.sha256+(object.kind==="replay"?".osr":".osu"),size:object.size,
        arrayBuffer:()=>read(entry)});
    }
    // Read in physical order, return in manifest order. Bound outstanding digests
    // by both object count and size, and never expose a partially validated ZIP.
    const ordered=files.slice().sort((a,b)=>a.entry.local-b.entry.local);
    let last=0;
    for (let i=0;i<ordered.length;) {
      const batch=[];
      let size=0;
      while (i<ordered.length && batch.length<32 && (!size || size+ordered[i].size<=4*MB)) {
        const file=ordered[i++];
        batch.push({file,bytes:await file.arrayBuffer()});
        size+=file.size;
      }
      await Promise.all(batch.map(async ({file,bytes})=>{
        const digest=await crypto.subtle.digest("SHA-256",bytes);
        const sha=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
        if (sha!==file.sha256) throw Error("采集对象 SHA-256 校验失败："+file.sha256);
      }));
      if (i===ordered.length || performance.now()-last>=50) {
        progress("正在校验采集 ZIP "+i+" / "+ordered.length+" 个对象…");
        last=performance.now();
      }
    }
    return files;
  }
  Object.assign(TZ,{openCollectorZip});
})();
