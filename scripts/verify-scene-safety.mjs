// Doubtful readings and expressions must never turn into answers. Checks a finished build.
// Run after the final build: node scripts/verify-scene-safety.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boundaries220 } from './scene-220.mjs';
import { readHistory } from './history-format.mjs';
import { makeSceneReviewer, sceneEntries } from './scene-reviews.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DIST=path.resolve(process.argv[2] || path.join(ROOT,'dist'));
const DATA=path.join(DIST,'data');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const gz=f=>JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA,f))));

// The published code is checked, and it has to be the current one.
const code=f=>fs.readFileSync(path.join(DIST,'js',f),'utf8');
for (const f of ['app.js','study-engine.js','context-helper.js','practice.js','dict.js'])
  assert.equal(code(f),fs.readFileSync(path.join(ROOT,'app/js',f),'utf8'),'dist is older than app/js/'+f);
const load=f=>import(pathToFileURL(path.join(DIST,'js',f)));
const {DictionaryStore}=await load('dict.js');
const {applyReadingReviews,automaticReadingWarning,briefSense,buildPartQuizDeck,computeAdaptiveChapterParts,
  extractPartKanjiOccurrences,lookupWordCard,mergeLookupWord,studyCard}=await load('study-engine.js');
const {analyzeWordContext,lookupPosition,occurrenceKey,readingPreview,selectedSense}=await load('context-helper.js');
const {wordQueue}=await load('practice.js');
const {hasKanji}=await load('jp-analyzer.js');

const store=new DictionaryStore();
store.manifest=json(path.join(DATA,'manifest.json'));
store.idiomsDb=json(path.join(DATA,'idioms-db.json'));
store.glossaryList=json(path.join(DATA,'mushoku-glossary.json'));
for (const g of store.glossaryList) store.glossaryMap.set(g.surface,g);
store.kanjiMap=gz('kanji-db.json.gz').kanji;
store.novelHistory=readHistory(DATA);
store.entries=gz('dict-core.json.gz');
for (const e of store.entries) {
  store.byId.set(e.id,e);
  for (const s of new Set([...(e.k || []),e.r,...(e.ra || [])])) if (s) {
    if (!store.bySurface.has(s)) store.bySurface.set(s,[]);
    store.bySurface.get(s).push(e);
  }
}
store.buildKanjiIndex();
const history=store.novelHistory;
const chapters=store.manifest.chapters.map(c=>json(path.join(DATA,'chapters',c.id+'.json')));
const at220=chapters.findIndex(c=>c.id==='mt-220'), paras=chapters[at220].paragraphs;
const at=(p,s,n=1,ep=220)=>{
  const para=chapters.find(c=>c.id==='mt-'+ep).paragraphs[p], found=para.t.map((t,i)=>[t,i]).filter(([t])=>t.s===s);
  assert(found.length>=n,'¶'+p+' has no '+s);
  return {tok:found[n-1][0],tIdx:found[n-1][1],para,pIdx:p,chapterId:'mt-'+ep,entry:store.getEntry(found[n-1][0].d)};
};
const save=(x,over={})=>lookupWordCard({id:x.tok.d || 's:'+x.tok.s,glossary:store.getGlossary(x.tok.g || x.tok.s),...x,...over},store);
const tasks=card=>wordQueue([studyCard(card,store)].filter(Boolean));
// What the app does with a saved card when it opens.
const reopen=card=>{ const words=new Map([[card.id,structuredClone(card)]]); applyReadingReviews(words,new Map(),store); return words.get(card.id); };
const allTokens=function*() {
  for (const ch of chapters) for (const [pIdx,para] of ch.paragraphs.entries()) for (const [tIdx,tok] of para.t.entries())
    if (!tok.p) yield {tok,tIdx,para,pIdx,chapterId:ch.id,entry:store.getEntry(tok.d)};
};

// The heading and the scene probe take their reading from these two lines of the app.
const app=code('app.js');
const header=app.match(/const dispRead = ([^\n]+);/), probe=app.match(/surface: tok\.s,\s*reading: ([^\n]+),\n/);
assert(header && probe,'Reading lines of app.js moved, update this check');
const headerReading=new Function('tok','entry','gl','isKanaGrammarToken','return '+header[1]);
const probeReading=new Function('tok','entry','return '+probe[1]);

// 1. No kanji word borrows the reading of its article: it has its own or is marked as doubtful.
for (const x of allTokens()) if (hasKanji(x.tok.s) && x.tok.d && !x.tok.r)
  assert(x.tok.uncertain,x.chapterId+' ¶'+x.pIdx+' '+x.tok.s+' would show '+x.entry?.r);

// 2. Words whose reading the text does not settle.
const rows=[218,219,220,234].flatMap(n=>json(path.join(ROOT,`sources/review-${n}.json`)));
const unread=rows.filter(r=>r.unread);
assert.deepEqual(unread.map(r=>r.ep+'/'+r.p+r.s).sort(),['218/162吐いた','218/296市場','219/147願','219/226免れない','219/377開いた','219/424偽','220/74誘','220/74迷','220/76誘','220/77迷','220/92術'].sort());
const guesses=['さそう','まよい','じゅつ','すべ','はいた','ついた','しじょう','いちば','ねがい','まぬがれない','まぬかれない','ひらいた','あいた','にせ','ぎ'];
for (const row of unread) {
  const x=at(row.p,row.s,1,row.ep), where=row.ep+'¶'+row.p+' '+row.s, chapter=chapters.findIndex(c=>c.id===x.chapterId);
  assert.deepEqual([x.tok.uncertain,x.tok.r,x.tok.b,x.tok.reviewSense,x.tok.hint],[true,undefined,undefined,undefined,row.hint],where);
  assert.equal(headerReading(x.tok,x.entry,null,false),'',where+': heading');
  assert.equal(probeReading(x.tok,x.entry),'',where+': scene probe');
  assert.equal(lookupPosition(x.chapterId,row.p,x.tIdx,x.para,x.entry).reading,'',where+': study log');
  assert.equal(occurrenceKey(x.tok,x.entry),'',where+': position index');
  assert.match(automaticReadingWarning(x.tok,store),/проверки/,where+': no warning');
  assert.deepEqual(readingPreview(analyzeWordContext(x),x.entry,x.tok,x.para,x.tIdx).lines,[row.hint],where+': hint');

  const card=save(x);
  assert.deepEqual([card.reading,card.ru,card.phraseHint],['','',true],where+': card');
  assert.equal(tasks(card).length,0,where+': task');
  // The index of earlier places and the study pairs hold no reading for this place either.
  const here=(c,p)=>c===chapter && p===row.p, lemmas=[row.s,'誘う','迷う','迷い','吐く','願い','免れる','開く'];
  assert(!history.studyPairs.some(([s,,,c,p])=>s===row.s && here(c,p)),where+': study pair');
  assert(!history.reviewed.some(r=>r.word===row.s && here(r.chapter,r.p)),where+': reviewed');
  for (const w of lemmas)
    assert(!(history.words[w] || []).some(([c,p,,r])=>here(c,p) && r),where+': earlier use of '+w);
  for (const ch of [...row.s].filter(hasKanji)) {
    assert(!(history.kanji[ch] || []).some(([c,p,w,r])=>here(c,p) && r && lemmas.includes(w)),where+': kanji history');
    const occ=extractPartKanjiOccurrences(chapters[chapter],{start:row.p,end:row.p+1},store).get(ch);
    assert.equal(occ.scenes.get(row.s)?.wordReading || '','',where+': quiz word');
    assert(!occ.seenEntries.some(e=>e.surface===row.s),where+': quiz word');
  }

  // A card or a quiz task saved with a guessed reading stops, the reader's own translation stays.
  for (const reading of guesses) {
    const old={...card,reading,ru:'старый перевод',sceneSense:'старый перевод',phraseHint:undefined};
    assert.equal(studyCard(reopen(old),store),null,where+': old card '+reading);
    const own={...old,customSense:true,ru:'мой перевод',skills:{meaning:{streak:3}}};
    assert.deepEqual([reopen(own).ru,reopen(own).skills],['мой перевод',own.skills],where+': own translation');
  }
}
for (const id of ['scene-lure-sword','scene-doubt-sword']) assert.equal(store.getEntry(id).r,'',id);
assert(!sceneEntries.some(e=>!e.r && /^\d/.test(e.id)),'Only invented names may lack a reading');

// Quizzes over the parts with these words, fresh and with a task left from an older version.
const now=Date.UTC(2026,11,24);
let decks=0;
for (const at of new Set(unread.map(r=>chapters.findIndex(c=>c.id==='mt-'+r.ep))))
for (const part of computeAdaptiveChapterParts(chapters[at],store.kanjiMap,new Map(),null,{targetNewKanji:11,skipJlpt:0})) {
  const own=unread.filter(r=>'mt-'+r.ep===chapters[at].id && r.p>=part.start && r.p<part.end);
  if (!own.length) continue;
  for (const guessed of [false,true]) {
    const states=new Map(guessed ? own.map(r=>[r.s[0],{ch:r.s[0],status:'learning',nextReviewAt:now-1,openReviews:guesses.filter(r=>r!=='じゅつ').map(reading=>(
      {word:r.s,wordReading:reading,reading,acceptedReadings:[reading],skill:'reading',due:now-1,partSource:{chapter:at,p:r.p}}))}]) : []);
    const deck=buildPartQuizDeck({chapter:chapters[at],part,dict:store,kanjiStates:states,now,settings:{checkpointOnly:true,reviewQuota:6}});
    assert(deck.questions.length,'Empty quiz ¶'+part.start);
    for (const q of deck.questions) {
      const said=[q.reading,q.wordReading,...(q.acceptedReadings || [])];
      assert(!(own.some(r=>[q.word,q.transferWord].includes(r.s)) && said.some(r=>guesses.includes(r) && r!=='じゅつ')),
        'Guessed reading asked: '+JSON.stringify([q.word,q.transferWord,said]));
    }
    decks++;
  }
}
assert(decks>=6);

// 3. Kana inside an expression: a hint while reading, never a card with the literal meaning.
let hinted=0, wouldAsk=0;
for (const x of allTokens()) {
  const {tok,para}=x;
  if (!tok.hint || hasKanji(tok.s)) continue;
  hinted++;
  const where=x.chapterId+' ¶'+x.pIdx+' '+tok.s;
  assert(!tok.reviewSense,where+': hint and answer together');
  assert.equal(selectedSense(analyzeWordContext(x),x.entry),'',where);
  assert.equal(save(x),null,where+' became a card');
  if (para.t.some(t=>t.s===tok.s && !t.hint)) continue;
  // The card an earlier version could have made here, before and after it learned about expressions.
  const literal=save(x,{tok:{...tok,hint:undefined}}) ||
    {id:tok.d,status:'learning',surface:tok.s,original:tok.s,reading:'',sentence:para.t.map(t=>t.s).join(''),
      chapterId:x.chapterId,pIdx:x.pIdx,fromLookup:true,reviewed:false,readingOnly:false,skills:{},ru:'дословно',sceneSense:'дословно'};
  if (literal.ru!=='дословно') wouldAsk++;
  assert.equal(studyCard(reopen(literal),store),null,where+': old card is still asked');
  assert.equal(studyCard({...literal,sceneSense:'',phraseHint:true},store),null,where+': restored card is still asked');
  assert.equal(tasks(reopen(literal)).length,0,where);
  // The reader's own work wins: an edited card, a card added by hand, and the grades.
  const own={...literal,customSense:true,ru:'мой перевод',phraseHint:true,skills:{meaning:{streak:2,due:1}}};
  assert.deepEqual(reopen(own),own,where+': own translation changed');
  assert.deepEqual(tasks(reopen(own)).map(t=>t.skill),['meaning'],where);
  assert.equal(mergeLookupWord(own,save(x)),own,where+': a new tap replaced the card');
  const manual={...literal,fromLookup:undefined};
  assert.equal(studyCard(reopen(manual),store)?.ru,manual.ru,where+': manual card');
  // A meaning confirmed later is an answer again.
  assert.equal(studyCard({...literal,phraseHint:true,reviewed:true,ru:'проверено'},store)?.ru,'проверено',where);
}
assert(hinted>=20 && wouldAsk>=10,'Hinted kana: '+hinted+', askable before: '+wouldAsk);
// The same words outside expressions still make cards.
for (const [p,s,re] of [[380,'ここ',/здесь/],[90,'いく',/идти/]]) assert.match(save(at(p,s))?.ru || '',re,s);
// Here it is 〜わけではない, found by the matcher and not marked by hand.
assert.equal(save(at(231,'わけ')),null);
// Kanji inside an expression keep their reading, only the meaning is not asked.
assert.deepEqual([save(at(410,'気')).reading,save(at(410,'気')).ru],['き','']);

// 4. Every row for mt-220 reached its word, except those replaced by the boundary layer.
const replaced=new Set(boundaries220.flatMap(r=>r.was.split('|').map(s=>r.p+'|'+s)));
let checked=0;
for (const r of rows.filter(r=>r.ep===220)) {
  const s=r.join || r.s, where='¶'+r.p+' '+s;
  if (r.ru) assert(briefSense(r.ru),where+': the meaning cannot be shown as an answer: '+r.ru);
  if (replaced.has(r.p+'|'+s)) continue;
  const {tok,entry}=at(r.p,s,r.n);
  assert.equal(tok.hint,r.hint,where);
  assert.equal(tok.reviewSense,r.ru,where);
  assert(entry,where);
  if (r.d) assert.equal(tok.d,r.d,where);
  if (r.r) assert.equal(tok.r,r.r,where);
  if (r.b!==undefined) assert.equal(tok.b || '',r.b,where);
  if (r.rs) assert.deepEqual(tok.rs || [],r.rs,where);
  checked++;
}
assert(checked>1000);
// A dictionary form in the heading belongs to its article. These verbs were linked to another one.
for (const [p,s,b,r] of [[181,'決した','決する','けっする'],[367,'来た','来る','くる'],[198,'きた','くる','くる'],[298,'きた','くる','くる'],
  [313,'帰れない','帰る','かえる'],[315,'帰れます','帰る','かえる'],[153,'頑張って','頑張る','がんばる'],[163,'頑張って','頑張る','がんばる']]) {
  const {tok,entry}=at(p,s);
  assert.deepEqual([tok.b,headerReading(tok,entry,null,false)],[b,r],s);
  assert([...(entry.k || []),entry.r].includes(b),s);
}
// «В городе» and «по всему городу» are different words with one spelling.
assert.deepEqual([383,387].map(p=>{const {tok}=at(p,'町中');return [tok.r,tok.d];}),[['まちなか','1611620'],['まちじゅう','1980830']]);
assert.doesNotMatch(at(410,'気').tok.hint+at(410,'引ける').tok.hint,/совест|винова/);

// 5. The glossary does not contradict what these chapters say.
for (const [name,wrong,right] of [
  ['王竜王国',/угрожа|Напало/,/держава/], ['ランドルフ・マリーアン',/Лаксус|Учился/,/死神/], ['ノルン',/бывш/,/глава студсовета/],
  ['ジュリ',/大将|ご主人様|спасённ/,/グランドマスター/], ['ロキシー',/армией/,/先生/], ['ララ',/В будущем/,/219/], ['ジンジャー',/бывш/,/親衛隊/],
  // Whose gift is what comes out only in mt-247.
  ['神子',/Зенит|будущ|прокляти/,/даром/], ['ゼニス',/телепати|Мико/,/ступор/],
  // mt-218 / mt-219 glossary spoiler and factual fixes.
  ['魔導鎧',/零式|Mk\.0/,/一式.*二式改/], ['師匠',/Рокси/,/Занобы к Рудеусу/],
  ['ペルギウス',/Дола|Бессмертный|Хаоса/,/Пергиус Дора.*甲龍王.*空中城塞/],
  ['パックス',/узурпатор|200–212/,/король Сироне/], ['シーローン',/Также/,/Столица — Ратакия/],
  ['剣聖',/шестой/,/четвёртая/]
]) {
  const g=store.getGlossary(name), text=g.meaning_ru+' '+g.note_ru;
  assert.doesNotMatch(text,wrong,name);
  assert.match(text,right,name);
  assert(briefSense(g.meaning_ru),name+': the meaning cannot be shown on a card');
}

// 6. The builder refuses a guess instead of publishing it.
{
  const run=(tokens,...list)=>{
    const r=makeSceneReviewer(store.byId,list.map(x=>({ep:1,p:0,...x})));
    r.apply(1,0,tokens);
    return {tokens,paused:r.superseded.map(x=>x.word)};
  };
  const lure=()=>[{s:'誘',r:'さそう',b:'誘う',rs:['х']},{s:'剣',r:'けん',d:'1256750'}];
  const ok=run(lure(),{s:'誘',d:'scene-lure-sword',unread:true,hint:'часть'});
  assert.deepEqual(ok.tokens[0],{s:'誘',hint:'часть',d:'scene-lure-sword',uncertain:true});
  assert.deepEqual(ok.paused,['誘']);
  for (const extra of [{r:'ゆう'},{b:'誘う'},{ru:'заманивать'},{hint:undefined}])
    assert.throws(()=>run(lure(),{s:'誘',d:'scene-lure-sword',unread:true,hint:'часть',...extra}),/unread/,JSON.stringify(extra));
  assert.throws(()=>run([{s:'誘'}],{s:'誘',d:'1541900',b:'誘う',hint:'часть'}),/No reading/);
  assert.throws(()=>run([{s:'誘',r:'さそう',uncertain:true}],{s:'誘',d:'1541900',hint:'часть'}),/Check correction/);
  const kana=()=>[{s:'どれ',d:'ov-81'},{s:'は',d:'2028920'},{s:'どれ',d:'ov-81'}];
  assert.deepEqual(run(kana(),{s:'どれ',n:1,hint:'часть'}).paused,[],'The other どれ keeps its card');
  assert.deepEqual(run(kana(),{s:'どれ',n:1,hint:'часть'},{s:'どれ',n:2,hint:'часть'}).paused,['どれ']);
}

console.log(`✓ scene safety: ${unread.length} words without a reading, ${hinted} kana hints, ${checked} rows of mt-220, ${decks} quizzes`);
