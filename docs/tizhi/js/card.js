(() => {
  "use strict";
  const {axisNames,measures,fixed,signed,known,stars,visibleTrend,date}=globalThis.TZView;
  const palette={paper:"#f4f5ef",surface:"#fdfdf9",ink:"#192e28",muted:"#52675d",line:"#d6dfd5",soft:"#edf2e9",accent:"#247556",tint:"#dbefe1",strong:"#123c30",light:"#edfae5",bright:"#c9ef94",warm:"#b46448"};
  const sans='"Microsoft YaHei UI","PingFang SC","Segoe UI",sans-serif', digits='Consolas,"Microsoft YaHei UI",monospace';
  function draw(data){
    const {profile:p,mechanics:m}=data, level=p?.level || {}, recs=p?.recommendations?.slice(0,3) || [];
    const canvas=document.createElement("canvas");canvas.width=1200;canvas.height=2008+recs.length*52;
    const c=canvas.getContext("2d");
    if(!c) throw Error("浏览器暂时无法绘制 PNG。");
    const C=palette;
    function rect(x,y,w,h,color){c.fillStyle=color;c.fillRect(x,y,w,h);}
    function panel(x,y,w,h,fill=C.surface,r=18){
      c.beginPath();c.roundRect(x,y,w,h,r);c.fillStyle=fill;c.fill();
    }
    function text(content,x,y,size,color=C.ink,weight=500,max=1064,family=sans,align="left"){
      c.font=weight+" "+size+"px "+family;c.textBaseline="middle";c.textAlign=align;c.fillStyle=color;
      let value=String(content);
      if(c.measureText(value).width>max){
        let head=Array.from(value),lo=0,hi=head.length;
        while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(c.measureText(head.slice(0,mid).join("")+"…").width<=max)lo=mid;else hi=mid-1;}
        value=head.slice(0,lo).join("")+"…";
      }
      c.fillText(value,x,y);
    }
    function line(x1,y1,x2,y2,color,width=2){
      c.beginPath();c.moveTo(x1,y1);c.lineTo(x2,y2);c.strokeStyle=color;c.lineWidth=width;c.stroke();
    }
    function circle(x,y,r,color){c.beginPath();c.arc(x,y,r,0,2*Math.PI);c.fillStyle=color;c.fill();}
    function section(y,title,tag){
      rect(68,y-14,6,27,C.accent);text(title,90,y,32,C.ink,720);
      if(tag) text(tag,1130,y,19,C.muted,500,420,sans,"right");
    }
    rect(0,0,1200,canvas.height,C.paper);rect(0,0,1200,250,C.strong);
    for(let i=0;i<4;i++){
      const x=945+i*44;rect(x,0,1,250,"#365848");rect(x+4,20+(i%3)*45,30,i%2?12:50,"#40694e");
      rect(x+4,138+((i+1)%3)*26,30,9,i===2?C.bright:"#669774");
    }
    text("四轨手记",66,48,26,C.bright,700);
    text("4K 玩家体质卡",62,121,66,C.light,760,850);
    text((data.demo?"脱敏示例":"本地记录")+"  ·  "+data.players+" 个账号  /  "+(p?.n || 0)+" 局有效成绩  /  "+(m?.plays || 0)+" 局配对回放",68,195,25,"#d5e8cf");
    panel(48,271,1104,239);
    text("常态水平",77,311,23,C.muted,680);text(stars(level.typical,level.lowerBound)+" ★",74,375,62,C.accent,700,410,digits);
    text("巅峰水平",525,314,21,C.muted);text(stars(level.peak,level.peakBound)+" ★",525,363,39,C.ink,650,260,digits);
    text("常见区间 · 10–90%",795,314,20,C.muted);
    const common=known(level.lo)?stars(level.lo,level.loBound)+(known(level.hi)?"–"+fixed(level.hi):" 至上界未定"):"—";
    text(common,795,364,34,C.ink,650,322,digits);
    text("常态取最近 60 天，不足 20 局时向前补足。近期 "+(level.n || 0)+" 局中有 "+(level.censored || 0)+" 局达到 99%，按水平下界计入。",77,437,20,C.muted);
    const refs=[["整段",p?.dan?.course],["单曲",p?.dan?.single]].filter(([,r])=>r).map(([key,r])=>key+" "+r.label+"（"+fixed(r.star)+"★）");
    text(refs.length?"REFORM "+(level.lowerBound?"下界":"常态")+"参照  ·  "+refs.join("  /  "):"积累足够的排名谱成绩后，可查看段位参照。",77,475,20,C.muted);
    section(561,"14 天水平趋势",data.range==="recent"?"近半年 · 90% 不确定区间":"全历史 · 90% 不确定区间");
    const nodes=visibleTrend(p?.trend,data.range);
    panel(48,594,1104,240);
    if(nodes.length){
      const x1=146,x2=1090,y1=622,y2=752;
      const low=Math.min(...nodes.map(n=>known(n.lo)?n.lo:n.level))-.10,high=Math.max(...nodes.map(n=>known(n.hi)?n.hi:n.level))+.10;
      const first=nodes[0],last=nodes[nodes.length-1];
      const x=n=>first.at===last.at?(x1+x2)/2:x1+(n.at-first.at)/(last.at-first.at)*(x2-x1);
      const y=v=>y2-(v-low)/(high-low)*(y2-y1);
      for(let i=0;i<3;i++){const v=low+(high-low)*i/2,py=y(v);line(x1,py,x2,py,C.line,1);text(fixed(v,1)+"★",127,py,17,C.muted,500,65,digits,"right");}
      c.fillStyle=C.tint;c.beginPath();nodes.forEach((n,i)=>{(i?c.lineTo.bind(c):c.moveTo.bind(c))(x(n),y(known(n.hi)?n.hi:n.level));});
      for(const n of nodes.slice().reverse())c.lineTo(x(n),y(known(n.lo)?n.lo:n.level));c.closePath();c.fill();
      for(let i=0;i<nodes.length;i++){
        const n=nodes[i],prev=nodes[i-1];
        if(prev){c.setLineDash(n.gap||prev.gap?[6,6]:[]);line(x(prev),y(prev.level),x(n),y(n.level),C.accent,3);c.setLineDash([]);}
        circle(x(n),y(n.level),2.8,C.accent);
      }
      text(date(first.at),x1,795,19,C.muted,500,180,digits);
      if(first!==last) text(date(last.at),x2,795,19,C.muted,500,180,digits,"right");
      text("虚线表示休息期推算",600,795,18,C.muted,500,260,sans,"center");
    }else text("等待带日期的成绩记录",600,710,24,C.muted,500,800,sans,"center");
    section(881,"各键型历史相对表现","准确率百分点 · 谱族重抽 95% 区间");
    panel(48,912,1104,365);
    const axes=p?.axes || [];
    const ext=Math.max(.5,...axes.filter(r=>r.ok).flatMap(r=>[Math.abs(r.value),Math.abs(r.lo),Math.abs(r.hi)]));
    axisNames.forEach((name,i)=>{
      const a=axes.find(row=>row.index===i),col=i%2,row=Math.floor(i/2),sx=80+col*548,sy=959+row*65;
      text(name,sx,sy,22,C.ink,650,130);const left=sx+139,right=sx+356,mid=(left+right)/2;
      line(left,sy,right,sy,C.line,3);line(mid,sy-9,mid,sy+9,C.muted,1);
      if(a?.ok){
        const pos=v=>mid+(right-left)*v/(2*ext);
        line(pos(a.lo),sy,pos(a.hi),sy,C.accent,6);circle(pos(a.value),sy,7,C.accent);
        text(signed(a.value),sx+495,sy,23,C.ink,650,132,digits,"right");
        text(a.families+" 个谱族",sx+495,sy+21,15,C.muted,500,140,sans,"right");
      }else text("样本不足",sx+495,sy,19,C.muted,500,132,sans,"right");
    });
    text("中心为个人基线。同等星数下，该键型占比每增加 10 个百分点，预期变化为图示读数的十分之一。",80,1233,19,C.muted);
    section(1325,"深度机械体检",(m?.plays || 0)+" 局回放");
    panel(48,1356,1104,332);
    measures.forEach(([key,title,unit],i)=>{
      const metric=m?.metrics?.[key], row=Math.floor(i/3), col=i%3,x=80+col*360,y=1393+row*103;
      text(title,x,y,20,C.muted);
      const val=known(metric?.value)? (key.endsWith("_bias")&&metric.value>0?"+":"")+fixed(metric.value,key==="release_ratio"?2:1)+" "+unit:"—";
      text(val,x,y+35,30,C.ink,650,340,digits);
      text(metric?.n?metric.n+" 个样本"+(metric.ok?"":" · 样本较少"):"等待样本",x,y+63,15,C.muted);
    });
    const k=m?.knee,x=800,y=1496;
    text("叠速拐点",x,y,20,C.muted);text(known(k?.ms)?fixed(k.ms,1)+" ms":"—",x,y+35,30,C.accent,650,315,digits);
    text(known(k?.bpm)?"等效 1/4 拍 "+fixed(k.bpm,1)+" BPM":"等待同指连按样本",x,y+63,15,C.muted);
    text("按键与松手的负值偏早，正值偏晚。稳定度取按下误差四分位距与松手／按下四分位距之比。",80,1609,19,C.muted);
    const ci=known(k?.lo)&&known(k?.hi)?"95% 区间 "+fixed(k.lo,1)+"–"+fixed(k.hi,1)+" ms。":"";
    text("叠速拐点覆盖 "+(k?.families || 0)+" 个谱族，含 "+(k?.n || 0)+" 个 150 ms 内同指按下。"+ci+(k?.ok?"":k?.reason || "等待配对的回放与谱面。"),80,1650,19,C.muted);
    section(1735,"94%–97% 黄金练图推荐",(p?.rate===1.5?"1.5×":"原速")+" · "+(Number.isInteger(p?.axis)?axisNames[p.axis]:"综合键型"));
    const recH=90+recs.length*52;panel(48,1768,1104,recH);
    text(recs.length?"按预期准确率中心选谱。下方列出当前列表的前 "+recs.length+" 首。":"当前选择下尚无可推荐的练习谱。",80,1811,20,C.muted);
    recs.forEach((r,i)=>{
      const y=1860+i*52;
      text(r.chart.title+"  ["+(r.chart.difficulty || "—")+"]",80,y,23,C.ink,650,684);
      text(fixed(r.star)+"★"+(r.estimated?"（估）":"")+"  /  预期 "+fixed(r.expected,1)+"%",1120,y,21,C.accent,650,336,sans,"right");
    });
    line(68,canvas.height-87,1132,canvas.height-87,C.line);
    text("四轨手记  /  本地生成",68,canvas.height-48,22,C.ink,650);
    text("水平星数对应约 96% 准确率，统计基于本次勾选账号。",1132,canvas.height-48,19,C.muted,500,758,sans,"right");
    return canvas;
  }
  async function download(data){
    const canvas=draw(data),blob=await new Promise((resolve,reject)=>canvas.toBlob(result=>result?resolve(result):reject(Error("浏览器未能生成 PNG。")),"image/png"));
    const url=URL.createObjectURL(blob),link=document.createElement("a");
    link.href=url;link.download="四轨手记-"+(data.demo?"示例-":"")+new Date().toISOString().slice(0,10)+".png";
    document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  globalThis.TZCard={download};
})();
