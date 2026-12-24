/* Offline ScoreV1 frame rejudgement and player-local timing statistics. */
(() => {
  'use strict';
  const TZ = globalThis.TZ ||= {};
  const DF = [0,50,60,70,80,90,100,110,120,135,150,170,190,220,250,300,400,600,1000];
  const DR = [0,60,80,100,125,150,200,300];
  const V2 = 1 << 29, MIRROR = 1 << 30;
  const ALLOWED = 8 | 32 | 64 | 256 | 512 | 16384 | 1048576 | V2 | MIRROR;
  const upper = (xs,x) => {
    let lo = 0, hi = xs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (xs[mid] <= x) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  function lower(xs,x) {
    let lo = 0, hi = xs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (xs[mid] < x) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  function windowsFor(od, mods, rate) {
    if (!Number.isFinite(od) || od < 0 || od > 10) throw Error('谱面的 OD 无效。');
    if (mods & ~ALLOWED || ((mods & 576) && (mods & 256))) {
      throw Error('此模组组合无法进行机械分析。');
    }
    const f = Math.fround;
    const d = f(3 * f(10 - f(od)));
    return [16, ...[34,67,97,121,158].map(v => f(v+d))].map(v => Math.trunc(v*rate));
  }
  function decide(s,t,w) {
    if (!s.hold) {
      const error = Math.abs(s.press-s.start);
      s.grade = s.held ? w.slice(0,5).findIndex(v => error <= v) : -1;
      if (s.grade < 0) s.grade = 5;
      s.final = true;
      return;
    }
    s.grey = s.grade === 5 || (!s.held && t > s.start+w[4]);
    if (t < s.start+w[4] && s.press === 0) return;
    if (t < s.end-w[4]) {
      if (!s.held) s.broken = true;
      return;
    }
    if (t < s.end+w[4] && s.held) return;
    s.final = true;
    const h = s.press < s.start-w[4] ? Math.abs(s.end-1-s.start) : Math.abs(s.press-s.start);
    const tail = s.held ? t : s.end-Math.abs(s.release-s.end);
    const total = h + Math.abs(tail-s.end);
    if (tail < s.end-w[4]) s.grade = 5;
    else if (h <= w[0]*1.2 && total <= w[0]*2.4) s.grade = 0;
    else if (h <= w[1]*1.1 && total <= w[1]*2.2) s.grade = 1;
    else if (h <= w[2] && total <= w[2]*2) s.grade = 2;
    else if (h <= w[3] && total <= w[3]*2) s.grade = 3;
    else s.grade = 4;
    if (s.broken) s.grade = Math.max(s.grade,2);
    if (s.grade === 5 || s.broken || t < s.end-w[4]) s.grey = true;
  }
  function rejudge(replay,map) {
    if (map.mode !== 3 || map.keys !== 4) throw Error('需要原生 4K 谱面。');
    // All clients are compared under the same ScoreV1 frame rejudgement.
    const condition=TZ.scoreConditions(replay), rate=condition.rate;
    if (!condition.allowed || !Number.isFinite(rate) || rate<.5 || rate>2) throw Error('回放条件无法统一重判。');
    const inputMods=replay.source==='lazer' ? (condition.mirror ? MIRROR : 0) : replay.mods || 0;
    const mods=(inputMods & ~V2) | (inputMods & 512 ? 64 : 0), w=windowsFor(map.od,mods,rate);
    const frames = replay.frames, notes = map.notes;
    if (!frames?.length || !notes?.length) throw Error('谱面或回放为空。');
    const states = notes.map((n,index) => {
      if (!Number.isSafeInteger(n.time) || !Number.isSafeInteger(n.end) || !Number.isInteger(n.lane) ||
          n.lane < 0 || n.lane > 3 || n.end < n.time || index && n.time < notes[index-1].time) throw Error('谱面物件无效。');
      return {index,start:n.time,end:n.end,column:mods & MIRROR ? 3-n.lane : n.lane,
        hold:n.end > n.time || n.hold === true,press:0,release:0,first:null,lastRelease:null,final:false,
        broken:false,grey:false,held:false,grade:null,headError:null,tailError:null};
    });
    let start = null, horizon = -Infinity, maxTime = -Infinity, minTime = Infinity, firstFrame = -1;
    frames.forEach((frame,i) => {
      if (!Number.isSafeInteger(frame.time) || !Number.isInteger(frame.keys) || frame.keys<0 || frame.keys>15)
        throw Error('按键帧无效。');
      if (frame.observable !== false) {
        if (start === null) {start=frame.time; firstFrame=i;}
        horizon=Math.max(horizon,frame.time);
      }
      minTime=Math.min(minTime,frame.time); maxTime=Math.max(maxTime,frame.time);
    });
    for (const s of states) maxTime = Math.max(maxTime,s.end);
    const last=maxTime+1000;
    if (start === null || last-minTime > 21600000) throw Error('回放时钟范围无效。');
    const active=[], counts=Array(6).fill(0), events=[];
    let cursor=0, previous=0, high=-Infinity;
    function judge(s,t,cause,synthetic) {
      decide(s,t,w);
      if (!s.final) return;
      counts[s.grade]++;
      if (s.hold && s.lastRelease !== null && !s.held && !synthetic && t<=horizon && start<=s.start-w[5]) {
        s.tailError=Math.fround((s.lastRelease-s.end)/rate);
      }
      events.push({index:s.index,start:s.start,end:s.end,column:s.column,grade:s.grade,time:t,cause,
        press:s.press,release:s.release,broken:s.broken});
    }
    function update(t,mask,linked,synthetic) {
      while (cursor<states.length && states[cursor].start-w[5]<=t) active.push(states[cursor++]);
      let blocked=0, keep=0;
      for (const s of active) {
        const bit=1<<s.column;
        if (s.final) {
          if (s.start>t) blocked |= bit;
        } else if (!(blocked & bit) && t>=s.start-w[5]) {
          if (t>=s.end+w[3]) judge(s,t,'timeout',synthetic);
          else if ((mask & bit) && !(previous & bit)) {
            if (!s.hold || !s.held) {
              s.held=true; s.press=t; blocked |= bit;
              if (s.first===null) {
                s.first=t;
                if (linked && start<=s.start-w[5]) s.headError=Math.fround((t-s.start)/rate);
              }
              if (s.hold) s.grade=null;
              else judge(s,t,'press',synthetic);
            }
          } else if ((mask & bit) && (previous & bit)) {
            if (s.hold && s.held) blocked |= bit;
          } else if (s.hold) {
            if (s.held) {
              s.held=false; s.release=t; s.lastRelease=linked ? t : null;
              judge(s,t,'release',synthetic);
            } else if (!s.grey) judge(s,t,'unheld',synthetic);
          }
        }
        if (!s.final || s.start>t) active[keep++]=s;
      }
      active.length=keep; previous=mask;
    }
    for (let i=0;i<frames.length+2;i++) {
      const synthetic=i>=frames.length, t=synthetic ? last+(i-frames.length)*1000 : frames[i].time;
      const mask=synthetic ? 0 : frames[i].keys;
      if (i) {
        // Without an active object no timer can fire before the next object's input window.
        // A stable replay may send an older timestamp after a newer one. Apply
        // that input in file order and resume intermediate ticks above the high-water clock.
        let u=high+1;
        while (u<t) {
          if (!active.length) {
            if (cursor>=states.length) break;
            u=Math.max(u,states[cursor].start-w[5]);
            if (u>=t) break;
          }
          update(u,previous,false,synthetic);
          let next=t;
          if (cursor<states.length) next=Math.min(next,states[cursor].start-w[5]);
          for (const s of active) {
            // Conditions can change only at these integer-clock boundaries while keys stay held.
            const boundaries=[s.start-w[5],s.start,s.start+w[4],s.start+w[4]+1,
              s.end-w[4],s.end+w[3],s.end+w[4]];
            for (const boundary of boundaries) if (boundary>u) next=Math.min(next,boundary);
          }
          u=Math.max(u+1,Math.ceil(next));
        }
      }
      update(t,mask,!synthetic && i>firstFrame && frames[i].observable!==false,synthetic);
      high=Math.max(high,t);
    }
    if (events.length!==states.length) throw Error('逐物件重判未能完成。');
    return {counts,events,states,rate,windows:w};
  }
  const quantile = (sorted,q) => {
    if (!sorted.length) return null;
    const i=(sorted.length-1)*q, lo=Math.floor(i);
    return sorted[lo]+(sorted[Math.ceil(i)]-sorted[lo])*(i-lo);
  };
  function median(values) { return quantile(values.sort((a,b)=>a-b),0.5); }
  function histQuantile(hist,q,origin,step,total) {
    if (!total) return null;
    const target=q*total;
    let cumulative=0;
    for (let k=0;k<hist.length;k++) {
      if (cumulative+hist[k]>=target) return origin+step*(k+(target-cumulative)/hist[k]);
      cumulative+=hist[k];
    }
    return null;
  }
  const timingBin=x=>Math.min(1199,Math.max(0,Math.trunc((x+300)*2)));
  const emptyTiming=(ArrayType=Float64Array)=>({press:new ArrayType(1200),tail:new ArrayType(1200),same:0,sync:0});
  const emptyCell=(ArrayType=Float64Array)=>({hist:new ArrayType(100),n:0,sum:0});
  const evenRound = x => x-Math.floor(x)===0.5 ? Math.floor(x/2+0.5)*2 : Math.round(x);
  function features(states,rate) {
    const heads=states.map(s=>({t:s.start/rate,end:s.end/rate,col:s.column,err:s.headError,ln:s.hold}))
      .sort((a,b)=>a.t-b.t || a.col-b.col);
    const perCol=[[],[],[],[]], times=[[],[],[],[]], spans=[[],[],[],[]], ends=[[],[],[],[]];
    for (const h of heads) {perCol[h.col].push(h); times[h.col].push(h.t);}
    // Geometry reference pairs each tail with the last strictly earlier head of that column.
    for (let c=0;c<4;c++) {
      const tailTimes=perCol[c].filter(h=>h.ln).map(h=>h.end).sort((a,b)=>a-b);
      for (const end of tailTimes) {
        const i=lower(times[c],end)-1;
        if (i>=0) { perCol[c][i].inferredLN=true; spans[c].push(times[c][i]); ends[c].push(end); }
      }
    }
    let prevRow=-Infinity;
    const previous=[null,null,null,null];
    for (let i=0;i<heads.length;) {
      let j=i+1;
      while (j<heads.length && heads[j].t-heads[j-1].t<=3) j++;
      const rowTime=heads[i].t, rowGap=rowTime-prevRow;
      for (let k=i;k<j;k++) {
        const h=heads[k], last=previous[h.col], partner=times[h.col^1];
        const other=lower(partner,h.t-3)-1;
        const dh=other>=0 ? h.t-partner[other] : Infinity;
        let held=false;
        for (let c=0;c<4;c++) if (c!==h.col) {
          const pos=lower(spans[c],h.t)-1;
          if (pos>=0 && h.t<ends[c][pos]) held=true;
        }
        const df=last ? h.t-last.t : Infinity;
        h.prevLN=!!last?.inferredLN;
        h.typ=Number(j-i>=2)+2*Number(held);
        h.base=df>=300 && !h.prevLN;
        h.relaxed=h.base && dh>=150 && rowGap>=100 && !h.typ;
        h.db=upper(DF,df)-1; h.dr=upper(DR,rowGap)-1;
        h.logD=Math.fround(Math.log(Math.min(5000,Math.max(1,df))));
        h.rowEnd=j;
        previous[h.col]=h;
      }
      prevRow=rowTime; i=j;
    }
    return heads;
  }
  function playStats(result) {
    // A single play contributes at most one count per note. Keep the larger
    // Float64 histograms only for aggregates spanning multiple plays.
    const {states,rate}=result, timing=emptyTiming(Uint32Array), cells=new Map();
    const hs=[[],[],[],[]], te=[[],[],[],[]];
    for (const s of states) {
      if (s.headError!==null) timing.press[timingBin(s.headError)]++;
      if (s.tailError!==null) timing.tail[timingBin(s.tailError)]++;
      if (s.hold) {hs[s.column].push(s.start/rate); te[s.column].push(s.end/rate);}
    }
    const heads=features(states,rate);
    for (let i=0;i<heads.length;) {
      const a=heads[i], j=a.rowEnd, b=heads[i+1];
      if (j-i===2 && a.err!==null && b.err!==null && (a.col^b.col)===1) {
        const time=(a.col<b.col ? a : b).t;
        const busy=[a.col,b.col].some(c=>{
          const p=lower(hs[c],time)-1;
          return (p>=0 && te[c][p]>time-300) || (p>=1 && te[c][p-1]>time-300);
        });
        if (!busy) {
          timing.same++;
          if (Math.abs(evenRound((b.t+b.err)-(a.t+a.err)))<=10) timing.sync++;
        }
      }
      i=j;
    }
    let baseline=heads.filter(h=>h.relaxed && h.err!==null).map(h=>h.err), base=0;
    if (baseline.length<50) {base=1; baseline=heads.filter(h=>h.base && h.err!==null).map(h=>h.err);}
    if (baseline.length>=50) {
      const m=median(baseline), scale=Math.max(0.5,median(baseline.map(e=>Math.abs(e-m))));
      for (const h of heads) if (h.err!==null && !h.prevLN) {
        const z=Math.log(Math.max(1e-6,Math.abs(h.err-m)/scale));
        const bin=Math.min(99,Math.max(0,Math.trunc((z+4)/0.07)));
        const key=((base*DF.length+h.db)*DR.length+h.dr)*4+h.typ;
        if (!cells.has(key)) cells.set(key,emptyCell(Uint32Array));
        const cell=cells.get(key);
        cell.hist[bin]++; cell.n++; cell.sum+=h.logD;
      }
    }
    return {timing,cells};
  }
  function summarizeTiming(plays) {
    const t=emptyTiming();
    for (const {timing:p} of plays) {
      t.same+=p.same; t.sync+=p.sync;
      for (let i=0;i<1200;i++) {t.press[i]+=p.press[i]; t.tail[i]+=p.tail[i];}
    }
    function quartiles(hist) {
      const n=hist.reduce((a,b)=>a+b,0);
      const qs=[0.25,0.5,0.75].map(q=>histQuantile(hist,q,-300,0.5,n));
      return {n,med:qs[1],spread:n ? qs[2]-qs[0] : null};
    }
    const p=quartiles(t.press), l=quartiles(t.tail);
    const field=(value,n,min,unit)=>({value,n,ok:n>=min && value!==null,unit});
    return {press_spread:field(p.spread,p.n,5000,'ms'),press_bias:field(p.med,p.n,5000,'ms'),
      release_ratio:field(p.spread && l.n ? l.spread/p.spread : null,l.n,2000,'倍'),
      release_bias:field(l.n && p.n ? l.med-p.med : null,l.n,2000,'ms'),
      chord_sync:field(t.same ? t.sync/t.same*100 : null,t.same,500,'%')};
  }
  const hash32=async text=>{
    const bytes=new TextEncoder().encode(text);
    const digest=await globalThis.crypto.subtle.digest('SHA-256',bytes);
    return new DataView(digest).getUint32(0);
  };
  // SeedSequence and PCG64 produce the same bounded integer stream as the reference.
  function generator(seed) {
    const imul=Math.imul, shift=x=>(x^(x>>>16))>>>0;
    let hc=0x43b0d7e5;
    const hash=x=>{
      const value=(x^hc)>>>0;
      hc=imul(hc,0x931e8875)>>>0;
      return shift(imul(value,hc));
    };
    const mix=(a,b)=>shift(imul(a,0xca01f9dd)-imul(b,0x4973f715));
    const pool=[seed,0,0,0].map(hash);
    for (let i=0;i<4;i++) for (let j=0;j<4;j++) if (i!==j) pool[j]=mix(pool[j],hash(pool[i]));
    hc=0x8b51f9dd;
    const words=[];
    for (let i=0;i<8;i++) {
      const value=pool[i%4]^hc;
      hc=imul(hc,0x58f38ded)>>>0;
      words.push(BigInt(shift(imul(value,hc))));
    }
    const pair=i=>words[i]|(words[i+1]<<32n);
    const inc=BigInt.asUintN(128,((pair(4)<<64n | pair(6))<<1n)|1n);
    const mul=0x2360ed051fc65da44385df649fccf645n;
    let state=inc+(pair(0)<<64n | pair(2)), spare=null;
    const step=()=>{state=BigInt.asUintN(128,state*mul+inc);};
    step();
    function next() {
      if (spare!==null) {const x=spare; spare=null; return x;}
      step();
      const hi=state>>64n, x=BigInt.asUintN(64,hi^state), r=hi>>58n;
      const value=BigInt.asUintN(64,(x>>r)|(x<<((64n-r)&63n)));
      spare=Number(value>>32n); return Number(value&0xffffffffn);
    }
    return bound=>{
      const threshold=4294967296%bound;
      while (true) {
        const product=next()*bound;
        if ((product>>>0)>=threshold) return Math.floor(product/4294967296);
      }
    };
  }
  function accumulate(target,source,multiple) {
    for (const [key,from] of source) {
      if (!target.has(key)) target.set(key,emptyCell());
      const to=target.get(key);
      to.n+=from.n*multiple; to.sum+=from.sum*multiple;
      for (let i=0;i<100;i++) to.hist[i]+=from.hist[i]*multiple;
    }
  }
  function cellRows(cells) {
    const rows=[];
    for (const [key,cell] of [...cells].sort((a,b)=>a[0]-b[0])) if (cell.n>=30) {
      const rt=key%32, db=Math.floor(key/32)%DF.length, base=Math.floor(key/(32*DF.length));
      rows.push({base,db,rt,x:cell.sum/cell.n,y:histQuantile(cell.hist,0.5,-4,0.07,cell.n),
        w:Math.min(5000,cell.n)});
    }
    const sum=rows.reduce((a,v)=>a+v.w,0);
    for (const row of rows) row.w/=sum;
    return rows;
  }
  // Positive definite weighted normal equations (including the reference's diagonal ridge).
  function solve(a,b) {
    const n=b.length;
    for (let j=0;j<n;j++) {
      for (let i=j;i<n;i++) {
        let x=a[i*n+j];
        for (let k=0;k<j;k++) x-=a[i*n+k]*a[j*n+k];
        a[i*n+j]=i===j ? Math.sqrt(x) : x/a[j*n+j];
      }
    }
    for (let i=0;i<n;i++) {
      for (let j=0;j<i;j++) b[i]-=a[i*n+j]*b[j];
      b[i]/=a[i*n+i];
    }
    for (let i=n-1;i>=0;i--) {
      for (let j=i+1;j<n;j++) b[i]-=a[j*n+i]*b[j];
      b[i]/=a[i*n+i];
    }
    return b;
  }
  function betaRowType(rows) {
    const bases=[...new Set(rows.map(r=>r.base))];
    const n=bases.length+31+DF.length-1, A=new Float64Array(n*n), b=new Float64Array(n);
    for (let i=0;i<n;i++) A[i*n+i]=1e-9;
    for (const r of rows) {
      const active=[bases.indexOf(r.base)];
      if (r.rt!==0) active.push(bases.length+r.rt-1);
      if (r.db!==15) active.push(bases.length+31+r.db-Number(r.db>15));
      for (const i of active) {
        b[i]+=r.w*r.y;
        for (const j of active) A[i*n+j]+=r.w;
      }
    }
    return [0,...solve(A,b).slice(bases.length,bases.length+31)];
  }
  function fitKnee(cells) {
    const full=cellRows(cells), rows=full.filter(r=>r.db<=15);
    if (rows.length<20) return null;
    const adjust=betaRowType(full);
    const bases=[...new Set(rows.map(r=>r.base))];
    for (const r of rows) {r.y-=adjust[r.rt]; r.i=bases.indexOf(r.base);}
    function fit(tau) {
      const n=bases.length+1+Number(!!tau), A=new Float64Array(n*n), b=new Float64Array(n);
      const log=tau ? Math.log(tau) : 0;
      for (let i=0;i<n;i++) A[i*n+i]=1e-9;
      const xi=bases.length, hi=xi+1;
      for (const r of rows) {
        const {i,x,w,y}=r, h=Math.max(0,log-x);
        A[i*n+i]+=w; A[xi*n+i]+=w*x; A[xi*n+xi]+=w*x*x;
        b[i]+=w*y; b[xi]+=w*x*y;
        if (tau) {A[hi*n+i]+=w*h; A[hi*n+xi]+=w*h*x; A[hi*n+hi]+=w*h*h; b[hi]+=w*h*y;}
      }
      solve(A,b);
      let sse=0;
      for (const r of rows) {
        const e=r.y-b[r.i]-b[xi]*r.x-(tau ? b[hi]*Math.max(0,log-r.x) : 0);
        sse+=r.w*e*e;
      }
      return {ms:tau,sse,b:b[xi],c:tau ? b[hi] : 0};
    }
    const smooth=fit(0);
    let best=fit(40);
    for (let tau=45;tau<=250;tau+=5) {
      const f=fit(tau);
      if (f.sse<best.sse) best=f;
    }
    best.sseDrop=smooth.sse>0 ? 1-best.sse/smooth.sse : null;
    return best;
  }
  async function kneeFor(plays,player) {
    const buckets=Array.from({length:20},()=>new Map()), families=new Set();
    const ids=new Map();
    let checkpoint=performance.now();
    async function yieldToPage() {
      if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
      else await new Promise(resolve=>setTimeout(resolve,0));
      checkpoint=performance.now();
    }
    // Public family codes identify clusters; their original registered names
    // determined the reference buckets before catalogue anonymization.
    for (const p of plays) {
      if (p.cells.size && Number.isInteger(p.familyBucket) && p.familyBucket>=0 && p.familyBucket<20)
        ids.set(p.family,p.familyBucket);
    }
    for (const p of plays) if (p.cells.size) {
      if (performance.now()-checkpoint>=24) await yieldToPage();
      if (!ids.has(p.family)) ids.set(p.family,await hash32('tizhi-bucket:'+p.family)%20);
      families.add(p.family); accumulate(buckets[ids.get(p.family)],p.cells,1);
    }
    const all=new Map(), byDistance=new Map();
    for (const bucket of buckets) accumulate(all,bucket,1);
    for (const [key,v] of all) {
      const db=Math.floor(key/32)%DF.length;
      if (!byDistance.has(db)) byDistance.set(db,emptyCell());
      const d=byDistance.get(db);
      d.n+=v.n; d.sum+=v.sum;
      for (let i=0;i<100;i++) d.hist[i]+=v.hist[i];
    }
    let n=0;
    const curve=[];
    for (const [db,c] of [...byDistance].sort((a,b)=>a[0]-b[0])) {
      if (db<10) n+=c.n;
      if (db<=15 && c.n>=30) curve.push({ms:Math.exp(c.sum/c.n),
        error:Math.exp(histQuantile(c.hist,0.5,-4,0.07,c.n)),n:c.n});
    }
    const f=fitKnee(all);
    const result={ms:f?.ms??null,bpm:f ? 15000/f.ms : null,lo:null,hi:null,lo80:null,hi80:null,
      ok:false,reason:'同指间隔与键型组合的样本不足。',n,families:families.size,bootstrap:0,curve};
    if (!f) return result;
    const draw=generator(await hash32('tizhi-pattern:knee'+player)), taus=[];
    // Bucket multiplicities determine a draw completely; memoizing saves fits for thin collections.
    const used=buckets.map((v,i)=>v.size ? i : -1).filter(i=>i>=0);
    const cache=new Map();
    for (let b=0;b<200;b++) {
      if (performance.now()-checkpoint>=24) await yieldToPage();
      const counts=new Uint8Array(20);
      for (let j=0;j<20;j++) counts[draw(20)]++;
      const key=used.map(i=>counts[i]).join(',');
      if (!cache.has(key)) {
        const cells=new Map();
        for (const i of used) if (counts[i]) accumulate(cells,buckets[i],counts[i]);
        cache.set(key,fitKnee(cells)?.ms??null);
      }
      if (cache.get(key)!==null) taus.push(cache.get(key));
    }
    taus.sort((a,b)=>a-b);
    const logMean=taus.reduce((sum,t)=>sum+Math.log(t),0)/taus.length;
    const bootSd=taus.length ? Math.sqrt(taus.reduce((sum,t)=>sum+(Math.log(t)-logMean)**2,0)/taus.length) : null;
    Object.assign(result,{lo:quantile(taus,0.025),hi:quantile(taus,0.975),lo80:quantile(taus,0.1),
      hi80:quantile(taus,0.9),bootstrap:taus.length,bootSd,b:f.b,c:f.c,sseDrop:f.sseDrop});
    result.reason=n<2000 ? '150 ms 以内的同指按下不足 2000 个。' : families.size<2 ? '可用谱族不足两个。'
      : f.ms<=40 || f.ms>=250 ? '拐点落在搜索边界。' : f.c<=0 ? '误差曲线没有明显变陡。'
      : !taus.length || result.hi80/result.lo80>1.5 ? '谱族重抽后估计不稳定。' : '';
    result.ok=!result.reason;
    return result;
  }
  const replayStats=new WeakMap();
  function cachedAnalysis(replay,map) {
    const cached=replayStats.get(replay);
    return cached?.map===map ? cached.result : null;
  }
  function storeAnalysis(replay,map,result) {
    replayStats.set(replay,{map,result});
    return result;
  }
  function analyseReplay(replay,map) {
    const cached=cachedAnalysis(replay,map);
    if (cached) return cached;
    try {
      const judged=rejudge(replay,map);
      return storeAnalysis(replay,map,{counts:judged.counts,stats:playStats(judged)});
    } finally { replay.releaseFrames?.(); }
  }
  async function mechanics(replays,maps,selectedPlayers) {
    const selected=selectedPlayers==null ? null : new Set(selectedPlayers);
    const plays=[], reasons={};
    let missingMaps=0, skipped=0;
    for (const replay of replays) {
      if (selected && !selected.has(replay.player)) continue;
      const map=maps.get(replay.md5);
      if (!map) {missingMaps++;continue;}
      try {
        if (map.is_sv || map.is_sb) throw Error('已跳过变速谱或含故事板的谱面。');
        const {stats}=analyseReplay(replay,map);
        const family=chartFamily(map);
        const order=JSON.stringify([replay.player,replay.md5,replay.at,replay.replayHash,replay.mods,replay.score,replay.combo]);
        plays.push({...stats,player:replay.player,family,familyBucket:map.familyBucket,order,replay});
      } catch (e) {
        skipped++; reasons[e.message]=(reasons[e.message]||0)+1;
      }
    }
    plays.sort(comparePlays);
    async function summary(rows,label) {
      return {player:label,plays:rows.length,metrics:summarizeTiming(rows),knee:await kneeFor(rows,label)};
    }
    const names=[...new Set(plays.map(p=>p.player))].sort(), players=[];
    for (const player of names) players.push(await summary(plays.filter(p=>p.player===player),player));
    const overall=players.length===1 ? players[0] : await summary(plays,JSON.stringify(names));
    return {plays:plays.length,missingMaps,skipped,reasons,players,metrics:overall.metrics,knee:overall.knee};
  }
  // Canonical summation order also covers two different exports with missing
  // or identical replay hashes and timestamps. Inspect frames only on ties.
  function comparePlays(a,b) {
    if (a.order!==b.order) return a.order<b.order ? -1 : 1;
    const xFrames=a.replay.frames,yFrames=b.replay.frames;
    try {
      if (xFrames.length!==yFrames.length) return xFrames.length-yFrames.length;
      for (let i=0;i<xFrames.length;i++) {
        const x=xFrames[i], y=yFrames[i];
        const delta=x.time-y.time || x.keys-y.keys || Number(x.observable!==false)-Number(y.observable!==false);
        if (delta) return delta;
      }
      return 0;
    } finally { a.replay.releaseFrames?.(); b.replay.releaseFrames?.(); }
  }
  function chartFamily(map) {
    const family=String(map.family ?? '').trim();
    // The catalogue itself uses s<set> or the MD5 when a registered family is
    // unavailable. Match those aliases to the keys used for offline-only maps.
    if (family && family!==map.md5 && family!=='s'+map.set) return family;
    return Number(map.set)>0 ? 'set:'+map.set : 'md5:'+map.md5;
  }
  Object.assign(TZ,{mechanics,rejudge,analyseReplay,cachedAnalysis,storeAnalysis});
})();
