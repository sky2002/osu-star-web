import {createEngine} from '../../js/engine.js';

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
self.onmessage=async({data:{id,bytes,rate}})=>{
  try {self.postMessage({id,result:await engine.v4Only(bytes,{rate,totalOnly:true})});}
  catch(error) {self.postMessage({id,error:error.message});}
};
