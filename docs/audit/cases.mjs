// Run from the jp-reader directory with node docs/audit/cases.mjs (Node 20+).
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const get=name=>import(pathToFileURL(path.resolve('app/js/'+name+'.js')));
const {DictionaryStore}=await get('dict'), se=await get('study-engine'), p=await get('practice'),{DEFAULT_SETTINGS:settings}=await get('db');
global.fetch=async u=>new Response(fs.readFileSync(u.replace('./data/','dist/data/')));
const d=new DictionaryStore(); await d.init();
const chapters=d.manifest.chapters.map(m=>JSON.parse(fs.readFileSync('dist/data/chapters/'+m.id+'.json')));
const make=(chapter,part,states,step,now)=>p.checkpointSession(se.buildPartQuizDeck({chapter,part,dict:d,kanjiStates:states,settings:{...settings,checkpointOnly:true},studyStep:step,now}),settings,states,step);
const base=Date.UTC(2026,11,16);
const sum=a=>a.reduce((x,y)=>x+y,0);
const dist=a=>{a.sort((x,y)=>x-y);return {total:sum(a),p10_50_90:[.1,.5,.9].map(f=>a[Math.floor(f*a.length)])}};

for(const ch of ['首','方','鏡']){
 const states=new Map([[ch,{ch,status:'learning'}]]);
 const result=[];
 for(let step=0;step<(ch==='鏡'?2:3);step++){
  const now=base+28800000+step*86400000;
  const s=p.shortSession(se.buildSrsReviewDeck({dict:d,kanjiStates:states,limit:10,studyStep:step,settings,now}),settings,states,step);
  const q=s.questions[0];
  if(!q)break;
  Object.assign(q,{answered:true,isCorrect:!!step||ch==='鏡'});
  const saved=p.scheduleCheckpoint(states.get(ch),p.checkpointObservations(s.questions,ch),{now,studyStep:step}).updated;
  states.set(ch,saved);
  result.push([q.transferWord,q.correct,q.isCorrect,saved.status]);
 }
 console.log(ch,result,states.get(ch).readings);
}
let pre=[],marks=[],skills=[],empty=0;
const novel=new Map();
let grammar=0,baseCount=0;
for(const [ci,chapter] of chapters.entries()){
 const plan=w=>p.chapterPlan(chapter,d,w,(t,e)=>e?.id||'s:'+(t.b||t.s));
 const {top,after}=plan(new Map());
 pre.push(+after); empty+=top.filter(x=>!x.ru).length;
 marks.push(+plan(new Map(top.map(t=>[t.id,{...t,status:'known'}]))).before);
 skills.push(+plan(new Map(top.map(t=>[t.id,{...t,status:'learning',skills:{reading:t.reading&&t.reading!==t.surface?{streak:2}:null,meaning:t.ru?{streak:2}:null}}]))).before);
 for(const para of chapter.paragraphs)for(const t of para.t){
  if(t.b&&t.b!==t.s){baseCount++;if(p.grammarHint(t).note)grammar++;}
  if(!t.s||!t.r||t.p||t.g||t.uncertain||!t.d||!/[一-龯]/u.test(t.s))continue;
  const key=t.s+'|'+t.r;
  if(!novel.has(key))novel.set(key,new Set());
  novel.get(key).add(ci);
 }
}
console.log({avg:[pre,marks,skills].map(v=>sum(v)/32),more:pre.filter((v,i)=>v>marks[i]).length,empty,baseCount,grammar});
const pool=[...novel.values()].filter(set=>[...set][0]<16);
console.log({first16:pool.length,later:pool.filter(set=>set.size>1).length,three:pool.filter(set=>set.size>=3).length,last16:pool.filter(set=>[...set].some(v=>v>=16)).length});
for(const key of ['研究棟','研究室','男女','教室','三人','魔法大学','囲んでいる','首相','邪魔','文法']){
 console.log(key,[...novel].filter(([w])=>w.split('|')[0]===key).map(([w,s])=>[w,s.size]),chapters.filter(c=>c.paragraphs.some(p=>p.t.map(t=>t.s).join('').includes(key))).length);
}
