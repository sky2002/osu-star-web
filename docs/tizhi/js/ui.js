(() => {
  "use strict";
  const {byId,make,axisNames,drawTrend,drawKnee,renderOverview,renderAxes,renderMechanics,renderRecs}=window.TZView;
  const api=globalThis.TZ;
  const fileInput=byId("file-input"),folderInput=byId("folder-input"),zone=byId("drop-zone");
  const status=message=>{byId("import-status").textContent=message;};
  const fresh=()=>({scores:new Map(),replays:new Map(),maps:new Map(),selected:new Set(),manual:false,matched:null,files:0,issues:[]});
  let state=fresh(),ownState=null,catalog=null,chartIndex=null,profile=null,mechanics=null,visiblePlays=[],busy=false,tail=Promise.resolve();
  let revision=0;
  const supported=name=>/^(?:scores\.(?:db|json)|local-catalog\.json)$|\.(?:osu|osr|osz|zip)$/i.test(name);

  const opt=()=>({axis:byId("axis-select").value==="auto" ? "auto" : Number(byId("axis-select").value),rate:Number(byId("rate-select").value)});
  function controls(working){
    busy=working;
    for(const id of ["choose-files","choose-folder","demo-button","axis-select","rate-select"]) byId(id).disabled=working;
    byId("export-button").disabled=working || (!profile?.n&&!mechanics?.plays);
    byId("drop-zone").setAttribute("aria-busy",String(working));
  }
  function run(work){
    const next=tail.then(async()=>{
      document.body.dataset.state="busy";controls(true);
      try{await work();}
      catch(error){
        const message=error instanceof Error ? error.message : "请检查文件格式后重试。";
        state.issues.push(message);showWarnings();status("本次操作未完成。"+message);
      }finally{
        controls(false);document.body.dataset.state=state.files ? "ready" : "empty";
        document.body.dataset.revision=String(++revision);
      }
    });
    tail=next.catch(()=>{});
    return next;
  }
  async function getCatalog(){
    if(!catalog){
      catalog=await api.catalog();
      chartIndex=new Map(catalog.map(chart=>[chart.md5,chart]));
    }
    return catalog;
  }
  function addMap(map){
    const chart=chartIndex.get(map.md5);
    if(chart){
      map.family=chart.family;
      map.familyBucket=chart.familyBucket;
      map.is_sv=Boolean(map.is_sv || chart.is_sv);
      map.is_sb=Boolean(map.is_sb || chart.is_sb);
    }
    state.maps.set(map.md5,map);
    state.issues.push(...(map.warnings || []));
  }
  function showWarnings(){
    const list=byId("warnings-list"), unique=new Map();
    for(const issue of [...state.issues,...(state.matched?.warnings || [])]){
      const message=typeof issue==="string" ? issue : issue?.message;
      if(message) unique.set(message,(unique.get(message) || 0)+1);
    }
    list.replaceChildren();
    for(const [message,count] of unique) list.append(make("li","",message+(count>1?"（"+count+" 次）":"")));
    byId("import-warnings").hidden=!unique.size;
    byId("warnings-label").textContent="查看导入提示（"+unique.size+" 项）";
  }
  function choices(){
    const players=new Map((state.matched?.players || []).map(p=>[p.name,{name:p.name,count:p.count,replays:0}]));
    for(const replay of state.replays.values()){
      const p=players.get(replay.player) || {name:replay.player,count:0,replays:0};
      p.replays++;players.set(p.name,p);
    }
    return [...players.values()].sort((a,b)=>b.count-a.count || b.replays-a.replays || a.name.localeCompare(b.name));
  }
  function renderPlayers(){
    const items=choices();
    const focused=document.activeElement;
    const focusedChoice=focused?.id.startsWith("player-choice-") ? focused.id : null;
    if(!state.manual){
      const defaults=state.matched?.selected || [];
      const frequent=items.filter(row=>row.replays>50);
      state.selected=new Set(defaults.length ? defaults : (frequent.length ? frequent : items.slice(0,1)).map(row=>row.name));
    }
    const list=byId("players-list");list.replaceChildren();
    items.forEach((item,index)=>{
      const label=make("label","player-choice"), input=make("input");
      input.type="checkbox";input.id="player-choice-"+index;input.checked=state.selected.has(item.name);
      input.addEventListener("change",()=>{
        state.manual=true;
        if(input.checked) state.selected.add(item.name);else state.selected.delete(item.name);
        run(()=>refresh());
      });
      label.append(input,make("span","",item.name || "未命名账号"),make("small","",item.count+" 局 · "+item.replays+" 回放"));list.append(label);
    });
    if(!items.length) list.append(make("p","","导入后可选择账号。"));
    if(focusedChoice) byId(focusedChoice)?.focus({preventScroll:true});
    const all=[...state.selected];
    byId("player-summary").textContent=all.length>1 ? "已合并 "+all.length+" 个账号" : all.length ? all[0] : items.length ? "请勾选账号" : "选择玩家";
  }
  function updateRecFilters(){
    if(!profile){renderRecs(null);return;}
    const update=api.recommend(profile,visiblePlays,catalog,opt());
    profile={...profile,...update};
    renderRecs(profile);
  }
  function render(){
    renderOverview(profile);
    const approx=visiblePlays.reduce((n,row)=>n+Number(Boolean(row.estimated)),0);
    if(approx) byId("level-note").append(document.createTextNode("全历史有 "+approx+" 局使用估算的倍速星数。"));
    const native=visiblePlays.filter(row=>row.source==="lazer").length;
    if(native) byId("level-note").append(document.createTextNode("其中 "+native+" 局 lazer 回放已按 ScoreV1 统一重判；原生判定保留。"));
    const local=visiblePlays.filter(row=>row.chart.local).length;
    if(local) byId("level-note").append(document.createTextNode("含 "+local+" 局本地谱面评星，非排名谱读数供参考。"));
    const splitJudgments=visiblePlays.filter(row=>row.source!=="lazer" && row.mods & (1<<29)).length;
    if(splitJudgments) byId("level-note").append(document.createTextNode("所选历史中有 "+splitJudgments+" 局 ScoreV2 成绩，准确率按原生头尾判定数和 ScoreV1 权重计算。"));
    drawTrend(profile?.trend,byId("trend-range").value,state.files,profile?.n);
    renderAxes(profile?.axes);renderMechanics(mechanics);renderRecs(profile);
    byId("sample-count").textContent=(profile?.n || 0)+" 局有效成绩 · "+(mechanics?.plays || 0)+" 局配对回放";
    byId("demo-button").textContent=ownState ? "退出示例，返回我的记录 ↗" : "载入脱敏示例数据体验 ↗";
  }
  async function refresh(){
    renderPlayers();
    visiblePlays=(state.matched?.plays || []).filter(row=>state.selected.has(row.player));
    profile=visiblePlays.length ? await api.profile(visiblePlays,catalog,opt()) : null;
    mechanics=state.replays.size && state.selected.size ? await api.mechanics([...state.replays.values()],state.maps,[...state.selected]) : null;
    render();showWarnings();
  }
  async function addFiles(files){
    let done=0, valid=0,ignored=0;
    const supportedFiles=[];
    for (const file of files.filter(file=>supported(file.name))) {
      if (/\.zip$/i.test(file.name)) {
        status("正在打开采集包 "+file.name+"…");
        supportedFiles.push(...await api.openCollectorZip(file,status));
      } else supportedFiles.push(file);
    }
    if(!supportedFiles.length){status("没有可导入的文件。请选择采集 ZIP、scores.db、scores.json、.osr、.osu 或 .osz。");return;}
    await getCatalog();
    let checkpoint=performance.now();
    for(const file of supportedFiles){
      try{
        const bytes=new Uint8Array(await file.arrayBuffer()), name=file.name.toLowerCase();
        if(name==="local-catalog.json"){
          catalog=api.mergeLocalCatalog(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)),catalog);
          chartIndex=new Map(catalog.map(chart=>[chart.md5,chart]));
        }else if(name==="scores.json"){
          const parsed=api.parseCardScores(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)));
          for(const row of parsed.scores) state.scores.set(api.scoreKey(row),row);
          state.issues.push(...parsed.warnings);
        }else if(name==="scores.db"){
          const parsed=await api.parseScores(bytes);
          for(const row of parsed.scores) state.scores.set(api.scoreKey(row),row);
          state.issues.push(...parsed.warnings);
        }else if(name.endsWith(".osr")){
          const replay=await api.parseReplay(bytes,{lazy:true});
          let fileKey=file.sha256;
          if (!fileKey) {
            const contentHash=await crypto.subtle.digest("SHA-256",bytes);
            fileKey=Array.from(new Uint8Array(contentHash),b=>b.toString(16).padStart(2,"0")).join("");
          }
          state.replays.set(fileKey,replay);
          state.scores.set(api.scoreKey(replay),{...replay,frames:undefined});
        }else if(name.endsWith(".osz")){
          const maps=await api.parseArchive(bytes);
          for(const map of maps) addMap(map);
          state.issues.push(...(maps.warnings || []));
        }else{
          const map=await api.parseMap(bytes);
          if(map.mode===3 && map.keys===4) addMap(map);
          else ignored++;
        }
        valid++;
      }catch(error){if(error?.code==="non4k") ignored++;else state.issues.push(file.name+" · "+(error?.message || "无法读取这个文件。"));}
      done++;
      if(performance.now()-checkpoint>=24){
        status("正在本地读取 "+done+" / "+supportedFiles.length+" 个文件…");
        await new Promise(resolve=>setTimeout(resolve,0));
        checkpoint=performance.now();
      }
    }
    if(ignored) state.issues.push("已跳过 "+ignored+" 张其他模式或键数的谱面。");
    state.files+=valid;
    status("正在配对回放并统一重判…");
    const {analyseBatch,runImportQueues}=await import("./import-jobs.js");
    let replayStatus="", ratingStatus="", updated=0;
    function progress(force=false){
      if(!force && performance.now()-updated<100) return;
      updated=performance.now();
      status([replayStatus,ratingStatus].filter(Boolean).join(" · "));
    }
    // Ratings need only map bytes and mod settings. Wait for both paths before
    // matching scores, including on errors so a later import cannot race this one.
    const [analysis,ratings]=await runImportQueues(
      extra=>analyseBatch(state,(done,total)=>{replayStatus="分析回放 "+done+" / "+total;progress(done===total);},extra),
      extra=>api.localCatalog(state.maps,[...state.scores.values()],catalog,(message,force)=>{ratingStatus=message;progress(force);},null,extra)
    );
    if(analysis.status==="rejected" && ratings.status==="rejected")
      throw Error("回放分析失败："+(analysis.reason?.message ?? analysis.reason)+"。评星失败："+(ratings.reason?.message ?? ratings.reason));
    if(analysis.status==="rejected") throw analysis.reason;
    state.issues.push(...analysis.value);
    if(ratings.status==="rejected") throw ratings.reason;
    const local=ratings.value;
    catalog=local.catalog;chartIndex=new Map(catalog.map(chart=>[chart.md5,chart]));
    state.issues.push(...local.warnings);
    status("正在汇总成绩和机械体检…");
    state.matched=await api.matchScores([...state.scores.values()],catalog);
    await refresh();
    const prefix=ownState?"示例已载入":"本次已读取 "+valid+" 个文件";
    status(prefix+" · 当前有 "+state.scores.size+" 条 mania 成绩，"+state.replays.size+" 个回放，"+state.maps.size+" 张本地谱面。");
  }
  function accept(files){
    const captured=Array.from(files);
    if(!captured.some(file=>supported(file.name))){status("请选择采集 ZIP、scores.db、scores.json、.osr、.osu、.osz 或包含这些文件的文件夹。");return;}
    run(async()=>{
      if(ownState){state=ownState;ownState=null;}
      status("正在本地读取文件…");await addFiles(captured);
    });
  }
  async function entryFiles(entries){
    const files=[];
    const visit=async(entry)=>{
      if(entry.isFile){
        if(supported(entry.name)) files.push(await new Promise((ok,bad)=>entry.file(ok,bad)));
        return;
      }
      if(!entry.isDirectory) return;
      const reader=entry.createReader();
      while(true){
        const batch=await new Promise((ok,bad)=>reader.readEntries(ok,bad));
        if(!batch.length) break;
        for(const child of batch) await visit(child);
      }
    };
    for(const entry of entries) await visit(entry);
    return files;
  }
  function setTheme(dark){
    document.documentElement.dataset.theme=dark?"dark":"light";
    const text=dark?"切换浅色模式":"切换深色模式";
    byId("theme-toggle").title=text;byId("theme-toggle").setAttribute("aria-label",text);
    byId("theme-icon").textContent=dark?"☼":"◐";
  }
  let preferred=null;
  try{preferred=localStorage.getItem("four-key-theme");}catch{}
  setTheme(preferred ? preferred==="dark" : window.matchMedia("(prefers-color-scheme: dark)").matches);
  byId("theme-toggle").addEventListener("click",()=>{
    const dark=document.documentElement.dataset.theme!=="dark";setTheme(dark);
    try{localStorage.setItem("four-key-theme",dark?"dark":"light");}catch{}
  });
  for(const [button,input] of [["choose-files",fileInput],["choose-folder",folderInput]]){
    byId(button).addEventListener("click",()=>input.click());
    input.addEventListener("change",()=>{accept(input.files);input.value="";});
  }
  for(const type of ["dragenter","dragover"]) zone.addEventListener(type,event=>{
    event.preventDefault();zone.classList.add("is-over");
  });
  zone.addEventListener("dragleave",event=>{if(!zone.contains(event.relatedTarget)) zone.classList.remove("is-over");});
  zone.addEventListener("drop",event=>{
    event.preventDefault();zone.classList.remove("is-over");
    const transfer=event.dataTransfer, direct=Array.from(transfer.files), entries=[...transfer.items].map(item=>item.webkitGetAsEntry?.()).filter(Boolean);
    if(!entries.some(entry=>entry.isDirectory)){accept(direct);return;}
    run(async()=>{
      status("正在查看文件夹中的谱面和回放…");
      const files=await entryFiles(entries);
      if(files.length&&ownState){state=ownState;ownState=null;}
      await addFiles(files);
    });
  });
  for(const type of ["dragover","drop"]) document.addEventListener(type,event=>{
    if(event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  byId("demo-button").addEventListener("click",()=>run(async()=>{
    if(ownState){state=ownState;ownState=null;await refresh();status(state.files?"已返回你导入的记录。":"等待导入文件");return;}
    status("正在生成本地示例…");
    const files=await api.demoFiles(await getCatalog());ownState=state;state=fresh();await addFiles(files);
  }));
  axisNames.forEach((name,i)=>{const option=make("option","",name);option.value=String(i);byId("axis-select").append(option);});
  for(const key of ["axis-select","rate-select"]) byId(key).addEventListener("change",()=>{if(!busy&&profile) run(()=>updateRecFilters());});
  byId("trend-range").addEventListener("change",()=>drawTrend(profile?.trend,byId("trend-range").value,state.files,profile?.n));
  byId("export-button").addEventListener("click",()=>run(async()=>{
    await window.TZCard.download({profile,mechanics,players:state.selected.size,demo:Boolean(ownState),range:byId("trend-range").value});
    status("体质卡已生成，可在浏览器下载中查看 PNG。");
  }));
  document.addEventListener("click",event=>{const menu=byId("player-menu");if(menu.open&&!menu.contains(event.target))menu.open=false;});
  document.addEventListener("keydown",event=>{if(event.key==="Escape"&&byId("player-menu").open){byId("player-menu").open=false;byId("player-summary").focus();}});
  let oldWidth=0, redrawFrame=0;
  new ResizeObserver(entries=>{
    const width=Math.round(entries[0].contentRect.width);
    if(width===oldWidth) return;
    oldWidth=width;
    if(redrawFrame) return;
    redrawFrame=requestAnimationFrame(()=>{
      redrawFrame=0;
      drawTrend(profile?.trend,byId("trend-range").value,state.files,profile?.n);
      drawKnee(mechanics?.knee);
    });
  }).observe(byId("trend-chart"));
  render();renderPlayers();controls(false);
})();
