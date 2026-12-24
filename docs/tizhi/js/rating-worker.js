import {createEngine} from '../../js/engine.js?v=2';
import {DeviceRoute} from '../../js/v4-gpu-runtime.js';

const base=new URL('../../',import.meta.url);
const engine=await createEngine({
  loadBytes:async name=>new Uint8Array(await (await resource(name)).arrayBuffer()),
  loadJson:async name=>(await resource(name)).json(),
});
async function resource(name) {
  const response=await fetch(new URL(name,base));
  if (!response.ok) throw Error('本地评星资源加载失败：'+name);
  return response;
}
self.onmessage=async({data:{id,bytes,rate,backend,close}})=>{
  const reply=message=>self.postMessage(id===undefined ? message : {...message,id});
  try {
    const runtimeOk=typeof DeviceRoute?.prototype?.close==='function';
    if (close) {
      if (runtimeOk) await engine.dispose?.();
      reply({closed:true});
      return;
    }
    if (!runtimeOk) return reply({error:'worker-runtime-mismatch'});
    // Engines predating dispose also ignore the backend override. Don't let
    // a CPU-only lane acquire a device even for its first request.
    const cpuOnly=backend==='wasm';
    if (cpuOnly && typeof engine.dispose!=='function') return reply({error:'worker-backend-mismatch'});
    const result=await engine.v4Only(bytes,{rate,totalOnly:true,...(backend ? {backend} : {})});
    if (cpuOnly && result?.backend==='webgpu') return reply({error:'worker-backend-mismatch'});
    reply({result});
  } catch(error) {reply({error:error.message});}
};
