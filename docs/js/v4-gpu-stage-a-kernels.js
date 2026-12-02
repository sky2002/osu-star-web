// Binding zero is a small immutable dispatch record. Remaining bindings occur
// in the order listed at each call site. All addressing is in elements.
export function kernel(declarations, body, size = '64') {
  return `struct Settings { words: array<vec4<u32>, 6> };
@group(0) @binding(0) var<uniform> cfg: Settings;
fn p(i:u32)->u32 { return cfg.words[i/4u][i%4u]; }
${declarations}
@compute @workgroup_size(${size})
fn main(@builtin(workgroup_id) wg:vec3<u32>, @builtin(num_workgroups) ng:vec3<u32>,
        @builtin(local_invocation_id) lid:vec3<u32>, @builtin(local_invocation_index) lane:u32) {
  let group=wg.y*ng.x+wg.x;
  ${body}
}`;
}

export function bindings(...specs) {
  return specs.map(([name, type, write], i) =>
    `@group(0) @binding(${i+1}) var<storage, ${write ? 'read_write' : 'read'}> ${name}:array<${type}>;`).join('\n');
}
const f='f32', u='u32', v='vec4<f32>';
const matrix=kernel(bindings(['x',f],['w',v],['y',f,true])+`
var<workgroup> panel:array<array<f32,16>,8>;
var<workgroup> coeff:array<array<vec4<f32>,8>,16>;`,`
  let tiles=(p(2u)+31u)/32u;
  let row=group/tiles*8u+lid.y;
  let col=group%tiles*32u+lid.x*4u;
  let depth=p(1u); let span=p(3u); let style=p(4u);
  let flip=style!=0u && col>=span;
  let wc=select(col,col-span,flip);
  var sum=vec4<f32>(0);
  for(var base=0u;base<depth;base+=16u) {
    for(var j=lid.x;j<16u;j+=8u) {
      let k=base+j;
      var val=0.0;
      if(row<p(0u) && k<depth){val=x[row*depth+k];}
      panel[lid.y][j]=val;
    }
    for(var j=lid.y;j<16u;j+=8u) {
      var k=base+j; var val=vec4<f32>(0);
      if(k<depth && col<p(2u)) {
        if(flip && style==1u && k<4u){k=3u-k;}
        if(flip && style==2u){k=(k+depth/2u)%depth;}
        val=w[p(5u)/4u+(wc/16u*depth+k)*4u+wc%16u/4u];
      }
      coeff[j][lid.x]=val;
    }
    workgroupBarrier();
    for(var j=0u;j<16u;j++){sum+=panel[lid.y][j]*coeff[j][lid.x];}
    workgroupBarrier();
  }
  if(row<p(0u) && col<p(2u)) {
    let bc=select(col,wc,style==1u);
    let result=sum+w[(p(6u)+bc)/4u];
    for(var j=0u;j<4u && col+j<p(2u);j++){y[row*p(2u)+col+j]=result[j];}
  }`,'8,8');

const normal=kernel(bindings(['x',v],['w',v],['y',v,true]),`
  let r=group*64u+lane;
  if(r>=p(0u)){return;}
  var total=vec4<f32>(0); var sq=vec4<f32>(0);
  for(var j=0u;j<48u;j++){let z=x[r*48u+j];total+=z;sq+=z*z;}
  let mean=((total.x+total.y)+(total.z+total.w))/192.0;
  let second=((sq.x+sq.y)+(sq.z+sq.w))/192.0;
  let inv=1.0/sqrt(second-mean*mean+0.00001);
  for(var j=0u;j<48u;j++){
    y[r*48u+j]=(x[r*48u+j]-mean)*inv*w[p(1u)/4u+j]+w[p(2u)/4u+j];
  }`);

const point=kernel(bindings(['x',f],['z',f],['y',f,true]),`
  let i=group*64u+lane; if(i>=p(0u)){return;}
  let mode=p(1u); let row=i/192u; let col=i%192u;
  switch mode {
    case 0u:{y[i]=x[i]+z[i];}
    case 1u:{y[i]=x[i]/(1.0+exp(-x[i]))*z[i];}
    case 2u:{let a=x[row*384u+col];y[i]=a/(1.0+exp(-a))*x[row*384u+192u+col];}
    case 3u:{y[i]=x[row*192u+(col+96u)%192u];}
    case 4u:{let j=row*192u+col%96u;let a=x[j];let b=x[j+96u];
      let t=(a-b)*0.7071067811865476;
      y[i]=select((a+b)*0.7071067811865476,sqrt(t*t+0.01)-0.1,col>=96u)+0.5*z[i];}
    case 5u:{let a=x[i];let m=abs(a);let value=min(m*1024.0,8192.0);let j=u32(value);
      let tail=mix(z[j],z[min(j+1u,8192u)],fract(value));y[i]=max(a,0.0)-tail;}
    case 6u:{y[i]=0.85/(1.0+exp(-x[i*193u+192u]));}
    default:{y[i]=x[row*193u+col]+z[i];}
  }`);

const windowMix=kernel(bindings(['q',v],['k',v],['vmap',v],['tab',f],
    ['qinfo','vec4<u32>'],['kinfo','vec4<u32>'],['out',v,true],['carry','vec2<f32>',true])+`
var<workgroup> factors:array<vec2<f32>,32>;
var<workgroup> partial:array<array<vec4<f32>,8>,32>;`,`
  let r=group/6u;let h=group%6u;if(r>=p(0u)){return;}
  let rowInfo=qinfo[r*2u];let same=qinfo[r*2u+1u];
  let left=max(rowInfo.z,p(1u))-p(1u);
  let right=min(rowInfo.w,p(1u)+p(2u));let stop=select(0u,right-p(1u),right>p(1u));
  let qbase=r*48u+h*8u;let tb=p(3u)*6435u;let bb=tb+(h%3u)*65u;
  let vb=tb+195u+(h%3u)*2080u;
  var query:array<vec4<f32>,8>;var value:array<vec4<f32>,8>;
  for(var j=0u;j<8u;j++){query[j]=q[qbase+j];value[j]=vec4<f32>(0);}
  var mass=0.0;var peak=-3.402823e38;
  for(var s=left+lane;s<stop;s+=32u) {
    let other=kinfo[s*2u];
    let dt=(bitcast<f32>(other.x)-bitcast<f32>(rowInfo.x))+
           (bitcast<f32>(other.y)-bitcast<f32>(rowInfo.y));
    let pos=min(31.0,log(1.0+abs(dt)/10.0)/0.23593182861804962);
    let floorPos=min(30u,u32(pos));var a=floorPos+select(0u,32u,dt>0);
    var mixBy=pos-f32(floorPos);
    if(s+p(1u)>=same.x && s+p(1u)<same.y){a=64u;mixBy=0.0;}
    let b=min(64u,a+1u);let kb=s*48u+h*8u;
    var dots=vec4<f32>(0);
    for(var j=0u;j<8u;j++){dots+=query[j]*k[kb+j];}
    let product=((dots.x+dots.y)+(dots.z+dots.w))*0.1767766952966369;
    let score=product+mix(tab[bb+a],tab[bb+b],mixBy);
    let next=max(peak,score);let old=exp(peak-next);let weight=exp(score-next);
    mass=mass*old+weight;peak=next;
    for(var j=0u;j<8u;j++){
      let lo=vb+a*32u+j*4u;let hi=vb+b*32u+j*4u;
      let low=vec4<f32>(tab[lo],tab[lo+1u],tab[lo+2u],tab[lo+3u]);
      let high=vec4<f32>(tab[hi],tab[hi+1u],tab[hi+2u],tab[hi+3u]);
      value[j]=value[j]*old+weight*(vmap[kb+j]+mix(low,high,mixBy));
    }
  }
  for(var j=0u;j<8u;j++){partial[lane][j]=value[j];}
  factors[lane]=vec2<f32>(peak,mass);workgroupBarrier();
  var step=16u;
  while(step>0u) {
    if(lane<step){
      let a=factors[lane];let b=factors[lane+step];let m=max(a.x,b.x);
      let wa=exp(a.x-m);let wb=exp(b.x-m);
      factors[lane]=vec2<f32>(m,a.y*wa+b.y*wb);
      for(var j=0u;j<8u;j++){partial[lane][j]=partial[lane][j]*wa+partial[lane+step][j]*wb;}
    }
    workgroupBarrier();step/=2u;
  }
  let part=factors[0];
  var previous=vec2<f32>(-3.402823e38,0.0);
  if(p(4u)!=0u){previous=carry[group];}
  // Finish all reads from the old state before its sole writer updates it.
  storageBarrier();
  let m=max(part.x,previous.x);let wa=exp(previous.x-m);let wb=exp(part.x-m);
  let total=previous.y*wa+part.y*wb;
  if(lane<8u){
    var saved=vec4<f32>(0);
    if(p(4u)!=0u){saved=out[qbase+lane];}
    let result=saved*wa+partial[0][lane]*wb;
    out[qbase+lane]=select(result,result/max(total,1e-30),p(5u)!=0u);
  }
  if(lane==0u){carry[group]=vec2<f32>(m,total);}`,'32');

// A group of simultaneous rows contributes only after its last row. Each tile
// represents the affine map s -> a*s+b. The second pass expands the prefix
// back to the original rows, including identical pre-values within a chord.
const temporal=kernel(bindings(['x',f],['groups','vec2<u32>'],['rates',f],['bridge',f,true],
    ['prefix',f],['pre',f,true],['next',f,true])+`
fn stablePositive(x:f32)->f32 {
  if(x<=0.5){
    let t=x/(2.0+x);
    let q=t*t;
    return (2.0*t)*(1.0+q*(0.3333333333333333+q*(0.2+q*(0.14285714285714285+q*(0.1111111111111111+q*0.09090909090909091)))));
  }
  return log(1.0+x);
}
`,`
  let t=group;let c=lane;if(c>=24u || t*32u>=p(0u)){return;}
  var a=1.0;var b=0.0;
  if(p(1u)!=0u){b=prefix[t*24u+c];}
  for(var g=t*32u;g<min(p(0u),t*32u+32u);g++){
    let bounds=groups[g];var inc=0.0;
    for(var i=bounds.x;i<bounds.y;i++){
      if(p(1u)!=0u){pre[i*24u+c]=b;next[i*24u+c]=select(0.0,stablePositive(b),c%3u!=0u);}
      let z=x[i*24u+c];inc+=select(stablePositive(exp(min(z,20.0))),z,z>20.0);
    }
    let d=rates[g*3u+c%3u];b=(b+inc)*d;a*=d;
  }
  if(p(1u)==0u){bridge[t*48u+c]=a;bridge[t*48u+24u+c]=b;}`,'32');

const tilePrefix=kernel(bindings(['bridge',f],['state',f,true],['prefix',f,true]),`
  let c=lane;if(c>=24u){return;}
  var b=state[c];for(var t=0u;t<p(0u);t++){
    prefix[t*24u+c]=b;b=bridge[t*48u+c]*b+bridge[t*48u+24u+c];
  }
  state[c]=b;`,'32');
const gather=kernel(bindings(['x',f],['ids',u],['y',f,true]),`
  let i=group*64u+lane;if(i>=p(0u)*192u){return;}
  let r=i/192u;let s=ids[r];if(s>=p(1u) && s<p(1u)+p(2u)){
    y[r*p(3u)+p(4u)+i%192u]=x[(s-p(1u))*192u+i%192u];
  }`);
const lastColumn=kernel(bindings(['x',f],['y',f,true]),`
  let i=group*64u+lane;if(i<p(0u)){y[i*385u+384u]=log(1.0+x[i]/10.0)/4.6151204109191895;}`);
export const stageAKernels={matrix,normal,point,windowMix,temporal,tilePrefix,gather,lastColumn};
