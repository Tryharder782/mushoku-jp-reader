// Text, word boundaries, meanings and expressions of mt-218 in a finished build.
// Run: node scripts/verify-scene-218.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { boundaries218, entries218, ownArticles218 } from './scene-218.mjs';
import { buildRubySegments, hasKanji, katakanaToHiragana as hira } from '../app/js/jp-analyzer.js';
import { DictionaryStore } from '../app/js/dict.js';
import { analyzeWordContext, lookupPosition, readingHelp, selectedSense } from '../app/js/context-helper.js';
import { applyReadingReviews, automaticReadingWarning, briefSense, buildPartQuizDeck, checkReading, computeAdaptiveChapterParts, lookupWordCard, readingCue, studyCard } from '../app/js/study-engine.js';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DATA=path.join(path.resolve(process.argv[2] || path.join(ROOT,'dist')),'data');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8'));
globalThis.fetch=async u=>new Response(fs.readFileSync(path.join(DATA,'..',u.replace('./',''))));
const dict=new DictionaryStore();
await dict.init();

const chapterId='mt-218', history=dict.novelHistory, CH=history.chapters.findIndex(c=>c.id===chapterId);
const source=json(path.join(ROOT,'sources/syosetsu/ep-218.json')).paragraphs;
const paras=json(path.join(DATA,'chapters/mt-218.json')).paragraphs;
const rows=json(path.join(ROOT,'sources/review-218.json')).filter(r=>r.ep===218);
const surface=n=>n.s ?? n;
const at=(p,s,n=1)=>{
  const found=paras[p].t.map((tok,tIdx)=>({tok,tIdx})).filter(x=>x.tok.s===s);
  assert(found.length>=n,'¶'+p+' has no '+s);
  return {...found[n-1],para:paras[p],pIdx:p,chapterId,entry:dict.getEntry(found[n-1].tok.d)};
};
const sense=x=>selectedSense(analyzeWordContext(x),x.entry);
const save=(x,over={})=>lookupWordCard({id:x.tok.d,glossary:dict.getGlossary(x.tok.g || x.tok.s),...x,...over,now:1},dict);
const reopen=card=>{ const words=new Map([[card.id,structuredClone(card)]]); applyReadingReviews(words,new Map(),dict); return words.get(card.id); };
const asks=card=>{ const c=card && studyCard(card,dict); return c ? [c.reading,c.ru] : null; };

// 1. The author's text and the emphasis dots over 共和国 are untouched.
assert.equal(paras.length,source.length);
for (const [p,para] of paras.entries()) {
  assert.equal(para.t.map(t=>t.s).join(''),source[p].text,'Text ¶'+p);
  let from=0;
  for (const t of para.t) {
    const to=from+t.s.length, own=(source[p].rubies || []).filter(r=>r.start<to && r.end>from);
    assert.equal(!!t.author,own.length>0,'Author marks ¶'+p+' '+t.s);
    for (const r of own) assert.equal(t.r,r.rt,'Author marks ¶'+p);
    from=to;
  }
}

// 2. Every kanji word of the text shows one chosen meaning or an expression: no list, guess or gap.
// Two readings fit and the author gave none: no furigana is shown, the hint names both.
let kanji=0;
const unread=[];
for (const [p,para] of paras.entries()) for (const [tIdx,tok] of para.t.entries()) {
  if (tok.p || tok.g || !hasKanji(tok.s)) continue;
  const x={tok,tIdx,para,pIdx:p,chapterId,entry:dict.getEntry(tok.d)}, where='¶'+p+' '+tok.s;
  assert(x.entry && !tok.r===!!tok.uncertain,where+': article or reading');
  assert(tok.hint || sense(x),where+': no chosen meaning');
  if (tok.uncertain) { unread.push(p+tok.s); kanji++; continue; }
  if (!tok.author) assert.equal(hira(buildRubySegments(tok.s,tok.r,dict.kanjiMap).map(s=>s.rt || s.text).join('')),hira(tok.r),where+': furigana');
  // The reading belongs to the article: whole for a dictionary form, up to the ending for an inflected one.
  const readings=[x.entry.r,...(x.entry.ra || [])].map(hira);
  if (!tok.author && !tok.b) assert(readings.includes(tok.r),where+': '+tok.r+' is not in the article');
  if (tok.b && tok.b!=='来る') {
    const ending=hira(tok.b.match(/[ぁ-ゖ]*$/)[0]);
    assert(readings.some(r=>r.endsWith(ending) && tok.r.startsWith(r.slice(0,r.length-ending.length))),where+': '+tok.r+' is not a form of '+tok.b);
  }
  kanji++;
}

assert.deepEqual(unread,['162吐いた','296市場'],'Words without a settled reading');
assert.deepEqual(rows.filter(r=>r.unread).map(r=>r.p+r.s),unread);
for (const [p,s,...both] of [[162,'吐いた','つく','はく'],[296,'市場','いちば','しじょう']]) {
  const x=at(p,s), card=save(x);
  for (const r of both) assert(x.tok.hint.includes(r),'¶'+p+': '+r+' is not named');
  assert.deepEqual([card.reading,card.ru,studyCard(card,dict)],['','',null],'¶'+p+' '+s+': a doubtful reading is asked');
}

// 3. Boundaries and articles.
assert.equal(new Set(entries218.map(e=>e.id)).size,entries218.length);
for (const e of entries218) {
  assert.deepEqual(dict.getEntry(e.id)?.ru,e.ru,'Article '+e.id);
  assert(boundaries218.some(row=>row.now.some(n=>n.d===e.id)),'Unused article '+e.id);
}
const linked=new Set(boundaries218.flatMap(row=>[row.from,...row.now.map(n=>n.d)]));
for (const [id,name] of Object.entries(ownArticles218)) {
  const e=dict.getEntry(id);
  assert.equal(e?.r+' '+e?.pos,name,'Renumbered article '+id);
  assert(linked.has(id),'Unused number '+id);
}
const stopped=new Set(history.superseded.filter(x=>x.chapterId===chapterId && !x.reading).map(x=>x.p+'|'+x.word));
for (const row of boundaries218) {
  const tokens=paras[row.p].t, was=row.was.split('|'), now=row.now.map(surface), where='¶'+row.p+' '+row.was;
  const places=words=>tokens.flatMap((_,i)=>words.every((s,k)=>tokens[i+k]?.s===s) ? [i] : []);
  const found=places(now), same=was.join('|')===now.join('|');
  // The first だの of ¶360 was one word from the start, so a corrected word may repeat.
  assert(found.length>=1 && found.length<=(source[row.p].text.split(now.join('')).length-1),where);
  for (const i of found) for (const [k,n] of row.now.entries()) {
    const t=tokens[i+k];
    if (!n.s) continue;
    assert.deepEqual([t.d,t.r,t.b,t.rs,t.reviewSense,t.hint],[n.d,n.r,n.b,n.rs,n.ru,n.hint],where);
    assert(t.b ? [...dict.getEntry(t.d).k,dict.getEntry(t.d).r].includes(t.b) : true,where+': '+t.b+' belongs to another article');
    if (!same || row.from===n.d) continue;
    // A card saved here with the previous article stops or learns what a new tap would ask.
    const old=dict.getEntry(row.from), x=at(row.p,n.s);
    const before=save(x,{id:row.from,entry:old,tok:{s:t.s,d:row.from,...(t.r && {r:hira(old.r)}),reviewSense:'прежний смысл'}});
    const after=before && asks(reopen(before));
    if (after) assert.deepEqual(after,asks(save(x)),where+': the old card asks another word');
  }
  if (!same) {
    assert(!places(was).length,where+': old boundary');
    for (const s of was) if (!tokens.some(t=>t.s===s)) assert(stopped.has(row.p+'|'+s),where+': '+s+' is not paused');
  }
}

// 4. Every row reached its word. A meaning becomes a card and outlives a restart, a hint never does.
let meanings=0, hints=0;
const expression=new Set(), answers=new Set();
for (const row of rows) {
  const x=at(row.p,row.s,row.n), {tok}=x, where='¶'+row.p+' '+row.s;
  assert(!(tok.hint && tok.reviewSense),where+': hint and answer together');
  for (const f of ['d','r']) if (row[f]) assert.equal(tok[f],row[f],where);
  if (row.b!==undefined) assert.equal(tok.b || '',row.b,where);
  if (row.rs) assert.deepEqual(tok.rs || [],row.rs,where);
  (row.hint ? expression : answers).add(row.p+'|'+row.s);
  if (row.hint) {
    hints++;
    assert.equal(tok.hint,row.hint,where);
    assert.match(row.hint,/^[^·]*[぀-ヿ一-龯][^·]* · [^·]*[а-яё][^·]*$/i,where+': expression · translation');
    assert.equal(sense(x),'',where+': the hint is offered as a meaning');
    const card=save(x);
    assert(!card?.ru && (hasKanji(row.s) || !card),where+': the hint became an answer');
  } else {
    meanings++;
    assert.equal(tok.reviewSense,row.ru,where);
    assert(briefSense(row.ru),where+': this meaning cannot be an answer');
    const card=save(x);
    assert(card?.ru && row.ru.startsWith(card.ru),where+': no card');
    assert.deepEqual(asks(reopen(card)),asks(card),where+': the card stops after a restart');
    // Someone who saved the word before this review keeps the grades and gets the meaning of this place.
    const known={...card,ru:'старый перевод',sceneSense:'старый перевод',reviewed:false,skills:{meaning:{streak:3}}};
    const places=paras[row.p].t.filter(t=>t.s===row.s), fixed=reopen(known);
    if (places.length===1 && source[row.p].text.split(row.s).length===2)
      assert.deepEqual([fixed.sceneSense,fixed.skills],[row.ru,known.skills],where+': an old card keeps the wrong meaning');
    const own=reopen({...known,customSense:true,ru:'мой перевод'});
    assert.deepEqual([own.ru,own.skills],['мой перевод',known.skills],where+': the own translation is lost');
  }
}
for (const key of expression) if (!answers.has(key)) {
  const [p,word]=key.split('|');
  assert(!history.reviewed.some(r=>r.chapter===CH && r.p===+p && r.word===word),'Hint became an answer ¶'+key);
}

// 5. Places that were wrong before, by hand.
for (const [p,s,re] of [
  [13,'まるで',/словно/],[43,'臭',/налёт/],[50,'打ち砕いた',/сорвать/],[57,'お前',/ты/],[78,'大体',/вообще/],[88,'用済み',/отслуживший/],[114,'即答',/ответ$/],[116,'今すぐ',/сейчас же/],[119,'聞かず',/слуша/],[123,'前世',/прошлая жизнь/],
  [149,'なく',/без/],[157,'相手',/новобрачная/],[158,'元',/причина/],[163,'聞く',/спрашивать/],[170,'関わらず',/несмотря/],[196,'くびれ',/талии/],
  [218,'殿',/суффикс/],[224,'偉そう',/важный/],[243,'心地良くない',/приятный/],[247,'いけない',/нельзя/],[254,'自然',/само собой/],
  [280,'元',/возле/],[284,'割りと',/довольно/],[316,'一緒',/то же самое/],[326,'元',/прежний/],[332,'降りる',/спасовать/],[353,'真正面',/в лоб/],[360,'一番',/самый/],
  [370,'そこ',/там/],[373,'掛け',/награду/],[374,'点',/обстоятельство/],[381,'つく',/сторон/],[397,'そこ',/там/],[424,'企み',/замысел/],
  [428,'守って',/соблюдать/],[445,'殺せない',/убить/],[460,'ついていく',/сопровождать/]
]) assert.match(sense(at(p,s)),re,'¶'+p+' '+s);
for (const [p,s,b] of [[29,'察した','察する'],[116,'来い','来る'],[234,'来た','来る'],[234,'会えなかったら','会う'],[445,'殺せない','殺す']]) {
  const {tok,entry}=at(p,s);
  assert.equal(tok.b,b,s);
  assert(entry.k.includes(b),s);
}
// The spelling is the same, the word is not: money is saved, a head is torn off, 前世 is a past life and not
// antiquity, 何 before なの is なん. 真正面 keeps both its readings, the usual one is shown.
assert.deepEqual([[296,'溜め'],[147,'首'],[123,'前世'],[220,'何'],[353,'真正面']].map(([p,s])=>at(p,s).tok.r),
  ['ため','くび','ぜんせ','なん','ましょうめん']);
// 七人 is read in two ways. The whole word and the part of 七 pass either way, a wrong part does not.
{
  const chapter={id:chapterId,paragraphs:paras};
  const asked=computeAdaptiveChapterParts(chapter,dict.kanjiMap).filter(part=>part.start<=4 && part.end>4)
    .flatMap(part=>{ const deck=buildPartQuizDeck({chapter,part,dict,kanjiStates:new Map(),now:1,settings:{enableCompoundTyping:true}});
      return [...new Set([...deck.groups || [],...deck.questions])]; }).filter(q=>(q.word || q.transferWord)==='七人');
  const part=asked.filter(q=>q.type==='transfer_reading' && q.ch==='七');
  const comp=asked.filter(q=>q.type==='compound_typing');
  const mean=asked.filter(q=>q.type==='meaning');
  const p4Deck=buildPartQuizDeck({chapter,part:{start:4,end:5},dict,kanjiStates:new Map(),now:1,settings:{checkpointOnly:true,enableCompoundTyping:true,readScope:new Map([[chapterId,new Set([4])]])}});
  const person=p4Deck.questions.filter(q=>q.type==='transfer_reading' && q.transferWord==='七人' && q.ch==='人');
  assert(part.length && person.length && comp.length && mean.length,'¶4 七人: questions missing');
  for (const q of [...part,...comp]) for (const r of ['ななにん','しちにん',...(part.includes(q) ? ['なな','しち'] : [])])
    assert.notEqual(checkReading(q,r,dict),'wrong','¶4 七人 '+q.type+': '+r);
  for (const q of part) for (const r of ['にん','ひち','ひとにん','なの','な']) assert.equal(checkReading(q,r,dict),'wrong','¶4 七人: '+r);
  for (const q of person) {
    assert.equal(checkReading(q,'にん',dict),'target','¶4 七人 人 target');
    assert.equal(checkReading(q,'ななにん',dict),'target','¶4 七人 人 whole target');
    assert.equal(checkReading(q,'しちにん',dict),'alternate','¶4 七人 人 whole alt');
    for (const r of ['なな','しち','ひと','じん']) assert.equal(checkReading(q,r,dict),'wrong','¶4 七人 人: '+r);
  }
  for (const q of comp) for (const r of ['なな','しち','にん']) assert.equal(checkReading(q,r,dict),'wrong','¶4 七人 comp: '+r);
  for (const q of mean) assert.equal(q.correct,'семеро, семь человек','¶4 七人 meaning');
  const seven=at(4,'七人'), card=save(seven), task=studyCard(card,dict);
  assert.equal(automaticReadingWarning(seven.tok,dict),'','¶4 七人: automatic reading warning');
  assert.equal(sense(seven),'семеро, семь человек','¶4 七人: shown sense');
  assert.deepEqual([card?.ru,task?.ru,readingCue(task,dict)],['семеро, семь человек','семеро, семь человек','семеро, семь человек'],'¶4 七人: card translation');
  assert.doesNotMatch(readingCue(task,dict),/[ぁ-ヿ]/,'¶4 七人 cue leaks kana');
  assert.equal(checkReading({word:task.surface,correct:task.reading},'ななにん',dict),'target','¶4 七人 card ななにん');
  assert.equal(checkReading({word:task.surface,correct:task.reading},'しちにん',dict),'alternate','¶4 七人 card しちにん');
  const legacy=reopen({...card,ru:'',sceneSense:'семеро, семь человек (также しちにん)',reviewed:false,skills:{reading:{streak:2}}});
  assert.deepEqual([legacy.ru,studyCard(legacy,dict)?.ru,legacy.skills.reading],['семеро, семь человек','семеро, семь человек',{streak:2}],'¶4 七人: legacy card upgrade');
}
// A helper verb is a hint, the same verb with an object of its own keeps its meaning.
let helpers=0;
for (const [p,para] of paras.entries()) for (const [i,tok] of para.t.entries()) {
  const before=para.t[i-1]?.s || '', word=tok.b || tok.s;
  if (['くれる','もらう','貰う'].includes(word) && /[てで]$/.test(before)) { helpers++; assert(tok.hint,'¶'+p+' '+before+tok.s); }
  if (tok.d==='ov-115' && before==='で') assert(tok.hint,'¶'+p+' で'+tok.s+': である is not «to have»');
}
assert.equal(helpers,21);
assert.equal(sense(at(186,'もらった')),'получить');

// False idiom match is gone: 日記によると is not 〜によって.
assert(!(paras[281].idioms || []).some(x=>x.expr==='〜によって'),'¶281 日記によると falsely matched 〜によって');

// 6. Comparisons: none inside expressions, plain uses nearby keep theirs.
const compares=x=>!!readingHelp(lookupPosition(chapterId,x.pIdx,x.tIdx,x.para,x.entry),{},{})?.compare;
for (const [p,s] of [[103,'取る'],[104,'考える'],[185,'返す'],[206,'帰ってくる'],[213,'言ったら'],[235,'出来た'],[240,'言って'],
  [244,'間違い'],[244,'思う'],[273,'違い'],[304,'入れる'],[332,'崩して'],[369,'関係'],[371,'見る'],[418,'助け'],[442,'持っていた'],[454,'見て']])
  assert(!compares(at(p,s)),'¶'+p+' '+s+': comparison inside an expression');
for (const [p,s] of [[46,'思う'],[67,'行く'],[186,'返す'],[195,'奴'],[196,'関係'],[232,'助け'],[340,'見えない']])
  assert(compares(at(p,s)),'¶'+p+' '+s+': comparison is lost');

console.log(`✓ mt-218: ${kanji} kanji words with a meaning, ${meanings} chosen, ${hints} parts of expressions, `+
  `${boundaries218.length} boundary rows, ${entries218.length} article`);
