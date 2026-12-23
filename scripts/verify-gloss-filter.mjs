// Which Russian glosses may become a test answer. Run after npm run build:
// node scripts/verify-gloss-filter.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { DictionaryStore } from '../app/js/dict.js';
import { applyReadingReviews, briefSense, lookupWordCard, mergeLookupWord, studyCard, studyEvidence } from '../app/js/study-engine.js';

const DIST=path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),'dist');
global.fetch=async u=>new Response(fs.readFileSync(path.join(DIST,u.replace('./',''))));
const dict=new DictionaryStore();
await dict.init();

// 1. Ordinary words that merely contain the letters of a label.
for (const [gloss,answer=gloss] of [
  ['история'],['истории'],['исторический'],['доисторический мир'],
  ['военачальник'],['военный совет, совещание'],['военнопленный'],['послевоенный'],['присвоение'],['освоение'],['своенравный'],
  ['диалог'],['диалект'],['диализ'],
  ['поэт'],['поэтому'],['поэтическое состязание'],
  ['специалист, эксперт'],['специально'],['спецовка'],['специи'],
  ['книжный шкаф'],['письменный (книжный) язык'],['старая (устаревшая) вещь'],['кустарник'],['устарелый, вышедший из моды'],['архаичный'],
  ['середина, средняя стадия (игры/боя/истории)'],
  ['совещание, конференция; заседание; совет (военный, семейный и т. п.)','совещание, конференция'],
  ['1) полководец, военачальник; генерал','полководец, военачальник'],
  ['(мед.) история болезни']
]) assert.equal(briefSense(gloss),answer,gloss);

// 2. Labels and references, wherever they stand, never pass.
for (const gloss of [
  '(кн.) одежда','(КН.) одежда','1) (кн.) крылья','одежда; (кн.) облачение','кн. одежда',
  '(воен.) огневая точка','(мор., воен.) залп','воен. атака','(истор.) сёгун','повестка (истор. «красная бумага» в Японии)',
  '(поэт. связ.:) непобедимый боец','(уст. поэт.) сверкать','(диал.) пугало','(редк.) облик','(спец.) заготовка',
  '(устар.) лазутчик','(архаич.) быть','этот (книжн.)','от, из (книжн./письм.)','хотеть (чего-л., книжн.)','(книжн) хотеть',
  'я (архаичное/монархическое «я» правителя)','не (книжное/старинное отрицание)','похоже (диалект/разг.)','дева (устаревшее)','дева (поэтическое)',
  'см. другое слово','(см. тж.) ответ','ответ (см. приложение)',
  // Nothing is left once the label is removed, or the text is broken.
  '(разг.)','(воен.)','(книжное)','','история (часть','история ヒストリー'
]) assert.equal(briefSense(gloss),'',gloss);
for (const empty of [null,undefined]) assert.equal(briefSense(empty),'');

// 3. The whole dictionary, checked word by word instead of with the filter's own expression.
const labels=new Set(['устар.','архаич.','книжн.','кн.','поэт.','редк.','истор.','воен.','диал.','спец.','см.']);
let accepted=0, labelled=0;
for (const e of dict.entries) for (const gloss of e.ru || []) {
  const label=(gloss.toLowerCase().match(/[а-яё]+\.?/g) || []).find(w=>labels.has(w));
  const answer=briefSense(gloss);
  if (label) { labelled++; assert.equal(answer,'',e.id+' '+gloss); }
  else if (answer) accepted++;
}
assert(labelled>4000 && accepted>50000,'Dictionary glosses were not checked: '+labelled+'/'+accepted);

// 4. Words of the novel keep their own meaning on the way to a card.
for (const [word,reading,gloss] of [
  ['専門家','せんもんか','специалист, эксперт'],['歴史的','れきしてき','исторический'],['作戦会議','さくせんかいぎ','военный совет, совещание']
]) assert.equal(studyEvidence(word,reading,dict)?.gloss,gloss,word);

const {paragraphs}=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-219.json'),'utf8'));
const para=paragraphs[125], tIdx=para.t.findIndex(t=>t.s==='歴史'), tok=para.t[tIdx];
assert.equal(tok?.reviewSense,'история');
const card=lookupWordCard({id:tok.d,tok,entry:dict.getEntry(tok.d),chapterId:'mt-219',pIdx:125,para,tIdx},dict);
assert.equal(card.ru,'история');
assert.equal(studyCard(card,dict).ru,'история');

// 5. Saved cards. The user's own wording wins, grades stay, a bare label still gives way.
const skills={meaning:{streak:2},reading:{streak:1}};
const saved=ru=>({id:tok.d,status:'learning',surface:'歴史',reading:'れきし',ru,skills});
for (const ru of ['летопись','(кн.) моё слово']) {
  const own={...saved(ru),customSense:true};
  assert.equal(mergeLookupWord(own,card),own);
  assert.equal(studyCard(own,dict).ru,ru);
  const words=new Map([[tok.d,{...own,sentence:card.sentence,chapterId:'mt-219',pIdx:125}]]);
  applyReadingReviews(words,new Map(),dict);
  assert.equal(words.get(tok.d).ru,ru);
}
const usable=saved('история');
assert.equal(mergeLookupWord(usable,card),usable);
const replaced=mergeLookupWord(saved('(ист.)'),card);
assert.equal(replaced.ru,'история');
assert.equal(replaced.skills,skills);

console.log('✓ gloss filter:',{accepted,labelled});
