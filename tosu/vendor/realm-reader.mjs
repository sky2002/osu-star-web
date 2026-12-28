// Local read-only projection of Realm Core file formats 22–24 for osu!lazer.
// No storage, network, worker, Node imports or shared memory. All offsets in bytes.
const PAGE = 65536, MAX_PAGES = 128, MAX_ARRAY = 0xffffff;
const SUPPORTED = [22, 23, 24];
const utf8 = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
const hex = Array.from({length:256}, (_,i) => i.toString(16).padStart(2,'0'));
const range = (n, f) => Array.from({length:n}, (_,i) => f(i));
const view = b => new DataView(b.buffer, b.byteOffset, b.byteLength);
const safe = Number.isSafeInteger;
const narrow = n => safe(Number(n)) ? Number(n) : n;
const portable = n => typeof n === 'bigint' ? String(n) : n;
function requireValid(ok, what = '数组结构') {
  if (!ok) throw new Error('Realm 文件损坏、截断或布局不受支持（' + what + '）。');
}
function text(b) {
  try { return utf8.decode(b); }
  catch { throw new Error('Realm 字符串不是有效的 UTF-8，文件可能已损坏。'); }
}
function uuid(b) {
  requireValid(b.length === 16, 'UUID');
  const v = Array.from(b, x => hex[x]).join('');
  return [v.slice(0,8),v.slice(8,12),v.slice(12,16),v.slice(16,20),v.slice(20)].join('-');
}
function tagged(x) {
  requireValid(safe(x) && x > 0 && x % 2 === 1, '标记整数');
  return (x-1)/2;
}
function magic(b) {
  return b?.length >= 24 && b[16] === 84 && b[17] === 45 && b[18] === 68 && b[19] === 66;
}
/** A cheap signature check only. The reader validates the selected root. */
export function isRealmFileHeader(b) {
  return magic(b) && SUPPORTED.includes(b[20 + (b[23] & 1)]);
}

class Source {
  constructor(input, opts) {
    if (ArrayBuffer.isView(input)) this.buf = new Uint8Array(input.buffer,input.byteOffset,input.byteLength);
    else if (Object.prototype.toString.call(input) === '[object ArrayBuffer]') this.buf = new Uint8Array(input);
    else if (input && typeof input.slice === 'function' && safe(input.size)) this.file = input;
    else throw new TypeError('请传入浏览器 File、Blob 或 ArrayBuffer。');
    this.size = this.end = this.buf?.length ?? input.size;
    this.pages = new Map();
    this.read = 0;
    this.opts = opts;
    this.visited = new Set();
    this.diagnostics = {activeSlot:0, bytesRead:0, tables:{}};
    this.warnings = new Set();
    this.lastYield = Date.now();
    this.decoded = 0;
    this.nodes = 0;
  }
  check() {
    const signal = this.opts.signal;
    if (signal?.aborted) throw new DOMException('已取消读取 Realm。','AbortError');
  }
  progress(phase, completed, total) {
    this.check();
    this.opts.onProgress?.({phase, completed, total, bytesRead:this.read});
    this.check();
  }
  async yieldUI() {
    if (Date.now() - this.lastYield > 40) {
      await new Promise(resolve => setTimeout(resolve,0));
      this.lastYield = Date.now();
    }
    this.check();
  }
  async slice(start,len) {
    this.check();
    if (this.buf) return this.buf.subarray(start,start+len);
    let b;
    try { b = new Uint8Array(await this.file.slice(start,start+len).arrayBuffer()); }
    catch { throw new Error('无法读取 Realm 文件，请退出游戏后重新选择未被改动的文件。'); }
    this.check();
    requireValid(b.length === len, '文件长度变化');
    this.read += len;
    return b;
  }
  async bytes(start,len) {
    requireValid(safe(start) && safe(len) && start>=0 && len>=0 && start+len<=this.end,'越界读取');
    this.check();
    if (this.buf) return this.buf.subarray(start,start+len);
    if (len===0) return new Uint8Array();
    const base = start - start%PAGE;
    let page = this.pages.get(base);
    if (!page) page = await this.slice(base,Math.min(PAGE,this.size-base));
    else this.pages.delete(base);
    this.pages.set(base,page);
    if (this.pages.size > MAX_PAGES) this.pages.delete(this.pages.keys().next().value);
    const local = start-base;
    if (local+len<=page.length) return page.subarray(local,local+len);
    const b = new Uint8Array(len);
    const rest = page.length-local;
    b.set(page.subarray(local));
    if (len-rest > PAGE) b.set(await this.slice(start+rest,len-rest),rest);
    else b.set(await this.bytes(start+rest,len-rest),rest);
    return b;
  }
  // NodeHeader uses a big-endian 24-bit size and a little-endian payload.
  async node(ref, cap=MAX_ARRAY) {
    requireValid(safe(ref) && ref>=24 && ref%8===0 && ref+8<=this.end,'节点地址');
    const h = await this.bytes(ref,8);
    const flags = h[4], kind = (flags>>3)&3, w = (1<<(flags&7))>>1;
    const n = h[5]*65536 + h[6]*256 + h[7];
    const bytes = kind===0 ? Math.ceil(n*w/8) : kind===1 ? n*w : n;
    requireValid(n<=cap && bytes<=MAX_ARRAY && kind!==3 && (!(flags&0xc0) || !kind),'节点尺寸');
    // Bound amplification from malformed repeated refs and zero-width arrays.
    this.decoded += bytes;
    requireValid(this.decoded<=Math.max(32*1024*1024,this.size*4) &&
      ++this.nodes<=Math.min(5000000,Math.max(65536,this.size/4)),'节点解码量');
    const data = await this.bytes(ref+8,bytes);
    return new Node(flags,kind,w,n,data);
  }
  async refs(ref,cap=65536) {
    const a = await this.node(ref,cap);
    requireValid(a.refs && !a.inner,'引用数组');
    return a;
  }
  async open() {
    this.progress('header',0,1);
    requireValid(this.size>=24 && this.size%8===0,'文件长度');
    const b = this.header = (await this.slice(0,24)).slice();
    if (!magic(b)) throw new Error('未找到 T-DB 文件头，文件可能已加密、损坏或并非 Realm。仅支持未加密的 client.realm。');
    const slot = this.diagnostics.activeSlot = b[23]&1;
    this.format = b[20+slot];
    if (!isRealmFileHeader(b)) throw new Error('不支持 Realm 文件格式 ' + this.format + '，当前支持 22、23、24。');
    let root = view(b).getBigUint64(slot*8,true);
    if (!slot && root===0xffffffffffffffffn) {
      const f = view(await this.bytes(this.size-16,16));
      requireValid(f.getBigUint64(8,true)===0x3034125237e526c8n,'流式文件尾标记');
      root = f.getBigUint64(0,true);
    }
    // Only the selector bit commits a transaction; never rescue a bad root with the inactive slot.
    const group = await this.refs(Number(root),12);
    requireValid([3,5,7,9,10,11,12].includes(group.n),'Group');
    const logical = tagged(group.get(2));
    requireValid(logical<=this.size && logical%8===0 && Number(root)+8+group.b.length<=logical,'逻辑文件大小');
    this.end = logical;
    const names = await strings(this,await this.node(group.get(0),4096),false);
    const roots = await this.refs(group.get(1),4096);
    requireValid(names.length===roots.n && names.length>0,'表目录');
    this.tables = new Map();
    for (let i=0; i<roots.n; i++) {
      const r=roots.get(i);
      if (!names[i] && r%2===1) continue; // dropped table slot
      const name=names[i].replace(/^class_/,'');
      requireValid(name && r && !this.tables.has(name),'表名或根引用');
      this.tables.set(name,{name,ref:r,index:i});
    }
    this.progress('header',1,1);
  }
}

class Node {
  constructor(flags,kind,w,n,data) {
    this.inner=!!(flags&128); this.refs=!!(flags&64); this.context=!!(flags&32);
    this.kind=kind; this.w=w; this.n=n; this.b=data; this.v=view(data);
  }
  get(i,unsigned=false) {
    requireValid(this.kind===0 && safe(i) && i>=0 && i<this.n,'整数下标');
    const w=this.w, v=this.v;
    if (w<8) return w ? (this.b[(i*w)>>3] >> ((i*w)&7)) & ((1<<w)-1) : 0;
    if (w===8) return unsigned ? this.b[i] : v.getInt8(i);
    if (w===16) return unsigned ? v.getUint16(2*i,true) : v.getInt16(2*i,true);
    if (w===32) return unsigned ? v.getUint32(4*i,true) : v.getInt32(4*i,true);
    return narrow(unsigned ? v.getBigUint64(8*i,true) : v.getBigInt64(8*i,true));
  }
  ints(nullable=false) {
    const sentinel = nullable ? this.get(0) : null;
    return range(this.n-Number(nullable), i => {
      const x=this.get(i+Number(nullable));
      return x===sentinel ? null : x;
    });
  }
}

async function strings(db,a,nullable,binary=false,raw=false) {
  const decode = bytes => binary || raw ? bytes : text(bytes);
  if (!a.refs) {
    requireValid(!binary && a.kind===1 && a.w<=64,'短字符串');
    return range(a.n,i=>{
      const end=(i+1)*a.w, off=end-a.w;
      const len=a.w ? a.w-1-a.b[end-1] : -1;
      if (len===-1) return nullable ? null : (raw ? new Uint8Array() : '');
      requireValid(len>=0 && a.b[off+len]===0,'短字符串尾');
      return decode(a.b.subarray(off,off+len));
    });
  }
  function decodeBlob(b) {
    if (binary) return decode(b);
    requireValid(b.length>0 && b[b.length-1]===0,'长字符串尾');
    return decode(b.subarray(0,-1));
  }
  if (a.context) {
    const values=[];
    for (let i=0;i<a.n;i++) {
      const r=a.get(i);
      if (!r) { values.push(null); continue; }
      const blob=await db.node(r);
      requireValid(blob.kind===2 && !blob.refs,'大字符串');
      values.push(decodeBlob(blob.b));
    }
    return values;
  }
  requireValid(a.n===2 || a.n===3,'字符串偏移表');
  const offsets=await db.node(a.get(0),65536), blob=await db.node(a.get(1));
  const nulls=a.n===3 ? await db.node(a.get(2),65536) : null;
  requireValid(blob.kind===2 && (!nulls || nulls.n===offsets.n),'字符串数据');
  let begin=0;
  const out=range(offsets.n,i=>{
    const end=offsets.get(i);
    requireValid(safe(end) && end>=begin && end<=blob.n,'字符串偏移');
    const val=nulls?.get(i) ? null : decodeBlob(blob.b.subarray(begin,end));
    begin=end;
    return val;
  });
  requireValid(begin===blob.n,'字符串长度');
  return out;
}

function ms(s,n) {
  if (s===null) return null;
  requireValid(safe(s) && safe(n) && Math.abs(n)<1e9 && Math.abs(s)<=8640000000000,'时间戳');
  return s*1000 + Math.trunc(n/1e6);
}

function doubleOrFloat(v,offset,single,nullable) {
  const x=single ? v.getFloat32(offset,true) : v.getFloat64(offset,true);
  if (Number.isFinite(x)) return x;
  if (nullable && (single ? v.getUint32(offset,true)===0x7fc000aa :
      v.getBigUint64(offset,true)===0x7ff80000000000aan)) return null;
  throw new Error('Realm 数值列含无效浮点数。');
}

async function mixed(db,a,level) {
  requireValid(a.refs && a.n>=1 && a.n<=6,'Mixed');
  const tags=await db.node(a.get(0),65536);
  const aux=[], values=[];
  for (let i=0;i<tags.n;i++) {
    const tag=BigInt(tags.get(i));
    if (!tag) { values.push(null); continue; }
    const type=Number(tag&31n)-1, slot=Number((tag>>5n)&7n), val=narrow(tag>>8n);
    if (!slot) {
      requireValid(type===0 || type===1,'Mixed 直接值');
      values.push(type===1 ? !!val : val);
      continue;
    }
    requireValid(slot<=4 && safe(val) && val>=0,'Mixed 偏移');
    if (!aux[slot]) {
      const payload=await db.node(a.get(slot),131072);
      aux[slot]=slot===3 ? await strings(db,payload,false,false,true) : payload;
    }
    const p=aux[slot];
    if (slot===1 && (type===0 || type===12)) values.push(p.get(val));
    else if (slot===1 && (type===9 || type===10)) {
      const temp=new DataView(new ArrayBuffer(8));
      temp.setBigInt64(0,BigInt(p.get(val)),true);
      values.push(doubleOrFloat(temp,0,type===9,false));
    } else if (slot===2 && type===8) values.push(ms(p.get(val*2),p.get(val*2+1)));
    else if (slot===2 && type===16) values.push({table:p.get(val*2),key:p.get(val*2+1)});
    else if (slot===3 && [2,4,15,17].includes(type)) {
      const b=p[val];
      requireValid(b instanceof Uint8Array,'Mixed 字符串');
      values.push(type===2 ? text(b) : type===4 ? b : type===17 ? uuid(b) : Array.from(b,x=>hex[x]).join(''));
    } else if (slot===4 && (type===19 || type===21)) {
      values.push(await collection(db,p.get(val),{type:6,attr:type===21?64:32},level+1));
    } else throw new Error('不支持此 Realm Mixed 值类型 ' + type + '。');
  }
  return values;
}

// Collections use ordinary B+ trees. Their offsets/children/size layout differs
// from a table's ClusterNodeInner, and link list entries are unadjusted ObjKeys.
async function list(db,ref,col,level) {
  requireValid(level<12 && !db.visited.has(ref),'集合嵌套或循环');
  db.visited.add(ref);
  const a=await db.node(ref,65536);
  let values;
  if (a.inner) {
    const n=tagged(a.get(a.n-1));
    requireValid(a.refs && a.n>2 && n<=65536,'集合节点');
    values=[];
    for (let i=1;i<a.n-1;i++) {
      const part=await list(db,a.get(i),col,level+1);
      requireValid(values.length+part.length<=n,'集合分支大小');
      for (const v of part) values.push(v);
    }
    requireValid(values.length===n,'集合大小');
  } else values=await column(db,a,col,level+1,true);
  db.visited.delete(ref);
  return values;
}
async function collection(db,ref,col,level) {
  requireValid(level<12,'嵌套集合深度');
  if (col.attr & 64) {
    const dict=Object.create(null);
    if (!ref) return dict;
    const top=await db.refs(ref,6);
    const names=await list(db,top.get(0),{type:2,attr:0},level);
    const vals=await list(db,top.get(1),{type:6,attr:0},level);
    requireValid(names.length===vals.length,'字典长度');
    for (let i=0;i<names.length;i++) {
      requireValid(typeof names[i]==='string' && !(names[i] in dict),'字典键');
      dict[names[i]]=vals[i];
    }
    return dict;
  }
  return ref ? list(db,ref,{type:col.type,attr:col.attr&16},level) : [];
}

async function column(db,a,col,level=0,inList=false) {
  const {type,attr}=col, nullable=!!(attr&16);
  requireValid(!a.inner && a.n<=131072,'列长度');
  if (attr&224) {
    requireValid(a.refs,'集合引用');
    const out=[];
    for (let i=0;i<a.n;i++) out.push(await collection(db,a.get(i),col,level+1));
    return out;
  }
  switch(type) {
    case 0: return a.ints(nullable);
    case 1: return range(a.n,i=>{
      const x=a.get(i);
      requireValid(x===0 || x===1 || (nullable && x===3),'布尔值');
      return x===3 ? null : !!x;
    });
    case 2:
      if (col.enumRef) {
        if (!col.enum) col.enum=await strings(db,await db.node(col.enumRef,65536),nullable);
        return range(a.n,i=>{
          const k=a.get(i);
          requireValid(safe(k) && k>=0 && k<col.enum.length,'枚举下标');
          return col.enum[k];
        });
      }
      return strings(db,a,nullable);
    case 4: return strings(db,a,nullable,true);
    case 6: return mixed(db,a,level);
    case 8: {
      requireValid(a.refs && a.n===2,'时间戳列');
      const sec=(await db.node(a.get(0),65537)).ints(true);
      const ns=await db.node(a.get(1),65536);
      requireValid(sec.length===ns.n,'纳秒列');
      return sec.map((s,i)=>ms(s,ns.get(i)));
    }
    case 9: case 10: {
      const w=type===9 ? 4 : 8;
      requireValid(a.kind===1 && (!a.n || a.w===w),'浮点列');
      return range(a.n,i=>doubleOrFloat(a.v,i*w,type===9,nullable));
    }
    case 13: // legacy LinkList element (v22/v23)
    case 12: return range(a.n,i=>{
      const x=a.get(i);
      if (inList) return x;
      return !x ? null : narrow(BigInt(x)-1n);
    });
    case 15: case 17: {
      const w=type===17?16:12, step=w*8+1;
      const n=(a.n-Math.ceil(a.n/step))/w;
      requireValid(a.kind===1 && (!a.n || a.w===1) && safe(n),'固定长度 ID');
      return range(n,i=>{
        const base=(i>>3)*step, off=i&7;
        if (a.b[base]&(1<<off)) return null;
        const b=a.b.subarray(base+1+w*off,base+1+w*(off+1));
        return type===17 ? uuid(b) : Array.from(b,x=>hex[x]).join('');
      });
    }
    case 16:
      requireValid(a.n%2===0,'TypedLink');
      return range(a.n/2,i=>a.get(2*i) ? {table:(a.get(2*i)-1)&0x7fffffff,key:narrow(BigInt(a.get(2*i+1))-1n)} : null);
    default: throw new Error('不支持此 Realm 列类型 ' + type + '。');
  }
}

async function schema(db,t) {
  if (t.columns) return;
  const top=await db.refs(t.ref,32);
  t.tree=top.get(2);
  t.key=tagged(top.get(3));
  requireValid((t.key&65535)===t.index,'表键');
  const spec=await db.refs(top.get(0),16);
  const names=await strings(db,await db.node(spec.get(1),4096),false);
  const types=await db.node(spec.get(0),65536), attrs=await db.node(spec.get(2),65536);
  const keys=await db.node(spec.get(5),65536);
  const enums=spec.get(4) ? await db.refs(spec.get(4)) : null;
  const targets=top.get(7) ? await db.node(top.get(7),65536) : null;
  t.columns=new Map();
  const seen=new Set();
  for (let i=0;i<names.length;i++) {
    const name=names[i], key=Number(BigInt(keys.get(i))&0xffffffffn);
    const idx=key&65535, type=(key>>>16)&63, attr=(key>>>22)&255;
    const specType = types.get(i);
    requireValid(name && !seen.has(idx) && !t.columns.has(name) &&
      ((specType & 65535) === type || (db.format === 24 && specType === 13 && type === 12 && (attr & 240) === 32)) &&
      (attrs.get(i)&240)===(attr&240),'列定义');
    seen.add(idx);
    t.columns.set(name,{name,idx,type,attr,enumRef:enums?.get(i),target:(type===12 || type===13) ? targets?.get(idx) : null});
  }
}

function table(db,...names) {
  for (const name of names) if (db.tables.has(name)) return db.tables.get(name);
  return null;
}
function keyPlus(x,y) {
  if (safe(x) && safe(y) && safe(x+y)) return x+y;
  return narrow(BigInt(x)+BigInt(y));
}

// Scan projected columns one cluster at a time. Filtering ObjKeys before opening
// payloads avoids materialising all audio/background File and file-usage records.
async function scan(db,t,fields,consume,wanted=null) {
  if (!t || wanted?.size===0) return 0;
  await schema(db,t);
  const cols=fields.split(/\s+/).map(name=>t.columns.get(name)).filter(Boolean);
  const info={depth:0,inner:0,leaves:0,rows:0};
  db.diagnostics.tables[t.name]=info;
  const seen=new Set();
  let total=0, last=-1, projected=0;
  for (const c of cols) {
    const target=({
      Ruleset:['Ruleset','RulesetInfo'], User:['RealmUser','User'], RealmUser:['RealmUser','User'],
      BeatmapInfo:['Beatmap','BeatmapInfo'], Beatmap:['Beatmap','BeatmapInfo'],
      Metadata:['BeatmapMetadata','BeatmapMetadataInfo'], BeatmapMetadata:['BeatmapMetadata','BeatmapMetadataInfo'],
      Difficulty:['BeatmapDifficulty','BeatmapDifficultyInfo'], BeatmapSet:['BeatmapSet','BeatmapSetInfo'],
      BeatmapSetInfo:['BeatmapSet','BeatmapSetInfo'], Files:['RealmNamedFileUsage','NamedFileUsage','FileUsage'],
      File:['File','RealmFile']
    })[c.name];
    if (target && c.target!=null) {
      const other=table(db,...target);
      requireValid(other && other!==t,'链接目标表');
      await schema(db,other);
      requireValid(other.key===c.target,'链接表键');
    }
  }
  async function visit(ref,base,expectedDepth) {
    requireValid(!seen.has(ref) && seen.size<100000,'重复或过多树节点');
    seen.add(ref);
    const node=await db.node(ref,65536);
    requireValid(node.refs && node.n>0,'ClusterTree');
    const first=node.get(0);
    if (node.inner) {
      const d=tagged(node.get(1)), n=tagged(node.get(2)), m=node.n-3;
      requireValid(d>0 && d<=8 && m>0 && m<=256 && (expectedDepth==null || d===expectedDepth),'分支深度');
      if (!info.inner) { info.depth=d; total=n; }
      info.inner++;
      const offsets=first ? await db.node(first,256) : null;
      requireValid(!offsets || offsets.n===m,'分支键');
      let size=0;
      for (let i=0;i<m;i++) {
        const off=offsets ? offsets.get(i,true) : i*2**(8*d);
        size+=await visit(node.get(3+i),keyPlus(base,off),d-1);
      }
      requireValid(size===n,'分支行数');
      return size;
    }
    requireValid(!expectedDepth,'叶层深度');
    const keys=first%2===0 ? await db.node(first,256) : null;
    const n=keys ? keys.n : tagged(first);
    requireValid(n<=256,'叶行数');
    const rowKeys=range(n,i=>keyPlus(base,keys ? keys.get(i,true) : i));
    const chosen=[];
    for (let i=0;i<n;i++) {
      const k=rowKeys[i];
      requireValid(k>last,'对象键次序');
      last=k;
      if (!wanted || wanted.has(k)) chosen.push(i);
    }
    projected+=chosen.length;
    requireValid(projected<=1000000,'所选行数过多');
    if (chosen.length) {
      const rows=chosen.map(()=>Object.create(null));
      for (const col of cols) {
        const ref=node.get(col.idx+1);
        if (!ref && (col.attr&224)) {
          // An absent nullable collection root is distinct from a broken scalar ref.
          continue;
        }
        const vals=await column(db,await db.node(ref,65536),col);
        requireValid(vals.length===n,'列与叶行数不符');
        for (let j=0;j<chosen.length;j++) rows[j][col.name]=vals[chosen[j]];
      }
      for (let j=0;j<chosen.length;j++) consume(rows[j],rowKeys[chosen[j]]);
    }
    info.leaves++;
    info.rows+=n;
    db.progress(t.name,info.rows,total || n);
    await db.yieldUI();
    return n;
  }
  return visit(t.tree,0,null);
}

// Application projection. IDs and dates are never substituted with row offsets.
const COUNT_FIELDS='CountPerfect CountGreat CountGood CountOk CountMeh CountMiss CountGeki Count300 CountKatu Count100 Count50 Count320 Count200';
const scoreFields='ID OnlineID LegacyOnlineID TotalScore BeatmapInfo Beatmap BeatmapHash BeatmapMD5Hash MD5Hash Ruleset RulesetID User RealmUser Username UserID Date Passed Rank RankInt IsLegacyScore Mods ModsJson Statistics StatisticsJson MaximumStatistics MaximumStatisticsJson Accuracy DeletePending Deleted Files ReplayFileHash '+COUNT_FIELDS;
const mapFields='OnlineID BeatmapSet BeatmapSetInfo BeatmapSetOnlineID Difficulty DifficultyName Version CircleSize Keys Metadata BeatmapMetadata Title TitleUnicode Artist ArtistUnicode TotalObjectCount TotalObjects Ruleset RulesetID Hash MD5Hash MD5 FileHash';
const sha256 = x => typeof x==='string' && /^[0-9a-f]{64}$/i.test(x) ? x.toLowerCase() : null;
const md5 = x => typeof x==='string' && /^[0-9a-f]{32}$/i.test(x) ? x.toLowerCase() : null;
// Only application payloads may fail per play. Keep binary decoding, object
// links, duplicate IDs and the final snapshot check outside this boundary.
class InvalidScore extends Error {}
function parseStats(db,r,maximum=false) {
  let source=r.Statistics ?? r.StatisticsJson;
  if (source instanceof Uint8Array) source=text(source);
  if (typeof source==='string') source=source.trim() ? JSON.parse(source) : null;
  if (source==null) {
    source=Object.fromEntries(Object.entries(r).filter(([k])=>k.startsWith('Count')));
  }
  if (typeof source!=='object' || Array.isArray(source)) throw new InvalidScore();
  const names={perfect:'perfect',great:'great',ok:'ok',good:'good',meh:'meh',miss:'miss',
    geki:'perfect',katu:'good',320:'perfect',300:'great',200:'good',100:'ok',50:'meh',
    1:'miss',2:'meh',3:'ok',4:'good',5:'great',6:'perfect'};
  const stats={perfect:0,great:0,ok:0,good:0,meh:0,miss:0};
  const seen=new Set();
  for (const [name,value] of Object.entries(source)) {
    const k=name.toLowerCase().replace(/^count_?/,'');
    if (!Object.hasOwn(names,k)) continue;
    const field=names[k];
    if (seen.has(field) || !safe(value) || value<0 || value>2147483647) throw new InvalidScore();
    seen.add(field);
    stats[field]=value;
  }
  const {perfect:p,great:g,good:d,ok:o,meh:m,miss:x}=stats;
  const n=p+g+d+o+m+x;
  if (maximum) return n ? stats : null;
  if (!n) db.warnings.add('存在没有有效六档统计的成绩，未计算其 ScoreV1 准度。');
  return {stats:seen.size ? stats : null,accuracyV1:n ? (6*(p+g)+4*d+2*o+m)/(6*n) : null};
}
function parseMods(db,raw) {
  if (raw instanceof Uint8Array) raw=text(raw);
  const modsJson=typeof raw==='string' ? raw : raw==null ? '' : JSON.stringify(raw);
  const mods=modsJson.trim() ? JSON.parse(modsJson) : [];
  if (!Array.isArray(mods) || mods.length>512) throw new InvalidScore();
  let rate=1, changing=false;
  for (const mod of mods) {
    const code=typeof mod==='string' ? mod : mod?.acronym ?? mod?.Acronym;
    if (typeof code!=='string') throw new InvalidScore();
    const settings=mod.settings ?? mod.Settings;
    if (settings!=null && (typeof settings!=='object' || Array.isArray(settings))) throw new InvalidScore();
    const configured=settings?.speed_change ?? settings?.SpeedChange ?? settings?.speedChange;
    const ac=code.toUpperCase();
    const base=ac==='DT' || ac==='NC' ? 1.5 : ac==='HT' || ac==='DC' ? 0.75 : null;
    if (['WU','WD','AS'].includes(ac)) changing=true;
    if (base!=null || configured!=null) {
      if (configured!=null && typeof configured!=='number' && typeof configured!=='string') throw new InvalidScore();
      const v=configured==null ? base : Number(configured);
      if (!Number.isFinite(v) || v<=0) throw new InvalidScore();
      if (rate!==1 && rate!==v) changing=true;
      rate=v;
    }
  }
  if (changing) {
    db.warnings.add('存在动态或冲突的倍速 Mod，无法用固定倍速表示。');
    rate=null;
  }
  return {modsJson,mods,rate};
}
function scorePayload(db,r) {
  const accuracyRaw=r.Accuracy ?? null;
  if (accuracyRaw!==null && (!Number.isFinite(accuracyRaw) || accuracyRaw<0 || accuracyRaw>1)) return null;
  try {
    return {
      ...parseMods(db,r.Mods ?? r.ModsJson),...parseStats(db,r),accuracyRaw,
      maximumStatistics:(r.MaximumStatistics || r.MaximumStatisticsJson)
        ? parseStats(db,{Statistics:r.MaximumStatistics ?? r.MaximumStatisticsJson},true) : null
    };
  } catch (error) {
    // SyntaxError for JSON, TypeError for non-serialisable Mixed values.
    if (error instanceof InvalidScore || error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
}
function passInfo(db,r) {
  if (typeof r.Passed==='boolean') return {passed:r.Passed,passedSource:'Passed'};
  const rank=r.Rank ?? r.RankInt;
  if ((Number.isInteger(rank) && rank>=-1 && rank<=7) ||
      (typeof rank==='string' && /^(F|D|C|B|A|S|SH|X|XH)$/i.test(rank))) {
    db.warnings.add('部分成绩未存 Passed，已按 Rank 推断（F 为失败）。旧成绩迁移可能重算评级。');
    return {passed:rank!==-1 && String(rank).toUpperCase()!=='F',passedSource:'Rank'};
  }
  db.warnings.add('部分成绩缺少有效 Passed 和 Rank，通过状态未知。');
  return {passed:null,passedSource:null};
}
function objKey(value,target) {
  if (value==null) return null;
  if (typeof value==='object') {
    requireValid(target && value.table===target.key,'TypedLink 目标');
    return value.key;
  }
  return value;
}
function getLinked(map,key,t,strict=true) {
  const k=objKey(key,t);
  if (k==null || k<0) return null;
  if (strict) requireValid(map.has(k),'对象链接');
  return map.get(k) ?? null;
}
function modeOf(r,rules,t) {
  if (r.Ruleset!=null && typeof r.Ruleset!=='string' && t) {
    const rule=getLinked(rules,r.Ruleset,t);
    if (rule) return rule.ShortName?.toLowerCase()==='mania' || rule.OnlineID===3;
  }
  if (r.RulesetID!=null) return r.RulesetID===3;
  if (typeof r.Ruleset==='string') return r.Ruleset.toLowerCase()==='mania';
  if (!t && Number.isInteger(r.Ruleset)) return r.Ruleset===3;
  return null;
}
async function lookup(db,t,fields,select,wanted) {
  const result=new Map();
  await scan(db,t,fields,(r,k)=>result.set(k,select(r)),wanted);
  return result;
}
// .NET Math.Round uses ties-to-even. Converted osu! maps never inherit CS as a key count.
function keyCount(cs) {
  if (!Number.isFinite(cs) || cs<0 || cs>18) return null;
  const f=Math.floor(cs);
  return Math.max(1,cs-f===0.5 && !(f&1) ? f : Math.round(cs));
}
async function charts(db,rules,rt,bt) {
  const byKey=new Map(), byHash=new Map(), byMd5={}, storySets=new Map();
  if (!bt) return {byKey,byHash,byMd5,storySets};
  const dt=table(db,'BeatmapDifficulty','BeatmapDifficultyInfo');
  const mt=table(db,'BeatmapMetadata','BeatmapMetadataInfo');
  const st=table(db,'BeatmapSet','BeatmapSetInfo');
  const difficulty=await lookup(db,dt,'CircleSize Keys',r=>r.CircleSize ?? r.Keys);
  const metadata=await lookup(db,mt,'Title TitleUnicode Artist ArtistUnicode',r=>({
    title:r.TitleUnicode || r.Title || null,artist:r.ArtistUnicode || r.Artist || null
  }));
  const sets=await lookup(db,st,'OnlineID',r=>portable(r.OnlineID));
  await scan(db,bt,mapFields,(r,key)=>{
    const meta=getLinked(metadata,r.Metadata ?? r.BeatmapMetadata,mt);
    const cs=getLinked(difficulty,r.Difficulty,dt) ?? r.CircleSize ?? r.Keys;
    const mania=modeOf(r,rules,rt);
    const hash=md5(r.MD5Hash) ?? md5(r.MD5) ?? md5(r.Hash);
    const fileHash=sha256(r.Hash) ?? sha256(r.FileHash);
    const total=r.TotalObjectCount ?? r.TotalObjects;
    const b={
      beatmapOnlineId:portable(r.OnlineID ?? null),
      beatmapSetOnlineId:getLinked(sets,r.BeatmapSet ?? r.BeatmapSetInfo,st) ?? portable(r.BeatmapSetOnlineID ?? null),
      title:meta?.title || r.TitleUnicode || r.Title || null,
      artist:meta?.artist || r.ArtistUnicode || r.Artist || null,
      diffName:r.DifficultyName ?? r.Version ?? null,
      keys:mania===true || (mania==null && r.Keys!=null) ? keyCount(cs) : null,
      totalObjects:safe(total) && total>=0 ? total : null,fileHash
    };
    const entry={hash,b,mania,setKey:objKey(r.BeatmapSet ?? r.BeatmapSetInfo,st)};
    byKey.set(key,entry);
    if (fileHash) byHash.set(fileHash,entry);
    if (hash && !byMd5[hash]) byMd5[hash]=b;
    else if (hash) db.warnings.add('谱面有重复 MD5，索引保留首项，成绩按原对象链接关联。');
  });
  return {byKey,byHash,byMd5,storySets};
}

async function resolveFiles(db,requests,storySets) {
  if (!requests.length && !storySets.size) return;
  const ut=table(db,'RealmNamedFileUsage','NamedFileUsage','FileUsage'), ft=table(db,'File','RealmFile');
  if (!ut || !ft) {
    db.warnings.add('缺少回放文件关联表，无法确定部分回放的 SHA-256。');
    return;
  }
  await schema(db,ut);
  await schema(db,ft);
  const wanted=new Set(), setFiles=new Map();
  const st=table(db,'BeatmapSet','BeatmapSetInfo');
  if (st?.columns.has('Files')) {
    await scan(db,st,'Files',(r,key)=>{
      if (!r.Files?.length) return;
      const refs=r.Files.map(v=>objKey(v,ut));
      setFiles.set(key,refs);
      for (const k of refs) wanted.add(k);
    },storySets);
  }
  for (const {files} of requests) for (const k of files) wanted.add(objKey(k,ut));
  const usage=await lookup(db,ut,'Filename FileName File',r=>{
    const filename=r.Filename ?? r.FileName;
    if (typeof filename!=='string') return null;
    if (/\.osb$/i.test(filename)) return true;
    return /\.osr$/i.test(filename) ? {file:r.File} : null;
  },wanted);
  for (const [key,refs] of setFiles) {
    const found=refs.some(k=>getLinked(usage,k,ut)===true);
    for (const row of storySets.get(key)) row.hasExternalStoryboard=found;
  }
  const hashes=new Set();
  for (const {files,score} of requests) {
    for (const ref of files) {
      const f=getLinked(usage,ref,ut);
      if (f?.file!=null) {
        const key=objKey(f.file,ft);
        if (key!=null) { hashes.add(key); score.replayFileHash=key; }
        break;
      }
    }
  }
  const data=await lookup(db,ft,'Hash',r=>sha256(r.Hash),hashes);
  for (const {score} of requests) {
    if (hashes.has(score.replayFileHash)) score.replayFileHash=getLinked(data,score.replayFileHash,ft);
  }
}

async function project(db) {
  const score=table(db,'Score','ScoreInfo'), bt=table(db,'Beatmap','BeatmapInfo');
  const rt=table(db,'Ruleset','RulesetInfo'), ut=table(db,'RealmUser','User');
  if (!score) throw new Error('找不到 osu!lazer 的 Score 成绩表，请选择 client.realm。');
  await schema(db,score);
  const has=names=>names.some(n=>score.columns.has(n));
  if (!has(['Ruleset','RulesetID','BeatmapInfo','Beatmap']) || !has(['Statistics','StatisticsJson','Count300','CountGreat','Accuracy'])) {
    throw new Error('无法识别此 Realm 的 osu!lazer 成绩列，请检查客户端版本。');
  }
  let schemaVersion=null;
  await scan(db,table(db,'metadata'),'version',r=>{schemaVersion=portable(r.version ?? null);});
  const rules=await lookup(db,rt,'OnlineID ShortName',r=>r);
  const maps=await charts(db,rules,rt,bt);
  if (ut) await schema(db,ut);
  const owners=new Map();
  const maniaScores=[], files=[], ids=new Set();
  let skipped=0;
  const totalScores=await scan(db,score,scoreFields,r=>{
    let chart=getLinked(maps.byKey,r.BeatmapInfo ?? r.Beatmap,bt);
    const sha=sha256(r.BeatmapHash);
    let hash=md5(r.BeatmapMD5Hash) ?? md5(r.MD5Hash) ?? md5(r.BeatmapHash);
    if (sha && chart?.b.fileHash!==sha) {
      if (chart?.b.fileHash) db.warnings.add('部分成绩与当前谱面哈希不同，仅关联当时的版本。');
      chart=maps.byHash.get(sha) ?? (chart?.b.fileHash ? null : chart);
    }
    if (hash && chart?.hash!==hash) {
      const exact=maps.byMd5[hash];
      chart=exact ? {hash,b:exact,mania:exact.keys!=null ? true : null} : null;
    }
    const mode=modeOf(r,rules,rt) ?? chart?.mania;
    if (mode==null) db.warnings.add('部分成绩无法确定规则集，未归入 mania。');
    if (!mode) return;
    const b=chart?.b;
    hash=hash ?? chart?.hash ?? null;
    if (!hash) db.warnings.add('部分 mania 成绩缺少可确认的谱面 MD5，保留成绩但不能按 MD5 定位。');
    const userKey=objKey(r.User ?? r.RealmUser,ut);
    const id=portable(r.ID ?? null);
    requireValid(id===null || !ids.has(id),'重复成绩 ID');
    if (id!=null) ids.add(id);
    const payload=scorePayload(db,r);
    const result={
      id,onlineId:portable(r.OnlineID ?? null),legacyOnlineId:portable(r.LegacyOnlineID ?? null),
      totalScore:portable(r.TotalScore ?? null),beatmapMd5:hash,
      beatmapOnlineId:b?.beatmapOnlineId ?? null, beatmapSetOnlineId:b?.beatmapSetOnlineId ?? null,
      title:b?.title ?? null,artist:b?.artist ?? null,diffName:b?.diffName ?? null,
      keys:b?.keys ?? null,beatmapTotalObjects:b?.totalObjects ?? null,
      playerName:r.Username ?? null,playerOnlineId:portable(r.UserID ?? null),
      dateUtcMs:r.Date ?? null,...passInfo(db,r),isLegacyScore:r.IsLegacyScore ?? null,
      ...payload,
      replayFileHash:sha256(r.ReplayFileHash),beatmapFileHash:sha ?? b?.fileHash ?? null,
      deleted:r.DeletePending ?? r.Deleted ?? false
    };
    if (r.Files?.length) files.push({score:result,files:r.Files});
    if (chart?.setKey!=null) {
      const linked=maps.storySets.get(chart.setKey) ?? [];
      linked.push(result);
      maps.storySets.set(chart.setKey,linked);
    }
    if (userKey!=null && userKey>=0) {
      const group=owners.get(userKey) ?? [];
      group.push(result);
      owners.set(userKey,group);
    }
    if (payload) maniaScores.push(result);
    else skipped++;
  });
  if (skipped) db.warnings.add('已跳过 '+skipped+' 条原始准度、模组或判定统计异常的成绩。');
  await scan(db,ut,'Username UserName OnlineID',(u,k)=>{
    for (const row of owners.get(k)) {
      row.playerName=u.Username ?? u.UserName ?? row.playerName;
      row.playerOnlineId=portable(u.OnlineID ?? row.playerOnlineId);
    }
    owners.delete(k);
  },owners);
  requireValid(!owners.size,'成绩玩家链接');
  await resolveFiles(db,files,maps.storySets);
  const latest=await db.slice(0,24);
  requireValid(db.header.every((v,i)=>latest[i]===v),'读取时数据库发生变化，请退出游戏后再试');
  db.diagnostics.bytesRead=db.read;
  db.progress('done',totalScores,totalScores);
  return {formatVersion:db.format,schemaVersion,tablesFound:[...db.tables.keys()],totalScores,
    maniaScores,beatmapsByMd5:maps.byMd5,warnings:[...db.warnings],diagnostics:db.diagnostics};
}

/**
 * Read a single, unencrypted, consistent local snapshot. Returns readable mania plays;
 * filter keys === 4, passed === true and !deleted for eligible native 4K records.
 * onProgress receives {phase, completed, total, bytesRead}. Both accuracies are 0..1.
 */
export async function readLazerClientRealm(fileOrArrayBuffer,{onProgress,signal}={}) {
  const db=new Source(fileOrArrayBuffer,{onProgress,signal});
  try {
    await db.open();
    return await project(db);
  } catch (e) {
    if (e?.name==='AbortError' || /[\u3400-\u9fff]/u.test(e?.message)) throw e;
    throw new Error('Realm 读取失败，请检查文件完整性和客户端版本。',{cause:e});
  } finally {
    db.pages.clear();
  }
}
