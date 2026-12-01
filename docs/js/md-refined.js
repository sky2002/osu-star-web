import {refinedSolveBytes} from './md-kernel.js';

const logit=p=>{p=Math.max(1e-12,Math.min(1-1e-12,p));return Math.log(p/(1-p));};
const probability=z=>1/(1+Math.exp(-z));
const binomial=[1,-11,55,-165,330,-462,462,-330,165,-55,11,-1];
const width=binomial.length;
let module;

function basis(x,length) {
  const cell=Math.max(0,Math.min(length-2,Math.floor(x))), start=Math.max(0,Math.min(length-width,cell-5));
  const c=new Float64Array(width);
  let sum=0,remainder=1;
  for(let k=0;k<width;k++) {
    const dx=x-start-k;
    if(dx===0){c.fill(0);c[k]=1;return {cell,start,c,remainder:0};}
    c[k]=binomial[k]/dx;sum+=c[k];
    remainder*=dx/(cell+.5-start-k);
  }
  for(let k=0;k<width;k++)c[k]/=sum;
  return {cell,start,c,remainder};
}

// Interpolate between measured scores within the current grid interval.
export function refined(grid,matrix,w,losses,trace,b0,top,webTheta,head,scale) {
  const n=w.length/10,L=grid.length,step=grid[1]-grid[0],left=grid[0];
  const logs=new Float64Array(matrix.length);
  for(let j=0;j<L;j++)for(let i=0;i<n;i++)logs[i*L+j]=logit(matrix[j*n+i]);
  function value(i,b) {
    let v=0;
    const from=i*L+b.start;
    v+=b.c[0]*logs[from+0];
    v+=b.c[1]*logs[from+1];
    v+=b.c[2]*logs[from+2];
    v+=b.c[3]*logs[from+3];
    v+=b.c[4]*logs[from+4];
    v+=b.c[5]*logs[from+5];
    v+=b.c[6]*logs[from+6];
    v+=b.c[7]*logs[from+7];
    v+=b.c[8]*logs[from+8];
    v+=b.c[9]*logs[from+9];
    v+=b.c[10]*logs[from+10];
    v+=b.c[11]*logs[from+11];
    return v;
  }
  const max=trace.notes.length+(losses?n:0),indices=new Int32Array(max);
  const coeff=new Float64Array(max);
  const first=new Int32Array((L-1)*n);
  first.fill(-1);
  coeff.fill(NaN);
  function location(t){return t>left&&t<grid.at(-1)?basis((t-left)/step,L):null;}
  const bases=trace.levels.map(location);
  const cells=Int32Array.from(bases,b=>b&&Math.abs(b.remainder)>=.002 ? b.cell : -1);
  const points=new Float32Array(max);
  const traceCount=trace.notes.length;
  for(let p=0;p<traceCount;p++){
    const cell=cells[trace.which[p]];
    if(cell<0)continue;
    const slot=trace.notes[p]*(L-1)+cell;
    points[p]=trace.levels[trace.which[p]];
    indices[p]=first[slot];first[slot]=p;
  }
  const lossLevel=Math.fround(webTheta);
  const lossBasis=losses?location(lossLevel):null;
  if(lossBasis&&Math.abs(lossBasis.remainder)>=.002){
    for(let i=0;i<n;i++){
      const slot=i*(L-1)+lossBasis.cell,p=traceCount+i;
      points[p]=lossLevel;
      indices[p]=first[slot];first[slot]=p;
    }
  }
  const members=Array.from({length:9},()=>[]),mass=new Float64Array(9);
  for(let i=0;i<n;i++)for(let k=0;k<=8;k++)if(w[i*10+k]>0){
    members[k].push(i);mass[k]+=w[i*10+k];
  }
  function coefficient(p,i) {
    if (!Number.isNaN(coeff[p])) return coeff[p];
    const measured=p<traceCount;
    const b=measured?bases[trace.which[p]]:lossBasis;
    const score=measured?trace.scores[p]:Math.fround(1-losses[i]);
    return coeff[p]=(logit(score)-value(i,b))/b.remainder;
  }
  function estimate(i,t,b) {
    const z=value(i,b);
    let a=-Infinity,c=Infinity,pa=-1,pc=-1;
    for(let p=first[i*(L-1)+b.cell];p>=0;p=indices[p]) {
      const level=points[p];
      if(level<=t&&level>a){a=level;pa=p;}
      if(level>=t&&level<c){c=level;pc=p;}
    }
    let residual=0;
    if(pa>=0) {
      const va=coefficient(pa,i);
      residual=pc>=0&&c>a?va+(coefficient(pc,i)-va)*(t-a)/(c-a):va;
    } else if(pc>=0)residual=coefficient(pc,i);
    return probability(z+b.remainder*residual);
  }
  const rows=new Map();
  // Cache aggregates at levels shared by several axes.
  const sp=0,wp=(4*n+7)&~7,fp=wp+w.byteLength,rp=fp+80;
  const memory=new WebAssembly.Memory({initial:Math.ceil((rp+24)/65536)});
  const scores=new Float32Array(memory.buffer,sp,n), sums=new Float64Array(memory.buffer,fp,10);
  new Float64Array(memory.buffer,wp,w.length).set(w);
  let kernel;
  function all(t) {
    if(rows.has(t))return rows.get(t);
    const x=(t-left)/step,j=Math.round(x);
    if(j>=0&&j<L&&Math.abs(x-j)<1e-12)scores.set(matrix.subarray(j*n,(j+1)*n));
    else {
      const b=location(t);
      if(b) for(let i=0;i<n;i++)scores[i]=estimate(i,t,b);
      else if(losses&&Math.abs(t-webTheta)<.01){
        // The old full-chart solve already evaluated the outer point. The
        // end secant transports the tiny difference between root tolerances.
        const edge=t<left?0:L-1, span=webTheta-grid[edge];
        for(let i=0;i<n;i++){
          const z=logit(1-losses[i]);
          scores[i]=Math.abs(span)<1e-8?1-losses[i]:probability(z+(z-logs[i*L+edge])*(t-webTheta)/span);
        }
      } else return null;
    }
    kernel.fold(sp,wp,n,fp);
    const row=sums.slice();rows.set(t,row);return row;
  }
  let axis=8;
  function sample(t){
    // At a non-grid trial root only this axis is needed. Filling its positive
    // members once avoids copying any zero-weight object's interpolation.
    if(t===top||Number.isInteger(t)||t===-3.996)return all(t)[axis]/mass[axis];
    const b=location(t);
    if(!b)throw Error('Unexpected interior root outside the measured grid');
    const ids=members[axis];
    let weighted=0;
    for(let j=0;j<ids.length;j++){
      const i=ids[j];
      weighted+=Math.fround(estimate(i,t,b))*w[i*10+axis];
    }
    return weighted/mass[axis];
  }
  module??=new WebAssembly.Module(refinedSolveBytes());
  kernel=new WebAssembly.Instance(module,{env:{memory,log:Math.log,sample}}).exports;
  const r=new Float64Array(memory.buffer,rp,3);
  const theta=[],status=[],residual=[];
  for(axis=0;axis<=8;axis++){
    if(!mass[axis]){theta.push(null);status.push('absent');residual.push(null);continue;}
    kernel.root(0,L,left,step,top,b0,rp);
    theta.push(Number.isFinite(r[0])?r[0]:null);
    status.push(['interior','lower_tangent','upper_common_slope','unresolved'][r[1]]);
    residual.push(r[2]);
  }
  const thetaTotal=theta[8],atTotal=all(thetaTotal);
  const totalLoss=atTotal?mass[8]-atTotal[8]:0;
  const lossShare=Array.from(mass.slice(0,8),(m,k)=>totalLoss>0?(m-atTotal[k])/totalLoss:null);
  const h=head.map(([c,b])=>Math.fround(c+Math.fround(b*Math.fround(thetaTotal))));
  const publicStar=scale[0]+scale[1]*h.reduce((a,b)=>a+b,0)/h.length;
  return {publicStar,mass:Array.from(mass.slice(0,8)),theta:theta.slice(0,8),thetaTotal,
    status:status.slice(0,8),totalStatus:status[8],residual:residual.slice(0,8),
    totalResidual:residual[8],lossShare};
}
