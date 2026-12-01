// Geometry only. communitySorted accepts the existing engine's playback coordinates.
const share = (n, d) => n / Math.max(1, d);
const pop = [0,1,1,2,1,2,2,3,1,2,2,3,2,3,3,4];
function quantile90(a) {
  if (!a.length) return 0;
  a.sort((x,y) => x-y);
  const k = (a.length-1)*0.9, i = Math.floor(k);
  return a[i]+(k-i)*(a[Math.ceil(k)]-a[i]);
}
export function communityFeatures(events, rate=1) {
  let first = Infinity;
  for (const [s] of events) first = Math.min(first,s);
  const time = s => Math.floor((s-first)*1e6+.5)/1e6/rate;
  const notes = events.map(([s,l,e]) => [time(s),l,time(e)]);
  notes.sort((a,b)=>a[0]-b[0] || a[1]-b[1] || a[2]-b[2]);
  return communitySorted(notes);
}
function baseCommunitySorted(notes) {
  const times=[], masks=[], lanes=[[],[],[],[]], tails=[], lnTimes=[], lengths=[];
  let end=0, short=0, long=0;
  for (const note of notes) {
    const [t,l,e]=note;
    if (!times.length || t!==times.at(-1)) {times.push(t); masks.push(0);}
    masks[masks.length-1] |= 1<<l;
    lanes[l].push(note);
    if (e>t) {
      tails.push(e); lnTimes.push(t); lengths.push(e-t);
      short += e-t<=180; long += e-t>=450;
    }
    end=Math.max(e,end);
  }
  const n=notes.length, nr=times.length, nl=tails.length, duration=Math.max(end/1000,1);
  tails.sort((a,b)=>a-b);
  let heldPrev=0, regrip=0, nearTap=0, solo=0, chordTail=0;
  for (const lane of lanes) for (let i=1;i<lane.length;i++) {
    const [p,,q]=lane[i-1], [t,,e]=lane[i], gap=t-q;
    if (q>p && e>t) {heldPrev++; regrip += gap>=0 && gap<=100;}
    if ((q>p)!==(e>t)) nearTap += gap>=0 && gap<=150;
  }
  let nearest=0;
  for (let i=0;i<nl;i++) {
    const t=tails[i];
    while (nearest<nr && times[nearest]<t) nearest++;
    solo += !(nearest<nr && times[nearest]-t<=35 || nearest>0 && t-times[nearest-1]<=35);
    chordTail += i>0 && t===tails[i-1] || i+1<nl && t===tails[i+1];
  }
  const blocks=new Map();
  let poly=0, handChord=0, heldOther=0, edge=0, shared=0, trip=0, odd=0, change=0;
  let last=-1, ti=0, li=0, lnRows=0;
  for (let i=0;i<nr;i++) {
    const t=times[i], m=masks[i], size=pop[m], k=Math.floor(t/2000);
    let b=blocks.get(k);
    if (!b) {b=new Float64Array(9); blocks.set(k,b);}
    while (ti<nl && tails[ti]<=t) ti++;
    const before=li;
    while (li<nl && lnTimes[li]===t) {b[3] += lengths[li]<=180; li++;}
    const born=li-before;
    lnRows += born>0; heldOther += size*Math.max(0,before-ti); b[4]+=born; b[5]+=size;
    poly += size>1; handChord += (m&3)===3 || (m&12)===12;
    if (!i || t-times[i-1]>350) {last=-1; continue;}
    const gap=t-times[i-1], old=masks[i-1], common=pop[old&m];
    const state=common ? 0 : size>1 || pop[old]>1 ? 1 : 2;
    b[state]++; b[6]++; b[7]+=gap; b[8]+=gap*gap;
    shared+=common; edge+=size;
    if (i>1 && times[i-1]-times[i-2]<=350) {
      const ratio=Math.abs(Math.log2(gap/(times[i-1]-times[i-2])));
      trip++; odd += Math.abs(ratio-Math.floor(ratio+.5))>.20; change += state!==last;
    }
    last=state;
  }
  const repeats=[], chords=[], streams=[], cvs=[], lrate=[], hrate=[];
  let ent=0, sumcv=0, usable=0, switches=0, prevKey=-2, prevWin=-1;
  for (const [k,b] of blocks) {
    lrate.push(b[4]/2); hrate.push(b[5]/2);
    const total=b[0]+b[1]+b[2];
    if (total) {
      const p=[b[0]/total,b[1]/total,b[2]/total];
      repeats.push(p[0]); chords.push(p[1]); streams.push(p[2]);
      let h=0;
      for (const v of p) if (v) h+=v*Math.log(v);
      ent-=h/Math.log(3);
      const v=Math.max(...p), winner=p.indexOf(v);
      const win=p.lastIndexOf(v)===winner ? winner : -1;
      if (k===prevKey+1 && win>=0 && prevWin>=0) {usable++; switches += win!==prevWin;}
      prevKey=k; prevWin=win;
    }
    if (b[6]>=3) {
      const mu=b[7]/b[6], cv=Math.sqrt(Math.max(0,b[8]/b[6]-mu*mu))/mu;
      cvs.push(cv); sumcv+=cv;
    }
  }
  lengths.sort((a,b)=>a-b);
  let lengthSum=0;
  for (const v of lengths) lengthSum+=v;
  const features={
    ln_head_frac:share(nl,n), ln_rows_per_s:lnRows/duration, ln_heads_per_s:nl/duration,
    ln_short:share(short,nl), ln_long:share(long,nl), ln_chord:share(nl-lnRows,nl),
    ln_duty:lengthSum/(4000*duration), ln_regrip:share(regrip,heldPrev), ln_tap_edge:share(nearTap,n),
    ln_isolated_tail:share(solo,nl), ln_chord_tail:share(chordTail,nl),
    ln_held_at_head:share(heldOther,3*n), ln_speed_p90:quantile90(lrate), head_speed_p90:quantile90(hrate),
    head_chord_frac:share(poly,nr), hand_chord_frac:share(handChord,nr), head_repeat:share(shared,edge),
    local_repeat_p90:quantile90(repeats), local_single_p90:quantile90(streams), local_chord_p90:quantile90(chords),
    local_mix:share(ent,repeats.length), local_cv:share(sumcv,cvs.length), local_cv_p90:quantile90(cvs),
    local_switch:share(switches,usable), rhythm_odd:share(odd,trip), motion_change:share(change,trip)
  };
  return Object.fromEntries(Object.entries(features).map(([k,v])=>['cg_'+k,v]));
}

function releaseGeometry(values) {
  const isolated = values.cg_ln_isolated_tail;
  return {
    cg_isolated_tails_per_s: isolated * values.cg_ln_heads_per_s,
    cg_isolated_single_mix: isolated * (1 - values.cg_ln_chord_tail)
  };
}

function mixedGeometry(values) {
  const both = Math.min(values.cg_local_repeat_p90, values.cg_local_single_p90);
  return {
    cg_repeat_stream_support: both,
    cg_repeat_stream_switch: both * values.cg_local_switch
  };
}

export function communitySorted(notes) {
  const values = baseCommunitySorted(notes);
  Object.assign(values, releaseGeometry(values));
  return values;
}
