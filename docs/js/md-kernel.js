// The same freestanding WASM 1.0 + fixed SIMD128 binary runs on the browser
// and the reference host. No shared memory, compiler toolchain or side worker.
const I=0x7f,D=0x7c,V=0x7b;
const flat=a=>a.flat(Infinity);
const u=n=>n<128?[n]:[(n&127)|128,...u(n>>>7)];
const vec=a=>[u(a.length),a], str=s=>vec(Array.from(s,c=>c.charCodeAt(0)));
const section=(n,a)=>[n,u(flat(a).length),a];
const type=(args,ret)=>[0x60,vec(args),vec(ret)];
const get=i=>[0x20,i],set=(i,v)=>[v,0x21,i],ci=x=>[0x41,...(x<64?[x]:[128+(x&127),x>>7])];
const cd=x=>{const b=new Uint8Array(8);new DataView(b.buffer).setFloat64(0,x,true);return [0x44,[...b]];};
const op=(a,b,k)=>[a,b,k], ia=(a,b)=>op(a,b,0x6a),im=(a,b)=>op(a,b,0x6c);
const add=(a,b)=>op(a,b,0xa0),sub=(a,b)=>op(a,b,0xa1),mul=(a,b)=>op(a,b,0xa2),div=(a,b)=>op(a,b,0xa3);
const min=(a,b)=>op(a,b,0xa4),max=(a,b)=>op(a,b,0xa5);
const dload=p=>[p,0x2b,3,0],dstore=(p,v)=>[p,v,0x39,3,0];
const ld=(base,i)=>dload(ia(base,im(i,ci(8))));
const ifThen=(cond,body)=>[cond,0x04,0x40,body,0x0b];
const ret=v=>[v,0x0f],call=(i,args)=>[args,0x10,i];
const loop=(i,start,limit,body)=>[set(i,start),0x02,0x40,0x03,0x40,
  get(i),limit,0x4e,0x0d,1,body,set(i,ia(get(i),ci(1))),0x0c,0,0x0b,0x0b];
const fn=(locals,body)=>{const b=[vec(locals.map(t=>[1,t])),body,0x0b];return [u(flat(b).length),b];};
const sim=(n,...args)=>[args,0xfd,u(n)];
const vload=(p,off)=>[p,0xfd,0,3,u(off)];
const vstore=(p,v,off)=>[p,v,0xfd,11,3,u(off)];

// fold(score pointer, membership pointer, length, result pointer): 8 axes +
// whole chart and padding. Each f64 lane accumulates in original note order.
function fold() {
  const [s,w,n,out,i,v]=[0,1,2,3,4,5];
  const accum=[6,7,8,9,10];
  return fn([I,V,...accum.map(()=>V)],[
    loop(i,ci(0),get(n),[
      set(v,sim(20,[get(s),0x2a,2,0,0xbb])),
      accum.map((x,j)=>set(x,sim(240,get(x),sim(242,vload(get(w),16*j),get(v))))),
      set(w,ia(get(w),ci(80))),set(s,ia(get(s),ci(4))),
    ]),
    accum.map((x,j)=>vstore(get(out),get(x),16*j)),
  ]);
}

// Evaluate the interpolant of the eight nearest regular nodes. At each node
// this returns its stored average exactly; outside the grid the
// root function uses the frozen analytical end rules.
function interpolate() {
  const [arr,count,origin,step,t,start,i,j,x,y,term]=[0,1,2,3,4,5,6,7,8,9,10];
  const g=i=>get(i), idx=q=>ia(get(start),get(q));
  return fn([I,I,I,D,D,D],[
    set(x,div(sub(g(t),g(origin)),g(step))),
    set(start,[max(cd(0),min(sub([g(count),0xb7],cd(8)),sub([g(x),0x9c],cd(3)))),0xaa]),
    loop(i,ci(0),ci(8),[
      set(term,ld(g(arr),idx(i))),
      loop(j,ci(0),ci(8),ifThen(op(g(i),g(j),0x47),
        set(term,mul(g(term),div(sub(g(x),[idx(j),0xb7]),sub([g(i),0xb7],[g(j),0xb7])))))),
      set(y,add(g(y),g(term))),
    ]),g(y)
  ]);
}

// solve(arr,count,origin,step,top,tailSlope,resultPtr) writes the Python
// coarse-grid solver's status and residual alongside each theta.
function root(observed=false) {
  const [arr,count,origin,step,top,b0,out,i,lo,hi,fl,fh,x,res,width]=Array.from({length:15},(_,i)=>i);
  const g=i=>get(i), f=t=>sub(observed?call(1,[t]):call(2,[g(arr),g(count),g(origin),g(step),t]),cd(.96));
  const done=(value,status,residual)=>[
    dstore(g(out),value),dstore(ia(g(out),ci(8)),cd(status)),dstore(ia(g(out),ci(16)),residual),0x0f];
  return fn([I,D,D,D,D,D,D,D],[
    set(lo,g(origin)),set(fl,f(g(lo))),
    ifThen(op(g(fl),cd(0),0x66),done(sub(g(lo),div(g(fl),max(cd(.01),
      div(sub(f(add(g(lo),cd(.004))),g(fl)),cd(.004))))),1,cd(0))),
    // [-4,-3,-2,-1,0,1,top], rightmost coarse node is the tail splice.
    0x02,0x40,
    loop(i,ci(1),ci(7),[
      set(hi,[g(top),add(g(origin),[g(i),0xb7]),op(g(i),ci(6),0x46),0x1b]),
      set(fh,f(g(hi))),
      g(fh),cd(0),0x66,0x0d,2,
      set(lo,g(hi)),set(fl,g(fh)),
    ]),
    done(add(g(top),div(call(0,[div(sub(cd(.04),g(fh)),cd(.04))]),g(b0))),2,cd(0)),
    0x0b,
    loop(i,ci(0),ci(16),[
      set(width,sub(g(hi),g(lo))),
      set(x,sub(g(lo),div(mul(g(fl),g(width)),max(sub(g(fh),g(fl)),cd(1e-15))))),
      ifThen(op(g(i),ci(5),0x4e),set(x,max(add(g(lo),mul(cd(.10),g(width))),min(g(x),sub(g(hi),mul(cd(.10),g(width))))))),
      set(res,f(g(x))),
      ifThen(op([g(res),0x99],cd(5e-6),0x65),done(g(x),0,g(res))),
      op(g(res),cd(0),0x66),0x04,0x40,set(hi,g(x)),set(fh,g(res)),0x05,set(lo,g(x)),set(fl,g(res)),0x0b,
    ]),
    done(cd(NaN),3,g(res)),
  ]);
}

export function kernelBytes() {
  const types=[type([D],[D]),type([I,I,I,I],[]),type([I,I,D,D,D],[D]),type([I,I,D,D,D,D,I],[])];
  const imp=[[str('env'),str('log'),0,0],[str('env'),str('memory'),2,0,1]];
  const ex=['fold','at','root'].map((s,i)=>[str(s),0,i+1]);
  return Uint8Array.from(flat([[0,97,115,109,1,0,0,0],section(1,vec(types)),section(2,vec(imp)),
    section(3,vec([1,2,3])),section(7,vec(ex)),section(10,vec([fold(),interpolate(),root()]))]));
}

let module;
export function reduce(grid,matrix,weights,losses,b0,top,theta) {
  if(grid.length<8||grid.some((v,i)=>v!==grid[0]+i*(grid[1]-grid[0]))) throw Error('Invalid ability grid');
  module??=new WebAssembly.Module(kernelBytes());
  const n=weights.length/10,L=grid.length,size=n*80;
  const sp=size,cp=(sp+4*n+7)&~7,rp=cp+8*L,fp=rp+24;
  const memory=new WebAssembly.Memory({initial:Math.ceil((fp+80)/65536)});
  const {fold,at,root}=new WebAssembly.Instance(module,{env:{memory,log:Math.log}}).exports;
  const score=new Float32Array(memory.buffer,sp,n), curve=new Float64Array(memory.buffer,cp,L);
  const result=new Float64Array(memory.buffer,rp,3), sums=new Float64Array(memory.buffer,fp,10);
  new Float64Array(memory.buffer,0,10*n).set(weights);
  const folded=x=>{score.set(x);fold(sp,0,n,fp);return sums.slice();};
  score.fill(1);fold(sp,0,n,fp);const mass=sums.slice();
  const rows=[];
  for(let j=0;j<L;j++) rows.push(folded(matrix.subarray(j*n,(j+1)*n)));
  const loss=losses?folded(losses):new Float64Array(10);
  const roots=[],states=[],residuals=[];
  for(let k=0;k<=8;k++) {
    if(!mass[k]){roots.push(null);states.push('absent');residuals.push(null);continue;}
    for(let j=0;j<L;j++) curve[j]=rows[j][k]/mass[k];
    root(cp,L,grid[0],grid[1]-grid[0],top,b0,rp);
    roots.push(Number.isFinite(result[0])?result[0]:null);
    states.push(['interior','lower_tangent','upper_common_slope','unresolved'][result[1]]);
    residuals.push(result[2]);
    if(!losses) {
      // A chart without legacy item readout can still use its saved chart
      // curve inside the observed range. An unobserved off-grid loss is null.
      loss[k]=theta>=grid[0]&&theta<=grid.at(-1)?
        mass[k]*(1-at(cp,L,grid[0],grid[1]-grid[0],theta)):NaN;
    }
  }
  return {mass:Array.from(mass.slice(0,8)),theta:roots.slice(0,8),status:states.slice(0,8),
    residual:residuals.slice(0,8),lossShare:Array.from(loss.slice(0,8),x=>loss[8]>0?x/loss[8]:null),
    thetaTotal:roots[8],totalStatus:states[8],totalResidual:residuals[8]};
}

export function refinedSolveBytes() {
  const types=[type([D],[D]),type([I,I,I,I],[]),type([I,I,D,D,D,D,I],[])];
  const imp=[[str('env'),str('log'),0,0],[str('env'),str('sample'),0,0],[str('env'),str('memory'),2,0,1]];
  const ex=[[str('fold'),0,2],[str('root'),0,3]];
  return Uint8Array.from(flat([[0,97,115,109,1,0,0,0],section(1,vec(types)),section(2,vec(imp)),
    section(3,vec([1,2])),section(7,vec(ex)),section(10,vec([fold(),root(true)]))]));
}
