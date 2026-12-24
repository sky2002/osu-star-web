import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import {zipSync,strToU8} from '../docs/vendor/fflate/fflate.mjs';
vm.runInThisContext(fs.readFileSync(new URL('../docs/tizhi/js/collector-zip.js',import.meta.url),'utf8'));
const TZ=globalThis.TZ;
function object(kind,bytes){return {bytes,meta:{kind,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}};}
function manifest(objects){return {schema_version:1,objects:objects.map(o=>({...o.meta}))};}
function archive(doc,objects,level=6,extras={}){const entries={'manifest.json':strToU8(JSON.stringify(doc))};for(const o of objects)entries['objects/'+o.meta.sha256]=o.bytes;return zipSync({...entries,...extras},{level});}
async function check(files,objects){assert.equal(files.length,objects.length);for(const [i,o]of objects.entries()){assert.equal(files[i].name,o.meta.sha256+(o.meta.kind==='replay'?'.osr':'.osu'));assert.equal(files[i].sha256,o.meta.sha256);assert.equal(files[i].size,o.bytes.length);assert.deepEqual(new Uint8Array(await files[i].arrayBuffer()),o.bytes);}}
const r=object('replay',new Uint8Array([0,255,128,13,10,42]));
const b=object('beatmap',strToU8('osu file format v14\r\n// 中文 fixture\n'.repeat(16)));

test('stored and deflated Blob/Uint8Array inputs preserve manifest order and binary bytes',async()=>{
  for(const level of [0,6]){const raw=archive(manifest([b,r]),[r,b],level);for(const input of [raw,new Blob([raw])])await check(await TZ.openCollectorZip(input),[b,r]);}
  // Kills stored-only decoding, reversed kinds and ZIP-order output.
});
test('a later SHA or size mismatch rejects the whole archive',async()=>{
  const changed=b.bytes.slice();changed[0]^=255;
  const doc=manifest([r,b]);doc.objects[1].size++;
  for(const raw of [archive(manifest([r,b]),[r,{meta:b.meta,bytes:changed}]),archive(doc,[r,b])])
    await assert.rejects(()=>TZ.openCollectorZip(new Blob([raw])));
  // Kills skipped integrity checks and early partial success.
});
test('invalid schema, object metadata, duplicate SHA and missing objects reject',async()=>{
  const edits=[d=>{d.schema_version=2;},d=>{d.schema_version='1';},d=>{d.objects=null;},
    d=>{d.objects.push({...d.objects[0]});},d=>{d.objects[1].kind='unknown';},
    d=>{d.objects[1].sha256='G'.repeat(64);},d=>{d.objects[1].size='4';},d=>{d.objects[1].size=-1;},d=>{d.objects[1]=null;}];
  for(const edit of edits){const doc=manifest([r,b]);edit(doc);await assert.rejects(()=>TZ.openCollectorZip(archive(doc,[r,b])));}
  await assert.rejects(()=>TZ.openCollectorZip(archive(manifest([r,b]),[r])));
  // Kills implicit coercion, duplicate normalization and missing-object skipping.
});
test('unlisted files stay excluded and repeated reads keep original bytes',async()=>{
  const orphan=object('replay',new Uint8Array([99,98]));const bytes=archive(manifest([r,b]),[b,orphan,r],6,{'collection-log.json':strToU8('{}'),'unlisted.osu':b.bytes});
  const blob=new Blob([bytes]);const files=await TZ.openCollectorZip(blob);await check(files,[r,b]);await check(files,[r,b]);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),bytes);
  // Kills broad filename scanning, shared read cursors and input mutation.
});

test('adjacent stored entries reuse bounded reads without sharing mutable buffers',async()=>{
  const objects=Array.from({length:96},(_,i)=>object('replay',new Uint8Array(49152).fill(i)));
  const data=archive(manifest(objects),objects,0);
  let reads=0;
  class MeasuredBlob extends Blob {
    slice(start,end) {
      reads++;
      assert.ok((end??this.size)-start<=4*1024*1024);
      return super.slice(start,end);
    }
  }
  const files=await TZ.openCollectorZip(new MeasuredBlob([data]));
  new Uint8Array(await files[0].arrayBuffer()).fill(99);
  await check(files,objects);
  assert.ok(reads<16,`expected grouped reads, got ${reads}`);
  const broken=objects.slice();
  broken[92]={...objects[92],bytes:objects[93].bytes};
  await assert.rejects(TZ.openCollectorZip(archive(manifest(objects),broken,0)),/SHA-256/);
});
