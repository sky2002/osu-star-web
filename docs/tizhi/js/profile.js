/* Player-side accuracy is expressed in percentage points, time in UTC milliseconds. */
(() => {
  "use strict";
  const TZ = globalThis.TZ ||= {};
  const names = ["常规多押叠", "振指", "长锚", "乱", "切", "反面全按", "开放松手", "锁指"];
  const day = 86400000, fortnight = 14 * day;
  const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
  const sum = a => a.reduce((s,v) => s+v, 0);
  function quantile(values, q) {
    const pos = (values.length-1)*q, i = Math.floor(pos);
    return values[i] + (pos-i)*((values[i+1] ?? values[i])-values[i]);
  }
  function slope(star, rate) {
    const c = TZ.ladder.curves[rate > 1.25 ? "dt" : "nomod"];
    const x = Math.min(c.u_hi, Math.max(c.u_lo, star)), xs = c.knots_x, ys = c.knots_y;
    if (c.form === "quad") return Math.exp(c.coef[0]+c.coef[1]*x+c.coef[2]*x*x);
    if (x <= xs[0]) return Math.exp(ys[0]);
    let i = 1;
    while (i < xs.length && x > xs[i]) i++;
    if (i === xs.length) return Math.exp(ys[i-1]);
    return Math.exp(ys[i-1]+(ys[i]-ys[i-1])*(x-xs[i-1])/(xs[i]-xs[i-1]));
  }
  function playLevel(star, acc, rate) {
    const p = TZ.ladder;
    return star+p.star_b*Math.log((1-.96+p.eps)/(1-acc/100+p.eps))/slope(star,rate);
  }
  function expected(level, star, rate) {
    const p = TZ.ladder;
    const loss = (1-.96+p.eps)*Math.exp(-(level-star)*slope(star,rate)/p.star_b);
    return Math.max(0,Math.min(100,(1+p.eps-loss)*100));
  }
  function readings(rows) {
    const ordered = rows.slice().sort((a,b) => a.v-b.v || a.cens-b.cens);
    let survival = 1;
    const q = [], targets = [.1,.5,.9];
    for (let i=0; i<ordered.length; i++) {
      if (ordered[i].cens) continue;
      survival *= 1-1/(ordered.length-i);
      while (q.length<3 && survival <= 1-targets[q.length]+1e-12) q.push(ordered[i].v);
    }
    return {q, last: ordered.at(-1).v};
  }
  function recent(rows) {
    if (rows.length <= 20) return rows;
    const cutoff = Math.min(rows.at(-1).at-60*day, rows.at(-20).at);
    return rows.filter(r=>r.at>=cutoff);
  }
  function typical(rows) {
    const n = rows.length, censored = rows.filter(r=>r.cens).length;
    const out = {typical:null, lo:null, hi:null, lowerBound:false, loBound:false,
      predLo:null, predHi:null, censored,n};
    if (n<3) return out;
    const {q,last} = readings(rows);
    const median = q[1] ?? last, lo = q[0] ?? last, frac = censored/n;
    let center = median;
    if (q.length>=2 && !(n>=10 && frac>=.5)) {
      const sample = [];
      for (let i=n-1; i>=0 && sample.length<5; i--) {
        const r=rows[i], acc=Math.round(r.acc*100)/100;
        if (acc>=TZ.ladder.reverse.unreliable_below && acc<99)
          sample.push(playLevel(r.star,acc,r.rate));
      }
      if (sample.length) center = frac*median+(1-frac)*sum(sample)/sample.length;
    }
    const effective=n-censored;
    const width=Math.max(.64,Math.abs(center-lo),Math.abs((q[2]??center)-center))
      * Math.sqrt((Math.max(2,effective)+1)/Math.max(1,effective-1));
    return {...out, typical:center, lo, hi:q[2]??null, lowerBound:q.length<2, loBound:!q.length,
      predLo:center-width, predHi:q.length<3?null:center+width};
  }
  function peakUnits(rows) {
    const days = new Map(), units=[];
    for (const r of rows) {
      const k=Math.floor(r.at/day);
      if (!days.has(k)) days.set(k,[]);
      days.get(k).push(r);
    }
    let pooled=[], first;
    for (const [k,batch] of days) {
      if (batch.length>=10) {units.push({key:"d"+k,batch}); pooled=[]; continue;}
      if (pooled.length && k-first>=7) pooled=[];
      if (!pooled.length) first=k;
      pooled=pooled.concat(batch);
      if (pooled.length>=10) {units.push({key:"p"+first,batch:pooled}); pooled=[];}
    }
    if (units.length<3) {
      units.length=0;
      for (let i=0;i+10<=rows.length;i+=20) units.push({key:"b"+i/20,batch:rows.slice(i,i+20)});
    }
    return units.sort((a,b)=>cmp(a.key,b.key)).map(u=>u.batch);
  }
  function peak(rows, level) {
    const units=peakUnits(rows);
    if (units.length<3) return {peak:null,peakBound:false,peakN:0,peakReason:"至少需要三个可比较的时段"};
    const halves=units.map(batch=>[0,1].map(h=>{
      const part=batch.filter((_,i)=>i%2===h), {q,last}=readings(part);
      const value=q[1]??last;
      const deviations=part.filter(r=>!r.cens).map(r=>Math.abs(r.v-value)).sort((a,b)=>a-b);
      const se=1.2533*Math.max(.1,1.4826*(deviations.length?quantile(deviations,.5):0))/Math.sqrt(Math.max(1,deviations.length));
      return {value,bound:q.length<2,criterion:value-2*se,eligible:part.some(r=>value<=r.star+1)};
    }));
    const selected=[0,1].map(h=>{
      const eligible=halves.some(pair=>pair[h].eligible);
      let best=-Infinity,index=0;
      halves.forEach((pair,i)=>{
        if ((!eligible || pair[h].eligible) && pair[h].criterion>best) {
          best=pair[h].criterion; index=i;
        }
      });
      return index;
    });
    const [a,b]=selected, one=halves[a][1],two=halves[b][0];
    const value=(one.value+two.value)/2, useTypical=level.typical>value;
    return {peak:useTypical?level.typical:value,peakBound:useTypical?level.lowerBound:one.bound||two.bound,
      peakN:useTypical?level.n:units[a].length+(a===b?0:units[b].length),
      peakReason:useTypical?"近期常态高于分段估计，按常态显示":"用每个时段的一半成绩选段，再用另一半评分"};
  }

  // Inverse Mills ratio, using a continued fraction in the tail.
  function mills(z) {
    if (z>1.5) {
      let v=0;
      for (let i=100;i>=1;i--) v=i/(z+v);
      return z+v;
    }
    const density=Math.exp(-z*z/2)/Math.sqrt(2*Math.PI);
    if (z < -1.5) return density/(1-density/mills(-z));
    const x=z/Math.sqrt(2);
    let term=x, integral=x;
    for (let i=1;i<24;i++) {
      term*=-x*x/i;
      integral+=term/(2*i+1);
    }
    return density/(.5-integral/Math.sqrt(Math.PI));
  }
  function trend(rows) {
    if (!rows.length) return [];
    const start=Math.floor(rows[0].at/fortnight), end=Math.floor(rows.at(-1).at/fortnight);
    // The broad initial prior is fixed before seeing any result.
    let mu=5, theta=5, pm=9, cov=9, v=9.125, i=0;
    const out=[], a=Math.exp(-14/60), b=1-a, stationary=.125;
    for (let k=start;k<=end;k++) {
      if (k>start) {
        theta=a*theta+b*mu;
        v=a*a*v+b*b*pm+2*a*b*cov+stationary*(1-a*a);
        cov=a*cov+b*pm;
      }
      const begin=i;
      while (i<rows.length && Math.floor(rows[i].at/fortnight)===k) {
        const r=rows[i++], total=v+.64**2;
        let innovation=(r.v-theta)/total, reduction=1/total;
        if (r.cens) {
          const z=(r.v-theta)/Math.sqrt(total), m=mills(z);
          innovation=m/Math.sqrt(total);
          reduction=Math.max(0, Math.min(1, m*(m-z)))/total;
        }
        mu+=cov*innovation; theta+=v*innovation;
        pm-=cov*cov*reduction; cov-=cov*v*reduction; v-=v*v*reduction;
      }
      const radius=1.6448536269514722*Math.sqrt(Math.max(0,v));
      out.push({at:Math.min((k+1)*fortnight, (Math.floor(rows.at(-1).at/1000)+1)*1000),
        level:theta,lo:theta-radius,hi:theta+radius,n:i-begin,gap:i===begin});
    }
    return out;
  }

  // Family-normalized sufficient statistics: intercept, star residual slope, eight shares.
  const dim=10, triangle=55, statSize=triangle+dim;
  function solve(s) {
    const A=Array.from({length:dim},()=>new Float64Array(dim)), y=s.slice(triangle);
    let ix=0;
    for (let r=0;r<dim;r++) {
      for (let c=0;c<=r;c++) A[r][c]=A[c][r]=s[ix++];
      if (r) A[r][r]+=r===1?1:2;
    }
    // The positive definite Gram matrix permits elimination without pivoting.
    for (let r=0;r<dim;r++) for (let j=r+1;j<dim;j++) {
      const mul=A[j][r]/A[r][r];
      for (let c=r+1;c<dim;c++) A[j][c]-=mul*A[r][c];
      y[j]-=mul*y[r];
    }
    for (let r=dim-1;r>=0;r--) {
      for (let j=r+1;j<dim;j++) y[r]-=A[r][j]*y[j];
      y[r]/=A[r][r];
    }
    return y.slice(2);
  }
  const chartFamily = c=>String(c.family || c.set || c.md5);
  const validAxes=c=>c && c.axis_ok && c.axes?.length===8 && c.axes.every(x=>Number.isFinite(x)&&x>=0&&x<=1);
  function axisProfile(rows, level) {
    const result=names.map((name,index)=>({index,name,value:null,lo:null,hi:null,n:0,families:0,ok:false}));
    if (level.typical===null || level.lowerBound) return result;
    const families=new Map();
    for (const r of rows) {
      if (!validAxes(r.chart)) continue;
      const key=chartFamily(r.chart);
      if (!families.has(key)) families.set(key,{s:new Float64Array(statSize),n:0,coverage:0});
      const f=families.get(key), x=[1,r.star-level.typical,...r.chart.axes];
      const y=r.acc-expected(level.typical,r.star,r.rate);
      let ix=0; f.n++;
      for (let j=0;j<dim;j++) {
        for (let k=0;k<=j;k++) f.s[ix++]+=x[j]*x[k];
        f.s[triangle+j]+=x[j]*y;
        if (j>=2 && x[j]>=.10) {result[j-2].n++; f.coverage|=1<<(j-2);}
      }
    }
    if (!families.size) return result;
    const groups=[],total=new Float64Array(statSize);
    for (const key of Array.from(families.keys()).sort()) {
      const f=families.get(key);
      for (let j=0;j<8;j++) if (f.coverage&(1<<j)) result[j].families++;
      for (let i=0;i<statSize;i++) {f.s[i]/=f.n; total[i]+=f.s[i];}
      groups.push(f.s);
    }
    const values=solve(total), count=groups.length;
    for (const axis of result) {
      const j=axis.index+2, row=j*(j+1)/2;
      const variance=total[row+j]/count-(total[row]/count)**2;
      axis.ok=axis.families>=5 && variance>=.04**2;
    }
    if (!result.some(axis=>axis.ok)) return result;
    const samples=Array.from({length:8},()=>[]);
    let seed=20261202;
    for (let b=0;b<160;b++) {
      const weights=new Uint32Array(count),sample=new Float64Array(statSize);
      for (let i=0;i<count;i++) {
        seed=(Math.imul(1664525,seed)+1013904223)>>>0;
        weights[Math.floor(seed/4294967296*count)]++;
      }
      for (let i=0;i<count;i++) if (weights[i]) {
        for (let t=0;t<statSize;t++) sample[t]+=weights[i]*groups[i][t];
      }
      const fitted=solve(sample);
      fitted.forEach((v,j)=>samples[j].push(v));
    }
    for (const axis of result) if (axis.ok) {
      const j=axis.index, s=samples[j].sort((a,b)=>a-b);
      Object.assign(axis,{value:values[j],lo:quantile(s,.025),hi:quantile(s,.975)});
    }
    return result;
  }
  function recommend(profile,plays,catalog,options={}) {
    const {level,axes}=profile;
    const low=axes.filter(a=>a.ok && a.value<0).sort((a,b)=>a.value-b.value);
    const axis=Number.isInteger(options.axis) && options.axis>=0 && options.axis<8
      ? options.axis : low[0]?.index??null;
    const rate=options.rate===1.5?1.5:1, recommendations=[];
    if (level.typical===null || level.lowerBound) return {recommendations,axis,rate};
    const history=new Map();
    for (const p of plays) if ((p.rate??1)===rate && p.at<(profile.before??Infinity))
      history.set(p.md5,Math.max(history.get(p.md5)??0,p.acc));
    const candidates=[];
    for (const chart of catalog) {
      if (!validAxes(chart)||chart.is_sv||chart.is_sb||!(chart.set>0)
          || !chart.title?.trim() || !chart.difficulty?.trim()) continue;
      const previous=history.get(chart.md5)??null;
      if (previous!==null && previous>=94) continue;
      const reading=TZ.starAt(chart,rate,catalog);
      if (!reading || !Number.isFinite(reading.star)) continue;
      const {star,estimated}=reading, acc=expected(level.typical,star,rate);
      if (acc<94 || acc>97) continue;
      const dominantShare=Math.max(...chart.axes), dominant=chart.axes.indexOf(dominantShare);
      const share=axis===null ? dominantShare : chart.axes[axis];
      if (share<=0) continue;
      candidates.push({chart,star,rate,estimated,axis,share,dominant,dominantShare,expected:acc,
        lo:expected(level.predLo,star,rate),hi:level.predHi===null?100:expected(level.predHi,star,rate),
        previous,url:"https://osu.ppy.sh/beatmapsets/"+chart.set});
    }
    candidates.sort((a,b)=>(axis===null?0:b.share-a.share)
      || Math.abs(a.expected-95.5)-Math.abs(b.expected-95.5) || cmp(a.chart.md5,b.chart.md5));
    const seen=new Set();
    for (const r of candidates) {
      if (seen.has(chartFamily(r.chart))) continue;
      seen.add(chartFamily(r.chart)); recommendations.push(r);
      if (recommendations.length===16) break;
    }
    return {recommendations,axis,rate};
  }
  function profile(plays,catalog,options={}) {
    const before=Math.floor((options.before??Infinity)/1000)*1000;
    const rows=plays.filter(r=>Number.isFinite(r.at)&&r.at<before&&Number.isFinite(r.star)
      && Number.isFinite(r.acc)&&r.acc>=0&&r.acc<=100).map(r=>({...r,
      rate:r.rate??1,cens:r.acc>=99,v:playLevel(r.star,Math.min(r.acc,99),r.rate??1)}));
    rows.sort((a,b)=>a.at-b.at || cmp(a.md5,b.md5) || a.rate-b.rate || a.acc-b.acc);
    const level=typical(recent(rows));
    Object.assign(level,peak(rows,level));
    const nearest=refs=>level.typical===null?null:refs.reduce((best,r)=>
      Math.abs(r.star-level.typical)<Math.abs(best.star-level.typical)?r:best);
    const dan={course:nearest(TZ.ladder.course),single:nearest(TZ.ladder.single)};
    const result={n:rows.length,level,dan,trend:trend(rows),axes:axisProfile(rows,level)};
    if (Number.isFinite(before)) result.before=before;
    return Object.assign(result,recommend(result,rows,catalog,options));
  }
  Object.assign(TZ,{profile,recommend});
})();
