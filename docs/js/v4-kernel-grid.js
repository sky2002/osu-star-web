import {sampleTrace} from './md-samples.js';
// Each coarse interval bounds individual expected loss before averaging.
// The target branch always follows the original first-crossing grid convention.
import {checkpoint} from './task-control.js';
const target=.96, round=Math.fround, cap=1.000001;
function logitEnvelope(a,b,start,n,extent) {
  let lo=Infinity,hi=-Infinity,m=0;
  for(let k=start;k<start+n;k++){
    lo=Math.min(lo,b[k]);hi=Math.max(hi,b[k]);
    m=Math.max(m,Math.abs(a[k])+extent*Math.abs(b[k]));
  }
  return {range:hi-lo,roundoff:m*2**-21+1e-42};
}
function anchorIndices(last) {
  const anchors=[0];
  for(let j=4;j<last;j+=4) anchors.push(j);
  if(anchors.at(-1)!==last-1) anchors.push(last-1);
  return anchors;
}
export function gridRootEngine(grid,top,scorer,readLevels,cancel,mode,stats) {
  const n=scorer.n,last=grid.length-1,anchors=anchorIndices(last);
  const coarse=[...anchors,last], rows=grid.map(()=>null);
  const extent=Math.max(...grid.map(Math.abs)), widths=new Float64Array(n), noise=new Float64Array(n);
  const {Ap,Bp,Ar,Br}=scorer.outputs;
  if(mode==='exact') for(let i=0;i<n;i++) {
    const p=logitEnvelope(Ap,Bp,i*402,402,extent),j=scorer.which[i];
    const q=j<0?{range:0,roundoff:0}:logitEnvelope(Ar,Br,j*602,602,extent);
    widths[i]=(p.range+q.range)**2/32;
    noise[i]=4*(p.roundoff+q.roundoff);
  }
  const lossBounds=new Map(), rootRows=new Map();
  const samples=sampleTrace(grid,n);
  let approximation;
  async function fill() {
    if(mode==='recurrence'){
      approximation=await scorer.progression(grid,cancel);
      return;
    }
    const scores=await readLevels(coarse.map(j=>grid[j]));
    for(let q=0;q<coarse.length;q++){
      const j=coarse[q];rows[j]={scores:scores.subarray(q*n,(q+1)*n),complete:true};
    }
    if(stats) stats.gridAt+=coarse.length*n;
  }
  function bound(a,b) {
    if(lossBounds.has(a)) return lossBounds.get(a);
    const out=new Float64Array(n),d2=(grid[b]-grid[a])**2;
    for(let i=0;i<n;i++){
      const l=Math.max(0,cap-Math.max(rows[a].scores[i],rows[b].scores[i])-1e-7);
      out[i]=l*Math.exp(-widths[i]*d2-noise[i])-1e-7;
    }
    lossBounds.set(a,out);return out;
  }
  function dynamic(t) {
    t=round(t);
    const j=grid.findIndex(x=>round(x)===t);
    if(j>=0 && rows[j]) return rows[j];
    if(!rootRows.has(t)) {
      let scores;
      if(rootRows.size>=8) {const old=rootRows.keys().next().value;scores=rootRows.get(old).scores;rootRows.delete(old);}
      else scores=new Float32Array(n);
      scores.fill(NaN);rootRows.set(t,{scores,complete:false});
    }
    return rootRows.get(t);
  }
  function aggregate(from,to,weights) {
    if(from===to) return null;
    let total=0,ids=null;
    if(weights){
      ids=[];
      for(let i=from;i<to;i++) if(weights[i]>0){ids.push(i);total+=weights[i];}
    } else total=to-from;
    if(!total) return null;
    const num=ids?ids.length:to-from;
    function mean(row) {
      let sum=0;
      if(ids) for(let j=0;j<num;j++){const i=ids[j];sum+=weights[i]*row[i];}
      else for(let i=from;i<to;i++) sum+=row[i];
      return sum/total;
    }
    async function evaluate(row,t,field) {
      if(!row.complete) {
        const level=samples.level(t);
        let count=0;
        for(let j=0;j<num;j++){
          if(cancel && !(j%256)) await checkpoint(cancel);
          const i=ids?ids[j]:from+j;
          if(Number.isNaN(row.scores[i])) {row.scores[i]=samples.at(scorer,i,t,level);count++;}
        }
        if(!ids && from===0 && to===n) row.complete=true;
        if(stats) stats[field]+=count;
      }
      const value=mean(row.scores);
      if(!Number.isFinite(value)) throw Error('读数异常');
      return value;
    }
    const fixed=new Float64Array(grid.length).fill(NaN);
    async function atGrid(j) {
      if(Number.isFinite(fixed[j])) return fixed[j];
      rows[j]??={scores:new Float32Array(n).fill(NaN),complete:false};
      return fixed[j]=await evaluate(rows[j],round(grid[j]),'gridAt');
    }
    async function at(t) { return evaluate(dynamic(t),round(t),'refineAt'); }
    function approximate(j){return mean(approximation.subarray(j*n,(j+1)*n));}
    return {fixed,atGrid,at,approximate,excluded(a,b){return cap-mean(bound(a,b))<target;}};
  }
  const solve=(data,u,hint)=>solveGridRoot(data,grid,top,u,hint,mode,stats);
  return {fill,rows,aggregate,solve,dynamic,samples,get matrix(){return approximation;}};
}
export async function solveGridRoot(data,grid,top,u,hint,mode,stats) {
    const last=grid.length-1,anchors=anchorIndices(last);
    if(!data) return {theta:null,flag:''};
    if(stats) stats.roots++;
    const {atGrid,at}=data;
    const high=async()=>({theta:top+Math.max(Math.log(Math.max(1-await atGrid(last),1e-12))-Math.log(1-target),0)/u,flag:'extrap_high'});
    const bottom=await atGrid(0);
    if(bottom>=target) {
      const slope=Math.max(((await at(grid[0]+.004))-bottom)/.004,.01);
      return {theta:grid[0]-(bottom-target)/slope,flag:'extrap_low'};
    }
    let k=last;
    if(mode==='recurrence') {
      for(let j=1;j<last;j++){
        const value=data.approximate(j);
        // The unrounded and reference logits differ by < 8e-6 per outcome
        // under the +/-64 input envelope. Joint probability TV and f32
        // output rounding fit inside 1e-4, including both ends of a hold.
        const crossing=value>target+.0001 || (!(value<target-.0001) && await atGrid(j)>=target);
        if(crossing){k=j;break;}
        if(stats) stats.excludedNodes++;
      }
    }
    else for(let q=1;q<anchors.length;q++) {
      const a=anchors[q-1],b=anchors[q];
      const fb=await atGrid(b);
      if(stats) stats.coarseNodes++;
      if(fb<target && (mode==='coarse'||data.excluded(a,b))){
        if(stats) stats.excludedNodes+=b-a-1;
        continue;
      }
      // Safe warm-start upper bound. A positive hint restricts the right
      // endpoint without discarding any earlier, possibly transient crossing.
      let stop=b;
      if(hint?.k>a && hint.k<b && await atGrid(hint.k)>=target) stop=hint.k;
      if(mode==='coarse'){k=b;break;}
      for(let j=a+1;j<=stop;j++){
        if(stats) stats.checkedNodes++;
        if(await atGrid(j)>=target){k=j;break;}
      }
      if(k!==last) break;
    }
    if(k===last) return high();
    const lowIndex=mode==='coarse'?anchors[anchors.indexOf(k)-1]:k-1;
    if(grid[lowIndex]>=top) return high();
    let lo=grid[lowIndex],hi=grid[k],flo=(await atGrid(lowIndex))-target,fhi=(await atGrid(k))-target;
    let theta=lo;
    if(mode==='coarse' && hint?.theta>lo && hint.theta<hi){
      const warm=hint.theta,fw=(await at(warm))-target;
      if(stats) stats.hotStarts++;
      if(fw>=0){hi=warm;fhi=fw;}else{lo=warm;flo=fw;}
    }
    for(let j=0;j<(mode==='coarse'?4:8);j++) {
      const dx=Math.max(hi-lo,1e-16),dy=Math.max(fhi-flo,1e-16);
      theta=lo-flo*dx/dy;
      const f=(await at(theta))-target;
      if(Math.abs(f)<=(mode==='coarse'?5e-7:2e-6)*dy/dx) break;
      if(f>=0){hi=theta;fhi=f;}else{lo=theta;flo=f;}
    }
    if(hint){hint.k=k;hint.theta=theta;}
    return theta>top?high():{theta,flag:''};
}

