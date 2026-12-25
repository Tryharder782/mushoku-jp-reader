// One word, one meaning: what the word card shows is what gets saved and asked later.
// Real tokens of the finished build. Run after npm run build:
// node scripts/verify-sense-consistency.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { DictionaryStore } from '../app/js/dict.js';
import { DEFAULT_SETTINGS } from '../app/js/db.js';
import { hasKanji } from '../app/js/jp-analyzer.js';
import { analyzeWordContext, readingPreview, selectedSense } from '../app/js/context-helper.js';
import { applyReadingReviews, briefSense, buildPartQuizDeck, buildSrsReviewDeck, computeAdaptiveChapterParts, extractPartCompounds,
  extractPartKanjiOccurrences, lookupWordCard, manualWordMeta, mergeLookupWord, studyCard, studyEvidence } from '../app/js/study-engine.js';
import { wordQueue } from '../app/js/practice.js';

const DIST=path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),'dist');
global.fetch=async u=>new Response(fs.readFileSync(path.join(DIST,u.replace('./',''))));
const dict=new DictionaryStore();
await dict.init();

const NOW=Date.UTC(2026,0,1), read=new Map();
const chapter=ep=>read.get(ep) || read.set(ep,JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-'+ep+'.json'),'utf8'))).get(ep);
// The same steps as a tap on the word in app.js: what is shown, what is saved, what is asked.
function look(ep,p,t) {
  const para=chapter(ep).paragraphs[p], tok=para.t[t], entry=dict.getEntry(tok.d), glossary=dict.getGlossary(tok.g || tok.s);
  const ctx=analyzeWordContext({tok,entry,para,tIdx:t,idiom:dict.getIdiom(tok.idm),glossary});
  const card=lookupWordCard({id:tok.d || (tok.g ? 'g:'+tok.g : 's:'+tok.s),tok,entry,glossary,chapterId:'mt-'+ep,pIdx:p,para,tIdx:t,now:NOW},dict);
  return {at:`mt-${ep} p${p}:t${t} ${tok.s}`,tok,entry,glossary,ctx,card,sense:selectedSense(ctx,entry),
    preview:readingPreview(ctx,entry,tok,para,t),task:card && studyCard(card,dict)};
}
// Token numbers move when authors join words, so places are found by paragraph and spelling.
const find=(ep,p,s)=>chapter(ep).paragraphs[p].t.flatMap((tok,t)=>tok.s===s ? [look(ep,p,t)] : []);
const failures=[], counted={};
const test=(name,fn)=>{ try { fn(); } catch (e) { failures.push(name+': '+e.message.split('\n')[0]); } };
const count=k=>counted[k]=(counted[k] || 0)+1;

// 1. Kana parts of expressions in the first chapters. しれない of かもしれない was saved as «стать известным».
const expressions={
  218:{しれない:[46,88,97,98,187,236,271,360,408,419,471],しれん:[330,343,368],わけ:[120,127,290,385,410],ある:[29],
    ありません:[127],いざ:[174,358],なったら:[358],こと:[242],する:[246,379],して:[247]},
  219:{しれません:[87],わけ:[93,98,237,501],しれない:[119,155,205,238],していた:[239],ひそめた:[403],いざ:[443]}
};
for (const [ep,words] of Object.entries(expressions)) for (const [s,places] of Object.entries(words)) for (const p of places) {
  const all=find(ep,p,s), hits=all.filter(x=>x.tok.idm!==undefined || x.tok.hint || x.tok.reviewSense);
  if (!hits.length) { count(all.length ? 'plain' : 'joined'); continue; }
  for (const x of hits) test(x.at,()=>{
    if (x.tok.reviewSense) { count('reviewed'); assert.equal(x.card?.sceneSense || x.sense,x.sense); return; }
    count('expression');
    assert.equal(x.sense,'','a part is shown with a meaning of its own');
    assert.equal(x.preview?.label,'Часть выражения');
    assert.equal(x.card,null,'saved as «'+x.card?.ru+'»');
  });
}

// 2. Every word of the book: the saved sense is the shown one, and a part of an expression has none.
let words=0, parts=0;
const fresh=[], literal=[];
for (const {id} of dict.manifest.chapters) for (const [p,para] of chapter(id.slice(3)).paragraphs.entries()) for (const [t,tok] of para.t.entries()) {
  if (tok.p) continue;
  const x=look(id.slice(3),p,t);
  // The card an older version made here, when it did not know about expressions.
  if (x.ctx.phraseHint && !para.t.some((o,i)=>o.s===tok.s && i!==t && !look(id.slice(3),p,i).ctx.phraseHint)) {
    const {hint,idm,...bare}=tok, {phraseHint,...card}=lookupWordCard({id:tok.d || 's:'+tok.s,tok:bare,entry:x.entry,glossary:x.glossary,
      chapterId:id,pIdx:p,para,tIdx:t,now:NOW},dict) || {};
    if (card.ru) literal.push([x,card]);
  }
  if (!x.card) continue;
  words++;
  fresh.push([x,x.card]);
  test(x.at,()=>{
    if (x.ctx.phraseHint) {
      parts++;
      assert(hasKanji(tok.s),'kana part of an expression became a card');
      assert.equal(x.card.sceneSense || x.card.ru || x.task?.ru || '','','a part of an expression got an answer');
    } else if (x.task?.ru) assert.equal(x.task.ru,briefSense(x.sense),'asked not what is shown');
    if (tok.reviewSense) assert.equal(x.card.sceneSense,tok.reviewSense);
  });
}
assert(words>60000 && parts>300,'The book was not checked: '+words+'/'+parts);

// 3. What must stay. Particles keep the meaning of their pattern, ordinary words keep their own.
const shows=(ep,p,s,re,saved=true)=>{
  const hits=find(ep,p,s);
  assert(hits.length,`mt-${ep} p${p} ${s} is gone`);
  test(`mt-${ep} p${p} ${s}`,()=>assert(hits.some(x=>re.test(x.sense) && !!x.card===saved && (!saved || re.test(x.card.sceneSense))),
    hits.map(x=>x.sense+' / '+x.card?.sceneSense).join('; ')));
};
shows(222,436,'始めた',/начинать/);             // 〜をはじめ «начиная с» only touches the verb
shows(221,174,'おかげ',/благодаря/,false);
shows(225,16,'しれない',/известн/);           // 得体のしれない, not かもしれない
shows(218,16,'ある',/иметься/);
shows(218,42,'する',/делать/);

// 4. Quizzes. A literal gloss of a part is not an answer, a name of the world is asked with the glossary.
const quizzes=ep=>{
  const ch=chapter(ep), id='mt-'+ep, settings={...DEFAULT_SETTINGS,checkpointOnly:true,lastChapterId:id,
    readScope:new Map([[id,new Set(ch.paragraphs.keys())]])};
  const states=new Map([...new Set(ch.paragraphs.flatMap(p=>p.t.flatMap(x=>[...x.s].filter(hasKanji))))]
    .map(c=>[c,{ch:c,status:'learning',nextReviewAt:NOW-1,firstChapterId:id,firstPartStart:0}]));
  const decks=computeAdaptiveChapterParts(ch,dict.kanjiMap,new Map(),null,{targetNewKanji:settings.partKanjiTarget,skipJlpt:0})
    .map(part=>buildPartQuizDeck({chapter:ch,part,dict,kanjiStates:new Map(),settings,now:NOW}));
  decks.push(buildSrsReviewDeck({dict,kanjiStates:states,limit:Infinity,settings,now:NOW}));
  return decks.flatMap(d=>[...new Set([...d.groups || [],...d.questions])])
    .map(q=>({word:q.word || q.transferWord,told:/meaning/.test(q.type) ? q.correct : q.wordMeaning,origin:q.sourceOrigin}));
};
const terms={師匠:/Учитель \/ Мастер/,龍神:/Бог-Дракон|Бог Дракон/,魔術:/^магия \/ магическое/i};
for (const [ep,literal] of [
  [218,{持っていれ:52,絞り出した:202,辻褄:270}],
  [219,{後ろ髪:191,失った:235,金棒:281,眉:403}],
  [220,{釘:156,念仏:238}]
]) {
  const asked=quizzes(ep);
  assert(asked.length>1000,'No quizzes for mt-'+ep);
  for (const [s,p] of Object.entries(literal)) {
    const hits=find(ep,p,s);
    // A reviewed sense is an answer again. Another place of the word in the chapter may be literal too.
    if (!hits.length || hits.some(x=>x.tok.reviewSense)) { count('decided'); continue; }
    if (chapter(ep).paragraphs.some((para,i)=>i!==p && para.t.some(tok=>tok.s===s && !tok.hint && tok.idm===undefined))) { count('elsewhere'); continue; }
    count('literal');
    test(`mt-${ep} p${p} ${s} in a quiz`,()=>assert.deepEqual([...new Set(asked.filter(q=>q.word===s).map(q=>q.told || ''))].filter(Boolean),[]));
  }
  for (const [s,re] of Object.entries(terms)) {
    const answers=[...new Set(asked.filter(q=>q.word===s && q.told).map(q=>q.told))];
    if (!answers.length) continue;
    count('terms');
    test(`mt-${ep} ${s} in a quiz`,()=>assert(answers.every(a=>re.test(a)),answers.join(' / ')));
  }
}

// 5. Cards saved before this rule. They are only paused: record, grades and labels stay.
const old=(ep,p,s,over={})=>{
  const para=chapter(ep).paragraphs[p], tok=para.t.find(x=>x.s===s);
  const entry=dict.getEntry(tok.d), ru=entry.ru[0];
  return {id:tok.d,status:'learning',surface:s,original:s,reading:tok.r || entry.r,sentence:para.t.map(x=>x.s).join(''),chapterId:'mt-'+ep,pIdx:p,
    sceneSense:ru,ru:briefSense(ru),reg:'daily',jlpt:0,fromLookup:true,reviewed:false,readingOnly:false,label:'моя метка',
    skills:{meaning:{step:3,right:4,wrong:1,nextReviewAt:NOW}},updatedAt:1,...over};
};
test('old cards',()=>{
  const card=old(224,326,'しれない'), before=structuredClone(card);
  assert.equal(studyCard(card,dict),null,'an old card of かもしれない is still asked');
  assert.deepEqual(card,before);
  assert(studyCard(old(225,16,'しれない'),dict)?.ru,'a proper place is paused too');
  for (const over of [{customSense:true,ru:'мой перевод'},{fromLookup:false},{reviewed:true}])
    assert(studyCard({...before,...over},dict)?.ru,'paused: '+JSON.stringify(over));
  // A new lookup of the same word never erases grades or the user's own text.
  const own={...before,customSense:true,ru:'мой перевод'}, fresh=look(225,16,chapter(225).paragraphs[16].t.findIndex(x=>x.s==='しれない')).card;
  const merged=mergeLookupWord(own,fresh);
  assert.deepEqual([merged.ru,merged.label,merged.skills.meaning],[own.ru,own.label,own.skills.meaning]);
});

// 6. Mistakes waiting for a retry keep their place, a replaced dictionary answer gets the glossary one.
const retry=(word,reading,gloss,over={})=>{
  const ev=studyEvidence(word,reading,dict), ch=[...word].filter(hasKanji).at(-1), {chapter:c,p,phrase}=ev.row, id=dict.manifest.chapters[c].id;
  const task={word,wordReading:reading,skill:'meaning',gloss,phrase,partSource:{chapter:c,p},due:NOW-1,...over};
  const settings={...DEFAULT_SETTINGS,checkpointOnly:true,lastChapterId:id,readScope:new Map([[id,new Set([p])]])};
  const states=new Map([[ch,{ch,status:'learning',nextReviewAt:NOW-1,firstChapterId:id,firstPartStart:0,openReviews:[task]}]]);
  const deck=buildSrsReviewDeck({dict,kanjiStates:states,limit:12,settings,now:NOW});
  assert.deepEqual(states.get(ch).openReviews,[task],'the record was changed');
  return [...new Set([...deck.groups || [],...deck.questions])].filter(q=>(q.word || q.transferWord)===word && /meaning/.test(q.type)).map(q=>q.correct);
};
const dictionary=(word,reading)=>briefSense(selectedSense(null,dict.getEntry(studyEvidence(word,reading,dict).row.id)));
test('pending mistakes',()=>{
  const was=dictionary('師匠','ししょう');
  assert(was && !terms.師匠.test(was));
  for (const over of [{},{senseVersion:1}]) {
    const now=retry('師匠','ししょう',was,over);
    assert(now.length && now.every(a=>terms.師匠.test(a)),'師匠: '+now.join(' / '));
  }
  const plain=dictionary('辻褄','つじつま');
  assert.deepEqual([...new Set(retry('辻褄','つじつま',plain))],[plain],'the mistake on 辻褄 is lost');
});

// 7. After a restart. The start corrects saved cards by the index, so it may contradict what was just shown and saved.
const restart=(card,d=dict)=>{ const all=new Map([[card.id,structuredClone(card)]]); applyReadingReviews(all,new Map(),d); return all.get(card.id); };
const asks=(card,d=dict)=>wordQueue([card && studyCard(card,d)].filter(Boolean)).map(q=>q.skill+' '+(q.skill==='meaning' ? q.card.ru : q.card.reading));
const reopened=list=>{
  const all=new Map(list.map(([,card],i)=>[i,structuredClone(card)]));
  applyReadingReviews(all,new Map(),dict);
  return list.map(([x],i)=>[x,studyCard(all.get(i),dict)]);
};
let undecided=0;
for (const [x,task] of reopened(fresh)) {
  if (task?.ru===x.task?.ru && task?.reading===x.task?.reading) continue;
  // The same word twice in a paragraph, and only one place has a chosen meaning: the card is held back.
  const reviewed=dict.novelHistory.reviewed.some(r=>r.word===x.card.surface && r.p===x.card.pIdx && dict.manifest.chapters[r.chapter].id===x.card.chapterId);
  if (!task && !x.ctx.phraseHint && reviewed && x.card.sentence.split(x.card.surface).length>2) { undecided++; continue; }
  failures.push(x.at+' after a restart: '+(x.task?.ru || x.task?.reading)+' → '+(task ? task.ru || task.reading : 'paused'));
}
// A build without marks for expressions chosen by hand leaves those to the sentence, and it cannot tell.
const marks=dict.novelHistory.superseded.some(o=>o.phrase);
let unmarked=0, kept=0;
for (const [x,task] of reopened(literal)) {
  const known=dict.getIdiom(x.tok.idm), byHand=x.tok.hint && x.tok.hint!==known?.expr+' · '+known?.meaning_ru;
  if (task?.ru && !marks && byHand) unmarked++;
  else if (task?.ru) failures.push(x.at+': an old card still asks «'+task.ru+'»');
  else if (hasKanji(x.tok.s) && task?.reading) kept++;
}
assert(literal.length>400 && kept>50,'Old cards were not checked: '+literal.length+'/'+kept);

// 8. A stopped card gives way to a place where the word stands alone. Synthetic places, the same steps as saveReaderLookup:
// the screen works with the corrected card in memory, the database with the raw one.
{
  const CH=dict.manifest.chapters.findIndex(c=>c.id==='mt-219'), chapterId='mt-219', P=9000;
  const place=(text,s,over={},p=P)=>{
    const [left,right]=text.split('|'), entry=dict.getEntry(over.d);
    return {p,para:{t:[{s:left},{s,...over},{s:right}].filter(t=>t.s)},t:left ? 1 : 0,entry};
  };
  const saved=({p,para,t,entry},over={},d=dict)=>lookupWordCard({id:para.t[t].d,tok:para.t[t],entry,glossary:null,chapterId,pIdx:p,para,tIdx:t,now:NOW,...over},d);
  // The index a build would make of these places.
  const withRows=({reviewed=[],superseded=[],studyPairs}={})=>Object.assign(Object.create(dict),{novelHistory:{...dict.novelHistory,
    reviewed:[...dict.novelHistory.reviewed,...reviewed],superseded:[...dict.novelHistory.superseded,...superseded],
    ...(studyPairs && {studyPairs:[...dict.novelHistory.studyPairs,...studyPairs]})}});
  const record=({p,para,t})=>({word:para.t[t].s,reading:para.t[t].r || '',id:para.t[t].d,chapter:CH,p,gloss:para.t[t].reviewSense,phrase:para.t.map(x=>x.s).join('')});
  const tap=(raw,candidate,d)=>{
    const memory=restart(raw,d), next=mergeLookupWord(memory,candidate,d);
    if (next===memory) return {raw,memory};
    const stored=mergeLookupWord(raw,candidate,d);
    return {raw:stored,memory:next};
  };
  const skills={meaning:{streak:4,due:1,reps:5,misses:1},gap:{streak:1,due:1}};
  const wake='ov-61', whole=place('その|を聞いた。','わけ',{d:wake,reviewSense:'причина'});
  const D=withRows({reviewed:[record(whole)],superseded:[{chapterId,p:P+1,word:'わけ'},{chapterId,p:P+2,word:'金棒',phrase:true}]});
  const old={id:wake,status:'learning',surface:'わけ',original:'わけ',reading:'',sentence:'怒ってるわけではない。',chapterId,pIdx:12,sceneSense:'причина, смысл',
    ru:'причина, смысл',reg:'daily',jlpt:0,fromLookup:true,reviewed:false,readingOnly:false,label:'моя метка',skills,updatedAt:1};
  // Every way a card gets stopped: by its sentence, by the index at this start, by a pause or a mark stored before.
  const stopped={sentence:old,index:{...old,sentence:'知らぬわけ。',pIdx:P+1},pause:{...old,sentence:'知らぬわけ。',superseded:true},mark:{...old,phraseHint:true}};
  for (const [why,raw] of Object.entries(stopped)) test('resume · '+why,()=>{
    assert.deepEqual(asks(restart(raw,D),D),[],'the old card is asked');
    const before=structuredClone(raw), {raw:stored,memory}=tap(raw,saved(whole),D);
    assert.deepEqual(raw,before,'the old record was changed in place');
    for (const card of [memory,stored,restart(stored,D),restart(restart(stored,D),D)]) {
      assert.deepEqual(asks(card,D),['meaning причина']);
      assert.deepEqual([card.sentence,card.pIdx,card.label,card.status],['そのわけを聞いた。',P,'моя метка','learning']);
      // «причина, смысл» is not the answer asked now: its grades are kept apart and do not postpone it.
      assert.deepEqual([card.skills,card.past?.map(x=>[x.sentence,x.ru,x.skills])],[{},[[raw.sentence,'причина, смысл',skills]]]);
    }
    assert.equal(mergeLookupWord(stored,saved(whole),D),stored,'a second tap changes the card again');
  });
  test('resume · the same answer keeps its grades',()=>{
    const {raw}=tap({...old,sceneSense:'причина',ru:'причина'},saved(whole),D);
    assert.deepEqual([raw.skills,raw.past.length,'skills' in raw.past[0]],[skills,1,false]);
  });
  // Only the program's own stopped cards move, and only to a place checked by hand.
  const plain=place('という|で、行く。','わけ',{d:wake});
  assert(saved(plain)?.ru,'わけ without a mark should look like an ordinary word');
  test('no resume from a place nobody checked',()=>{ for (const raw of Object.values(stopped)) assert.equal(tap(raw,saved(plain),D).raw,raw); });
  test('no resume from an expression',()=>{
    const part=saved(place('怒ってる|ではない。','わけ',{d:wake,hint:'〜わけではない · не то чтобы'}));
    assert.equal(part,null);
    assert.equal(mergeLookupWord(old,part,D),old);
  });
  for (const over of [{customSense:true,ru:'мой перевод'},{status:'known'},{status:'ignore'},{fromLookup:undefined}])
    for (const [why,raw] of Object.entries(stopped)) test('hands off '+JSON.stringify(over)+' · '+why,()=>{
      const own={...raw,...over}, kept=structuredClone(own), {raw:stored,memory}=tap(own,saved(whole),D);
      assert.equal(stored,own);
      assert.deepEqual(own,kept);
      assert.deepEqual([memory.ru,memory.status,memory.skills],[own.ru,own.status,skills]);
    });
  test('a card that is asked stays where it is',()=>{ const active={...old,sentence:'知らぬわけ。'}; assert.equal(tap(active,saved(whole),D).raw,active); });
  test('a repeat the index cannot tell apart is not taken',()=>{
    // One わけ of this paragraph is withdrawn as a whole, so the next start would stop the card again.
    const twice=place('その|を聞いた。','わけ',{d:wake,reviewSense:'причина'},P+1);
    assert.equal(tap(old,saved(twice),withRows({superseded:[{chapterId,p:P+1,word:'わけ'}]})).raw,old);
  });

  // Kanji keep their reading inside an expression, and get the meaning back in a checked chapter.
  const club=dict.byWord?.get?.('金棒')?.[0]?.id || look(219,281,chapter(219).paragraphs[281].t.findIndex(t=>t.s==='金棒')).tok.d;
  const iron={d:club,r:'かなぼう'}, alone=place('太い|を振る。','金棒',iron), readings={reading:{streak:3,due:1}};
  for (const [why,over] of Object.entries({sentence:{sentence:'まさに鬼に金棒ってやつだ。',pIdx:281},index:{sentence:'金棒を使う。',pIdx:P+2},
    mark:{sentence:'まさに鬼に金棒ってやつだ。',pIdx:281,phraseHint:true,sceneSense:'',ru:''}})) test('金棒 · '+why,()=>{
    const raw={...old,id:club,surface:'金棒',original:'金棒',reading:'かなぼう',sceneSense:'железяка',ru:'железяка',skills:{...skills,...readings},...over};
    assert.deepEqual(asks(restart(raw,D),D),['reading かなぼう']);
    for (const [where,ch] of [['checked','mt-219'],['unchecked','mt-241']]) {
      const candidate=saved(alone,{chapterId:ch}), {raw:stored,memory}=tap(raw,candidate,D);
      if (where==='unchecked') { assert.equal(stored,raw); continue; }
      const meaning='meaning '+candidate.ru;
      for (const card of [memory,stored,restart(stored,D)]) assert.deepEqual(asks(card,D).sort(),[meaning,'reading かなぼう']);
      assert.deepEqual(stored.skills,readings);
      assert.deepEqual(stored.past[0].skills,skills);
    }
    const twin={...raw,reading:'きんぼう'};
    assert.equal(tap(twin,saved(alone),D).raw,twin,'another reading is another word');
  });
  // Paused by hand before such words kept their reading. The row may be a full pause or already a mark of an expression.
  for (const phrase of [undefined,true]) test('後ろ髪 · '+(phrase ? 'mark' : 'pause'),()=>{
    const x=find(219,191,'後ろ髪')[0], reading='reading うしろがみ', d=withRows();
    d.novelHistory.superseded=[...d.novelHistory.superseded.filter(o=>o.word!=='後ろ髪'),{chapterId,p:191,word:'後ろ髪',...(phrase && {phrase})}];
    for (const card of [x.card,{...x.card,superseded:true}]) assert.deepEqual(asks(restart(card,d),d),[reading]);
    const {phraseHint,...raw}={...x.card,ru:'волосы на затылке',sceneSense:'волосы на затылке',skills};
    assert.deepEqual(asks(restart(raw,d),d),phrase ? [reading] : []);
    const {raw:stored}=tap(raw,x.card,d);
    assert.deepEqual(asks(restart(stored,d),d),[reading]);
    assert.deepEqual((stored.past?.[0] || stored).skills,skills);
  });
  test('a meaning chosen later replaces the mark of an expression',()=>{
    const at=place('太い|を振る。','金棒',{...iron,reviewSense:'дубина'},P+3), d=withRows({reviewed:[record(at)]});
    assert.deepEqual(asks(restart({...saved(alone),pIdx:P+3,phraseHint:true,sceneSense:'',ru:''},d),d).sort(),['meaning дубина','reading かなぼう']);
  });

  // «Учу» pressed on a part of an expression has no meaning to save and must not take away the one there is.
  test('status on an expression',()=>{
    const meta={surface:'わけ',sceneSense:'',ru:'',phraseHint:true,customSense:false,sentence:'怒ってるわけではない。',chapterId,pIdx:12,readingOnly:false};
    for (const card of [saved(whole),{...old,customSense:true,ru:'мой перевод'}]) {
      const next={...card,...manualWordMeta(card,meta),status:'known'};
      assert.deepEqual([next.ru,next.sceneSense,next.sentence,next.customSense],[card.ru,card.sceneSense,card.sentence,card.customSense]);
      assert.deepEqual({...card,...manualWordMeta(card,{...meta,skills:{}})}.skills,{});
    }
    assert.deepEqual(manualWordMeta(undefined,meta),meta);
    const own={...meta,customSense:true,ru:'моё'};
    assert.deepEqual(manualWordMeta(old,own),own);
    const back={...old,superseded:true,...manualWordMeta({...old,superseded:true},{...meta,phraseHint:false,sceneSense:'причина',ru:'причина',sentence:'そのわけ。',pIdx:P+4})};
    assert.deepEqual(asks(back,D),['meaning причина']);
  });

  // 9. A quiz does not lose a word because the part, or the book, meets it first inside an expression.
  const bare={p:false,d:club,s:'金棒',r:'かなぼう'}, hinted={...bare,hint:'鬼に金棒 · непобедимое сочетание'}, chosen={...bare,reviewSense:'дубина'};
  const read=(...toks)=>{
    const ch={id:chapterId,paragraphs:toks.map((tok,i)=>({t:[{s:'第'+i,p:true},tok,{s:'。',p:true}]}))}, part={start:0,end:toks.length};
    const seen=extractPartKanjiOccurrences(ch,part,dict).get('棒'), typed=extractPartCompounds(ch,part,dict).find(x=>x.word==='金棒');
    return [seen.scenes.get('金棒').sceneSense,seen.scenes.get('金棒').phrase,seen.seenEntries.length,seen.seenEntries[0].meaningRu,typed.wordMeaning,typed.reading];
  };
  test('expression first in a part',()=>{
    assert.deepEqual(read(hinted,chosen),['дубина','第1金棒。',1,'дубина','дубина','かなぼう']);
    assert.deepEqual(read(chosen,hinted),['дубина','第0金棒。',1,'дубина','дубина','かなぼう']);
    assert.deepEqual(read(hinted,hinted),['','第0金棒。',1,'','','かなぼう']);
    assert.deepEqual(read(hinted,{...chosen,r:'きんぼう'}).slice(0,1),[''],'another reading is another word');
  });
  // The index row: the first place at p, then 0, 1 or the first checked place on its own.
  const word='金棒', others=dict.novelHistory.studyPairs.filter(r=>r[0]!==word), row=dict.novelHistory.studyPairs.find(r=>r[0]===word);
  const from=(mark,seen)=>{
    const d=Object.assign(Object.create(dict),{novelHistory:{...dict.novelHistory,studyPairs:[...others,[...row.slice(0,7),...(mark===undefined ? [] : [mark])]]}});
    const states=new Map([['棒',{ch:'棒',status:'learning',nextReviewAt:NOW-1,firstChapterId:chapterId,firstPartStart:0}]]);
    const settings={...DEFAULT_SETTINGS,checkpointOnly:true,lastChapterId:'mt-220',readScope:new Map([[chapterId,new Set(seen)]])};
    const deck=buildSrsReviewDeck({dict:d,kanjiStates:states,limit:Infinity,settings,now:NOW});
    const all=[...new Set([...deck.groups || [],...deck.questions])].filter(q=>(q.word || q.transferWord)===word);
    return {read:all.some(q=>!/meaning/.test(q.type)),told:[...new Set(all.map(q=>/meaning/.test(q.type) ? q.correct : q.wordMeaning))].filter(Boolean),
      phrase:all.find(q=>/meaning/.test(q.type))?.phrase};
  };
  test('expression first in the book',()=>{
    assert.equal(row[4],281);
    for (const mark of [undefined,1]) assert.deepEqual(from(mark,[281,300]),{read:true,told:[],phrase:undefined});
    assert.deepEqual(from([CH,300,'дубина','太い金棒を振る'],[281]),{read:true,told:[],phrase:undefined},'the reader has not been there yet');
    assert.deepEqual(from([CH,300,'дубина','太い金棒を振る'],[281,300]),{read:true,told:['дубина'],phrase:'太い金棒を振る'});
    assert.equal(from(0,[281]).told.length,1);
  });
}

if (failures.length) {
  console.error(failures.slice(0,60).join('\n')+(failures.length>60 ? '\n… and '+(failures.length-60)+' more' : ''));
  throw Error('Shown and asked senses differ in '+failures.length+' places');
}
console.log('OK sense consistency: '+words+' cards of '+dict.manifest.chapters.length+' chapters, '+parts+' parts of expressions, '+literal.length+' old cards'+
  (unmarked ? ', '+unmarked+' of them wait for marks in the index' : '')+(undecided ? ', '+undecided+' repeats held back' : '')+'; first chapters '+JSON.stringify(counted));
