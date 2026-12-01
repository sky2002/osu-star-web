import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('sliced lookup preserves tied timestamps, whole-chart class fallback and all three layers', async () => {
  const {scratchBytes}=await import('../docs/js/v4-stage-b.js');
  const module=await WebAssembly.compile(fs.readFileSync(new URL('../docs/model/v4-stage-b.wasm',import.meta.url)));
  const n=257, align=x=>(x+63)&~63;
  const times=64,q=align(times+n*8),k=q+n*768,v=k+n*768,b=v+n*768,w=b+780;
  const o=align(w+24960),scratch=align(o+n*768);
  const tableWork=align(scratch+scratchBytes(n)), rowWork=align(tableWork+16001*32);
  for (const unique of [4,n]) {
    const memory=new WebAssembly.Memory({initial:Math.ceil((rowWork+n*4)/65536)});
    const att=new WebAssembly.Instance(module,{env:{memory}}).exports;
    const t=new Float64Array(memory.buffer,times,n),out=new Float32Array(memory.buffer,o,n*192);
    for(const [f,offset] of [[q,0],[k,1],[v,2]]) {
      const array=new Float32Array(memory.buffer,f,n*192);
      for(let i=0;i<n;i++) for(let j=0;j<192;j++) array[i*192+j]=Math.sin((i%unique+1)*(j+offset+1))*.08;
    }
    const table=new Float32Array(memory.buffer,b,(780+24960)/4);
    for(let i=0;i<table.length;i++) table[i]=.1*Math.cos(i/73);
    for (const spacing of [811,811.25]) for (const layer of [0,1,2]) {
      for(let i=0;i<n;i++) t[i]=Math.floor(i/3)*spacing;
      const run=(start,end)=>{
        att.k4(start,end);
        att.k0(n,times,q,k,v,b,w,o,scratch,layer,4);
      };
      att.k5(0,0);
      run(0,n);
      const full=out.slice();
      att.k5(tableWork,rowWork);
      out.fill(NaN);
      for(let start=0;start<n;start+=17) run(start,Math.min(start+17,n));
      assert.deepEqual(out,full);
    }
  }
});
