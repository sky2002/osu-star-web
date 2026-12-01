// Per-note pattern weights.
import {holdContext, ramp, runs} from './md-fine.mjs';

const pop=[0,1,1,2,1,2,2,3,1,2,2,3,2,3,3,4];
const chordSize=[[.97,.025,.004,.001],[.51,.47,.018,.002],
                 [.48,.16,.35,.01],[.34,.41,.20,.05]];
const overlap=[.025,.055,.07,.76];
const cost=Array.from({length:5},(_,prev)=> {
  const rows=Array.from({length:8},()=>new Float64Array(4));
  for (let s=0;s<4;s++) {
    let total=0;
    for (let k=1;k<=4;k++) {
      let w=chordSize[s][k-1];
      if (s===1||s===2) {
        if (prev>=2) w*=k===1?1.65:.55;
        if (prev===1&&k>=2) w*=1.35;
      }
      const both=prev===0?0:prev+k>4?1:overlap[s];
      rows[2*k-2][s]=w*(1-both);
      rows[2*k-1][s]=w*both;
      total+=w;
    }
    for (const row of rows) row[s]=-Math.log(row[s]/total);
  }
  return rows;
});

function phrases(times,masks) {
  const n=times.length, states=new Uint8Array(n), back=new Uint8Array(n*4);
  const cuts=[0], pen=Math.log((1-.025)/(.025/3));
  const history=new Float64Array(8),ordered=new Float64Array(8);
  if(n>1){history.fill(times[1]-times[0]);ordered.fill(times[1]-times[0]);}
  for(let r=1;r<n;r++) {
    const gap=times[r]-times[r-1];
    if(gap>2*(ordered[3]+ordered[4]))cuts.push(r);
    const slot=(r-1)&7,old=history[slot];
    if(old!==gap){
      let j=0;
      while(ordered[j]!==old)j++;
      if(old<gap)while(j<7&&ordered[j+1]<gap){ordered[j]=ordered[j+1];j++;}
      else while(j>0&&ordered[j-1]>gap){ordered[j]=ordered[j-1];j--;}
      ordered[j]=gap;history[slot]=gap;
    }
  }
  cuts.push(n);
  for(let p=1;p<cuts.length;p++) {
    const a=cuts[p-1],b=cuts[p];
    if(b-a<4){states.fill(4,a,b);continue;}
    let prices=cost[0][2*(pop[masks[a]]-1)].slice();
    for(let r=a+1;r<b;r++) {
      const prev=masks[r-1],sym=2*(pop[masks[r]]-1)+Number(!!(prev&masks[r]));
      let best=0;
      for(let j=1;j<4;j++) if(prices[j]<prices[best]) best=j;
      const cut=prices[best]+pen;
      for(let j=0;j<4;j++) {
        back[4*r+j]=prices[j]<=cut?j:best;
        prices[j]=Math.min(prices[j],cut)+cost[pop[prev]][sym][j];
      }
    }
    let best=0;
    for(let j=1;j<4;j++) if(prices[j]<prices[best]) best=j;
    states[b-1]=best;
    for(let r=b-1;r>a;r--) states[r-1]=back[4*r+states[r]];
  }
  return states;
}

export function memberships(notes) {
  const n=notes.length, lanes=[[],[],[],[]], times=[],masks=[], rows=new Int32Array(n);
  for(let i=0;i<n;i++) {
    const [t,c]=notes[i];
    if(!times.length||t!==times.at(-1)){times.push(t);masks.push(0);}
    rows[i]=times.length-1; masks[rows[i]]|=1<<c; lanes[c].push(i);
  }
  const held=notes.map(([t,,e])=>e-t>=94-1e-9);
  const [lock,shield,inverse,full]=holdContext(notes,lanes,held);
  const unlocked=held.map((x,i)=>!x && !lock[i]);
  const vibr95=new Float64Array(n),vibr110=new Float64Array(n),anchor=new Float64Array(n);
  for(const lane of lanes) {
    const e95=[0],e110=[0],ea=[0];
    for(let j=1;j<lane.length;j++) {
      const i=lane[j],k=lane[j-1],g=notes[i][0]-notes[k][0];
      const use=Number(unlocked[i]&&unlocked[k]);
      e95.push(use*(1-ramp(g,88,102)));
      e110.push(use*(1-ramp(g,102,118)));
      ea.push(use*ramp(g,88,102)*(1-ramp(g,180,220)));
    }
    runs(lane,e95,4,vibr95); runs(lane,e110,4,vibr110); runs(lane,ea,3,anchor);
  }
  const states=phrases(times,masks);
  // Two additional SIMD lanes hold the unweighted chart curve and padding.
  const result=new Float64Array(n*10);
  for(let i=0;i<n;i++) {
    const r=rows[i],prev=r?masks[r-1]:0, g=r?times[r]-times[r-1]:Infinity;
    const same=Number(!!(prev&(1<<notes[i][1]))),rice=Number(!held[i]);
    const fast=(1-ramp(g,125,175))*rice;
    const flow=fast*(1-same*(1-ramp(g,160,200))*(1-lock[i]));
    const offset=10*i;
    result[offset]=same*unlocked[i]*(1-ramp(g,180,230))*(1-vibr95[i]);
    result[offset+1]=vibr110[i];
    result[offset+2]=anchor[i]*(1-vibr95[i]);
    result[offset+3]=flow*(states[r]===0&&pop[masks[r]]===1&&!same);
    result[offset+4]=flow*(states[r]===1||states[r]===2);
    result[offset+5]=1-(1-inverse[i])*(1-full[i]);
    result[offset+6]=held[i]*(1-inverse[i])*(1-full[i]);
    result[offset+7]=1-(1-lock[i])*(1-shield[i]);
    result[offset+8]=1;
  }
  return result;
}
