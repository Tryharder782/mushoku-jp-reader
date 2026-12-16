// Run from the jp-reader directory with node docs/audit/flow.mjs (Node 20+).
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

for(const [daily,skipJlpt,fail] of [[3,0,0],[4,0,0],[6,0,0],[4,4,0],[4,0,1]]) {
  settings.testSkipJlpt=skipJlpt;
  const states=new Map(), first=new Map(),retried=new Set(),byReading=new Set(),exact=new Set(),later=new Set();
  const missed=new Set(), natural=new Set();let step=0,idx=0,lockedParts=[],now=base,qs=0,review=0,chars=0,mean=0,reads=0,seen=0,oldSense=0,oldRead=0;
  const snapshots=[];
  for(let day=0;day<14;day++){
    for(let slot=0;slot<daily;slot++){
      now=base+day*86400000+slot*600000;
      let chapter=chapters[idx];
      const next=()=>se.computeAdaptiveChapterParts(chapter,d.kanjiMap,states,{lockedParts},{skipJlpt})[lockedParts.length];
      let part=next();
      if(!part){chapter=chapters[++idx];lockedParts=[];part=next();}
      const text=chapter.paragraphs.slice(part.start,part.end).flatMap(p=>p.t).map(t=>t.s).join('');
      if(day)for(const [ch,o] of first)if(o&&text.includes(o.word))natural.add(ch);
      chars+=[...text].length;
      lockedParts.push({start:part.start,end:part.end});
      const s=make(chapter,part,states,step,now);
      qs+=s.questions.length;review+=s.reviewKanji.length;
      if(!s.questions.length)continue;
      for(const q of s.questions){
        q.answered=true;q.isCorrect=true;
        if(fail&&!day&&q.source==='part'&&q.type==='transfer_reading'&&missed.size<10){q.isCorrect=false;missed.add(q.ch);}
        if(q.source==='srs'){if(q.type==='meaning')oldSense++;else oldRead++;}
        else if(q.type==='meaning')mean++;
        else{reads++;if(text.includes(q.word||q.transferWord))seen++;}
      }
      for(const ch of [...s.targetKanji,...s.reviewKanji]){
        const prev=states.get(ch)||{ch,srsBox:0,reps:0,lapses:0};
        const obs=p.checkpointObservations(s.questions,ch);
        if(!obs.length)continue;
        const r=obs.find(o=>o.skill==='reading');
        if(!day && !first.has(ch)) first.set(ch,r);
        if(day && first.has(ch)){
          retried.add(ch);
          if(r){
            later.add(ch);
            if(first.get(ch)?.reading===r.reading)byReading.add(ch);
            if(first.get(ch)?.word===r.word)exact.add(ch);
          }
        }
        states.set(ch,{...prev,...p.scheduleCheckpoint(prev,obs,{now,studyStep:step,chapterId:chapter.id,partStart:part.start}).updated});
      }
      for(const ch of s.deferred||[])if(!states.has(ch))states.set(ch,{ch,status:'learning',pending:true,nextReviewStep:step+1,nextReviewAt:now});
      step++;
    }
    now=base+(day+1)*86400000;
    if([0,6,13].includes(day))snapshots.push({day:day+1,due:se.buildSrsReviewDeck({dict:d,kanjiStates:states,limit:0,studyStep:step,settings,now}).totalDue,unique:states.size,review,qs,chars,mean,reads,seen,oldSense,oldRead,first:first.size,withReading:[...first.values()].filter(Boolean).length,again:retried.size,againRead:later.size,sameReading:byReading.size,sameWord:exact.size,natural:natural.size,missed:missed.size,missTrack:[retried,later,byReading,exact].map(set=>[...missed].filter(ch=>set.has(ch)).length)});
  }
  console.log(JSON.stringify({daily,skipJlpt,fail,snapshots}));
}
