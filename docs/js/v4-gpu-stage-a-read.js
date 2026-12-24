import { bindings, kernel } from './v4-gpu-stage-a-kernels.js';

const f='f32', u='u32';
const bins=kernel(bindings(['h',f],['scores',f],['limits','vec4<u32>'],['sums',f,true]),`
  let i=group*64u+lane;if(i>=p(0u)*196u){return;}
  let b=i/196u;let c=i%196u;let edge=limits[b];
  if(edge.y==edge.x){if(c==195u && p(1u)==0u){sums[i]=-1e30;}return;}
  var val=sums[i];
  if(c<192u){
    for(var j=edge.x;j<edge.y;j++){val+=h[j*192u+c];}
  }else if(c==192u){val+=f32(edge.y-edge.x);}
  else if(c==193u){val+=f32(edge.w-edge.z);}
  else{
    // The maximum of an empty set starts below every possible clipped logit.
    if(c==195u && p(1u)==0u){val=-1e30;}
    for(var j=edge.z;j<edge.w;j++){
      let loss=clamp(1.0-scores[j],0.0001,0.9999);
      let z=log(loss)-log(1.0-loss);
      if(c==194u){val+=z;}else{val=max(val,z);}
    }
  }
  sums[i]=val;`);

// Round binary32 to a binary16 value with explicit nearest-even ties. Native
// packing instructions on some backends truncate and move the final readout.
const format=kernel(bindings(['sums',f],['adj',f],['y',f,true],['mask',u,true])+`
fn nearest16(value:f32)->f32 {
  let bits=bitcast<u32>(value);
  let magnitude=bits&0x7fffffffu;
  let sgn=bits&0x80000000u;
  if(magnitude>=0x7f800000u){return value;}
  if(magnitude>=0x477ff000u){return bitcast<f32>(sgn|0x7f800000u);}
  if(magnitude<0x38800000u){
    let units=abs(value)*16777216.0;
    let base=u32(units);
    let tail=units-f32(base);
    let increment=select(0u,1u,tail>0.5 || (tail==0.5 && (base&1u)!=0u));
    let rounded=f32(base+increment)*0.000000059604644775390625;
    return bitcast<f32>(sgn|bitcast<u32>(rounded));
  }
  let even=(magnitude>>13u)&1u;
  return bitcast<f32>(sgn|((magnitude+0xfffu+even)&0xffffe000u));
}`,`
  let i=group*64u+lane;if(i>=p(0u)*196u){return;}
  let b=i/196u;let c=i%196u;let base=b*196u;let n=sums[base+192u];
  if(c==0u){mask[b]=select(0u,1u,n>0);}
  var z=sums[i];let judged=sums[base+193u];
  if(c<192u){z/=max(n,1.0);}
  if(c==194u){z/=max(judged,1.0);}
  if(c==195u && judged==0.0){z=0.0;}
  let rounded=nearest16(z);
  y[i]=select(0.0,(rounded-adj[c])/adj[196u+c],n>0);`);

const band=kernel(bindings(['x',f],['w',f],['y',f,true],['mask',u])+`
var<workgroup> panel:array<array<f32,16>,8>;
var<workgroup> coeff:array<array<vec4<f32>,8>,16>;`,`
  let t=group/2u*8u+lid.y;let c=group%2u*32u+lid.x*4u;
  let width=p(1u);let taps=p(2u);var total=vec4<f32>(0);
  for(var tap=0u;tap<taps;tap++){
    let src=i32(t)+(i32(tap)-i32(taps/2u))*i32(p(3u));
    for(var base=0u;base<width;base+=16u){
      for(var j=lid.x;j<16u;j+=8u){
        var val=0.0;
        if(src>=0 && src<i32(p(0u)) && base+j<width){val=x[u32(src)*width+base+j];}
        panel[lid.y][j]=val;
      }
      for(var j=lid.y;j<16u;j+=8u){
        var val=vec4<f32>(0);
        if(base+j<width){
          let at=p(4u)+((c/8u*taps+tap)*width+base+j)*8u+c%8u;
          val=vec4<f32>(w[at],w[at+1u],w[at+2u],w[at+3u]);
        }
        coeff[j][lid.x]=val;
      }
      workgroupBarrier();
      for(var j=0u;j<16u;j++){total+=panel[lid.y][j]*coeff[j][lid.x];}
      workgroupBarrier();
    }
  }
  if(t<p(0u)){
    for(var j=0u;j<4u;j++){
      var z=total[j]+w[p(5u)+c+j];
      if(p(6u)!=0u){let a=min(abs(z)*1024.0,8192.0);let n=u32(a);
        z=max(z,0.0)-mix(w[n],w[min(n+1u,8192u)],fract(a));}
      if(p(7u)!=0u && mask[t]==0u){z=0.0;}
      y[p(8u)+t*64u+c+j]=z;
    }
  }`,'8,8');

// Each head gets an independent workgroup. Unroll consecutive loads to hide
// memory latency without changing the fitted column-major float32 sum order.
const statsStep=16;
const statsTerm=offset=>`{let z=x[base+(t+${offset}u)*64u];s+=z;sq+=z*z;}`;
const stats=kernel(bindings(['x',f],['out',f,true]),`
  var s=0.0;var sq=0.0;
  for(var c=0u;c<64u;c++){
    let base=group*p(0u)*64u+c;
    var t=0u;
    for(;t+${statsStep}u<=p(0u);t+=${statsStep}u){
      ${Array.from({length:statsStep},(_,i)=>statsTerm(i)).join('\n')}
    }
    for(;t<p(0u);t++)${statsTerm(0)}
  }
  let n=f32(p(1u)*64u);let mean=s/n;
  out[group*2u]=mean;
  out[group*2u+1u]=1.0/sqrt(max(0.0,sq/n-mean*mean)+0.00001);`,'1');
const scale=kernel(bindings(['x',f],['w',f],['moments',f],['mask',u],['y',f,true]),`
  let i=group*64u+lane;if(i>=p(0u)*64u){return;}
  let head=p(3u);let c=i%64u;
  let a=moments[head*2u+1u]*w[p(1u)+c];
  let b=w[p(2u)+c]-moments[head*2u]*a;
  y[i]=select(0.0,x[head*p(0u)*64u+i]*a+b,mask[i/64u]!=0u);`);
const residual=kernel(bindings(['z',f],['mask',u],['x',f,true]),`
  let i=group*64u+lane;if(i<p(0u)*64u && mask[i/64u]!=0u){x[p(1u)+i]+=z[i];}`);
const column=kernel(bindings(['x',f],['w',f],['mask',u],['scores',f,true]),`
  let t=group*64u+lane;if(t>=p(0u)){return;}
  var s=0.0;for(var c=0u;c<64u;c++){s+=x[t*64u+c]*w[p(1u)+c];}
  scores[t]=select(-1e9,(s+w[p(2u)])/w[p(3u)+2u],mask[t]!=0u);`);
const combine=kernel(bindings(['scores',f],['w',f],['y',f,true]),`
  var peak=-1e9;for(var t=0u;t<p(0u);t++){peak=max(peak,scores[t]);}
  var s=0.0;for(var t=0u;t<p(0u);t++){s+=exp(scores[t]-peak);}
  let result=w[p(3u)+2u]*((peak+log(s))-log(f32(p(1u))));
  let intercept=w[p(3u)]+result;
  let slope=w[p(3u)+1u];
  y[p(2u)]=intercept+slope*bitcast<f32>(p(4u));
  y[5u+2u*p(2u)]=intercept;
  y[6u+2u*p(2u)]=slope;`,'1');
export const readKernels={bins,format,band,stats,scale,residual,column,combine};

export function readLayout(words) {
  let pos=8193;
  const take=n=>{const i=pos;pos+=n;return i;};
  const result=Array.from({length:5},()=>{
    const base=take(3);
    const affine=(width,taps)=>({width,taps,w:take(64*width*taps),b:take(64)});
    const first=affine(196,1);
    const pairs=[1,2,4,8,1].map(step=>({step,a:affine(64,3),b:affine(64,1)}));
    const last=affine(64,1);
    const norms=Array.from({length:6},()=>({w:take(64),b:take(64)}));
    return {base,first,pairs,last,norms,w:take(64),b:take(1)};
  });
  if(pos!==words)throw Error('计算参数大小不符');
  return result;
}

export async function readValues(job, model, actions, hidden, fixed, config, theta, withHead=false) {
  const {make,upload,free,send,read,slice}=job;
  const {readout,spec}=model;
  const times=actions.times, heads=actions.heads;
  const length=Math.min(config.nb,Math.floor((times[times.length-1]-times[0])/config.bms)+1);
  const rows=Math.max(8,length);
  const edge=new Uint32Array(rows+1);
  let previous=-1,valid=0;
  for(let i=0;i<times.length;i++){
    const bin=Math.floor((times[i]-times[0])/config.bms);
    if(bin>=length)break;
    if(previous!==bin){valid++;previous=bin;}
    edge[bin+1]++;
  }
  for(let b=0;b<rows;b++)edge[b+1]+=edge[b];
  const sums=make(rows*196);
  const scoreParts=ArrayBuffer.isView(fixed) ? [{start:0,count:fixed.length,buffer:upload(Float32Array.from(fixed))}] : fixed;
  let note=0;
  for(const {buffer,start,count} of hidden){
    if(start>=edge[rows])break;
    const first=note;
    const limit=new Uint32Array(rows*4);
    for(let b=0;b<rows;b++){
      const lo=Math.max(start,Math.min(start+count,edge[b]));
      const hi=Math.max(start,Math.min(start+count,edge[b+1]));
      const before=note;
      while(note<heads.length && heads[note]<hi)note++;
      limit.set([lo-start,hi-start,before-first,note-first],b*4);
    }
    const index=upload(limit);
    const piece=slice(scoreParts,first,note-first);
    send('bins',[buffer,piece.buffer,index,sums],[rows,start],Math.ceil(rows*196/64));
    free(index);if(piece.temporary)free(piece.buffer);
  }
  const center=upload(Float32Array.from([...config.hs.m,...config.hs.s]));
  const input=make(rows*196), mask=make(rows);
  send('format',[sums,center,input,mask],[rows],Math.ceil(rows*196/64));
  free(sums);free(center);
  // Only hidden states and their moments survive between layers. Keep those
  // in disjoint head slices, and reuse scratch buffers for the other passes.
  const stride=rows*64;
  const h=make(stride*spec.length), u=make(stride), v=make(stride), r=make(stride);
  const moments=make(2*spec.length), scores=make(rows), result=make(15);
  const thetaBits=new Uint32Array(Float32Array.of(theta).buffer)[0];
  const apply=(layer,src,dest,step=0,act=0,mute=0,offset=0)=>send('band',[src,readout,dest,mask],
      [rows,layer.width,layer.taps,step,layer.w,layer.b,act,mute,offset],Math.ceil(rows/8)*2);
  for(const [i,head] of spec.entries()) apply(head.first,input,h,0,1,1,i*stride);
  for(let j=0;j<spec[0].norms.length;j++){
    send('stats',[h,moments],[rows,Math.max(1,valid)],spec.length);
    for(const [i,head] of spec.entries()){
      const norm=head.norms[j], pair=head.pairs[j];
      send('scale',[h,readout,moments,mask,u],[rows,norm.w,norm.b,i],rows);
      if(pair){
        apply(pair.a,u,v,pair.step,1);
        apply(pair.b,v,r);
        send('residual',[r,mask,h],[rows,i*stride],rows);
      }else{
        apply(head.last,u,v,0,1);
        send('column',[v,readout,mask,scores],[rows,head.w,head.b,head.base],Math.ceil(rows/64));
        send('combine',[scores,readout,result],[rows,Math.max(1,valid),i,head.base,thetaBits],1);
      }
    }
  }
  if(!withHead)return read(result,5);
  const values=await read(result,15);
  const head=spec.map((_,i)=>[values[5+2*i],values[6+2*i]]);
  return {values:values.subarray(0,5),head};
}
