// Exercise the actual result handler and rendered card with a browser storage / DOM fixture.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import { player } from './tosu-source.mjs';
import { readMods } from '../tosu-legacy/mods.js';
const P=JSON.parse(fs.readFileSync(new URL('../docs/model/acc-ladder.json',import.meta.url)));
const file=fs.readFileSync(new URL('../tosu-legacy/counter.js',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const src=file.replace(/^import .*;$/gm,'').replace(/import\.meta\.url/g,"'http://local/counter.js'")
  .replace('connect();\nconnectSettings();\nloadDanReferences();\nloadLadder();','');
const node = () => ({children:[],textContent:'',append(x){this.children.push(x)},replaceChildren(){this.children=[]},
  classList:{toggle(){}}});
test('legacy adoption, chart-cache eviction, account isolation, result secrecy and at-the-line guard',()=>{
  const els=new Map(), storage=new Map(), key='osu-star-tosu|plays|1';
  storage.set(key,JSON.stringify(Array.from({length:10},(_,i)=>({at:i+1,key:'md5#1||',acc:96,rate:1}))));
  const ctx=vm.createContext({...player,readMods,FROZEN:'fixture',VERSION:'fixture',URLSearchParams,location:{pathname:'/x',host:'local'},
    URL,window:{}, document:{createElement:node,getElementById(id){if(!els.has(id)) els.set(id,node());return els.get(id)}},
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}});
  const api=vm.runInContext(src+'\n;({S,claimLegacyHistory,renderPlayer,currentEstimate,takeResults,snap,persistHistory});',ctx);
  const S=api.S;
  S.profile='A'; S.ladder=P; S.cache.set('md5#1||',{ok:true,star:5,reliable:true});
  assert.equal(api.currentEstimate(P,Infinity).level,null);
  api.claimLegacyHistory();
  S.cache.clear();
  assert.equal(api.currentEstimate(P,Infinity).level,5);
  assert.equal(JSON.parse(storage.get(key))[0].readingVersion,'fixture');
  S.profile='B'; S.lastEstimate=null;
  assert.equal(api.currentEstimate(P,Infinity).level,null);
  S.profile='A'; S.lastEstimate=null;
  S.state=7; S.resultsMsg={info:{checksum:'md5'},d:{profile:{name:'A'},resultsScreen:{playerName:'A',hits:{geki:999,100:1},createdAt:'2020-01-01T00:00:00Z'}}};
  api.takeResults();
  assert.equal(S.lastPlay.acc, (300*999+100)/(3*1000));
  assert.equal(S.lastPlay.at,Date.UTC(2020,0,1));
  assert.equal(api.currentEstimate(P,S.lastPlay.at).used.length,10);
  api.renderPlayer({ok:true,reliable:true,star:6});
  const msg=els.get('player').children.map(x=>x.textContent).join('|');
  assert.ok(msg.includes('至少难 1 星')&&!msg.includes('预计 acc'),msg);
  api.takeResults();
  assert.equal(S.history.length,11);
  S.history=Array.from({length:30},(_,i)=>({owner:'A', at:i*86400000,key:'md5#1||',star:5,acc:96,readingVersion:'fixture'}));
  S.history.unshift({owner:'A',at:300*86400000,key:'md5#1||',star:8,acc:100,readingVersion:'fixture'});
  api.persistHistory();
  assert.equal(api.currentEstimate(P,300*86400000).used.length,30);
});
