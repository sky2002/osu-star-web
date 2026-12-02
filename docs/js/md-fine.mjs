/** Four-key geometry in playback milliseconds. Both local modules are dependency-free. */
import {communitySorted} from "./community_geometry.mjs";
export const CHANNELS = Object.freeze([
  "jack_sparse_chord", "jack_anchor_slow", "jack_anchor_long", "jack_chord_low",
  "jack_chord_mid", "jack_chord_high", "jack_vibro_110", "tech_minijack_flow",
  "tech_roll_stair", "ln_inverse_or_hold", "ln_lock_shield", "ln_release_open",
  "stream_pure", "chordstream_all", "ln_density_chord", "timing_irregularity",
]);
const counts = [0,1,1,2,1,2,2,3,1,2,2,3,2,3,3,4];
const zeros = (n) => new Float64Array(n);
const sum = (v) => v.reduce((a,b) => a+b, 0);
function ramp(x, low, high) {
  if (x <= low) return 0;
  if (x >= high) return 1;
  const u = (x-low)/(high-low);
  return u*u*(3-2*u);
}
function bisect(arr, x, right=false) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = Math.floor((lo+hi)/2);
    if (arr[mid] < x || (right && arr[mid] === x)) lo = mid+1;
    else hi = mid;
  }
  return lo;
}
const compare = (a,b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2];
function canonical(notes, rate) {
  if (!(Number.isFinite(rate) && rate>0)) throw Error("Expected a finite positive clock rate");
  let first = Infinity;
  for (const [s,c,e] of notes) {
    if (!(Number.isFinite(s) && Number.isFinite(e) && e>=s && Number.isInteger(c) && c>=0 && c<4))
      throw Error("Expected finite [start, lane 0..3, end>=start]");
    first = Math.min(first,s);
  }
  function ticks(ms) {
    const relative = (ms-first)*1e6;
    if (relative>Number.MAX_SAFE_INTEGER) throw Error("The chart exceeds exact integer nanosecond range");
    return Math.floor(relative+.5)/1e6/rate;
  }
  const direct = notes.map(([s,c,e]) => [ticks(s),c,ticks(e)]).sort(compare);
  // Reversing the distinct lanes within a chord gives the sorted
  // mirror order. Only materialize that orientation if it sorts first.
  let useMirror=false, decided=false, duplicates=false;
  for(let a=0;a<direct.length;){
    let b=a+1;
    while(b<direct.length&&direct[b][0]===direct[a][0]){
      if(direct[b][1]===direct[b-1][1])duplicates=true;
      b++;
    }
    if(!decided&&!duplicates)for(let i=a;i<b;i++){
      const other=direct[b-1-(i-a)],d=direct[i][1]-(3-other[1])||direct[i][2]-other[2];
      if(d){decided=true;useMirror=d>0;break;}
    }
    a=b;
  }
  if(duplicates){
    const mirror=direct.map(([s,c,e])=>[s,3-c,e]).sort(compare);
    for(let i=0;i<direct.length;i++){const d=compare(direct[i],mirror[i]);if(d)return d<0?direct:mirror;}
    return direct;
  }
  if(useMirror){
    for(let a=0;a<direct.length;){
      let b=a+1;
      while(b<direct.length&&direct[b][0]===direct[a][0])b++;
      for(let i=a,j=b-1;i<j;i++,j--){const tmp=direct[i];direct[i]=direct[j];direct[j]=tmp;}
      for(let i=a;i<b;i++)direct[i][1]=3-direct[i][1];
      a=b;
    }
  }
  return direct;
}
function runs(ids, edges, length, dest) {
  for (let j=length-1; j<ids.length; j++) {
    let w = 1;
    for (let h=j-length+2; h<=j; h++) w = Math.min(w,edges[h]);
    if (w) for (let h=j-length+1; h<=j; h++) dest[ids[h]] = Math.max(dest[ids[h]],w);
  }
}
function holdContext(notes, lanes, held) {
  const heads=[], tails=[], endpoints=[];
  for (const ids of lanes) {
    const starts=[], ends=[];
    for (const i of ids) if (held[i]) {
      starts.push(notes[i][0]);
      ends.push(notes[i][2]);
    }
    ends.sort((a,b)=>a-b);
    heads.push(starts); tails.push(ends); endpoints.push(starts.concat(ends).sort((a,b)=>a-b));
  }
  const lock=zeros(notes.length), shield=zeros(notes.length), inverse=zeros(notes.length), full=zeros(notes.length);
  for (let c=0;c<lanes.length;c++) {
    const ids=lanes[c], adjacent=c^1;
    const otherHeads=heads[adjacent], otherTails=tails[adjacent], ends=endpoints[c];
    let prevTail=-Infinity, down=0, up=0, endpoint=0;
    for (let j=0;j<ids.length;j++) {
      const i=ids[j], t=notes[i][0], e=notes[i][2];
      if (held[i]) {
        const next = j+1<ids.length ? notes[ids[j+1]][0] : Infinity;
        inverse[i] = 1-ramp(Math.min(t-prevTail,next-e),80,150);
        let other = 0;
        for (let k=0;k<4;k++) if (k!==c && bisect(heads[k],e-1,true)>bisect(tails[k],e-1)) other++;
        full[i] = ramp(other,1,2); prevTail = e;
      } else {
        while(down<otherHeads.length && otherHeads[down]<=t-42)down++;
        while(up<otherTails.length && otherTails[up]<t+42)up++;
        lock[i]=Number(down>up);
        if (ends.length) {
          while(endpoint<ends.length && ends[endpoint]<t)endpoint++;
          const dist = Math.min(endpoint ? t-ends[endpoint-1] : Infinity,
            endpoint<ends.length ? ends[endpoint]-t : Infinity);
          shield[i] = 1-ramp(dist,0,150);
        }
      }
    }
  }
  return [lock,shield,inverse,full];
}
function rollsAndBullets(times, masks) {
  const rolls=zeros(times.length), bullets=new Float64Array(times.length*4);
  const single=masks.map(m=>counts[m]===1 ? 31-Math.clz32(m) : -10);
  for (let r=3;r<times.length;r++) {
    const u=single[r-2]-single[r-3], v=single[r-1]-single[r-2], w=single[r]-single[r-1];
    if (Math.abs(u)===1 && Math.abs(v)===1 && Math.abs(w)===1 && Number(u!==v)+Number(v!==w)<=1) {
      const g = Math.max(times[r]-times[r-1],times[r-1]-times[r-2],times[r-2]-times[r-3]);
      const value = 1-ramp(g,145,175);
      for (let k=r-3;k<=r;k++) rolls[k] = Math.max(rolls[k],value);
    }
  }
  for (const side of [0,2]) {
    let before=-1,prev=-1,r=-1;
    for (let next=0;next<times.length;next++) {
      const nextMask=(masks[next]>>side)&3;
      if(!nextMask)continue;
      const m=(masks[r]>>side)&3;
      if (before>=0 && (m===1 || m===2) && m===((masks[prev]>>side)&3)
          && m!==((masks[before]>>side)&3) && m!==nextMask) {
        const g=times[r]-times[prev];
        const flank=Math.max(times[prev]-times[before],times[next]-times[r]);
        bullets[4*r+side+m-1]=ramp(g,65,75)*(1-ramp(g,125,140))*(1-ramp(flank,250,350));
      }
      before=prev;prev=r;r=next;
    }
  }
  return [rolls,bullets];
}
function dot(f, keys, row) {
  if (keys.length!==row.length) throw Error("Model coefficient/feature length mismatch");
  let v=0;
  for (let j=0;j<keys.length;j++) {
    if (!(keys[j] in f)) throw Error("Unknown model input "+keys[j]);
    v += row[j]*f[keys[j]];
  }
  return v;
}
function classification(f, spec) {
  const {features:keys, coef, intercept, classes}=spec;
  const scores=coef.map((row,i)=>intercept[i]+dot(f,keys,row));
  const order=classes.map((_,i)=>i).sort((a,b)=>scores[b]-scores[a]), first=order[0];
  const p=scores.map(s=>Math.exp(s-scores[first])), total=sum(p);
  const reasons=[];
  if (order.length>1) {
    const second=order[1];
    const terms=keys.map((k,j)=>[k,(coef[first][j]-coef[second][j])*f[k]]);
    for (const [k,v] of terms.sort((a,b)=>b[1]-a[1]).slice(0,3)) if(v>0) reasons.push(k);
  }
  return {label:classes[first], probabilities:Object.fromEntries(classes.map((c,i)=>[c,p[i]/total])),reasons};
}
function predict(f, model) {
  const causes=["tech_minijack_flow","tech_roll_stair","timing_irregularity"].filter((k,i)=>f[k]>=[.015,.10,.10][i]);
  const tech={rule:causes.length>=2 ? "tech" : "other",reasons:causes};
  let volatility={v_j:null,label:"unfitted"};
  if (model) {
    for (const k of ["tech","subtype"]) if (model[k]) tech[k]=classification(f,model[k]);
    if (model.volatility) {
      const {features,coef,intercept,cutoffs:[low,high]}=model.volatility;
      const v=intercept+dot(f,features,coef);
      volatility={v_j:v,label:v<=low ? "stable" : v>=high ? "volatile" : "typical"};
    }
  }
  return {tech,volatility};
}

function localWinner(mass, heads, tails, lnHeads, mode) {
  const demand = 1+ramp(lnHeads+tails,0,14);
  let winner=0, best=0;
  for (let j=0;j<mass.length;j++) {
    let value=mass[j], support=heads, weight=1;
    if (mode==="object") {
      if (j===11) value=Math.max(0,lnHeads-mass[9]);
    } else if (mode==="support") {
      if (j===9 || j===14) {support=lnHeads; weight=demand;}
      if (j===10) {support=Math.max(0,heads-lnHeads); weight=demand;}
      if (j===11) {support=tails; weight=demand;}
    } else { throw new Error("Unknown highlight method "+mode); }
    const score=weight*value/(1+support);
    if (score>best) {winner=j; best=score;}
  }
  return [best>0 ? CHANNELS[winner] : "none",best];
}

export function analyze(input, rate=1, model=null, mode="chart_gate") {
  return describe(canonical(input,rate), model, mode);
}

function describe(notes, model, mode, visit) {
  const n=notes.length;
  const rows=[], times=[], masks=[], lanes=[[],[],[],[]];
  for (let i=0;i<n;i++) {
    const [t,c]=notes[i];
    if (!times.length || t!==times.at(-1)) {times.push(t); masks.push(0);}
    const r=times.length-1;
    masks[r] |= 1<<c; rows.push(r); lanes[c].push(i);
  }
  const held=notes.map(([t,c,e])=>e-t>=94-1e-9);
  const [lock,shield,inverse,full]=holdContext(notes,lanes,held);
  const free=held.map((v,i)=>!v && !lock[i]);
  const vib=zeros(n), slow=zeros(n), anchor=zeros(n);
  for (const ids of lanes) {
    const vedge=[0], sedge=[0], aedge=[0];
    for (let j=1;j<ids.length;j++){
      const a=ids[j-1], b=ids[j], g=notes[b][0]-notes[a][0];
      const eligible=free[a] && free[b] && g>0, gate=eligible*(1-ramp(g,290,350));
      vedge.push(eligible*(1-ramp(g,102,118)));
      sedge.push(gate*ramp(g,180,220)); aedge.push(gate*ramp(g,102,118));
    }
    runs(ids,vedge,4,vib); runs(ids,sedge,3,slow); runs(ids,aedge,3,anchor);
  }
  const [rolls,bullets]=rollsAndBullets(times,masks);
  const gaps=times.map((t,r)=>r ? t-times[r-1] : Infinity), irregular=zeros(times.length);
  for (let r=2;r<times.length;r++) {
    const a=gaps[r-1], b=gaps[r], u=Math.abs(Math.log(b/a));
    irregular[r]=ramp(Math.min(u,Math.abs(u-Math.log(2))),Math.log(1.10),Math.log(1.25))*(1-ramp(Math.max(a,b),250,350));
  }
  const duration=notes.reduce((d,[t,c,e])=>Math.max(d,e),0);
  const bins=n ? Math.ceil(duration/1000)+1 : 0, width=CHANNELS.length;
  const masses=visit ? null : Array.from({length:bins},()=>zeros(width));
  const heads=zeros(bins), actions=zeros(bins), lnEvents=zeros(bins);
  const lnHeads=zeros(bins), tails=zeros(bins);
  function count(k,weight,head,held) {
    actions[k]+=weight;
    if(head){heads[k]+=weight;if(held){lnEvents[k]+=weight;lnHeads[k]+=weight;}}
    else{lnEvents[k]+=weight;tails[k]+=weight;}
  }
  for(let i=0;i<n;i++){
    const [t,,e]=notes[i], h=held[i], x=t/1000, a=Math.floor(x),f=x-a;
    count(a,1-f,true,h);if(f&&a+1<bins)count(a+1,f,true,h);
    if(h){const y=e/1000,b=Math.floor(y),g=y-b;
      count(b,1-g,false,true);if(g&&b+1<bins)count(b+1,g,false,true);}
  }
  const sums=zeros(width), sizes=masks.map(m=>counts[m]);
  for (let i=0;i<n;i++) {
    const [t,c,e]=notes[i], r=rows[i], h=held[i];
    const size=sizes[r], prev=r ? masks[r-1] : 0, psize=r ? sizes[r-1] : 0;
    const repeated=Boolean(prev & (1<<c)), pure=free[i] && shield[i]===0, g=gaps[r];
    const jack=repeated*free[i]*(1-vib[i])*(1-ramp(g,300,360)), chord=jack*(Math.max(size,psize)>=2);
    const onsetSize=.5*(size+psize), high=ramp(onsetSize,2,2.75), low=1-ramp(onsetSize,1.5,2);
    const flow=pure*!(prev & masks[r])*(1-ramp(g,145,210)), spot=t/1000, a=Math.floor(spot),f=spot-a;
    const nearby=(1-f)*lnEvents[a]+(f&&a+1<bins?f*lnEvents[a+1]:0), release=h*(1-inverse[i])*(1-full[i]);
    const values=[
      chord*ramp(g,180,230),slow[i]*(1-vib[i]),anchor[i]*(1-vib[i]),
      chord*low,chord*(1-low-high),chord*high,vib[i],bullets[4*r+c]*pure,
      rolls[r]*pure,1-(1-inverse[i])*(1-full[i]),1-(1-lock[i])*(1-shield[i]),release,
      flow*(size===1 && psize===1),flow*(size>1 || psize>1),h*ramp(nearby,8,14)*(size===1?.5:1),irregular[r]*pure,
    ];
    if (visit) {
      visit(i, values, masks[r], r ? gaps[r] : null);
      continue;
    }
    for (let j=0;j<width;j++) sums[j]+=values[j];
    for(let j=0;j<width;j++)if(values[j]&&j!==11){
      masses[a][j]+=(1-f)*values[j];
      if(f&&a+1<bins)masses[a+1][j]+=f*values[j];
    }
    if(release){const y=e/1000,b=Math.floor(y),g=y-b;
      masses[b][11]+=(1-g)*release;
      if(g&&b+1<bins)masses[b+1][11]+=g*release;
    }
  }
  if (visit) return;
  const features=Object.fromEntries(CHANNELS.map((k,j)=>[k,sums[j]/Math.max(n,1)]));
  const timeline=[], activeLabels=[], mixtures=[];
  const chartHoldShare=sum(held)/Math.max(1,n);
  const sustained=lnHeads.map((v,k)=>v>=4 && v>=.5*heads[k]);
  const quantiles=new Map([7,8,6,13].map(j=>[j,[]]));
  for (let k=0;k<masses.length && k*1000<=duration;k++) {
    const mass=masses[k];
    let j=0;
    for (let a=1;a<width;a++) if (mass[a]>mass[j]) j=a;
    const label=mass[j]>0 ? CHANNELS[j] : "none";
    let localMode=mode;
    if (mode==="chart_gate" || mode==="segment_gate") {
      const enabled=chartHoldShare>=.30 || (mode==="segment_gate" && k>0 && k<bins-1 &&
        sustained[k-1] && sustained[k] && sustained[k+1]);
      localMode=enabled ? "support" : "legacy";
    }
    const [winner,strength]=localMode==="legacy" ? [label,mass[j]/(1+actions[k])] :
      localWinner(mass,heads[k],tails[k],lnHeads[k],localMode);
    timeline.push({time_ms:1000*k,label:winner,strength});
    if (label!=="none") activeLabels.push(label);
    if (actions[k]>0) {
      for (const [col,values] of quantiles) values.push(mass[col]/(1+actions[k]));
      const atoms=[sum(mass.slice(3,6)),mass[6],mass[2],mass[12],mass[13],sum(mass.slice(9,12))];
      const total=sum(atoms);
      if (total) mixtures.push(-sum(atoms.filter(x=>x>0).map(x=>x/total*Math.log(x/total)))/Math.log(6));
    }
  }
  for (const [col,values] of quantiles) {
    values.sort((a,b)=>a-b);
    const pos=Math.max(0,values.length-1)*.9, lo=Math.floor(pos);
    features[CHANNELS[col]+"_p90"]=values.length ? values[lo]+(pos-lo)*(values[Math.ceil(pos)]-values[lo]) : 0;
  }
  const hist=new Array(7).fill(0), cuts=[-.75,-.375,-.125,.125,.375,.75];
  for (let r=2;r<times.length;r++) {
    const a=gaps[r-1], b=gaps[r];
    if (Math.max(a,b)<=350) hist[bisect(cuts,Math.log2(b/a))]++;
  }
  const pairs=sum(hist);
  features.ioi_ratio_entropy=-sum(hist.filter(x=>x>0).map(x=>x/pairs*Math.log(x/pairs)))/Math.log(7);
  features.mix_entropy=sum(mixtures)/Math.max(1,mixtures.length);
  const dur=duration/1000, nps=n/Math.max(dur,1);
  let changes=0;
  for (let j=1;j<activeLabels.length;j++) if(activeLabels[j]!==activeLabels[j-1]) changes++;
  Object.assign(features,{nps,ln_frac:sum(held)/Math.max(1,n),
    switch_rate:changes/Math.max(1,activeLabels.length-1),peak_nps:heads.reduce((a,b)=>Math.max(a,b),0),
    duration_s:dur,n_obj:n,log_n_obj:Math.log1p(n),log_duration_s:Math.log(Math.max(1,dur)),log_nps_real:Math.log1p(nps)});
  const community_features=communitySorted(notes);
  const extended={...features,...community_features}, community={};
  for (const key of ["ln6","tech3"]) {
    if (model && model[key]) community[key]=classification(extended,model[key]);
  }
  return {features,timeline,...predict(features,model),community_features,community};
}

export {holdContext, ramp, runs};

/** Source [onset ms, physical lane, release ms]. The window uses playback ms. */
export function extractNotePatterns(physicalEvents, rate, windowStartMs, windowEndMs) {
  if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(windowStartMs) ||
      !Number.isFinite(windowEndMs) || windowEndMs < windowStartMs) {
    throw new RangeError('无效的倍速或时间范围');
  }
  if (!physicalEvents.length) return [];
  let first = Infinity, last = -Infinity;
  for (const [start, col, end] of physicalEvents) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
        !Number.isInteger(col) || col < 0 || col > 3) throw new RangeError('无效的音符');
    first = Math.min(first, start);
    last = Math.max(last, end);
  }
  // The segment reader rounds playback milliseconds to six decimal places.
  // Its right edge is open, except for the last segment of the chart.
  const tick = ms => Math.round(ms * 1e6);
  const left = tick(windowStartMs), right = tick(windowEndMs), closed = tick(last / rate) <= right;
  const relative = ms => Math.floor((ms - first) * 1e6 + .5) / 1e6 / rate;
  const notes = physicalEvents.map(([start,col,end], id) => [relative(start),col,relative(end),id]).sort(compare);
  const previous = [null,null,null,null], result = [];
  // Rhythm irregularity is a modifier. Ties prefer a specific fingering to general flow.
  const priority = [6,9,10,14,0,5,4,3,7,2,1,8,12,13,11];
  const groups = ['chord','anchor','anchor','chord','chord','chord','vibro','anchor',
    'stream','hold','hold','release','stream','chordstream','hold'];
  describe(notes, null, null, (i, values, mask, rowIoiMs) => {
    const [,col,,sourceIndex] = notes[i];
    const [start,,end] = physicalEvents[sourceIndex];
    const startMs = start / rate, endMs = end > start ? end / rate : null;
    const prior = previous[col];
    previous[col] = startMs;
    const onset = tick(startMs);
    if (tick(endMs ?? startMs) < left || onset > right || (!closed && onset === right)) return;
    let crossIoiMs = null;
    if (mask & ~(1 << col)) crossIoiMs = 0;
    else for (let c = 0; c < 4; c++) {
      if (c !== col && previous[c] !== null) {
        const gap = startMs - previous[c];
        if (crossIoiMs === null || gap < crossIoiMs) crossIoiMs = gap;
      }
    }
    let winner = -1;
    for (const channel of priority) {
      if (values[channel] > (winner < 0 ? 0 : values[winner])) winner = channel;
    }
    const ioiMs = prior === null ? null : startMs - prior;
    result.push({ sourceIndex, col, startMs, endMs, ioiMs, crossIoiMs, rowIoiMs,
      bpm: ioiMs > 0 ? 15000 / ioiMs : null, crossBpm: crossIoiMs > 0 ? 15000 / crossIoiMs : null,
      primaryChannel: winner < 0 ? null : CHANNELS[winner], group: groups[winner] ?? 'release',
      channels: Object.fromEntries(CHANNELS.map((name, j) => [name, values[j]])) });
  });
  return result;
}
