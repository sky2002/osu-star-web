// Independent scalar Student-t + Gauss–Legendre kernel. No imports, network requests, toolchain, or shared mutable memory.
import { centers, logCenters, invCenters, expGrid } from './legacy-math.js';

const I = 0x7f, F = 0x7d, D = 0x7c, end = 0x0b;
const mem = { b: 8, u: 20, dw: 32, x: 48, w: 112, densities: 176, centers: 256, logs: 2304, inverses: 4352, exp: 6400, cdf: 65536 };
function uint(n) {
  const bytes = [];
  do { const b = n & 127; n >>>= 7; bytes.push(n ? b | 128 : b); } while (n);
  return bytes;
}
function sint(n) {
  const bytes = [];
  for (;;) {
    const b = n & 127;
    n >>= 7;
    if ((n === 0 && !(b & 64)) || (n === -1 && (b & 64))) return [...bytes, b];
    bytes.push(b | 128);
  }
}
const count = list => [uint(list.length), ...list];
const size = parts => { const bytes = parts.flat(Infinity); return [uint(bytes.length), bytes]; };
const section = (id, parts) => [id, size(parts)];
const name = s => count(Array.from(s, c => c.charCodeAt(0)));
const integer = n => [0x41, sint(n)];
function real(n, double = false) {
  const b = new DataView(new ArrayBuffer(double ? 8 : 4));
  if (double) b.setFloat64(0, n, true); else b.setFloat32(0, n, true);
  return [double ? 0x44 : 0x43, ...new Uint8Array(b.buffer)];
}
const add = (a,b) => [a,b,0x92], sub = (a,b) => [a,b,0x93], mul = (a,b) => [a,b,0x94], div = (a,b) => [a,b,0x95];
const da = (a,b) => [a,b,0xa0], ds = (a,b) => [a,b,0xa1], dm = (a,b) => [a,b,0xa2];
const asD = a => [a,0xbb], asF = a => [a,0xb6], iadd = (a,b) => [a,b,0x6a];
const insIf = (cond, yes, no) => [cond,0x04,0x40,yes,...(no ? [0x05,no] : []),end];
const addr = (base,i,shift) => [integer(base),i,integer(shift),0x74,0x6a];
const ld = (base,i) => [addr(base,i,2),0x2a,2,0];
const ldD = (base,i) => [addr(base,i,3),0x2b,3,0];
const sd = n => real(n,true);
function horner(x, coeff) {
  let result = sd(coeff.at(-1));
  for (let i = coeff.length - 2; i >= 0; i--) result = da(sd(coeff[i]), dm(x,result));
  return result;
}
function fn(params, locals, code) {
  const entries = [...params,...locals];
  const index = k => {
    const p = entries.findIndex(([n]) => n === k);
    if (p < 0) throw Error('unknown kernel local ' + k);
    return uint(p);
  };
  const get = k => [0x20,index(k)], set = (k,expr) => [expr,0x21,index(k)];
  return { type: [0x60,count(params.map(p => p[1])),1,F], body: size([count(locals.map(q => [1,q[1]])), code(get,set), end]) };
}

function makeModule(pages) {
  const cdf = fn([['z',F],['row',I]], [['pos',F],['j',I],['v',F]], (g,s) => [
    s('pos',mul(add(div(g('z'),add([g('z'),0x8b],real(4))),real(1)),real(4096))),
    s('j',[g('pos'),0xa8]),
    insIf([g('j'),integer(8191),0x4a],s('j',integer(8191))),
    s('v',[g('row'),g('j'),integer(2),0x74,0x6a,0x2a,2,0]),
    add(g('v'),mul(sub([g('row'),g('j'),integer(2),0x74,0x6a,0x2a,2,4],g('v')),sub(g('pos'),[g('j'),178]))),
  ]);
  const pdf = fn([['z',F],['nu',F],['c',F],['slope',F]],
    [['m',D],['hi',I],['j',I],['d',D],['l',D],['y',D],['r',D]], (g,s) => [
      s('m',da(sd(1),asD(div(mul(g('z'),g('z')),g('nu'))))),
      insIf([g('m'),sd(Infinity),0x61],[real(0),0x0f]),
      integer(0),g('m'),0x39,3,0,
      s('hi',[integer(0),0x28,2,4]),
      s('j',[g('hi'),integer(12),0x76,integer(255),0x71]),
      integer(0),g('hi'),integer(0xfffff),0x71,integer(0x3ff00000),0x72,0x36,2,4,
      s('d',dm(ds([integer(0),0x2b,3,0],ldD(mem.centers,g('j'))),ldD(mem.inverses,g('j')))),
      s('l',da(da(dm([g('hi'),integer(20),0x76,integer(1023),0x6b,0xb7],sd(Math.LN2)),ldD(mem.logs,g('j'))),
        dm(g('d'),horner(g('d'),[1,-0.5,1/3,-0.25,0.2])))),
      s('y',asD(sub(g('c'),mul(g('slope'),asF(g('l')))))),
      insIf([g('y'),sd(-104),0x63],[real(0),0x0f]),
      s('j',[da(dm(g('y'),sd(-16)),sd(0.5)),0xaa]),
      s('r',da(g('y'),dm([g('j'),0xb7],sd(1/16)))),
      asF(dm(ldD(mem.exp,g('j')),horner(g('r'),[1,1,1/2,1/6,1/24,1/120,1/720]))),
    ]);
  const args = ['mh','sh','mt','st','nu','c','slope','w4e','v14'].map(k => [k,F]).concat([['row',I],['n',I]]);
  const locals = ['full','out','m0','bound','m','half','mid','h','fh','span','prob','total','prev'].map(k => [k,F])
    .concat([['acc',D],['k',I],['part',I],['i',I],['reuse',I]]);
  const score = fn(args,locals,(g,s) => {
    const cdfAt = value => [div(sub(value,g('mt')),g('st')),g('row'),0x10,0];
    const density = value => [div(sub(value,g('mh')),g('sh')),g('nu'),g('c'),g('slope'),0x10,1];
    const inc = k => s(k,iadd(g(k),integer(1)));
    // Each loop runs at least once. Nested br_if targets its own loop label.
    const loop = (k,limit,body) => [s(k,integer(0)),0x03,0x40,body,inc(k),g(k),limit,0x49,0x0d,0,end];
    const node = [
      s('h',add(g('mid'),mul(g('half'),ld(mem.x,g('i'))))),
      insIf(g('reuse'),s('fh',ld(mem.densities,g('i'))),[
        s('fh',div(add(density(g('h')),density([g('h'),0x8c])),g('sh'))),
        insIf([g('part'),0x45],[addr(mem.densities,g('i'),2),g('fh'),0x38,2,0]),
      ]),
      s('span',sub(ld(mem.b,g('k')),g('h'))),
      s('prob',g('full')),
      insIf([g('span'),g('w4e'),0x5d],s('prob',[sub(cdfAt(g('span')),cdfAt([g('span'),0x8c])),real(0),0x97])),
      s('acc',da(g('acc'),asD(mul(mul(g('fh'),g('prob')),ld(mem.w,g('i')))))),
    ];
    return [
      s('full',sub(real(1),cdfAt([g('w4e'),0x8c]))),
      s('out',mul(g('v14'),[g('full'),real(0),0x97,real(1),0x96])),
      s('m0',add([g('mh'),0x8b],mul(real(4),g('sh')))),s('prev',real(-1)),
      loop('k',integer(3),[
        s('bound',ld(mem.u,g('k'))),s('m',[g('m0'),g('bound'),0x96]),s('total',real(0)),
        loop('part',integer(2),[
          insIf(g('part'),[s('half',mul(real(.5),sub(g('bound'),g('m')))),s('mid',add(g('m'),g('half')))],
            [s('half',mul(real(.5),g('m'))),s('mid',g('half'))]),
          insIf([g('half'),real(0),0x5c],[
            s('reuse',[g('part'),0x45,g('m'),g('prev'),0x5b,0x71]),
            s('acc',sd(0)),loop('i',g('n'),node),
            s('total',add(g('total'),mul(asF(g('acc')),g('half')))),
            insIf([g('part'),0x45],s('prev',g('m'))),
          ]),
        ]),
        s('out',add(g('out'),mul(ld(mem.dw,g('k')),g('total')))),
      ]),g('out'),
    ];
  });
  const fns = [cdf,pdf,score];
  return new WebAssembly.Module(Uint8Array.from([
    [0,97,115,109,1,0,0,0],section(1,count(fns.map(f => f.type))),section(3,count([0,1,2])),
    section(5,count([[0,uint(pages)]])),section(7,count([[name('memory'),2,0],[name('score'),0,2]])),
    section(10,count(fns.map(f => f.body))),
  ].flat(Infinity)));
}

export function makeLegacyWasm(reader) {
  const pages = Math.ceil((mem.cdf + 4 * reader.tab.length) / 65536);
  const { memory, score } = new WebAssembly.Instance(makeModule(pages)).exports;
  const floats = new Float32Array(memory.buffer), doubles = new Float64Array(memory.buffer);
  for (const [offset, source] of [[mem.centers,centers],[mem.logs,logCenters],[mem.inverses,invCenters],[mem.exp,expGrid]]) doubles.set(source,offset/8);
  floats.set(reader.tab,mem.cdf/4);
  let windows, nodes;
  return (mh,sh,q,mt,st,t,C,rule) => {
    if (windows !== C) {
      floats.set(C.B,mem.b/4); floats.set(C.U,mem.u/4); floats.set(C.dw,mem.dw/4); windows = C;
    }
    if (nodes !== rule[0]) {
      floats.set(rule[0],mem.x/4); floats.set(rule[1],mem.w/4); nodes = rule[0];
    }
    return score(mh,sh,mt,st,reader.nu[q],reader.logc[q],Math.fround(.5 * Math.fround(reader.nu[q] + 1)),
      C.w4e,C.v14,mem.cdf + 4 * t * reader.G,rule[0].length);
  };
}
