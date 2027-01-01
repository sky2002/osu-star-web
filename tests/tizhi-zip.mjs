import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import {Zip,ZipPassThrough,zipSync,strToU8} from '../docs/vendor/fflate/fflate.mjs';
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
test('only a verified ordinary directory gets the non-collector exemption',async()=>{
  const empty=zipSync({}), skin=zipSync({'皮肤/skin.ini':strToU8('[General]')});
  for (const raw of [empty,skin]) await assert.rejects(TZ.openCollectorZip(raw),{code:'NOT_COLLECTOR_ZIP'});
  const forged=Buffer.concat([Buffer.of(1),empty]);
  forged.writeUInt32LE(1,17);
  skin[30]^=1;
  for (const raw of [forged,skin]) await assert.rejects(TZ.openCollectorZip(raw),{code:'INCOMPLETE_COLLECTOR'});
});
test('stored streaming ZIPs use the directory CRC even with zero local fields and a data descriptor',async()=>{
  const chunks=[];
  const zip=new Zip((error,chunk)=>{assert.ifError(error);chunks.push(chunk);});
  for (const [name,bytes] of [['manifest.json',strToU8(JSON.stringify(manifest([r])))],['objects/'+r.meta.sha256,r.bytes]]) {
    const file=new ZipPassThrough(name);
    zip.add(file);
    file.push(bytes,true);
  }
  zip.end();
  const raw=Buffer.concat(chunks);
  assert.ok(raw.readUInt16LE(6)&8);
  assert.equal(raw.readUInt32LE(14),0);
  await check(await TZ.openCollectorZip(raw),[r]);
  const directory=raw.readUInt32LE(raw.length-6);
  raw[directory+16]^=1;
  await assert.rejects(TZ.openCollectorZip(raw),{code:'INCOMPLETE_COLLECTOR',message:/CRC32/});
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

class CountingBlob extends Blob {
  ranges=[];
  slice(start,end) {
    this.ranges.push([start,end??this.size]);
    return super.slice(start,end);
  }
  get bytesRead(){return this.ranges.reduce((sum,[a,b])=>sum+b-a,0);}
}

test('reverse and shuffled 80 KiB stored objects do not trigger per-body read-ahead',async()=>{
  const objects=Array.from({length:128},(_,i)=>object('replay',new Uint8Array(80*1024).fill(i)));
  for(const order of [objects.toReversed(),objects.map((_,i)=>objects[(i*53)%128])]){
    const blob=new CountingBlob([archive(manifest(order),objects,0)]);
    const files=await TZ.openCollectorZip(blob);
    blob.ranges=[];
    await check(files,order);
    assert.ok(blob.bytesRead>=128*80*1024,'validation window must have been released');
    assert.ok(blob.bytesRead<2*blob.size,'excessive reads: '+blob.bytesRead);
    assert.ok(blob.ranges.every(([a,b])=>b-a<=80*1024));
  }
});

for(const level of [0,6]){
  test('reversed pairs bound read-ahead to each physical run, ZIP level '+level,async t=>{
    // Incompressible bytes keep the deflate archive larger than the read window.
    let seed=17;
    const objects=Array.from({length:128},(_,i)=>{
      const bytes=new Uint8Array(80*1024).fill(i);
      if(level) for(let j=0;j<bytes.length;j++){
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        bytes[j]=seed>>>24;
      }
      return object('replay',bytes);
    });
    const pairs=values=>Array.from({length:64},(_,i)=>63-i).flatMap(k=>[values[2*k],values[2*k+1]]);
    for(const order of ['paired','forward','caller-paired']){
      const entries=order==='paired'?pairs(objects):objects;
      const blob=new CountingBlob([archive(manifest(entries),objects,level)]);
      assert.ok(blob.size>10*1024*1024);
      const files=await TZ.openCollectorZip(blob);
      blob.ranges=[];
      if(order==='caller-paired') await check(pairs(files),pairs(objects));
      else await check(files,entries);
      assert.ok(blob.bytesRead<1.5*blob.size,'excessive reads: '+blob.bytesRead);
      if(order==='forward') assert.ok(blob.ranges.length<10);
      else assert.ok(blob.ranges.every(([a,b])=>b-a<2*80*1024+1024));
      if(order==='paired') assert.ok(blob.ranges.length<=3*64,'manifest pairs still coalesce');
      t.diagnostic(JSON.stringify({level,order,archive:blob.size,
        requested:blob.bytesRead,calls:blob.ranges.length}));
    }
  });
}

test('sequential deflate reuses compressed bodies and random deflate reads compact headers',async()=>{
  const objects=Array.from({length:64},(_,i)=>object('beatmap',new Uint8Array(32768).fill(i)));
  const blob=new CountingBlob([archive(manifest(objects),objects)]);
  const files=await TZ.openCollectorZip(blob);
  blob.ranges=[];
  await check(files,objects);
  assert.ok(blob.ranges.length<=3);
  assert.ok(blob.bytesRead<=blob.size);
  for(const [i,[a,b]] of blob.ranges.entries()){
    assert.ok(blob.ranges.slice(0,i).every(([x,y])=>b<=x || y<=a),'compressed bytes read twice');
  }
  const reversed=await TZ.openCollectorZip(blob);
  blob.ranges=[];
  await check(reversed.toReversed(),objects.toReversed());
  assert.ok(blob.ranges.every(([a,b])=>b-a<128));
  assert.ok(blob.bytesRead<=blob.size);
});
