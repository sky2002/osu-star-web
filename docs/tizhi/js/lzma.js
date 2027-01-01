/* LZMA1 (.lzma / "alone") decoder for local replay frames.
   The sliding dictionary is represented by the already decoded output. */
(() => {
  "use strict";
  const TZ = globalThis.TZ ||= {};
  const LIMIT = 32*1024*1024;
  function probabilities(n) { return new Uint16Array(n).fill(1024); }
  class RangeDecoder {
    constructor(src) {
      this.src=src;
      this.pos=13;
      this.range=0xffffffff;
      this.code=0;
      if (this.byte()!==0) throw Error("回放压缩流的起始字节无效。");
      for (let i=0;i<4;i++) this.code=(this.code*256+this.byte())>>>0;
      if (this.code>=this.range) throw Error("回放压缩流的初始范围无效。");
    }
    byte() {
      if (this.pos>=this.src.length) throw Error("回放压缩数据在中途结束。");
      return this.src[this.pos++];
    }
    normalize() {
      if (this.range<0x01000000) {
        this.range=(this.range*256)>>>0;
        this.code=(this.code*256+this.byte())>>>0;
      }
    }
    bit(probs,i) {
      const p=probs[i], bound=(this.range>>>11)*p;
      let result;
      if (this.code<bound) {
        this.range=bound;
        probs[i]=p+((2048-p)>>>5);
        result=0;
      } else {
        this.range-=bound;
        this.code-=bound;
        probs[i]=p-(p>>>5);
        result=1;
      }
      this.normalize();
      return result;
    }
    tree(probs,offset,n) {
      let node=1;
      for (let j=0;j<n;j++) node=node*2+this.bit(probs,offset+node);
      return node-(1<<n);
    }
    reverse(probs,offset,n) {
      let node=1, value=0;
      for (let j=0;j<n;j++) {
        const b=this.bit(probs,offset+node);
        node=node*2+b;
        value+=b*(1<<j);
      }
      return value;
    }
    direct(n) {
      let value=0;
      for (let i=0;i<n;i++) {
        this.range>>>=1;
        const bit=this.code>=this.range;
        if (bit) this.code-=this.range;
        if (this.code===this.range) throw Error("回放压缩流的编码范围无效。");
        value=value*2+Number(bit);
        this.normalize();
      }
      return value;
    }
  }
  class LengthDecoder {
    constructor() {
      this.choice=probabilities(2); this.low=probabilities(128);
      this.mid=probabilities(128); this.high=probabilities(256);
    }
    read(r,posState) {
      if (!r.bit(this.choice,0)) return 2+r.tree(this.low,posState*8,3);
      if (!r.bit(this.choice,1)) return 10+r.tree(this.mid,posState*8,3);
      return 18+r.tree(this.high,0,8);
    }
  }
  function decodeLzma(src) {
    if (src.length<18 || src[0]>=225) throw Error("回放缺少有效的 LZMA 文件头。");
    const header=new DataView(src.buffer,src.byteOffset,13);
    const declared=header.getBigUint64(5,true);
    const unknown=declared===0xffffffffffffffffn;
    if (!unknown && declared>BigInt(LIMIT)) throw Error("回放解压后超过 32 MiB。");
    const target=unknown ? LIMIT : Number(declared);
    const dictSize=Math.max(4096,header.getUint32(1,true));
    const lc=src[0]%9, rest=Math.floor(src[0]/9), lp=rest%5, pb=Math.floor(rest/5);
    const posMask=(1<<pb)-1, litMask=(1<<lp)-1;
    const literals=probabilities(768*(1<<(lc+lp)));
    const isMatch=probabilities(12*16), isRep=probabilities(12), isShort=probabilities(12*16);
    const g0=probabilities(12), g1=probabilities(12), g2=probabilities(12);
    const slots=probabilities(4*64), distances=probabilities(114), align=probabilities(16);
    const lengths=new LengthDecoder(), repLengths=new LengthDecoder(), r=new RangeDecoder(src);
    let dst=new Uint8Array(unknown ? 8192 : target);
    let pos=0, state=0, rep0=0, rep1=0, rep2=0, rep3=0;
    function reserve(n) {
      if (pos+n>target) throw Error("回放解压长度超过声明值或 32 MiB。");
      if (pos+n>dst.length) {
        const next=new Uint8Array(Math.min(target,Math.max(pos+n,dst.length*2)));
        next.set(dst); dst=next;
      }
    }
    function history() {
      if (rep0>=pos || rep0>=dictSize) throw Error("回放压缩数据引用了不存在的字节。");
      return dst[pos-rep0-1];
    }
    // Unknown sizes require EOS. A known size may finish without EOS only
    // at a flushed range coder. Otherwise the next symbol must be EOS
    // (reserve rejects any further output at the declared size).
    while (unknown || pos<target || r.code!==0) {
      const ps=pos & posMask, key=state*16+ps;
      if (!r.bit(isMatch,key)) {
        reserve(1);
        const prev=pos ? dst[pos-1] : 0;
        const base=768*(((pos & litMask)<<lc)+(prev>>>(8-lc)));
        let symbol=1;
        if (state>=7) {
          let match=history();
          while (symbol<256) {
            const expected=(match>>>7)&1;
            match<<=1;
            const b=r.bit(literals,base+((expected+1)<<8)+symbol);
            symbol=symbol*2+b;
            if (expected!==b) break;
          }
        }
        while (symbol<256) symbol=symbol*2+r.bit(literals,base+symbol);
        dst[pos++]=symbol-256;
        state=state<4 ? 0 : state<10 ? state-3 : state-6;
        continue;
      }
      let length;
      if (r.bit(isRep,state)) {
        if (!r.bit(g0,state)) {
          if (!r.bit(isShort,key)) {
            state=state<7?9:11;
            reserve(1); const value=history(); dst[pos++]=value;
            continue;
          }
        } else {
          let d;
          if (!r.bit(g1,state)) d=rep1;
          else {
            if (!r.bit(g2,state)) d=rep2;
            else { d=rep3; rep3=rep2; }
            rep2=rep1;
          }
          rep1=rep0; rep0=d;
        }
        length=repLengths.read(r,ps);
        state=state<7 ? 8 : 11;
      } else {
        rep3=rep2; rep2=rep1; rep1=rep0;
        length=lengths.read(r,ps);
        state=state<7 ? 7 : 10;
        const slot=r.tree(slots,Math.min(length-2,3)*64,6);
        rep0=slot;
        if (slot>=4) {
          const n=(slot>>1)-1, base=(2+(slot&1))*2**n;
          rep0=base+(slot<14 ? r.reverse(distances,base-slot-1,n)
            : r.direct(n-4)*16+r.reverse(align,0,4));
          if (rep0===0xffffffff) {
            if (!unknown && pos!==target) throw Error("回放提前结束。");
            break;
          }
        }
      }
      reserve(length); history();
      for (let i=0;i<length;i++) { dst[pos]=dst[pos-rep0-1]; pos++; }
    }
    if (r.code!==0 || r.pos!==src.length) throw Error("回放压缩流尾部损坏或有多余数据。");
    return dst.subarray(0,pos);
  }
  TZ.decodeLzma=decodeLzma;
})();
