// Scene meanings, word boundaries, readings and names of mt-219 in a finished build.
// Run: node scripts/verify-scene-219.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { makeBoundaryFixer } from './scene-220.mjs';
import { readHistory } from './history-format.mjs';
import { boundaries219, entries219, ownArticles219 } from './scene-219.mjs';
import { buildRubySegments, hasKanji, katakanaToHiragana } from '../app/js/jp-analyzer.js';
import { DictionaryStore } from '../app/js/dict.js';
import { analyzeWordContext, lookupPosition, readingHelp, selectedSense } from '../app/js/context-helper.js';
import { applyReadingReviews, briefSense, buildPartQuizDeck, buildSrsReviewDeck, checkReading, computeAdaptiveChapterParts, lookupWordCard, readingCue, studyCard } from '../app/js/study-engine.js';
import { checkpointObservations, checkpointSession, scheduleCheckpoint } from '../app/js/practice.js';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DATA=path.join(path.resolve(process.argv[2] || path.join(ROOT,'dist')),'data');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const gz=f=>JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA,f))));

const chapterId='mt-219';
const source=json(path.join(ROOT,'sources/syosetsu/ep-219.json')).paragraphs;
const chapter=json(path.join(DATA,'chapters/mt-219.json')), paras=chapter.paragraphs;
const core=gz('dict-core.json.gz'), byId=new Map(core.map(e=>[e.id,e]));
const history=readHistory(DATA), kanjiMap=gz('kanji-db.json.gz').kanji;
const CH=history.chapters.findIndex(c=>c.id===chapterId);
const review=fs.readdirSync(path.join(ROOT,'sources')).filter(f=>/^review-\d+\.json$/.test(f))
  .flatMap(f=>json(path.join(ROOT,'sources',f))).filter(r=>r.ep===219);
globalThis.fetch=async u=>new Response(fs.readFileSync(path.join(DATA,'..',u.replace('./',''))));
const dict=new DictionaryStore();
await dict.init();
const surface=n=>n.s ?? n, hira=katakanaToHiragana;
const grammar=['prt','aux-v','aux','conj','int','suf'];
const places=(tokens,words)=>tokens.flatMap((_,i)=>words.every((s,k)=>tokens[i+k]?.s===s) ? [i] : []);
const word=(p,s,n=1)=>{ const t=paras[p].t.filter(x=>x.s===s)[n-1]; assert(t,'No word ¶'+p+' '+s); return t; };
const tap=(p,i,tok=paras[p].t[i])=>lookupWordCard({id:tok.d || 's:'+tok.s,tok,entry:byId.get(tok.d),
  glossary:dict.getGlossary(tok.g || tok.s),chapterId,pIdx:p,para:paras[p],tIdx:i,now:1},dict);
const restart=card=>{ const words=new Map([[card.id,card]]); applyReadingReviews(words,new Map(),dict); return words.get(card.id); };
const asks=card=>{ const c=card && studyCard(card,dict); return c && [c.reading,c.ru]; };
const compares=(p,i)=>{ const t=paras[p].t[i], pos=lookupPosition(chapterId,p,i,paras[p],byId.get(t.d));
  return !!(pos.wordKey && readingHelp(pos,{previous:null},{})?.compare); };

// 1. The author's text and furigana are untouched.
assert.equal(paras.length,source.length);
let rubies=0;
for (const [p,para] of paras.entries()) {
  assert.equal(para.t.map(t=>t.s).join(''),source[p].text,'Text ¶'+p);
  let at=0;
  for (const t of para.t) {
    const from=at, to=at+=t.s.length, own=(source[p].rubies || []).filter(r=>r.start<to && r.end>from);
    for (const r of own) { rubies++; assert(hira(t.r || '').includes(hira(r.rt)),'Author furigana ¶'+p+' '+r.rt); }
    if (t.author) assert(own.length,'Invented author furigana ¶'+p+' '+t.s);
  }
}
assert(rubies>=5,'Author furigana was not checked: '+rubies);

// 2. New articles are unique, complete, used here and nowhere else.
assert.equal(byId.size,core.length,'Duplicate article ids');
for (const e of entries219) {
  assert.deepEqual(byId.get(e.id)?.ru,e.ru,'Article '+e.id);
  assert(e.ru.every(x=>/[а-яё]/i.test(x)),'Article text '+e.id);
  assert.equal(!e.r,e.id==='scene-armored-dragon-king','Article reading '+e.id);
  assert(boundaries219.some(row=>row.now.some(n=>n.d===e.id)),'Unused article '+e.id);
}
for (const [id,name] of Object.entries(ownArticles219)) {
  assert.equal(byId.get(id)?.r+' '+byId.get(id)?.pos,name,'Renumbered article '+id);
}
const own=new Set(entries219.map(e=>e.id));
for (const {id} of history.chapters) if (id!==chapterId)
  for (const para of json(path.join(DATA,'chapters',id+'.json')).paragraphs)
    for (const t of para.t) assert(!own.has(t.d),'Article of mt-219 used in '+id+' '+t.s);

// 3. Every row of the boundary layer is in the chapter, the old split is gone and its cards are paused.
const paused=new Set(history.superseded.filter(x=>x.chapterId===chapterId && !x.reading).map(x=>x.p+'|'+x.word));
for (const row of boundaries219) {
  const tokens=paras[row.p].t, was=row.was.split('|'), now=row.now.map(surface), where='¶'+row.p+' '+row.was;
  if (tokens.some(t=>t.g && t.s===was.join(''))) continue;
  const at=places(tokens,now), sameWords=was.join('|')===now.join('|');
  assert.equal(at.length,1,where);
  for (const [k,n] of row.now.entries()) {
    if (!n.s) continue;
    const t=tokens[at[0]+k];
    assert.equal(t.d,n.d,where);
    assert.equal(!!t.author,!!row.author,where);
    if (row.author) { assert.equal(t.r,row.author,where+': furigana'); assert.deepEqual([t.hint,t.reviewSense],[n.hint,undefined],where); continue; }
    assert.deepEqual([t.b,t.rs,t.r,t.uncertain],[n.b,n.rs,n.r,n.uncertain],where);
    const chosen=sameWords && review.find(r=>r.p===row.p && r.s===n.s && (r.ru || r.hint)) || n;
    assert.deepEqual([t.reviewSense,t.hint],[chosen.ru,chosen.hint],where+': meaning');
    if (t.r) {
      const segs=buildRubySegments(t.s,t.r,kanjiMap);
      assert.equal(hira(segs.map(x=>x.rt || x.text).join('')),t.r,where+': furigana');
      assert(segs.every(x=>hasKanji(x.text) || !x.rt),where+': furigana over kana');
    }
    const fresh=tap(row.p,at[0]+k);
    if (asks(fresh)) assert.deepEqual(asks(restart(fresh)),asks(fresh),where+': a new card stops after a restart');
  }
  if (!sameWords) {
    assert(!places(tokens,was).length,where+': old boundary');
    for (const s of was) if (!tokens.some(t=>t.s===s)) assert(paused.has(row.p+'|'+s),where+': '+s+' is not paused');
  }
}

// 4. No kanji word is left with a list, a guess or without a reading and an article.
// Several readings fit, or the author gave none to a title: no furigana, the hint names what is possible.
const doubtful=[[147,'願','ねがい'],[226,'免れない','まぬがれない','まぬかれない'],[377,'開いた','ひらいた','あいた'],[424,'偽','ぎおう','にせおう'],[463,'甲龍王','こうりゅうおう']];
let kanjiWords=0;
const unread=[];
for (const [p,para] of paras.entries()) for (const [i,t] of para.t.entries()) {
  if (t.p || !hasKanji(t.s)) continue;
  const where='¶'+p+' '+t.s, entry=byId.get(t.d);
  if (dict.getGlossary(t.g || t.s)) continue;
  kanjiWords++;
  assert(entry && !t.r===!!t.uncertain,where+': no article or reading');
  if (t.uncertain) { unread.push(p+t.s); assert(t.hint && !t.reviewSense && !t.b && !t.rs,where+': a doubtful reading needs only a hint'); continue; }
  if (!t.author) assert(/^[ぁ-ゖー]+$/.test(t.r),where+': '+t.r);
  const context=analyzeWordContext({tok:t,entry,para,tIdx:i,idiom:t.idm!=null ? dict.getIdiom(t.idm) : null});
  assert(t.hint || t.reviewSense || selectedSense(context,entry),where+': only a list of meanings');
}
assert(kanjiWords>1750,'Kanji words were not checked: '+kanjiWords);
assert.deepEqual(unread,doubtful.map(([p,s])=>p+s),'Words without a settled reading');
for (const [p,s,...possible] of doubtful) {
  const i=paras[p].t.findIndex(t=>t.s===s), card=tap(p,i), where='¶'+p+' '+s;
  for (const r of possible) assert(paras[p].t[i].hint.includes(r),where+': '+r+' is not named');
  assert.deepEqual([card.reading,card.ru,studyCard(card,dict)],['','',null],where+': a doubtful reading is asked');
  // A card saved with the reading shown before stops, the reader's own translation stays.
  for (const r of possible) {
    const old={...card,reading:r,ru:'старый перевод',sceneSense:'старый перевод',phraseHint:undefined};
    assert.equal(asks(restart(old)),null,where+': old card '+r);
    assert.equal(restart({...old,customSense:true,ru:'мой перевод'}).ru,'мой перевод',where+': own translation');
  }
  const here=(c,at)=>c===CH && at===p;
  assert(!history.studyPairs.some(([word,,,c,at])=>word===s && here(c,at)),where+': study pair');
  assert(!history.reviewed.some(x=>x.word===s && here(x.chapter,x.p)),where+': reviewed');
}
{
  const parts=computeAdaptiveChapterParts(chapter,dict.kanjiMap,new Map(),null,{targetNewKanji:11,skipJlpt:0});
  let decks=0;
  for (const part of parts) {
    const words=doubtful.filter(([p])=>p>=part.start && p<part.end);
    if (!words.length) continue;
    const {questions}=buildPartQuizDeck({chapter,part,dict,kanjiStates:new Map(),now:Date.UTC(2026,11,24),settings:{}});
    decks++;
    assert(questions.length,'Empty quiz ¶'+part.start);
    for (const q of questions) assert(!words.some(([,s])=>[q.word,q.transferWord].includes(s)),'Doubtful reading in a quiz ¶'+part.start+' '+(q.transferWord || q.word));
  }
  assert(decks>=3,'Quizzes with doubtful readings were not checked: '+decks);
}
for (const [p,para] of paras.entries()) for (const t of para.t) if (t.reviewSense)
  assert(briefSense(t.reviewSense) && !t.hint,'Meaning cannot be an answer ¶'+p+' '+t.s);

// 5. A hint is shown while reading and never becomes an answer, neither in the index nor on a card.
let hints=0;
for (const [p,para] of paras.entries()) for (const [i,t] of para.t.entries()) {
  if (!t.hint) continue;
  hints++;
  const where='¶'+p+' '+t.s, card=tap(p,i);
  assert(/^\S.* · .*[а-яё]/i.test(t.hint),where+': '+t.hint);
  if (!para.t.some(x=>x.s===t.s && x.reviewSense)) assert(!history.reviewed.some(x=>x.chapter===CH && x.p===p && x.word===t.s),where+': hint in the index');
  assert(!asks(card)?.[1],where+': hint became an answer');
  if (!hasKanji(t.s)) assert(!asks(card),where+': kana inside an expression is asked');
  assert(!compares(p,i),where+': comparison inside an expression');
}
assert(hints>180,'Hints were not checked: '+hints);

// 6. Earlier corrections stay.
for (const [p,s,sense] of [[1,'赴く','отправляться'],[6,'考慮','учитывать'],[49,'迷わない','не колебаться'],[50,'配慮','чуткость'],[61,'却下','предложение отвергли'],
  [69,'筆頭','главная'],[114,'藪蛇','сделать только хуже'],[474,'配慮','внимание к другим'],[154,'泣き止まない','переставать плакать'],[270,'付いている','обладает'],
  [297,'頑張って','старательно'],[308,'乗っかり','подхватив'],[416,'乗っかりたい','хочу воспользоваться'],[458,'門前払い','отказ с порога'],[497,'国中','вся страна'],
  [516,'預けて','оставить'],[372,'申し訳ありません','прошу прощения']]) assert(word(p,s).reviewSense?.startsWith(sense),'Lost ¶'+p+' '+s+': '+word(p,s).reviewSense);

// 7. Readings. Only the ones the dictionary allows for this word in this meaning.
// 好み right after a name and 部屋 inside a compound are voiced.
for (const [p,s,r] of [[64,'姉','ねえ'],[65,'姉','ねえ'],[73,'何','なん'],[94,'性根','しょうね'],[283,'投網','とあみ'],[317,'改','かい'],[329,'改','かい'],[334,'改','かい'],
  [321,'十歳','じゅっさい'],[341,'趣味部屋','しゅみべや'],[359,'認め','みとめ'],[388,'好み','ごのみ'],[409,'開いた','ひらいた'],[488,'踵','きびす'],[501,'行った','おこなった'],[515,'４人','よにん']]) {
  const t=word(p,s), e=byId.get(t.d);
  assert.equal(t.r,r,'Reading ¶'+p+' '+s);
  if (!t.b) assert([e.r,...(e.ra || [])].map(hira).includes(r),'Reading is not in the article ¶'+p+' '+s);
}
// One is shown, the other common one is not a mistake.
for (const [p,s,other] of [[134,'後','あと'],[409,'後','あと'],[239,'後','のち'],[321,'十歳','じっさい'],[406,'その間','そのあいだ']])
  assert.equal(checkReading({type:'word_reading',word:s,correct:word(p,s).r},other,dict),'alternate','Reading refused ¶'+p+' '+s+' '+other);

// ¶321 十歳: both じゅっさい and じっさい pass by whole word and by highlighted 十 (じゅっ/じっ),
// across part deck, checkpoint session, exact retry and word flashcards, without leaking to
// neighbour readings, other readings of 十/歳, arbitrary substrings, or general tier-3 JMdict entries.
{
  const parts=computeAdaptiveChapterParts(chapter,dict.kanjiMap);
  const partOf=p=>parts.find(x=>x.start<=p && x.end>p);
  const deck321=buildPartQuizDeck({chapter,part:partOf(321),dict,kanjiStates:new Map(),now:1,settings:{checkpointOnly:true,enableCompoundTyping:true}});
  const all321=[...new Set([...(deck321.groups || []),...deck321.questions])].filter(q=>(q.word || q.transferWord)==='十歳');
  const qJu=all321.find(q=>q.type==='transfer_reading' && !q.wholeOnly && q.ch==='十');
  const qSai=all321.find(q=>q.type==='transfer_reading' && !q.wholeOnly && q.ch==='歳');
  const qComp=all321.find(q=>q.type==='compound_typing');
  assert(qJu && qSai && qComp,'¶321 十歳 questions missing');
  assert.deepEqual(qJu.acceptedReadings,['じゅっ','じっ'],'¶321 十歳 十 acceptedReadings');
  assert.deepEqual(qSai.acceptedReadings,['さい'],'¶321 十歳 歳 acceptedReadings');
  assert.equal(qJu.phrase,'','¶321 十歳 transfer_reading must not leak phrase');
  assert.doesNotMatch(qJu.promptLabel+' '+qJu.formBadge,/じっ|じゅっ/,'¶321 十歳 prompt hints reading');
  for (const r of ['じゅっ','じゅっさい','ジュッ','ジュッサイ','juxtsu','jussai'])
    assert.equal(checkReading(qJu,r,dict),'target','¶321 十歳 十 target: '+r);
  for (const r of ['じっ','じっさい','ジッ','ジッサイ','jixtsu','jissai'])
    assert.equal(checkReading(qJu,r,dict),'alternate','¶321 十歳 十 alternate: '+r);
  for (const r of ['さい','じゅう','とお','と','そ','じゅうさい','じ','っ','じゅ','じっさ','じゅっさ','さ'])
    assert.equal(checkReading(qJu,r,dict),'wrong','¶321 十歳 十 wrong: '+r);
  for (const r of ['さい','じゅっさい']) assert.equal(checkReading(qSai,r,dict),'target','¶321 十歳 歳 target: '+r);
  assert.equal(checkReading(qSai,'じっさい',dict),'alternate','¶321 十歳 歳 alternate');
  for (const r of ['じゅっ','じっ','とし','せい','さ','い'])
    assert.equal(checkReading(qSai,r,dict),'wrong','¶321 十歳 歳 wrong: '+r);
  assert.equal(checkReading(qComp,'じゅっさい',dict),'target','¶321 十歳 compound target');
  assert.equal(checkReading(qComp,'じっさい',dict),'alternate','¶321 十歳 compound alternate');
  for (const r of ['じゅっ','じっ','さい','じゅうさい'])
    assert.equal(checkReading(qComp,r,dict),'wrong','¶321 十歳 compound wrong: '+r);

  // Real checkpointSession path when 十 is tested individually + exactRetry (fresh, postponed and legacy openReview).
  const day=86400000, now321=Date.UTC(2026,11,24), p321=partOf(321);
  const onlyJu=new Map(Object.keys(dict.kanjiMap).filter(c=>c!=='十').map(c=>[c,{ch:c,status:'known',manualKnown:true}]));
  const partScope=new Map([[chapterId,new Set(Array.from({length:p321.end-p321.start},(_,i)=>p321.start+i))]]);
  const deckJu=buildPartQuizDeck({chapter,part:p321,dict,kanjiStates:onlyJu,now:now321,settings:{checkpointOnly:true,enableCompoundTyping:true,readScope:partScope}});
  const sessJu=checkpointSession(deckJu,{checkpointMode:'full',checkpointOnly:true,now:now321},onlyJu,1);
  const sessQ=sessJu.questions.find(q=>q.type==='transfer_reading' && q.transferWord==='十歳' && q.ch==='十');
  assert(sessQ,'¶321 十歳 not selected in checkpointSession');
  assert.equal(checkReading(sessQ,'じっ',dict),'alternate','¶321 十歳 checkpointSession じっ');
  assert.equal(checkReading(sessQ,'じっさい',dict),'alternate','¶321 十歳 checkpointSession じっさい');
  assert.equal(checkReading(sessQ,'さい',dict),'wrong','¶321 十歳 checkpointSession neighbor');
  const sessPost=checkpointSession(deckJu,{checkpointMode:'full',checkpointOnly:true,now:now321,openedWords:{'十歳':now321-1000}},onlyJu,1);
  assert.deepEqual(sessPost.postponed.find(x=>x.word==='十歳')?.review?.acceptedReadings,['じゅっ','じっ'],'¶321 十歳 postponed acceptedReadings');
  const missed=scheduleCheckpoint({ch:'十'},checkpointObservations([{...sessQ,answered:true,isCorrect:false}],'十'),{studyStep:1,now:now321}).updated;
  const readScope=new Map([[chapterId,new Set(paras.keys())]]);
  const retrySettings={checkpointOnly:true,lastChapterId:chapterId,readScope};
  const freshRetry=buildSrsReviewDeck({dict,kanjiStates:new Map([['十',missed]]),studyStep:5,now:now321+day*2,settings:retrySettings})
    .questions.find(q=>q.exactRetry && q.transferWord==='十歳');
  assert(freshRetry && !freshRetry.wholeOnly,'¶321 十歳 fresh exactRetry missing');
  for (const [r,want] of [['じゅっ','target'],['じゅっさい','target'],['じっ','alternate'],['じっさい','alternate'],['さい','wrong'],['じゅう','wrong']])
    assert.equal(checkReading(freshRetry,r,dict),want,'¶321 十歳 freshRetry: '+r);
  const legacyRetry={...freshRetry,acceptedReadings:['じゅっ']};
  assert.equal(checkReading(legacyRetry,'じっ',dict),'alternate','¶321 十歳 legacy exactRetry じっ');
  assert.equal(checkReading(legacyRetry,'さい',dict),'wrong','¶321 十歳 legacy exactRetry neighbor');
  const wholeRetry={...freshRetry,wholeOnly:true,correct:'じゅっさい',acceptedReadings:['じゅっさい']};
  assert.equal(checkReading(wholeRetry,'じっさい',dict),'alternate','¶321 十歳 wholeOnly retry じっさい');
  assert.equal(checkReading(wholeRetry,'じっ',dict),'wrong','¶321 十歳 wholeOnly retry rejects partial');

  // Flashcard checkReading & readingCue: no reading revealed before the answer.
  const cardJu=studyCard(tap(321,places(paras[321].t,['十歳'])[0]),dict);
  assert(cardJu,'¶321 十歳 flashcard missing');
  assert.equal(checkReading({word:cardJu.surface,correct:cardJu.reading},'じゅっさい',dict),'target');
  assert.equal(checkReading({word:cardJu.surface,correct:cardJu.reading},'じっさい',dict),'alternate');
  for (const r of ['じゅっ','じっ','さい'])
    assert.equal(checkReading({word:cardJu.surface,correct:cardJu.reading},r,dict),'wrong','¶321 十歳 flashcard: '+r);
  const cueJu=readingCue(cardJu,dict);
  assert.equal(cueJu,'десять лет','¶321 十歳 readingCue');
  assert.doesNotMatch(cueJu,/[ぁ-ヿ]/,'¶321 十歳 readingCue leaks kana');

  // General JMdict tier-3 alternates must NOT leak into transfer_reading (e.g. 指示 示≠neighbor し; 十分 十≠other-entry じゅっ/じっ).
  const deck481=buildPartQuizDeck({chapter,part:partOf(481),dict,kanjiStates:new Map(),now:1,settings:{checkpointOnly:true,enableCompoundTyping:true}});
  const qShiji=deck481.questions.find(q=>q.type==='transfer_reading' && !q.wholeOnly && q.transferWord==='指示' && q.ch==='示');
  if (qShiji) {
    assert.deepEqual(qShiji.acceptedReadings,['じ'],'¶481 指示 示 must not accept neighbor し');
    assert.equal(checkReading(qShiji,'し',dict),'wrong','¶481 指示 示 rejects neighbor し');
  }
  const deck306=buildPartQuizDeck({chapter,part:partOf(306),dict,kanjiStates:new Map(),now:1,settings:{checkpointOnly:true,enableCompoundTyping:true}});
  const qJubun=deck306.questions.find(q=>q.type==='transfer_reading' && !q.wholeOnly && q.transferWord==='十分' && q.ch==='十');
  assert(qJubun,'¶306 十分 十 question missing');
  assert.deepEqual(qJubun.acceptedReadings,['じゅう'],'¶306 十分 十 must stay scoped');
  for (const r of ['じゅっ','じっ','ぶん']) assert.equal(checkReading(qJubun,r,dict),'wrong','¶306 十分 十 wrong: '+r);
}

// 8. Homographs in kana lead to the word the sentence means.
for (const [p,s,id] of [[35,'すぎ','1195970'],[44,'フン','1632520'],[95,'せい','1610040'],[489,'せい','1610040'],[112,'きた','1547720'],[120,'いえ','1583250'],
  [27,'ついてきて','1495740'],[220,'ついて','1495740'],[146,'ついた','1495740'],[452,'つき','1456890'],[452,'ついた','1444150'],[395,'ついた','1422970'],
  [227,'やめてしまって','1318950'],[306,'やめた','1318950'],[255,'やすい','1156990'],[421,'やろう','1012980'],[479,'やれ','1012980'],[177,'よちよち','2152570'],
  [161,'ピタリ','1010900'],[162,'ガッシリ','1003200'],[290,'キッチリ','1003420'],[189,'ぱぱ','1102140'],[204,'レオ','scene-leo'],[231,'立てる','1597040'],[403,'ひそめた','2703030'],[458,'アルマンフィ','scene-almanfi'],[18,'いけない','1000730'],[480,'ははっ','scene-hahat']])
  assert.equal(word(p,s).d,id,'Article ¶'+p+' '+s);
// だ after the ん of a -む/-ぶ verb is the past tense.
for (const [p,s] of [[31,'組ん'],[40,'引っ込ん'],[47,'産ん'],[173,'掴ん'],[247,'引っ込ん'],[465,'睨ん'],[491,'運ん']]) {
  const t=paras[p].t[places(paras[p].t,[s,'だ'])[0]+1];
  assert.deepEqual([t.d,t.b],['2654250','た'],'Past tense ¶'+p);
}

// Kana that its card used to ask with the first meaning of the article, wrong in this scene.
for (const [p,s,sense] of [[68,'陰ながら','незаметно'],[210,'悲痛','горестный'],[244,'ある','случиться'],[282,'ため','из-за'],[291,'ため','из-за'],[310,'ため','из-за'],[306,'トラブル','неприятность'],
  [319,'そっち','тот, та вещь'],[321,'振り返らない','оглядываться на прошлое'],[352,'ピシャリ','резко'],[388,'一般的','обычный'],[505,'そこ','такие подробности'],[515,'メンバー','состав'],[78,'わけ','выходит'],[433,'わけ','выходит']])
  assert(word(p,s).reviewSense?.startsWith(sense),'Kana ¶'+p+' '+s+': '+word(p,s).reviewSense);
for (const [p,s] of [[13,'ある'],[18,'いけない'],[20,'わけ'],[55,'なさい'],[70,'なる'],[71,'なる'],[101,'わけ'],[105,'ありません'],[188,'まあ'],[197,'どう'],[197,'した'],[230,'ある'],[233,'ありません'],[340,'こと'],[381,'事'],[403,'ひそめた'],[453,'ある']])
  assert(word(p,s).hint,'Part of an expression ¶'+p+' '+s);
const auxiliary=new Set(['1269130','1535910','2808940','1628260','1184280','1012980']), alone=[];
let aux=0;
for (const [p,para] of paras.entries()) for (const [i,t] of para.t.entries()) {
  const before=para.t[i-1]?.s || '';
  // である is not «to exist». くれる, もらう, もらえる, いただける, くださる and やる after a verb are not «to give», «to receive» or «to do».
  if (t.d==='ov-115' && before==='で' || auxiliary.has(t.d) && /[てで]$/.test(before)) { assert(t.hint,'Auxiliary verb ¶'+p+' '+before+t.s); if (t.d!=='ov-115') aux++; }
  else if (auxiliary.has(t.d) && !t.hint) alone.push(p+t.s);
}
assert(aux>=28,'Auxiliary verbs were not checked: '+aux);
// Alone they keep their own meaning.
assert.deepEqual(alone,['59もらって','82やるべき','82やる','258やれ','328もらった','331やれる','442やらね'],'Own meaning of やる and もらう');
// The author wrote 訪ねる, the scene says 尋ねる: «спросить» must not become the meaning of 訪ねる.
assert(word(399,'訪ねた').hint?.includes('尋ねる'),'¶399 訪ねた is «спросить» here');
assert.deepEqual(paras[269].t.filter(t=>t.s==='まず').map(t=>t.reviewSense),['прежде всего, для начала','вряд ли, почти наверняка не'],'¶269 まず twice');
// A word that keeps its own meaning inside a phrase keeps the answer too.
for (const [p,s] of [[98,'言いたい'],[156,'耐え'],[214,'目線'],[229,'顔色'],[289,'当然'],[375,'態度'],[438,'命'],[444,'窮地'],[505,'残念']]) assert(word(p,s).reviewSense,'Own meaning ¶'+p+' '+s);

// 9. False idioms are gone together with their marks, the real ones stay.
const idioms=p=>(paras[p].idioms || []).map(x=>x.expr);
for (const [p,expr] of [[38,'手を握る'],[42,'〜によって'],[352,'口にする']]) assert(!idioms(p).includes(expr),'False idiom ¶'+p+' '+expr);
for (const [p,expr] of [[78,'〜によって'],[191,'後ろ髪を引かれる'],[239,'口にする'],[243,'虫の知らせ'],[281,'鬼に金棒'],[492,'〜によって']]) assert(idioms(p).includes(expr),'Lost idiom ¶'+p+' '+expr);
for (const [p,para] of paras.entries()) for (const t of para.t)
  assert(t.idm==null || (para.idioms || []).some(x=>x.idiomIdx===t.idm),'Orphan idiom mark ¶'+p+' '+t.s);

// 10. Names say who it is in this scene and nothing the chapter has not told yet.
assert.deepEqual(entries219.filter(e=>e.reg==='fantasy').map(e=>e.ru),[
  ['Бронированный король-дракон (титул Пергиуса)'],['Хильда (имя матери Эрис)'],['Рокси Мигурдия (полное имя Рокси)'],
  ['Пергиус Дора (полное имя Пергиуса)'],['Биста (название северного королевства)']]);

// 11. Comparisons: silent where the word means something else, shown where it is used plainly.
const at=(p,s)=>paras[p].t.findIndex(t=>t.s===s);
for (const [p,s] of [[139,'聞い'],[138,'聞いてた'],[279,'持ちあげられない'],[343,'違う'],[464,'見る'],[376,'来た'],[332,'持って']]) assert(!compares(p,at(p,s)),'Misleading comparison ¶'+p+' '+s);
for (const [p,s] of [[6,'考慮'],[50,'配慮'],[115,'見た'],[213,'見る'],[381,'来た'],[422,'貴重']].filter(([p,s])=>at(p,s)>=0)) assert(compares(p,at(p,s)),'Correct use is hidden ¶'+p+' '+s);

// 12. The fixer refuses changed data and never touches the author's reading.
{
  const run=(p,tokens,ep=219)=>{ const gone=makeBoundaryFixer(byId,{219:boundaries219},ownArticles219).apply(ep,p,tokens); return {tokens,gone}; };
  const staff=()=>({s:'相棒',r:'アクア・ハーティア',author:true,d:'1401350'});
  const done=run(318,[staff()]).tokens[0];
  assert.deepEqual({...done,hint:undefined},{...staff(),hint:undefined});
  for (const change of [{r:'あいぼう'},{author:undefined},{d:'1'}]) assert.throws(()=>run(318,[{...staff(),...change}]),/Changed/,JSON.stringify(change));
  assert.throws(()=>run(463,[{s:'甲',d:'1'},{s:'龍王',d:'2',author:1}]),/Protected token/);
  assert.throws(()=>run(321,[{s:'十',d:'1'}]),/Stale or ambiguous/);
  assert.equal(run(321,[{s:'十',d:'1'},{s:'歳',d:'2'}],220).tokens.length,2,'Other chapters stay as they are');
}

const joins=boundaries219.filter(r=>r.was!==r.now.map(surface).join('|')).length;
console.log(`✓ mt-219: ${kanjiWords} kanji words with one meaning, ${hints} hints, ${joins} boundaries, ${boundaries219.length-joins} links, ${entries219.length} articles`);
