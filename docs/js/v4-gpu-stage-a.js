import { stageAKernels } from './v4-gpu-stage-a-kernels.js';
import { readKernels, readLayout, readValues } from './v4-gpu-stage-a-read.js';

const codes={...stageAKernels,...readKernels};
const ceiling=Math.ceil;
const up=(n,d)=>ceiling(n/d);
const f32=Math.fround;
const bytes=a=>ArrayBuffer.isView(a)?new Uint8Array(a.buffer,a.byteOffset,a.byteLength):new Uint8Array(a);

function write(device,data) {
  const src=bytes(data);
  const buffer=device.createBuffer({size:Math.max(4,up(src.byteLength,4)*4),
    usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,mappedAtCreation:true});
  new Uint8Array(buffer.getMappedRange()).set(src);
  buffer.unmap();
  return buffer;
}

function session(model,cancel) {
  const {device,pipes,cap}=model;
  const owned=new Set(), retired=[];
  let command=null,pass=null,steps=0;
  const maxGroups=Math.min(65535,device.limits.maxComputeWorkgroupsPerDimension);
  const check=()=>{if(cancel?.())throw new DOMException('计算已取消','AbortError');};
  const own=buffer=>{owned.add(buffer);return buffer;};
  const alloc=(words,usage)=>{
    const size=Math.max(4,words*4);
    if(!Number.isSafeInteger(size)||size>cap)throw RangeError('计算分块超过设备容量');
    return own(device.createBuffer({size,usage}));
  };
  const make=n=>alloc(n,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST);
  const upload=data=>own(write(device,data));
  const free=buf=>{if(owned.delete(buf))retired.push(buf);};
  const begin=()=>command??=device.createCommandEncoder();
  const endPass=()=>{if(pass){pass.end();pass=null;}};
  function flush() {
    endPass();
    if(command){device.queue.submit([command.finish()]);command=null;}
    for(const buffer of retired)buffer.destroy();
    retired.length=0;steps=0;
  }
  function send(name,buffers,values,groups) {
    if(!groups)return;
    check();
    const wide=Math.min(groups,maxGroups),high=up(groups,wide);
    if(high>maxGroups)throw RangeError('计算分块数量超限');
    const params=own(device.createBuffer({size:96,usage:GPUBufferUsage.UNIFORM,mappedAtCreation:true}));
    new Uint32Array(params.getMappedRange()).set(values);params.unmap();
    const pipeline=pipes[name];
    const binding=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:[params,...buffers].map((buffer,binding)=>({binding,resource:{buffer}}))});
    pass??=begin().beginComputePass();
    pass.setPipeline(pipeline);pass.setBindGroup(0,binding);
    pass.dispatchWorkgroups(wide,high);
    free(params);if(++steps>=20)flush();
  }
  function slice(parts,start,count) {
    if(!count)return {buffer:make(1),temporary:true};
    const stop=start+count;
    const first=parts.find(p=>p.start<=start && start<p.start+p.count);
    if(first?.start===start && first.count===count)return {buffer:first.buffer,temporary:false};
    const dest=make(count);let copied=0;
    endPass();
    for(const part of parts){
      const a=Math.max(start,part.start),b=Math.min(stop,part.start+part.count);
      if(b<=a)continue;
      begin().copyBufferToBuffer(part.buffer,(a-part.start)*4,dest,(a-start)*4,(b-a)*4);
      copied+=b-a;
    }
    if(copied!==count)throw Error('计算输入区间有缺失');
    return {buffer:dest,temporary:true};
  }
  async function read(source,words) {
    const buffer=alloc(words,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
    endPass();begin().copyBufferToBuffer(source,0,buffer,0,4*words);flush();
    await buffer.mapAsync(GPUMapMode.READ);
    try{return new Float32Array(buffer.getMappedRange()).slice();}
    finally{buffer.unmap();free(buffer);}
  }
  function close(keep=[]) {
    // Both successful exits already submitted their last dispatch. Discard an
    // unfinished batch on failure, including a cancellation between dispatches.
    endPass();command=null;
    for(const buffer of keep)owned.delete(buffer);
    for(const buffer of owned)buffer.destroy();owned.clear();
    for(const buffer of retired)buffer.destroy();retired.length=0;
  }
  return {make,upload,free,send,read,slice,check,flush,close};
}

export function timeBounds(times, margin) {
  const words=new Uint32Array(times.length*8);
  const real=new Float32Array(words.buffer);
  let a=0,b=0,s=0,t=0;
  for(let i=0;i<times.length;i++){
    while(times[a]-times[i]<-15000.0001)a++;
    while(b<times.length && times[b]-times[i]<=margin+0.0001)b++;
    while(times[s]-times[i]<-0.0001)s++;
    while(t<times.length && times[t]-times[i]<=0.0001)t++;
    const rel=times[i]-times[0],hi=f32(rel);
    const at=i*8;
    real[at]=hi;real[at+1]=rel-hi;
    words[at+2]=a;words[at+3]=b;
    words[at+4]=s;words[at+5]=t;
  }
  return words;
}

export function groupData(times,start,count) {
  const bounds=[],rates=[],stop=start+count;
  for(let i=start;i<stop;){
    let j=i+1;
    while(j<stop && times[j]-times[j-1]<=0.0001)j++;
    bounds.push(i-start,j-start);
    const gap=j<times.length?times[j]-times[i]:0;
    const elapsed=f32(gap);
    for(const tau of [5000,30000,120000]){
      const power=gap>2000?f32(f32(-2000/tau)-f32(f32(elapsed-2000)/3000)):f32(-elapsed/tau);
      rates.push(f32(Math.exp(power)));
    }
    i=j;
  }
  return {groups:Uint32Array.from(bounds),rates:Float32Array.from(rates)};
}

function ranges(n,limit,times=null) {
  const parts=[];
  for(let start=0;start<n;){
    let end=Math.min(n,start+limit);
    if(times && end<n){
      while(end>start && times[end]-times[end-1]<=0.0001)end--;
      if(end===start)throw RangeError('同刻动作超过计算设备容量');
    }
    parts.push({start,count:end-start});start=end;
  }
  return parts;
}

async function evaluate(model,job,tk) {
  const {layout,packed,table,readout,limit}=model;
  const {send,make,free,upload}=job;
  const total=tk.times.length;
  if(!total)throw Error('谱面没有物件');
  const actions=ranges(total,limit,tk.times);
  const notes=ranges(tk.heads.length,limit),longs=ranges(tk.lnH.length,limit);
  const dense=(index,count,x,first=false)=>{
    const [depth,width,mirror,offset,,bias]=layout.blocks[index];
    const mode=first?1:mirror?2:0;
    const cols=mode?width*2:width;
    const y=make(count*cols);
    send('matrix',[x,packed,y],[count,depth,cols,width,mode,offset/4,bias/4],
      up(count,8)*up(cols,32));
    return y;
  };
  const norm=(index,n,x)=>{
    const [scale,bias]=layout.adjust[index];
    const y=make(n*192);
    send('normal',[x,packed,y],[n,scale/4,bias/4],up(n,64));
    return y;
  };
  const point=(mode,count,x,z=x)=>{
    const y=make(count);
    send('point',[x,z,y],[count,mode],up(count,64));return y;
  };
  const add=(n,a,b)=>{
    const out=point(0,n,a,b);free(a);free(b);return out;
  };
  const splitTimes=[0,1000].map(m=>timeBounds(tk.times,m));
  for(const part of actions){
    const {start,count}=part;
    const x=upload(tk.x.subarray(start*7,(start+count)*7));
    part.h=dense(0,count,x,true);free(x);
    part.maps=splitTimes.map(words=>upload(words.subarray(start*8,(start+count)*8)));
  }
  for(let b=0;b<3;b++){
    const map=b===2?1:0;
    for(const part of actions){
      const n=part.count;
      if(b===1){
        part.h=add(n*192,part.h,dense(23,n,part.next));free(part.next);
      }
      const source=norm(2*b,n,part.h);
      for(const [j,id] of ['q','k','v'].entries())part[id]=dense(1+3*b+j,n,source);
      free(source);
    }
    for(const part of actions){
      const {count,start}=part;
      const left=splitTimes[map][start*8+2],right=splitTimes[map][(start+count-1)*8+3];
      const keys=actions.filter(other=>other.start<right && other.start+other.count>left);
      const state=make(count*12),y=make(count*192);
      for(const [i,other] of keys.entries()){
        send('windowMix',[part.q,other.k,other.v,table,part.maps[map],other.maps[map],y,state],
          [count,other.start,other.count,b,i,i+1===keys.length?1:0],count*6);
      }
      part.mix=y;free(state);
    }
    const state=b===0?make(24):null;
    for(const part of actions){
      const n=part.count;
      for(const key of ['q','k','v'])free(part[key]);
      part.h=add(n*192,part.h,dense(10+4*b,n,part.mix));free(part.mix);
      const z=norm(2*b+1,n,part.h);
      const gate=dense(11+4*b,n,z),upward=dense(12+4*b,n,z);free(z);
      const mix=point(1,n*256,gate,upward);free(gate);free(upward);
      part.h=add(n*192,part.h,dense(13+4*b,n,mix));free(mix);
      if(b===0){
        const z=norm(6,n,part.h),x=dense(22,n,z);free(z);
        const data=groupData(tk.times,part.start,n);
        const groups=upload(data.groups),rates=upload(data.rates);
        const count=data.groups.length/2,tiles=up(count,32);
        const bridge=make(tiles*48),prefix=make(tiles*24);
        part.pre=make(n*24);part.next=make(n*24);
        const buffers=[x,groups,rates,bridge,prefix,part.pre,part.next];
        send('temporal',buffers,[count,0],tiles);
        send('tilePrefix',[bridge,state,prefix],[tiles],1);
        send('temporal',buffers,[count,1],tiles);
        for(const buffer of [x,groups,rates,bridge,prefix])free(buffer);
      }
    }
    if(state)free(state);
  }
  for(const part of actions){
    const n=part.count;
    for(const buf of part.maps)free(buf);
    const z=norm(7,n,part.h);free(part.h);
    const phi=x=>{
      const t=dense(24,n,x);
      const u=point(2,n*192,t);free(t);
      const v=dense(25,n,u);free(u);return v;
    };
    const a=phi(z),swap=point(3,n*192,z),b=phi(swap);free(swap);
    const sum=add(n*192,a,b),joined=point(4,n*192,z,sum);free(sum);free(z);
    part.h=norm(8,n,joined);free(joined);
  }
  function gather(ids,start,n,y,stride=192,offset=0) {
    const selected=Uint32Array.from(ids.subarray(start,start+n));
    let low=total,high=0;
    for(const i of selected){low=Math.min(low,i);high=Math.max(high,i);}
    const keys=upload(selected);
    for(const part of actions){
      if(part.start>high||part.start+part.count<=low)continue;
      send('gather',[part.h,keys,y],[n,part.start,part.count,stride,offset],up(n*192,64));
    }
    free(keys);
  }
  for(const part of notes){
    const {start,count}=part;
    const x=make(count*192);gather(tk.heads,start,count,x);
    part.Ap=dense(26,count,x);part.Bp=dense(27,count,x);free(x);
  }
  for(const part of longs){
    const {start,count}=part;
    const pair=make(count*385),tail=make(count*192);
    gather(tk.lnH,start,count,pair,385);
    gather(tk.lnT,start,count,pair,385,192);gather(tk.lnT,start,count,tail);
    const d=upload(tk.duration.subarray(start,start+count));
    send('lastColumn',[d,pair],[count],up(count,64));free(d);
    const raw=dense(28,count,pair);free(pair);
    const active=point(5,count*64,raw,readout);free(raw);
    const joint=dense(29,count,active);free(active);
    part.rho=point(6,count,joint);
    const x=point(7,count*192,joint,tail);free(joint);free(tail);
    part.Ar=dense(30,count,x);part.Br=dense(31,count,x);free(x);
  }
  const outputs={};
  for(const [list,names] of [[actions,['h','pre']],[notes,['Ap','Bp']],[longs,['Ar','Br','rho']]]){
    for(const name of names)outputs[name]=list.map(part=>({start:part.start,count:part.count,buffer:part[name]}));
  }
  job.flush();await model.device.queue.onSubmittedWorkDone();job.check();
  return outputs;
}

export async function createStageA(device,{layout,packed,table,readout}) {
  if(!layout||packed.byteLength!==layout.bytes||table.byteLength!==77220)throw Error('计算参数大小不符');
  const spec=readLayout(readout.byteLength/4);
  const cap=Math.min(device.limits.maxStorageBufferBindingSize,device.limits.maxBufferSize);
  if(Math.max(packed.byteLength,table.byteLength,readout.byteLength)>cap)throw RangeError('设备容量不足');
  const store=[];
  const resident=data=>{const buffer=write(device,data);store.push(buffer);return buffer;};
  let model;
  try{
    // The readout view may share growable linear memory with a concurrent job.
    // Capture it before yielding to asynchronous pipeline compilation.
    model={device,cap,limit:Math.floor(cap/(602*4)),layout,spec,
      packed:resident(packed),table:resident(table),readout:resident(readout)};
    model.pipes=Object.fromEntries(await Promise.all(Object.entries(codes).map(async ([name,code])=>{
      const module=device.createShaderModule({code});
      return [name,await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}})];
    })));
  }catch(error){for(const buffer of store)buffer.destroy();throw error;}
  return {
    async run(actions,isCancelled){
      const job=session(model,isCancelled);
      let keep=[];
      try{
        const outputs=await evaluate(model,job,actions);
        keep=Object.values(outputs).flat().map(part=>part.buffer);
        return {...outputs,dispose(){for(const buf of keep)buf.destroy();keep.length=0;}};
      }finally{job.close(keep);}
    },
    async calibrate(actions,hidden,fixed,config,theta,isCancelled,withHead=false){
      const job=session(model,isCancelled);
      try{return await readValues(job,model,actions,hidden,fixed,config,theta,withHead);}
      finally{job.close();}
    },
    dispose(){for(const buffer of store)buffer.destroy();store.length=0;}
  };
}
