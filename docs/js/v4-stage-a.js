import { stageLayout } from './v4-stage-layout.js';
import { scratchBytes } from './v4-stage-b.js';
import { checkpoint } from './task-control.js';

const WIDTH = 192;
const BLOCK = 192;
const padRows = n => Math.ceil(n / 3) * 3;
const padWidth = n => Math.ceil(n / 16) * 16;
const uint8 = data => new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);

export function exactInputClasses(x, n) {

  const limit = Math.min(512,Math.floor(n/2));
  if (limit < 1) return null;
  const bits = new Uint32Array(x.buffer,x.byteOffset,n*7);
  const slots = new Int32Array(1024), reps = new Int32Array(limit), ids = new Int32Array(n);
  let count = 0;
  for (let i=0; i<n; i++) {
    const start = i*7;
    let hash = 2166136261;
    for (let j=0; j<7; j++) hash=Math.imul(hash^bits[start+j],16777619);

    let pos = (hash^(hash>>>16)) & 1023;
    for (;;) {
      const cls = slots[pos]-1;
      if (cls < 0) {
        if (count===limit) return null;
        reps[count]=i; ids[i]=count; slots[pos]=++count;
        break;
      }
      const other = reps[cls]*7;
      let j=0;
      while (j<7 && bits[other+j]===bits[start+j]) j++;
      if (j===7) {
        ids[i]=cls;
        break;
      }
      pos=(pos+1)&1023;
    }
  }
  return { count, reps:reps.subarray(0,count), ids };
}

export class StageReader {
  static async create(loadBytes) {
    const files = await Promise.all([
      loadBytes('model/v4-stage-a.wasm'), loadBytes('model/v4-stage-a.bin'),
      loadBytes('model/v4-0.bin'), loadBytes('model/v4-stage-b.wasm'),
    ]);
    const [model, second] = await Promise.all([WebAssembly.compile(files[0]), WebAssembly.compile(files[3])]);
    const layout = stageLayout;
    if (files[1].byteLength !== layout.bytes || files[2].byteLength !== 77220) {
      throw Error('Unexpected scoring data size');
    }
    return new StageReader(layout, model, second, uint8(files[1]), uint8(files[2]));
  }

  constructor(layout, model, second, weights, tables) {
    Object.assign(this, { layout, model, second, weights, tables });
  }

  async run(tk, onProgress = null, trace = false, isCancelled = null) {
    const n = tk.times.length, notes = tk.heads.length, longs = tk.lnH.length;
    const rows = padRows(n), scratchRows = Math.min(rows, BLOCK);
    const classes = exactInputClasses(tk.x,n);

    let end = 64;
    const alloc = bytes => {
      const start = Math.ceil(end/64)*64;
      end = start + bytes;
      return start;
    };
    const floats = count => alloc(count*4);
    const packed = alloc(this.weights.length), table = alloc(this.tables.length);
    const blocks = this.layout.blocks.map(([k,rows,mirrored,offset,fold,bias]) => {
      const pitch = padWidth(rows) * (1+mirrored);
      const source = packed + offset;
      return { k, rows, mirrored, fold, source, pitch, w: mirrored ? floats(pitch*k) : source, bias: packed+bias };
    });
    const x = floats(rows*7), times = alloc(n*8), hidden = floats(rows*WIDTH);
    const planes = Array.from({length:3},()=>floats(rows*WIDTH)), y = floats(rows*WIDTH);
    const compactRows = classes ? padRows(classes.count) : 0;
    const firstX = classes ? floats(compactRows*7) : x;
    const firstH = classes ? floats(compactRows*WIDTH) : hidden;
    const firstPlanes = classes ? [0,1,2].map(()=>floats(compactRows*WIDTH)) : planes;
    const classIds = classes ? alloc(n*4) : 0, classReps = classes ? alloc(classes.count*4) : 0;
    const lookupMode = 4;
    const lookupWork = alloc(scratchBytes(n,lookupMode));
    const pre = floats(n*24), next = floats(rows*24), stateInput = floats(rows*32), state = floats(52);
    const heads = alloc(4*notes), lnH = alloc(4*longs), lnT = alloc(4*longs), duration = floats(longs);
    const A = floats(notes*402), B = floats(notes*402), Ar = floats(longs*602), Br = floats(longs*602), rho = floats(longs);
    const tracePtrs = trace ? Array.from({length:3},()=>floats(n*WIDTH)) : null;
    const tmp = [768,768,768,768,768].map(w => floats(scratchRows*w));
    const foldTmp = Array.from({length:4},()=>floats(scratchRows*128));
    const zeroBias = floats(128);
    if (end > 0x7fff0000) throw RangeError('谱面超过单核计分模块的内存容量。');
    const memory = new WebAssembly.Memory({ initial: Math.max(1,Math.ceil(end/65536)) });
    const env = { memory };
    const wasm = new WebAssembly.Instance(this.model,{env}).exports;
    const lookup = new WebAssembly.Instance(this.second,{env:{memory}}).exports;
    // These two output ranges are populated after all lookup passes have finished.
    // Reserve them for large charts only; the first table needs 16,001 × 32 bytes.
    if (n >= 2048) lookup.k5(A,B);
    const buf = memory.buffer;
    const bytes = new Uint8Array(buf);
    const f = (ptr,count) => new Float32Array(buf,ptr,count);
    bytes.set(this.weights,packed); bytes.set(this.tables,table);
    f(x,n*7).set(tk.x); new Float64Array(buf,times,n).set(tk.times);
    if (classes) {
      new Int32Array(buf,classIds,n).set(classes.ids);
      new Int32Array(buf,classReps,classes.count).set(classes.reps);
    }
    for (const [ptr,ids] of [[heads,tk.heads],[lnH,tk.lnH],[lnT,tk.lnT]]) new Int32Array(buf,ptr,ids.length).set(ids);
    f(duration,longs).set(tk.duration);

    for (const { k, rows, mirrored, fold, source, w } of blocks) {
      const entries = padWidth(rows)*k;
      if (source !== w) bytes.copyWithin(w,source,source+entries*4);
      if (fold) {
        const blockFloats = k*8;
        const plus = w+entries*4, minus = plus+entries*2;
        for (let t=0;t<rows/16;t++) {
          const start=w+t*blockFloats*8;
          wasm.k1(blockFloats,start,start+blockFloats*4,plus+t*blockFloats*4,minus+t*blockFloats*4);
        }
      } else if (mirrored) {
        const half = k*32;
        for (let p=w; p<w+entries*4; p+=2*half) {
          bytes.copyWithin(p+entries*4,p+half,p+2*half);
          bytes.copyWithin(p+entries*4+half,p,p+half);
        }
      }
    }
    const project = (name,n,x,y,xi,yi) => {
      const a=blocks[name];
      if (a.fold) {
        const halfK = a.k/2, entries = a.rows*a.k;
        const plus = a.w+entries*4, minus = plus+entries*2;
        const [xp,xm,yp,ym]=foldTmp;
        wasm.k2(n,halfK,x,xi ?? a.k,xp,xm);
        wasm.k0(padRows(n),halfK,a.rows,halfK,xp,plus,zeroBias,yp,a.rows);
        wasm.k0(padRows(n),halfK,a.rows,halfK,xm,minus,zeroBias,ym,a.rows);
        wasm.k3(n,a.rows,yp,ym,a.bias,y,yi ?? a.pitch);
      } else {
        wasm.k0(padRows(n),a.k,a.pitch,xi ?? a.k,x,a.w,a.bias,y,yi ?? a.pitch);
      }
    };
    const adjust = (index,n,x,y) => {
      const [lo,hi] = this.layout.adjust[index];
      return wasm.k9(n,x,packed+lo,packed+hi,y,0);
    };
    const copy = (n,x,k,y,w,channels,ids=0) => wasm.k5(n,x,k,y,w,channels,ids);
    const [t0,t1,t2,t3,t4] = tmp;
    const each = async(count,fn) => {
      for (let first=0; first<count; first+=BLOCK) {
        await checkpoint(isCancelled);
        fn(first, Math.min(BLOCK,count-first));
      }
    };
    const firstCount = classes ? classes.count : n;
    if (classes) copy(firstCount,x,7,firstX,7,7,classReps);
    await each(firstCount,(first,count) => {
      const pos=firstX+first*28, h=firstH+first*768;
      wasm.k6(count,pos,t0);
      project(0,count,pos,h,7,192);
      project(0,count,t0,h+384,7,192);
    });
    for (let b=0;b<3;b++) {
      await each(b===0 ? firstCount : n,(first,count) => {
        const offset=first*768, h=(b===0 ? firstH : hidden)+offset;
        if (b===1) {
          project(23,count,next+4*first*24,t0);
          wasm.k7(count*192,h,t0,h);
        }
        adjust(2*b,count,h,t0);
        const ptrs = b===0 ? firstPlanes : planes;
        for (const [i,ptr] of ptrs.entries()) project(1+3*b+i,count,t0,ptr+offset);
      });
      if (b===0 && classes) {
        for (const [ptr,target] of [[firstH,hidden],[firstPlanes[0],planes[0]],[firstPlanes[1],planes[1]],[firstPlanes[2],planes[2]]]) {
          copy(n,ptr,192,target,192,192,classIds);
        }
      }
      await checkpoint(isCancelled);
      const btab=table+b*25740;

      for (let first = 0; first < n; first += 768) {
        lookup.k4(first, Math.min(n, first + 768));
        lookup.k0(n,times,planes[0],planes[1],planes[2],btab,btab+780,y,lookupWork,b,lookupMode);
        await checkpoint(isCancelled);
      }
      await each(n,(first,count) => {
        const offset=first*768, h=hidden+offset;
        project(10+4*b,count,y+offset,t0);
        wasm.k7(count*192,h,t0,h);
        adjust(2*b+1,count,h,t0);
        project(11+4*b,count,t0,t1); project(12+4*b,count,t0,t2);
        wasm.k8(count*256,t1,t2,t1);
        project(13+4*b,count,t1,t0); wasm.k7(count*192,h,t0,h);
        if (trace) copy(count,h,192,tracePtrs[b]+offset,192,192);
        if (b===0) {
          adjust(6,count,h,t0); project(22,count,t0,stateInput+first*128);
        }
      });
      if (b===0) wasm.k11(n,times,stateInput,pre,next,state);
      onProgress?.((b+1)*.3);
    }
    await each(n,(first,count) => {
      const h=hidden+first*768;
      adjust(7,count,h,t0);
      const phi=(input,target) => {
        project(24,count,input,t1);
        copy(count,t1,384,t2,192,192); copy(count,t1+768,384,t3,192,192);
        wasm.k8(count*192,t2,t3,t2);
        project(25,count,t2,target);
      };
      phi(t0,t4);
      copy(count,t0+384,192,t3,192,96); copy(count,t0,192,t3+384,192,96);
      phi(t3,h);
      wasm.k10(count,t0,t4,h,t1); adjust(8,count,t1,h);
    });
    await each(notes,(first,count) => {
      copy(count,hidden,192,t0,192,192,heads+first*4);
      for (const [name,dest] of [[26,A],[27,B]]) {
        project(name,count,t0,t1); copy(count,t1,416,dest+first*402*4,402,402);
      }
    });
    await each(longs,(first,count) => {
      copy(count,hidden,192,t0,385,192,lnH+first*4);
      copy(count,hidden,192,t4,192,192,lnT+first*4);
      copy(count,t4,192,t0+768,385,192);
      wasm.k12(count,duration+4*first,t0+384*4);
      project(28,count,t0,t1); wasm.k13(count*64,t1);
      project(29,count,t1,t2); wasm.k14(count,t2+768,rho+4*first);
      copy(count,t2,208,t3,192,192); wasm.k7(count*192,t3,t4,t3);
      for (const [name,dest] of [[30,Ar],[31,Br]]) {
        project(name,count,t3,t1); copy(count,t1,608,dest+first*602*4,602,602);
      }
    });
    onProgress?.(1);
    return { h:f(hidden,n*192),pre:f(pre,n*24),Ap:f(A,notes*402),Bp:f(B,notes*402),
      Ar:f(Ar,longs*602),Br:f(Br,longs*602),rho:f(rho,longs),
      ...(trace && {blocks:tracePtrs.map(ptr=>f(ptr,n*192))}) };
  }
}
