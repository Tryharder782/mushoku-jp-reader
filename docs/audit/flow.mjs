// Run from the jp-reader directory with node docs/audit/flow.mjs (Node 20+).
import assert from 'node:assert/strict';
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
  settings.readScope=new Map();
  const returned=new Set(), exactReturned=new Set();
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
      settings.lastChapterId=chapter.id;
      const read=settings.readScope.get(chapter.id) || new Set();
      for(let i=part.start;i<part.end;i++)read.add(i);
      settings.readScope.set(chapter.id,read);
      const s=make(chapter,part,states,step,now);
      qs+=s.questions.length;review+=s.reviewKanji.length;
      if(!s.questions.length)continue;
      for(const q of s.questions){
        q.answered=true;q.isCorrect=true;
        const key=JSON.stringify([q.word || q.transferWord,q.wordReading]);
        if(fail&&!day&&q.type==='compound_typing'&&missed.size<10&&!missed.has(key)){
          q.isCorrect=false;q.unknown=true;missed.add(key);
        }
        if(!day&&q.source==='srs')assert(!missed.has(key),'Compound repeated before its delay');
        if(day&&missed.has(key)&&['compound_typing','transfer_reading'].includes(q.type)){
          returned.add(key);
          if(q.exactRetry&&q.wholeOnly)exactReturned.add(key);
        }
        if(q.source==='srs'){if(q.type==='meaning')oldSense++;else oldRead++;}
        else if(q.type==='meaning')mean++;
        else{reads++;if(text.includes(q.word||q.transferWord))seen++;}
      }
      const delayFor=p.checkpointRetryDelays();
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
        states.set(ch,{...prev,...p.scheduleCheckpoint(prev,obs,{now,retryDelayHours:delayFor(obs),studyStep:step,chapterId:chapter.id,partStart:part.start}).updated});
      }
      for(const ch of s.deferred||[])if(!states.has(ch))states.set(ch,{ch,status:'learning',pending:true,nextReviewStep:step+1,nextReviewAt:now});
      step++;
    }
    if(fail&&!day){
      assert.equal(missed.size,10,'Simulation must exercise real compound misses');
      assert.equal([...states.values()].flatMap(r=>r.openReviews||[]).filter(o=>o.groupRetry).length,10);
    }
    now=base+(day+1)*86400000;
    if([0,6,13].includes(day))snapshots.push({day:day+1,due:se.buildSrsReviewDeck({dict:d,kanjiStates:states,limit:0,studyStep:step,settings,now}).totalDue,unique:states.size,review,qs,chars,mean,reads,seen,oldSense,oldRead,first:first.size,withReading:[...first.values()].filter(Boolean).length,again:retried.size,againRead:later.size,sameReading:byReading.size,sameWord:exact.size,natural:natural.size,missed:missed.size,sameMissedWord:returned.size,exactWholeRetry:exactReturned.size});
  }
  if(fail)assert.equal(exactReturned.size,missed.size,'Every missed compound must return as a whole word');
  console.log(JSON.stringify({daily,skipJlpt,fail,snapshots}));
}
