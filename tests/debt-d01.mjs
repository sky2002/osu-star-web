import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {registerHooks} from 'node:module';
const base=process.env.DEBT_WEB_BASE || fileURLToPath(new URL('../',import.meta.url));
const source=process.env.DEBT_WEB_SOURCE || base;
const webImport=key=>import(pathToFileURL(path.join(base,key)));
if (source!==base) registerHooks({load(url,ctx,next) {
  if (url.startsWith(pathToFileURL(path.join(base,'docs','js')+path.sep).href)) {
    const file=path.join(source,path.relative(base,fileURLToPath(url)));
    if (fs.existsSync(file)) return {format:'module',source:fs.readFileSync(file),shortCircuit:true};
  }
  return next(url,ctx);
}});
function fixture(shift, od) {
  const lines=['osu file format v14','[General]','Mode:3','[Difficulty]','CircleSize:4',
    'OverallDifficulty:'+od,'[TimingPoints]','0,500,4,2,1,50,1,0','[HitObjects]'];
  for(let i=0;i<32;i++) {
    const t=i*145+shift, x=64+(i%4)*128;
    lines.push(i%2 ? [x,192,t,1,0,'0:0:0:0:'].join(',') : [x,192,t,128,0,(t+99)+':0:0:0:0:'].join(','));
  }
  return lines.join('\n');
}
const {parseOsuFeat} = await webImport('docs/js/osu.js');
const {prepareFeatureNotes,feats} = await webImport('docs/js/features.js');
const fractions=[0,-100,-10000].map(shift=>{
  const {s,c,e,od}=prepareFeatureNotes(parseOsuFeat(fixture(shift,8)));
  return feats(s,c,e,od).ln_frac;
});
const ordinary=parseOsuFeat(fixture(0,8)).notes;
const special=parseOsuFeat(fixture(-100,8)).notes;
console.log(JSON.stringify({fractions}));
assert.deepEqual(ordinary[0],[0,0,99]);
assert.deepEqual(ordinary[1],[145,1,-1]);
assert.ok(ordinary.every(note=>note.length===3));
assert.deepEqual(special[0],[-100,0,-1,true]);
assert.ok(special.slice(1).every(note=>note.length===3));
assert.deepEqual(fractions,[.5,.5,.5]);
