// A kanji word inside an expression whose reading was corrected: 床 of 床につく is とこ, not ゆか.
// Its meaning is only a hint, so no reviewed record repairs what an earlier version saved here.
// Run after the final build: node scripts/verify-old-readings.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeSceneReviewer } from './scene-reviews.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DIST=path.resolve(process.argv[2] || path.join(ROOT,'dist'));
const load=f=>import(pathToFileURL(path.join(DIST,'js',f)));
const {DictionaryStore}=await load('dict.js');
const {applyReadingReviews,buildPartQuizDeck,buildSrsReviewDeck,computeAdaptiveChapterParts,lookupWordCard,studyCard}=await load('study-engine.js');
const {wordQueue}=await load('practice.js');
globalThis.fetch=async u=>new Response(fs.readFileSync(path.join(DIST,u.replace('./',''))));
const dict=new DictionaryStore();
await dict.init();
const history=dict.novelHistory, ids=history.chapters.map(c=>c.id);
const chapter=id=>JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters',id+'.json'),'utf8'));

// Old and new article, old and new reading, and another place of the book where the old reading is right.
const places=[
  ['mt-219',488,'踵','1573310','かかと','1573310','きびす'],
  ['mt-220',255,'開け','1586270','あけ','1202440','ひらけ'],
  ['mt-220',462,'床','1349380','ゆか','1349370','とこ']
];
const rows=history.superseded.filter(o=>o.reading);
assert.deepEqual(rows.map(o=>[o.chapterId,o.p,o.word,o.reading,o.now]),places.map(([c,p,w,,was,,now])=>[c,p,w,was,now]),
  'A corrected reading without a confirmed meaning needs a look here');

const open=(cards,states=new Map())=>{
  const words=new Map(cards.map(c=>[c.id,structuredClone(c)]));
  return {words,states,aliases:applyReadingReviews(words,states,dict)};
};
const reopen=card=>open([card]).words.get(card.id);
// Everything «Мои слова» would ask about this card.
const asks=card=>wordQueue([studyCard(card,dict)].filter(Boolean)).map(t=>[t.skill,t.card?.reading ?? t.reading]);
const now=Date.UTC(2026,11,24), skills={reading:{streak:2,attempts:5,hits:3},meaning:{streak:1,attempts:2,hits:2}};

for (const [chapterId,pIdx,word,oldId,was,newId,reading] of places) {
  const where=chapterId+' ¶'+pIdx+' '+word, source=chapter(chapterId), para=source.paragraphs[pIdx];
  const tIdx=para.t.findIndex(t=>t.s===word), tok=para.t[tIdx], ch=ids.indexOf(chapterId);
  const text=para.t.map(t=>t.s).join('');
  assert.deepEqual([tok.d,tok.r,!!tok.hint,tok.reviewSense],[newId,reading,true,undefined],where);
  assert.equal(text.split(word).length,2,where+' stands once');
  assert.equal(rows.find(o=>o.word===word).text,text,where);

  // The card a tap made before the correction, in every shape the app has stored.
  const tap=(d,r,hint)=>lookupWordCard({id:d,tok:{...tok,d,r,hint},entry:dict.getEntry(d),chapterId,pIdx,para,tIdx,now},dict);
  const old=tap(oldId,was,undefined);
  assert.equal(old.reading,was,where);
  for (const card of [old,{...old,ru:'старый перевод',sceneSense:'старый перевод'},{...old,phraseHint:true},{...old,readingOnly:true}])
    for (const status of ['learning','known','ignore']) {
      const saved={...card,skills,status}, seen=reopen(saved);
      assert.equal(studyCard(seen,dict),null,where+': old automatic card asks '+was);
      assert.deepEqual(asks(seen),[],where);
      assert.deepEqual(seen,{...saved,superseded:true},where+': grades and status stay');
      assert.deepEqual(reopen(seen),seen,where+': the same after another start');
    }

  // The reader's translation, a card added by hand and one made by a failed quiz question stay in study.
  const own={...old,skills,customSense:true,ru:'мой перевод'};
  const {fromLookup,...byHand}={...old,skills,ru:'старый перевод'};
  for (const [card,ru] of [[own,'мой перевод'],[{...byHand,customSense:true,ru:'мой перевод'},'мой перевод'],[byHand,'']])
    for (const status of ['learning','known','ignore']) {
      const {words,aliases}=open([{...card,status}]), seen=words.get(card.id);
      assert.deepEqual([seen.reading,seen.ru,seen.skills,seen.status,seen.superseded],[reading,card.ru,skills,status,undefined],where);
      const shown=studyCard(seen,dict);
      assert.deepEqual([shown.reading,shown.ru],[reading,ru],where+': an old literal meaning is not an answer');
      assert(asks(seen).every(([,r])=>r!==was),where);
      assert.equal(aliases.get(word+'|'+reading),card.id,where+': a tap finds this card');
      assert.deepEqual(reopen(seen),seen,where+': the same after another start');
    }

  // A new tap makes a correct card, and it works next to the paused one.
  const fresh=tap(newId,reading,tok.hint);
  assert.deepEqual([fresh.reading,fresh.phraseHint,fresh.ru],[reading,true,''],where);
  const freshId=newId===oldId ? 'form:'+JSON.stringify([newId,word,reading]) : newId;
  const both=open([{...old,skills},{...fresh,id:freshId}]).words;
  assert.equal(studyCard(both.get(oldId),dict),null,where);
  assert.deepEqual(both.get(freshId),{...fresh,id:freshId},where+': the new card changed');
  assert.equal(studyCard(both.get(freshId),dict)?.reading,reading,where+': the new card is not asked');

  // The same word saved from another place is untouched, even with the reading that was wrong here.
  const elsewhere=history.studyPairs.find(r=>r[0]===word && r[1]===was);
  assert(elsewhere,where+': no other place reads '+was);
  const [,,d,c2,p2]=elsewhere, para2=chapter(ids[c2]).paragraphs[p2], t2=para2.t.findIndex(t=>t.s===word && t.r===was);
  const other=lookupWordCard({id:d,tok:para2.t[t2],entry:dict.getEntry(d),chapterId:ids[c2],pIdx:p2,para:para2,tIdx:t2,now},dict);
  for (const card of [other,{...old,pIdx:pIdx+1},{...old,chapterId:'mt-218'},{...old,chapterId:undefined,pIdx:undefined,sentence:''}])
    assert.equal(reopen({...card,skills}).superseded,undefined,where+': unrelated card paused '+card.chapterId+' '+card.pIdx);
  assert.equal(studyCard(reopen(other),dict)?.reading,was,where+': the other place lost its reading');

  // Kanji tasks left from an earlier quiz: the exact word is asked again with the right reading, never as «пол».
  const task=(skill,over={})=>({word,wordReading:was,skill,reading:skill==='reading'?was:undefined,acceptedReadings:[was],gloss:'старый перевод',
    senseVersion:1,phrase:text,due:now-1,partSource:{chapter:ch,p:pIdx},...over});
  const kanji=[...word].find(c=>/\p{Script=Han}/u.test(c));
  const state=list=>({ch:kanji,status:'learning',srsBox:0,nextReviewAt:now-1,wordSkills:{x:{attempts:4,hits:1}},readings:{[was]:{attempts:4,hits:1}},openReviews:list});
  const repaired=list=>{ const st=state(list), rest=structuredClone({...st,openReviews:0}); open([],new Map([[kanji,st]]));
    assert.deepEqual({...st,openReviews:0},rest,where+': kanji statistics changed'); return st; };
  const fixed=repaired([task('meaning'),task('reading')]);
  assert.deepEqual(fixed.openReviews.map(o=>[o.skill,o.wordReading,o.reading,o.acceptedReadings,o.gloss,o.wholeOnly]),
    [['reading',reading,reading,[reading],'',true]],where);
  const phrase=para.t.slice(Math.max(0,tIdx-3),tIdx+4).map(t=>t.s).join('');
  assert.equal(repaired([task('reading',{partSource:undefined,phrase})]).openReviews[0].wordReading,reading,where+': bound by its phrase');
  for (const keep of [task('reading',{partSource:{chapter:ch,p:pIdx+1}}),task('reading',{transfer:true}),task('meaning',{partSource:undefined,phrase:'другая фраза'}),
    task('reading',{wordReading:reading,reading,acceptedReadings:[reading]})])
    assert.deepEqual(repaired([keep]).openReviews,[keep],where+': unrelated task changed');

  // Whole quizzes: the part with this place, the next one, and the separate training.
  const parts=computeAdaptiveChapterParts(source,dict.kanjiMap,new Map(),null,{targetNewKanji:11,skipJlpt:0});
  const at=parts.findIndex(x=>pIdx>=x.start && pIdx<x.end), readScope=new Map([[chapterId,new Set(source.paragraphs.keys())]]);
  let retried=0;
  for (const repair of [true,false]) for (const list of [[task('reading')],[task('meaning')],[task('meaning'),task('reading')]]) {
    const st=state(structuredClone(list)), states=new Map([[kanji,st]]);
    if (repair) open([],states);
    const settings={checkpointOnly:true,reviewQuota:6,readScope}, base={chapter:source,dict,kanjiStates:states,now,settings};
    const decks=[parts[at],parts[at+1]].filter(Boolean).map(part=>buildPartQuizDeck({...base,part}));
    decks.push(buildSrsReviewDeck({dict,kanjiStates:states,now,limit:20,settings}));
    for (const deck of decks) for (const q of deck?.questions || []) {
      if ((q.word || q.transferWord)!==word) continue;
      if (q.exactRetry) retried++;
      assert.notEqual(q.wordReading || q.transferReading,was,where+': quiz asks '+was+' '+JSON.stringify(q));
      // A question without the sentence may accept another reading of the same article, the exact repeat may not.
      assert(![q.correct,...(q.exactRetry ? q.acceptedReadings || [] : [])].includes(was),where+': quiz accepts '+was+' '+JSON.stringify(q));
      assert.notEqual(q.type,'meaning',where+': quiz asks a literal meaning');
    }
  }
  assert(retried,where+': the corrected task never comes back');
}

// The builder adds such a row only for the very same word.
{
  const run=(tokens,...list)=>{
    const r=makeSceneReviewer(dict.byId,list.map(x=>({ep:1,p:0,...x})));
    r.apply(1,0,tokens);
    return r.superseded.filter(x=>x.reading).map(x=>[x.word,x.reading,x.now]);
  };
  const yuka=()=>({s:'床',r:'ゆか',d:'1349380'}), toko={s:'床',r:'とこ',d:'1349370'};
  assert.deepEqual(run([yuka()],{...toko,hint:'часть'}),[['床','ゆか','とこ']]);
  assert.deepEqual(run([yuka()],{...toko,ru:'постель'}),[],'A confirmed meaning is repaired from its record');
  assert.deepEqual(run([yuka()],{s:'床',hint:'часть'}),[],'The reading did not change');
  assert.deepEqual(run([yuka(),{s:'に'},yuka()],{...toko,n:1,hint:'часть'}),[],'The other 床 is still ゆか');
  assert.deepEqual(run([yuka(),{s:'に'},yuka()],{...toko,n:1,hint:'часть'},{...toko,n:2,hint:'часть'}),[['床','ゆか','とこ']],'Listed once');
  assert.deepEqual(run([yuka(),{s:'や'}],{...toko,hint:'часть'},{join:'床や',r:'とこや',d:'1349370',ru:'парикмахер'}),[],'Joined words leave no such row');
  assert.throws(()=>run([yuka(),{s:'に'},{s:'床',r:'どこ',d:'1349370'}],{...toko,n:1,hint:'часть'}),/Several readings/);
}
console.log('✓ old readings: '+places.map(([c,p,w,,a,,b])=>c+' ¶'+p+' '+w+' '+a+' → '+b).join(', '));
