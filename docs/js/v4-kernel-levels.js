// Fixed-width SIMD only. Each range-reduced exponential keeps its binary64
// mantissa. The reference f32 multiply and add on logits remain separate.
const I = 0x7f, F = 0x7d, D = 0x7c, V = 0x7b;
const bytes = (x, width, type) => {
  const a = new Uint8Array(width);
  new DataView(a.buffer)[type](0, x, true);
  return [...a];
};
const u = v => (v < 128 ? [v] : [(v & 127) | 128, ...u(v >>> 7)]);
function signed(v) {
  const low = v & 127, rest = v >> 7;
  if ((rest === 0 && !(low & 64)) || (rest === -1 && (low & 64))) return [low];
  return [low | 128, ...signed(rest)];
}
const flat = a => a.flat(Infinity);
const vec = a => [u(a.length), a];
const str = a => vec(Array.from(a, c => c.charCodeAt(0)));
const sec = (id, a) => [id, u(flat(a).length), a];
const ci = n => [0x41, signed(n)], cd = x => [0x44, bytes(x, 8, 'setFloat64')];
const get = i => [0x20, i], set = (i, val) => [val, 0x21, i];
const op = (code, a, b) => [a,b,code], add = (a,b) => op(0x6a,a,b), mul = (a,b) => op(0x6c,a,b);
const sim = (n,...args) => [args,0xfd,u(n)];
const vd = x => [0xfd,12,bytes(x,8,'setFloat64'),bytes(x,8,'setFloat64')];
const vload = (p,offset=0) => [p,0xfd,0,2,u(offset)];
const vstore = (p,val,offset=0) => [p,val,0xfd,11,2,u(offset)];
const dload = p => [p,0x2b,3,0], fload = p => [p,0x2a,2,0];
const dstore = (p,v) => [p,v,0x39,3,0];
const ix = (base, i, scale) => add(base, [i,ci(scale),0x74]);
const lane = (v,k) => [v,0xfd,33,k];
function loop(i, init, step, limit, body) {
  return [set(i,init),0x02,0x40,0x03,0x40,get(i),limit,0x4e,0x0d,1,
    body,set(i,add(get(i),ci(step))),0x0c,0,0x0b,0x0b];
}
const fn = (locals,body) => {
  const code = [vec(locals.map(t => [1,t])),body,0x0b];
  return [u(flat(code).length),code];
};
const type = (args,ret) => [0x60,vec(args),vec(ret)];
const vadd = (a,b) => sim(240,a,b), vsub = (a,b) => sim(241,a,b);
const vmul = (a,b) => sim(242,a,b);
const plus = (a,b) => op(0xa0,a,b), minus = (a,b) => op(0xa1,a,b);
const times = (a,b) => op(0xa2,a,b), div = (a,b) => op(0xa3,a,b);
const polyTable = 0;
// Mesa-style exponent construction: the high 8 bits of the reduction index
// give a signed exponent shift. The remaining 8 select a binary64 mantissa.
function expPair() {
  const x=0, magic=1, k=2, r=3, y=4, scale=5;
  const high = 0.69314718036912381649 / 256;
  const low = 1.9082149292705877e-10 / 256;
  const construct = q => {
    const bits = [get(magic),0xfd,27,q*2]; // low 32 bits of one f64 lane
    const addr = [bits,ci(255),0x71,ci(3),0x74];
    return [addr,0x29,3,0,bits,ci(8),0x75,0xac,0x42,52,0x86,0x7c,0xbf];
  };
  return fn([V,V,V,V,V],[
    // Only extreme logits (or NaNs) take the reference exponential branch.
    sim(0x53,sim(75,get(x),vd(-680))),0x04,0x40,
      [lane(get(x),0),0x10,0,0xfd,20,lane(get(x),1),0x10,0,0xfd,34,1],0x0f,0x0b,
    set(magic,vadd(vmul(get(x),vd(256*Math.LOG2E)),vd(6755399441055744))),
    set(k,vsub(get(magic),vd(6755399441055744))),
    set(r,vsub(vsub(get(x),vmul(get(k),vd(high))),vmul(get(k),vd(low)))),
    set(y,vadd(vd(1/24),vmul(get(r),vd(1/120)))),
    ...[1/6,1/2,1,1].map(c => set(y,vadd(vd(c),vmul(get(r),get(y))))),
    set(scale,[construct(0),0xfd,20,construct(1),0xfd,34,1]),
    vmul(get(scale),get(y))
  ]);
}
// f64 interpolation into the release prefix.
function lookup() {
  const sum=0, p=1, i=2, a=3;
  return fn([I,D],[set(i,[get(p),0xaa]),set(a,dload(ix(get(sum),get(i),3))),
    plus(get(a),times(minus(get(p),[get(i),0xb7]),
      minus(dload(add(ix(get(sum),get(i),3),ci(8))),get(a))))]);
}
function integral(wide=false) {
  const first=0, count=1, d=2, head=3, sum=4, hit=5;
  const i=6, ep=7, value=8, acc=9, l=10, h=11;
  const point = n => wide?dload(add(get(ep),ci(n*8))):[fload(add(get(ep),ci(n*4))),0xbb];
  const cdf = x => [get(sum),x,0x10,2];
  const pair = (a,b,weight) => [
    set(l,point(a)),set(h,point(b)),get(l),get(h),0x62,0x04,0x40,
    set(value,plus(get(value),div(minus(cdf(get(l)),cdf(get(h))),cd(weight)))),0x0b];
  return fn([I,I,D,D,D,D],[
    loop(i,ci(0),1,get(count),[
      set(ep,add(get(d),mul(get(i),ci(wide?72:36)))),
      point(0),cd(0),0x62,0x04,0x40,
      set(value,div(minus(get(hit),cdf(minus(point(0),cd(1)))),cd(6))),
      point(2),cd(0),0x62,0x04,0x40,
      set(value,plus(get(value),times(point(2),minus(get(hit),cdf(point(1)))))),0x0b,
      pair(3,4,3),pair(5,6,3),pair(7,8,6),
      set(acc,plus(get(acc),times(dload(ix(get(head),add(get(i),get(first)),3)),get(value)))),
      0x0b]),get(acc)]);
}
function shiftGeometry() {
  const source=0,active=1,dest=2,first=3,n=4,rho=5;
  const i=6,s=7,d=8,shift=9;
  const vf = x=>sim(19,[0x43,bytes(x,4,'setFloat32')]);
  const transformed = off => sim(232,vf(601),sim(233,vf(0),
    sim(228,vf(301),sim(229,vload(get(s),off),sim(19,get(shift))))));
  return fn([I,I,I,F],[loop(i,ci(0),1,get(n),[
    add(get(active),get(i)),0x2d,0,0,0x04,0x40,
    set(s,add(get(source),mul(get(i),ci(36)))),
    set(d,add(get(dest),mul(get(i),ci(36)))),
    set(shift,[get(rho),op(0x6b,add(get(first),get(i)),ci(200)),178,0x94]),
    vstore(get(d),transformed(0)),vstore(get(d),transformed(16),16),
    [get(d),[0x43,bytes(601,4,'setFloat32')],[0x43,0,0,0,0],
      [fload(add(get(s),ci(32))),get(shift),0x93,0x43,bytes(301,4,'setFloat32'),0x92],0x97,0x96,0x38,2,32],
    [get(d),fload(get(d)),0x43,0,0,128,63,0x92,0x38,2,0],
    [get(d),fload(add(get(s),ci(8))),0x38,2,8],0x0b])]);
}
const VLOG = 2048, MASS = 4608, HEAD = 9472, TAIL = 13056, WEIGHT = 17952, DATA = 21312;
const LANES=DATA-40;
function fixedPrepare() {
  const a=0,n=1,i=2,m=3,v=4,l=5;
  const ix4=(base,j)=>ix(base,j,2),idx=base=>ix4(ci(base),get(i));
  return fn([I,F,V,I],[
    set(m,[0x43,0,0,128,255]),
    loop(i,ci(0),1,get(n),[set(m,[get(m),fload(ix4(get(a),get(i))),0x97])]),
    vstore(ci(LANES),vd(0)),vstore(ci(LANES+16),vd(0)),
    loop(i,ci(0),2,get(n),[
      set(v,sim(229,[ix4(get(a),get(i)),0xfd,93,2,0],sim(19,get(m)))),
      [idx(VLOG),get(v),0xfd,91,2,0,0], // store low 64-bit lane
      set(v,[sim(95,get(v)),0x10,1,0xfd,94]),
      [idx(MASS),get(v),0xfd,91,2,0,0]]),
    loop(i,ci(0),1,get(n),[
      set(l,ix4(ci(LANES),[get(i),ci(7),0x71])),
      [get(l),fload(get(l)),fload(idx(MASS)),0x92,0x38,2,0]]),
    set(m,[0x43,0,0,0,0]),
    loop(i,ci(0),1,ci(8),[set(m,[get(m),fload(idx(LANES)),0x92])]),
    get(m),0xbb]);
}
function fixedEnd(mode) {
  const n=0,scale=1,i=2,v=3,x=4,total=5;
  const idx=(base,shift)=>ix(ci(base),get(i),shift);
  let output;
  if(mode==='head') output=dstore(idx(HEAD,3),get(x));
  else if(mode==='tail') output=[dstore(idx(TAIL,3),get(total)),set(total,plus(get(total),get(x)))];
  else output=set(total,plus(get(total),[[get(x),0xb6,dload(idx(WEIGHT,3)),0xb6,0x94],0xbb]));
  return fn([I,V,D,D],[
    loop(i,ci(0),2,get(n),[
      set(v,sim(229,[idx(VLOG,2),0xfd,93,2,0],sim(19,get(scale)))),
      set(v,[sim(95,get(v)),0x10,1]),vstore(idx(MASS,3),get(v))]),
    loop(i,ci(0),1,get(n),[set(x,dload(idx(MASS,3))),output]),get(total)]);
}
function shiftWide() {
  const source=0,active=1,dest=2,first=3,n=4,rho=5,i=6,s=7,d=8,shift=9;
  const moved=off=>sim(244,vd(601),sim(245,vd(0),
    vadd(vd(301),vsub(vload(get(s),off),sim(20,get(shift))))));
  return fn([I,I,I,D],[loop(i,ci(0),1,get(n),[
    set(s,add(get(source),mul(get(i),ci(72)))),
    set(d,add(get(dest),mul(get(i),ci(72)))),
    add(get(active),get(i)),0x2d,0,0,0x04,0x40,
    set(shift,times(get(rho),[op(0x6b,add(get(first),get(i)),ci(200)),0xb7])),
    ...[0,16,32,48].map(off=>vstore(get(d),moved(off),off)),
    dstore(add(get(d),ci(64)),[cd(601),cd(0),plus(cd(301),minus(dload(add(get(s),ci(64))),get(shift))),0xa5,0xa4]),
    dstore(get(d),plus(dload(get(d)),cd(1))),
    dstore(add(get(d),ci(16)),dload(add(get(s),ci(16)))),
    0x05,dstore(get(d),cd(0)),0x0b])]);
}
// Exponentiate each bin twice, then advance through equally spaced levels.
// These rows only certify inequalities. Every accepted bracket is re-read
// with independent, rounded logits by the scalar root solver.
function seedGrid() {
  const a=0,b=1,n=2,start=3,step=4,mass=5,ratio=6,i=7,slope=8;
  const pair=base=>sim(95,[ix(get(base),get(i),2),0xfd,93,2,0]);
  return fn([I,V],[loop(i,ci(0),2,get(n),[
    set(slope,pair(b)),
    vstore(ix(get(mass),get(i),3),[vadd(pair(a),vmul(get(slope),sim(20,get(start)))),0x10,1]),
    vstore(ix(get(ratio),get(i),3),[vmul(get(slope),sim(20,get(step))),0x10,1])])]);
}
function advanceGrid(mode) {
  const mass=0,ratio=1,n=2,i=3,v=4,z=5,s=6,x=7;
  const index=(base,off=0)=>add(ix(base,get(i),3),ci(off));
  const update=q=>{
    const val=lane(get(v),q);
    let out;
    if(mode==='tap') out=set(s,plus(get(s),times(val,dload(index(ci(WEIGHT),q*8)))));
    if(mode==='tail') out=dstore(index(ci(TAIL),q*8),get(z));
    return [out??[],set(z,plus(get(z),val))];
  };
  return fn([I,V,D,D,D],[loop(i,ci(0),2,get(n),[
    set(v,vload(index(get(mass)))),
    vstore(index(get(mass)),vmul(get(v),vload(index(get(ratio))))),
    mode==='head'?vstore(index(ci(HEAD)),get(v)):[],update(0),update(1)]),
    mode==='tap'?div(get(s),get(z)):get(z)]);
}
function masses(mode) {
  const a=0,b=1,n=2,t=3,i=4, vm=5, vt=6, v=7, max=8, z=9, x=10, score=11;
  const idx = (base,shift) => ix(typeof base==='number'?ci(base):base,get(i),shift);
  const combine = off => sim(228,vload(add(idx(get(a),2),ci(off))),
    sim(230,get(vt),vload(add(idx(get(b),2),ci(off)))));
  const promote = (p) => sim(95,[p,0xfd,93,2,0]);
  const out = mode === 'head'?HEAD:TAIL;
  const save = mode==='tap' ? set(score,plus(get(score),times(get(x),dload(idx(WEIGHT,3))))) :
    dstore(idx(out,3),mode==='tail'?get(z):get(x));
  return fn([I,V,V,V,F,D,D,D],[
    set(vt,sim(19,get(t))),set(vm,sim(19,[0x43,0,0,128,255])),
    // Both 402 and 602 leave two final values. A load covering them may
    // reach two values of the next row; mask the reduction's spare lanes.
    loop(i,ci(0),4,op(0x6b,get(n),ci(2)),[
      set(v,combine(0)),vstore(idx(VLOG,2),get(v)),set(vm,sim(233,get(vm),get(v)))]),
    set(max,[get(vm),0xfd,31,0]),
    ...[1,2,3].map(q=>set(max,[get(max),get(vm),0xfd,31,q,0x97])),
    loop(i,op(0x6b,get(n),ci(2)),1,get(n),[
      set(x,[[fload(idx(get(a),2)),get(t),fload(idx(get(b),2)),0x94,0x92],0xbb]),
      [idx(VLOG,2),get(x),0xb6,0x38,2,0],
      set(max,[get(max),get(x),0xb6,0x97])]),
    set(vm,sim(20,[get(max),0xbb])),
    loop(i,ci(0),2,get(n),[
      set(v,[vsub(promote(idx(VLOG,2)),get(vm)),0x10,1]),
      vstore(idx(MASS,3),get(v))]),
    loop(i,ci(0),1,get(n),[
      set(x,dload(idx(MASS,3))),save,set(z,plus(get(z),get(x)))]),
    ...(mode==='tap'?[div(get(score),get(z))]:[get(z)])]);
}
// Two consecutive grid rows share lookup coordinates. Each vector lane keeps
// the original bin order, normalization and rounding of its own row.
function pairedLookup() {
  const sum=0, position=1, index=2, base=3;
  const address=ix(get(sum),get(index),4);
  return fn([I,V],[
    set(index,[get(position),0xaa]),set(base,vload(address)),
    vadd(get(base),vmul(sim(20,minus(get(position),[get(index),0xb7])),
      vsub(vload(address,16),get(base))))]);
}
function pairedIntegral() {
  const first=0,count=1,points=2,head=3,tail=4,hit=5;
  const i=6,record=7,value=8,total=9,low=10,high=11;
  const point=k=>[fload(add(get(record),ci(4*k))),0xbb];
  const cdf=x=>[get(tail),x,0x10,18];
  const divided=(x,v)=>sim(243,x,vd(v));
  const interval=(a,b,weight)=>[
    set(low,point(a)),set(high,point(b)),get(low),get(high),0x62,0x04,0x40,
    set(value,vadd(get(value),divided(vsub(cdf(get(low)),cdf(get(high))),weight))),0x0b];
  return fn([I,I,V,V,D,D],[
    loop(i,ci(0),1,get(count),[
      set(record,add(get(points),mul(get(i),ci(36)))),
      point(0),cd(0),0x62,0x04,0x40,
      set(value,divided(vsub(get(hit),cdf(minus(point(0),cd(1)))),6)),
      point(2),cd(0),0x62,0x04,0x40,
      set(value,vadd(get(value),vmul(sim(20,point(2)),vsub(get(hit),cdf(point(1)))))),0x0b,
      interval(3,4,3),interval(5,6,3),interval(7,8,6),
      set(total,vadd(get(total),vmul(vload(ix(get(head),add(get(i),get(first)),4)),get(value)))),
      0x0b]),get(total)]);
}
function pairedMass(mode) {
  const mass=0,ratio=1,n=2,dest=3,i=4,first=5,step=6,second=7,pair=8,total=9,weighted=10;
  const at=ptr=>ix(get(ptr),get(i),3),out=ix(get(dest),get(i),4);
  const store=mode==='head'?vstore(out,get(pair)):mode==='tail'?vstore(out,get(total)):
    set(weighted,vadd(get(weighted),vmul(get(pair),sim(20,dload(ix(ci(WEIGHT),get(i),3))))));
  return fn([I,D,D,D,V,V,V],[
    loop(i,ci(0),1,get(n),[
      set(first,dload(at(mass))),set(step,dload(at(ratio))),set(second,times(get(first),get(step))),
      dstore(at(mass),times(get(second),get(step))),
      set(pair,[sim(20,get(first)),get(second),0xfd,34,1]),
      store,set(total,vadd(get(total),get(pair)))]),
    ...(mode==='tap'?[sim(243,get(weighted),get(total))]:[get(total)])]);
}
function pairedLong() {
  const hp=0,hr=1,p=2,qp=3,qr=4,q=5,first=6,count=7,points=8,head=9,tail=10,result=11;
  const zp=12,zq=13,hit=14;
  const last=ix(get(tail),op(0x6b,get(q),ci(1)),4);
  return fn([V,V,V],[
    set(zp,[get(hp),get(hr),get(p),get(head),0x10,20]),
    set(zq,[get(qp),get(qr),get(q),get(tail),0x10,21]),
    set(hit,vload(last)),vstore(ix(get(tail),get(q),4),get(hit)),
    vstore(get(result),sim(243,[get(first),get(count),get(points),get(head),get(tail),get(hit),0x10,19],
      vmul(get(zp),get(zq))))]);
}
function pairedTap() {
  return fn([], [vstore(get(3),[get(0),get(1),get(2),ci(0),0x10,22])]);
}

export function physicsBytes() {
  const funcs=[expPair(),lookup(),integral(),...['head','tail','tap'].map(masses),shiftGeometry(),
    fixedPrepare(),...['head','tail','tap'].map(fixedEnd),integral(true),shiftWide(),
    seedGrid(),...['head','tail','tap'].map(advanceGrid),pairedLookup(),pairedIntegral(),
    ...['head','tail','tap'].map(pairedMass),pairedLong(),pairedTap()];
  const types=[type([D],[D]),type([V],[V]),type([I,D],[D]),type([I,I,I,I,I,D],[D]),type([I,I,I,F],[D]),type([I,I,I,I,I,F],[]),
    type([I,I],[D]),type([I,F],[D]),type([I,I,I,I,I,D],[]),type([I,I,I,D,D,I,I],[]),type([I,I,I],[D]),
    type([I,D],[V]),type([I,I,I,I,I,V],[V]),type([I,I,I,I],[V]),type(Array(12).fill(I),[]),type([I,I,I,I],[])];
  const imp=[[str('m'),str('exp'),0,0],[str('m'),str('memory'),2,0,1]];
  const ex=['integral','head','tail','tap','shift','fixedPrepare','fixedHead','fixedTail','fixedTap','integralWide','shiftWide',
    'seed','nextHead','nextTail','nextTap'].map((s,i)=>[str(s),0,3+i]);
  ex.push([str('pairLong'),0,23],[str('pairTap'),0,24]);
  return Uint8Array.from(flat([[0,97,115,109,1,0,0,0],sec(1,vec(types)),sec(2,vec(imp)),
    sec(3,vec([1,2,3,4,4,4,5,6,7,7,7,3,8,9,10,10,10,11,12,13,13,13,14,15])),sec(7,vec(ex)),sec(10,vec(funcs))]));
}
let compiled;
export function simdScoring(outputs,tap,P,Q,spans,geometryAt,preciseGeometry) {
  let bytes=DATA;
  const starts={};
  for(const key of ['Ap','Bp','Ar','Br']) { starts[key]=bytes; bytes+=4*outputs[key].length; }
  const ends=new Uint32Array(spans.length);
  for(let j=0;j<spans.length;j++){ ends[j]=bytes; bytes+=36*Math.max(0,spans[j].last-spans[j].first+1); }
  const source=bytes, active=source+36*P;
  const sourceWide=8*Math.ceil((active+P)/8),destWide=sourceWide+72*P;
  const activeWide=destWide+72*P;
  const hp=8*Math.ceil((activeWide+P)/8),hr=hp+P*8,qp=hr+P*8,qr=qp+Q*8;
  const headPairs=qr+Q*8,tailPairs=headPairs+P*16,resultPairs=tailPairs+(Q+1)*16;
  bytes=resultPairs+16;
  if(bytes>=2**32) throw new RangeError('Physics exceeds Wasm address capacity');
  const memory=new WebAssembly.Memory({initial:Math.ceil(bytes/65536)});
  compiled??=new WebAssembly.Module(physicsBytes());
  const {exports:f}=new WebAssembly.Instance(compiled,{m:{memory,exp:Math.exp}});
  for(const key of Object.keys(starts)) new Float32Array(memory.buffer,starts[key],outputs[key].length).set(outputs[key]);
  const table = new Float64Array(memory.buffer,polyTable,256);
  for(let i=0;i<256;i++) table[i]=2**(i/256);
  new Float64Array(memory.buffer,WEIGHT,P).set(tap);
  const sum=new Float64Array(memory.buffer,TAIL,Q+1);
  let previous;
  for(let j=0;j<spans.length;j++){
    const s=spans[j];
    const dest=new Float32Array(memory.buffer,ends[j],Math.max(0,s.last-s.first+1)*9);
    if(s.endpoints) dest.set(s.endpoints);
    else {
      const template=geometryAt(j);
      if(template!==previous) {
        new Float32Array(memory.buffer,source,template.endpoints.length).set(template.endpoints);
        new Uint8Array(memory.buffer,active,template.active.length).set(template.active);
        previous=template;
      }
      f.shift(source,active,ends[j],s.first,s.last-s.first+1,outputs.rho[j]);
    }
    s.endpoints=dest;
  }
  const two=new Float64Array(memory.buffer,resultPairs,2);
  let previousWide;
  function fixedMass(kind,pointer,size) {
    const scale=Math.fround(Math.log(f.fixedPrepare(pointer,size)));
    return f[kind](size,scale);
  }
  const score={
    p:new Float64Array(memory.buffer,HEAD,P), sum,
    tap(i,t){const off=i*P*4; return Math.fround(f.tap(starts.Ap+off,starts.Bp+off,P,t));},
    head(i,t){const off=i*P*4; return f.head(starts.Ap+off,starts.Bp+off,P,t);},
    tail(j,t){const off=j*Q*4;const z=f.tail(starts.Ar+off,starts.Br+off,Q,t);sum[Q]=sum[Q-1];return z;},
    long(i,j,t){
      const zp=score.head(i,t), zq=score.tail(j,t),s=spans[j];
      if (!Number.isFinite(zp*zq)) return NaN;
      return Math.fround(f.integral(s.first,s.last-s.first+1,ends[j],HEAD,TAIL,sum[Q-1])/(zp*zq));
    },
    fixed(i,j){
      const head=starts.Ap+4*i*P;
      if(j<0) return Math.fround(fixedMass('fixedTap',head,P));
      fixedMass('fixedHead',head,P);
      fixedMass('fixedTail',starts.Ar+4*j*Q,Q);
      sum[Q]=sum[Q-1];
      const s=preciseGeometry(j);
      if(s!==previousWide) {
        new Float64Array(memory.buffer,sourceWide,s.endpoints.length).set(s.endpoints);
        new Uint8Array(memory.buffer,activeWide,s.active.length).set(s.active);
        previousWide=s;
      }
      f.shiftWide(sourceWide,activeWide,destWide,s.first,s.last-s.first+1,outputs.rho[j]);
      return f.integralWide(s.first,s.last-s.first+1,destWide,HEAD,TAIL,sum[Q-1]);
    },
    progression(i,j,first,step,count,row,n){
      const at=i*P*4;
      f.seed(starts.Ap+at,starts.Bp+at,P,first,step,hp,hr);
      if(j<0){
        let k=0;
        for(;k+1<count;k+=2) {
          f.pairTap(hp,hr,P,resultPairs);
          row[k*n+i]=two[0];row[(k+1)*n+i]=two[1];
        }
        if(k<count)row[k*n+i]=f.nextTap(hp,hr,P);
        return;
      }
      const q=j*Q*4, s=spans[j];
      f.seed(starts.Ar+q,starts.Br+q,Q,first,step,qp,qr);
      let k=0;
      for(;k+1<count;k+=2) {
        f.pairLong(hp,hr,P,qp,qr,Q,s.first,s.last-s.first+1,ends[j],headPairs,tailPairs,resultPairs);
        row[k*n+i]=two[0];row[(k+1)*n+i]=two[1];
      }
      if(k<count) {
        const zp=f.nextHead(hp,hr,P),zq=f.nextTail(qp,qr,Q);
        sum[Q]=sum[Q-1];
        row[k*n+i]=f.integral(s.first,s.last-s.first+1,ends[j],HEAD,TAIL,sum[Q-1])/(zp*zq);
      }
    },
    bytes:memory.buffer.byteLength
  };
  return score;
}

