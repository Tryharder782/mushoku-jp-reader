// Run from the jp-reader directory with node docs/audit/check.mjs (Node 20+).
// Add --no-history to test jumping to a part with no earlier reading evidence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const get=name=>import(pathToFileURL(path.resolve('app/js/'+name+'.js')));
const {DictionaryStore}=await get('dict'), se=await get('study-engine'), p=await get('practice'),{DEFAULT_SETTINGS:settings}=await get('db');
global.fetch=async u=>new Response(fs.readFileSync(u.replace('./data/','dist/data/')));
const d=new DictionaryStore(); await d.init();
const chapters=d.manifest.chapters.map(m=>JSON.parse(fs.readFileSync('dist/data/chapters/'+m.id+'.json')));
const noHistory=process.argv.includes('--no-history');
if(noHistory) settings.readScope=new Map();
const make=(chapter,part,states,step,now)=>p.checkpointSession(se.buildPartQuizDeck({chapter,part,dict:d,kanjiStates:states,settings:{...settings,checkpointOnly:true},studyStep:step,now}),settings,states,step);
const base=Date.UTC(2026,11,16);
const sum=a=>a.reduce((x,y)=>x+y,0);
const dist=a=>{a.sort((x,y)=>x-y);return {total:sum(a),p10_50_90:[.1,.5,.9].map(f=>a[Math.floor(f*a.length)])}};
const sizes=[], lengths=[], targets=[], strict=[], outside=[],repeat=[], grades=[], missing=[], ru=[];
let labels={}, noPhrase=0;let step=0, deferred=0, first, prime=0, mixed=0, noGloss=0;
for(const chapter of chapters){
  const states=new Map();
  for(const part of se.computeAdaptiveChapterParts(chapter,d.kanjiMap)){
    const s=make(chapter,part,states,step++,base);
    const text=chapter.paragraphs.slice(part.start,part.end).flatMap(p=>p.t).map(t=>t.s).join('');
    const words=s.questions.map(q=>q.word||q.transferWord);
    if(!first)first={text,words,targets:s.targetKanji};
    sizes.push(words.length); lengths.push([...text].length); targets.push(s.targetKanji.length);
    deferred+=s.deferred.length;
    repeat.push(words.length-new Set(words).size);
    const meanings=s.questions.filter(q=>q.type==='meaning');
    grades.push(meanings.length);
    for(const q of meanings){
      const w=q.transferWord; if(!q.phrase)noPhrase++;if(['(спорт.)','(связ.:)','(неперех. гл.)','(неперех.)','(в сочет. с числ.)'].includes(q.correct))labels[w]=(labels[w]||0)+1;
      const ev=se.studyEvidence(w,q.transferReading,d);
      if(!ev?.row)outside.push(w);
      if(!text.includes(w))strict.push(w);
      if(/[\[\]]/.test(q.correct))ru.push(w);
      if(w==='首相')prime++;
      if(!q.correct)noGloss++;
    }
    for(const q of s.questions){
      const w=q.word||q.transferWord;
      if(!text.includes(w))missing.push(w);
      if(q.type==='compound_typing')mixed++;
    }
    for(const ch of s.targetKanji)states.set(ch,{ch,status:'known',manualKnown:true});
  }
}
if(noHistory){
  assert(sum(sizes)>0,'Expected questions in the current part');
  assert.equal(missing.length,0,'Strict mode must not use unvisited text');
}
console.log({noHistory,labels,noPhrase,chapters:chapters.length,step,qs:dist(sizes),length:dist(lengths),targets:dist(targets),deferred,repeat:dist(repeat),samePart:sizes.filter((_,i)=>repeat[i]>0).length,meanings:dist(grades),meanOutside:outside.length,meanNotLiteralInPart:strict.length,allNotLiteralInPart:missing.length,bracket:ru.length,noGloss,prime,mixed,small:lengths.filter(x=>x<100).length,first});
