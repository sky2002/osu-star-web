(() => {
  "use strict";
  const axisNames = ["常规多押叠", "振指", "长锚", "乱", "切", "反面全按", "开放松手", "锁指"];
  const measures = [
    ["press_spread", "按键稳定度", "ms", "按下误差四分位距"],
    ["press_bias", "按键偏早／偏晚", "ms", "负值偏早，正值偏晚"],
    ["release_ratio", "松手稳定度", "×", "松手与按下四分位距之比"],
    ["release_bias", "松手偏早／偏晚", "ms", "负值偏早，正值偏晚"],
    ["chord_sync", "同手双押同步率", "%", "同手两键同步的比例"]
  ];
  const byId = id => document.getElementById(id);
  const known = value => typeof value === "number" && Number.isFinite(value);
  const fixed = (value, digits = 2) => known(value) ? value.toFixed(digits) : "—";
  const signed = value => (known(value) && value > 0 ? "+" : "") + fixed(value);
  const stars = (value, bound) => known(value) ? (bound ? "≥" : "") + fixed(value) : "—";
  const date = at => new Date(at).toISOString().slice(0, 10);
  function make(tag, cls, content) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (content != null) node.textContent = String(content);
    return node;
  }
  function svgElement(tag, attrs, content) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (content != null) node.textContent = content;
    return node;
  }
  function emptyPlot(host, message) {
    const box = make("div", "chart-empty");
    box.append(make("span", "", message));
    host.replaceChildren(box);
  }
  function visibleTrend(rows, range) {
    const nodes = (rows || []).filter(row => known(row.at) && known(row.level));
    return range === "recent" && nodes.length
      ? nodes.filter(row => row.at >= nodes[nodes.length - 1].at - 183 * 86400000) : nodes;
  }
  function chartBase(host, label, xMin, xMax, yMin, yMax, formatX, formatY) {
    const w = Math.max(235, Math.round(host.clientWidth)), h = w < 420 ? 142 : 165;
    const l = 35, r = w - 26, t = 13, b = h - 26;
    const svg = svgElement("svg", {viewBox: "0 0 " + w + " " + h, role: "img", "aria-label": label});
    svg.append(svgElement("title", {}, label));
    const x = val => xMin === xMax ? (r+l)/2 : l+(val-xMin)/(xMax-xMin)*(r-l);
    const y = val => b-(val-yMin)/(yMax-yMin || 1)*(b-t);
    for (let i = 0; i < 4; i++) {
      const val = yMin + (yMax-yMin)*i/3, py = y(val);
      svg.append(svgElement("line", {x1:l, x2:r, y1:py, y2:py, class:"grid-line"}),
        svgElement("text", {x:l-5,y:py+3,"text-anchor":"end",class:"tick"}, formatY(val)));
    }
    const ticks = xMax === xMin ? 1 : (w < 480 ? 3 : 5);
    for (let i = 0; i < ticks; i++) {
      const val = xMin+(xMax-xMin)*i/Math.max(1,ticks-1);
      svg.append(svgElement("text", {x:x(val),y:h-5,"text-anchor":"middle",class:"tick"},formatX(val)));
    }
    host.replaceChildren(svg);
    return {svg,x,y,t,b};
  }
  function drawTrend(rows, range, selected, readable) {
    const host = byId("trend-chart"), nodes = visibleTrend(rows,range);
    byId("trend-caption").textContent = "每个节点汇总 14 天。阴影表示 90% 不确定区间，虚线连接休息期推算。";
    if (!nodes.length) {
      emptyPlot(host, readable ? "当前选择下，带日期的成绩样本不足。" : selected ? "等待可用成绩" : "导入 scores.db 后显示趋势");
      return;
    }
    const low = Math.min(...nodes.map(p => known(p.lo) ? Math.min(p.level,p.lo) : p.level));
    const high = Math.max(...nodes.map(p => known(p.hi) ? Math.max(p.level,p.hi) : p.level));
    const buffer = Math.max(.1, (high-low)*.08), first = nodes[0], last = nodes[nodes.length-1];
    const shortRange=last.at-first.at<365*86400000;
    const {svg,x,y} = chartBase(host, "14 天水平趋势，单位为星", first.at,last.at,low-buffer,high+buffer,
      val => (shortRange ? date(val).slice(5) : date(val).slice(0,7)).replace("-","/"), val => val.toFixed(1)+"★");
    const coord = (p,key) => x(p.at).toFixed(2)+","+y(p[key]).toFixed(2);
    const path = rows => rows.join(" ");
    const bands = [];
    for (const node of nodes) {
      if (known(node.lo) && known(node.hi)) bands.push(node);
      else if (bands.length) {
        svg.append(svgElement("polygon", {class:"band",points:path(bands.map(p=>coord(p,"hi")).concat(bands.slice().reverse().map(p=>coord(p,"lo"))))}));
        bands.length = 0;
      }
    }
    if (bands.length) svg.append(svgElement("polygon", {class:"band",points:path(bands.map(p=>coord(p,"hi")).concat(bands.slice().reverse().map(p=>coord(p,"lo"))))}));
    for (let i=0;i<nodes.length;i++) {
      const p=nodes[i], prev=nodes[i-1];
      if (prev) svg.append(svgElement("line", {class:"data-line"+(p.gap || prev.gap || !p.n || !prev.n ? " projection" : ""),x1:x(prev.at),y1:y(prev.level),x2:x(p.at),y2:y(p.level)}));
      const dot=svgElement("circle",{cx:x(p.at),cy:y(p.level),r:nodes.length>55?1.45:2.5,class:"point"});
      dot.append(svgElement("title",{},date(p.at)+" · "+fixed(p.level)+"★ · "+p.n+" 局"));
      svg.append(dot);
    }
    byId("trend-caption").textContent = date(first.at)+" 至 "+date(last.at)+"（UTC）。阴影表示 90% 不确定区间，虚线连接休息期推算。";
  }
  function renderOverview(p) {
    const level=p?.level || {};
    byId("typical-level").textContent=stars(level.typical,level.lowerBound);
    byId("peak-level").textContent=stars(level.peak,level.peakBound);
    byId("level-range").textContent=known(level.lo)
      ? stars(level.lo,level.loBound)+(known(level.hi) ? "–"+fixed(level.hi) : " 至上界未定") : "—";
    byId("level-note").textContent= p?.n ? "常态取近期 "+level.n+" 局，其中 "+(level.censored || 0)+" 局达到 99%，按水平下界计入。"+(!known(level.peak)?"巅峰样本不足。":"") : "导入成绩后，可查看常态水平和段位参照。";
    byId("peak-level").title=level.peakReason?level.peakReason+"；涉及 "+level.peakN+" 局。":"";
    const refs=[];
    for(const [key,title] of [["course","整段"],["single","单曲"]]){
      const item=p?.dan?.[key]; if(item) refs.push(title+" "+item.label+"（"+fixed(item.star)+"★）");
    }
    byId("dan-reference").textContent=refs.length ? "REFORM "+(level.lowerBound?"下界":"常态")+"参照 · "+refs.join(" / ") : "";
  }
  function renderAxes(axes) {
    const host=byId("axes-chart"), grid=make("div","axis-grid");
    let extent=.5;
    for(const row of axes || []) if(row.ok) for(const key of ["lo","hi","value"]) if(known(row[key])) extent=Math.max(extent,Math.abs(row[key]));
    extent=Math.ceil(extent*10)/10;
    const position=v => Math.min(100,Math.max(0,50+50*v/extent));
    axisNames.forEach((name,i)=>{
      const row=axes?.find(item=>item.index===i), entry=make("div","axis-entry"), track=make("div","axis-track"), val=make("div","axis-value");
      entry.id="pattern-"+i;
      entry.append(make("span","axis-name",name),track,val);
      if(row?.ok && known(row.value)){
        if (known(row.lo) && known(row.hi)) {
          const band=make("i","axis-band");
          band.style.left=position(row.lo)+"%"; band.style.width=(position(row.hi)-position(row.lo))+"%";track.append(band);
        }
        const dot=make("i","axis-dot");dot.style.left=position(row.value)+"%";track.append(dot);
        val.append(make("span","",signed(row.value)),make("small","",signed(row.lo)+" 至 "+signed(row.hi)));
        entry.setAttribute("aria-label",name+"，相对表现 "+signed(row.value)+" 个百分点，95% 区间 "+signed(row.lo)+" 至 "+signed(row.hi)+"，覆盖 "+row.families+" 个谱族。");
        entry.title=name+" · "+signed(row.value)+" 个百分点；95% 区间 "+signed(row.lo)+" 至 "+signed(row.hi)+"，涉及 "+row.n+" 局。";
      }else{
        val.append(make("span","axis-missing","样本不足"));
        if(row?.families) val.append(make("small","",row.families+" 个谱族"));
      }
      grid.append(entry);
    });
    host.replaceChildren(grid,make("p","axis-scale","横轴两端为 ±"+fixed(extent)+" 个百分点。在同等星数下，某键型占比每增加 10 个百分点，模型估计的准确率变化为该行读数的十分之一。"));
  }
  function drawKnee(knee) {
    const host=byId("knee-chart"), rows=(knee?.curve || []).filter(p=>known(p.ms)&&known(p.error)).slice().sort((a,b)=>a.ms-b.ms);
    if(!rows.length){emptyPlot(host,"等待可配对的同指连按样本");return;}
    const xMin=Math.min(rows[0].ms,known(knee.ms)?knee.ms:Infinity), xMax=Math.max(rows[rows.length-1].ms,known(knee.ms)?knee.ms:-Infinity);
    const {svg,x,y,t,b}=chartBase(host,"叠键间隔与相对误差",xMin,xMax,0,Math.max(1,...rows.map(p=>p.error))*1.08,val=>val.toFixed(0),val=>val.toFixed(1));
    svg.append(svgElement("polyline",{class:"data-line",points:rows.map(p=>x(p.ms)+","+y(p.error)).join(" ")}));
    if(known(knee.ms)) svg.append(svgElement("line",{class:"knee-marker",x1:x(knee.ms),x2:x(knee.ms),y1:t,y2:b}));
    for(const p of rows){const dot=svgElement("circle",{cx:x(p.ms),cy:y(p.error),r:2.7,class:"point"});dot.append(svgElement("title",{},fixed(p.ms,0)+" ms · 相对误差 "+fixed(p.error)+"× · "+p.n+" 个音"));svg.append(dot);}
    host.append(make("p","caption","横轴为同指间隔（ms），纵轴为相对慢键的误差倍数。"));
  }
  function renderMechanics(m) {
    const host=byId("mechanics-metrics");host.replaceChildren();
    byId("mechanics-count").textContent=m ? (m.plays || 0)+" 局已配对" : "等待回放";
    const skippedReasons=Object.entries(m?.reasons || {}).map(([reason,n])=>reason.replace(/。$/,"")+"（"+n+" 局）。").join("");
    byId("mechanics-note").textContent=m ? "回放按勾选账号汇总。"+(m.missingMaps ? "另有 "+m.missingMaps+" 个回放缺少对应谱面。":"")+(m.skipped ? "另有 "+m.skipped+" 个回放未计入。"+skippedReasons:"") : "把 .osr 回放和对应的 .osu 或 .osz 一起拖入，即可按谱面自动配对。";
    for(const [key,title,unit,desc] of measures){
      const metric=m?.metrics?.[key];const box=make("div","measure");box.id="measure-"+key;
      const value=known(metric?.value) ? (key.endsWith("_bias") && metric.value>0 ? "+" : "")+fixed(metric.value,key==="release_ratio"?2:1)+" "+unit : "—";
      box.append(make("h3","",title),make("strong","",value),make("small","",desc+(metric?.n ? " · "+metric.n+" 个样本"+(metric.ok ? "":"（样本少）"):"")));
      host.append(box);
    }
    const k=m?.knee;
    byId("knee-level").textContent=known(k?.ms) ? fixed(k.ms,1)+" ms" : "—";
    const parts=[];
    if(known(k?.bpm)) parts.push("等效四分之一拍 "+fixed(k.bpm,1)+" BPM");
    if(known(k?.lo)&&known(k?.hi)) parts.push("95% 区间为 "+fixed(k.lo,1)+" 至 "+fixed(k.hi,1)+" ms");
    if(k?.families) parts.push("样本覆盖 "+k.families+" 个谱族，其中 150 ms 以内的同指按下有 "+(k.n || 0)+" 个");
    if(k&&!k.ok&&k.reason) parts.push(String(k.reason).replace(/。$/,""));
    byId("knee-note").textContent=parts.length ? parts.join("。")+"。" : "回放中的同指连按可用来估计误差开始抬升的间隔。";
    drawKnee(k);
  }
  function renderRecs(result) {
    const rows=result?.recommendations || [], host=byId("recommendation-list");
    byId("recommendation-count").textContent=rows.length+" 首";
    const auto=byId("axis-select").value==="auto";
    byId("filter-note").textContent=result?.n||rows.length ? auto ? (Number.isInteger(result.axis)?"自动选择了"+axisNames[result.axis]+"。":"当前综合八个键型选谱。") : "" : "";
    if(!rows.length){
      const msg=!result?.n ? "导入成绩后，将在这里列出符合目标准确率的练习谱。" : result.level?.lowerBound ? "常态水平只有下界，累积更多低于 99% 的有效成绩后可估计练图范围。" : "当前条件下没有可推荐的谱面。可切换目标键型或播放速度。";
      host.replaceChildren(make("p","rec-empty",msg));return;
    }
    const table=make("table","recs"),head=table.createTHead().insertRow(), body=table.createTBody();
    table.setAttribute("aria-label","黄金练图推荐");
    for(const title of ["曲名 / 难度","星数","主导键型","预期准确率 / 区间","历史最好","谱面"]) head.append(make("th","",title));
    rows.forEach((row,i)=>{
      const chart=row.chart, tr=body.insertRow(), song=tr.insertCell();tr.id="practice-row-"+i;
      song.append(make("strong","",chart.title || "未命名谱面"),make("small","",chart.difficulty || ""));
      const cell=(label,content)=>{const td=tr.insertCell();td.dataset.label=label;td.textContent=content;return td;};
      cell("星数",fixed(row.star)+"★"+(row.estimated?"（估）":""));
      cell("主导",Number.isInteger(row.dominant) ? axisNames[row.dominant]+" "+fixed(row.dominantShare*100,0)+"%" : "样本不足");
      const expected=cell("预期",fixed(row.expected,1)+"%");
      expected.append(make("small","",fixed(row.lo,1)+"–"+fixed(row.hi,1)+"%"));
      cell("历史",known(row.previous)?fixed(row.previous,1)+"%":"未打过");
      const td=tr.insertCell();
      if(/^https:\/\/osu\.ppy\.sh\/beatmapsets\/[1-9]\d*$/.test(row.url || "")){
        const a=make("a","","打开 ↗");a.id="practice-link-"+i;a.href=row.url;a.target="_blank";a.rel="noopener noreferrer";a.setAttribute("aria-label","打开谱面 "+(chart.title||""));td.append(a);
      }
    });
    host.replaceChildren(table);
  }
  window.TZView={byId,known,fixed,signed,stars,date,make,axisNames,measures,visibleTrend,drawTrend,drawKnee,renderOverview,renderAxes,renderMechanics,renderRecs};
})();
