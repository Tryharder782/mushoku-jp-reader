// Run after npm run build. --list prints remaining candidates for manual inspection.
// Frequency is a triage signal only. It must never replace a contextual reading.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {DictionaryStore} from '../../app/js/dict.js';
import {katakanaToHiragana,hasKanji} from '../../app/js/jp-analyzer.js';
import {studyEvidence,lookupWordCard,studyCard} from '../../app/js/study-engine.js';
global.fetch=async u=>new Response(fs.readFileSync(u.replace('./data/','dist/data/')));
const dict=new DictionaryStore();
await dict.init();
const alternatives=new Map();
for (const e of dict.entries) {
  for (const word of e.k || []) {
    if (!hasKanji(word)) continue;
    if (!alternatives.has(word)) alternatives.set(word,new Set());
    alternatives.get(word).add(katakanaToHiragana(e.r));
  }
}
// Joined words (sources/compounds.json) are new tokens, so the build keeps no saved-card
// correction for them. Every other reviewed token must have exactly one.
const compounds=new Map(JSON.parse(fs.readFileSync('sources/compounds.json')).map(c=>[c.s,c]));
const recordKey=(...x)=>JSON.stringify(x);
const records=new Map();
for (const r of dict.novelHistory.reviewed) {
  const key=recordKey(r.chapter,r.p,r.word,r.reading,r.id,r.gloss,r.phrase);
  records.set(key,(records.get(key) || 0)+1);
}
// Grammar and interjections written in kana show a reviewed meaning while reading,
// but must never turn into a card. A new article here needs a look, not just a line.
const readingOnly=new Map(Object.entries({
  '1583250':['いえ'], '2088750':['いってらっしゃい'], '2837294':['ほいきた'],
  '2152570':['よしよし','よちよち'], '1454500':['うる'], 'ov-11':['だら'], '2029120':['さ'],
  '2264440':['なくして'], '1001090':['うむ'], '2828104':['ふぅ'],
  // mt-219: the article has no Russian, or its first meaning is wrong in the scene
  '1009980':['のに'], '1154340':['ぐらい'], '1001150':['えっと'], '2643970':['だって'], '2029050':['ったら'],
  '1009500':['なんか'], '1007480':['だらけ'], '2055540':['よいしょ'], '2835840':['ハッ'], '2151700':['うげ']
}));
const grammar=['prt','aux-v','aux','conj','int','suf'];
const notes=new Set();
const candidates=new Map();
const verbHomographs=new Map();
let checked=0, reviewed=0, joined=0, ambiguous=0;
for (const [chapterIdx,m] of dict.manifest.chapters.entries()) {
  const chapter=JSON.parse(fs.readFileSync('dist/data/chapters/'+m.id+'.json'));
  for (const [p,para] of chapter.paragraphs.entries()) {
    for (const [i,t] of para.t.entries()) {
      if (t.reviewSense) {
        const entry = dict.getEntry(t.d);
        const card = lookupWordCard({id:t.d,tok:t,entry,chapterId:m.id,pIdx:p,para,tIdx:i},dict);
        const where = m.id+' ¶'+(p+1)+' '+t.s;
        if (readingOnly.get(t.d)?.includes(t.s)) {
          assert(!hasKanji(t.s) && grammar.includes(entry?.pos) && /[а-яё]/i.test(t.reviewSense),where);
          assert.equal(card,null,where+' must stay a reading note');
          notes.add(t.d+' '+t.s);
        } else {
          assert(card?.ru && studyCard(card,dict)?.ru && t.reviewSense.startsWith(card.ru),
            where+' lost its contextual meaning');
        }
        const word = compounds.get(t.s);
        if (word) {
          joined++;
          assert.deepEqual([t.d,t.r,t.reviewSense,t.b],[word.id,word.r,word.ru,undefined],where+' differs from compounds.json');
        } else {
          const key = recordKey(chapterIdx,p,t.s,t.r || '',t.d,t.reviewSense,
            para.t.slice(Math.max(0,i-3),i+4).map(x=>x.s).join(''));
          assert(records.get(key)>0,where+' has no saved-card correction');
          records.set(key,records.get(key)-1);
        }
      }
      if (!hasKanji(t.s)) {
        if (t.reviewSense) {
          assert(!t.author && !t.uncertain && dict.getEntry(t.d), m.id+' '+t.s);
          reviewed++;
        }
        continue;
      }
      checked++;
      if ((t.b==='行う' && /^行っ/.test(t.s)) || (t.b==='通う' && /^通っ/.test(t.s))) {
        const key=`${t.s}[${t.r}]<-${t.b}`;
        const v=verbHomographs.get(key) || {key,n:0,examples:[]};
        v.n++;
        if (v.examples.length<3) v.examples.push(m.id+' ¶'+(p+1)+' '+para.t.slice(Math.max(0,i-3),i+5).map(x=>x.s).join(''));
        verbHomographs.set(key,v);
      }
      if (t.reviewSense) {
        reviewed++;
        const e=dict.getEntry(t.d);
        const loc=m.id+' ¶'+(p+1)+' '+t.s+' '+t.r;
        assert(!t.author && !t.uncertain,loc);
        assert(e?.k.includes(t.b || t.s),loc);
        if (!t.b) assert([e.r,...e.ra || []].map(katakanaToHiragana).includes(t.r),loc);
        assert(studyEvidence(t.s,t.r,dict)?.row,loc);
        continue;
      }
      if (t.author || t.b || !t.r || t.uncertain) continue;
      const other=alternatives.get(t.s);
      if (!other || other.size<2) continue;
      ambiguous++;
      const key=t.s+' '+t.r;
      const c=candidates.get(key) || {key,n:0,other:[...other].filter(r=>r!==t.r),examples:[]};
      c.n++;
      if (c.examples.length<3) c.examples.push(m.id+' ¶'+(p+1)+' '+para.t.slice(Math.max(0,i-3),i+5).map(x=>x.s).join(''));
      candidates.set(key,c);
    }
  }
}
assert(reviewed>0 && joined>0);
for (const [id,words] of readingOnly) for (const s of words) assert(notes.has(id+' '+s),'Unused reading note '+id+' '+s);
assert.equal(reviewed-joined,dict.novelHistory.reviewed.length,'Saved-card corrections without a reviewed token');
console.log({checked,reviewed,joined,ambiguous,remainingPairs:candidates.size,verbHomographSuspicious:[...verbHomographs.values()].reduce((s,x)=>s+x.n,0)});
if (process.argv.includes('--list')) {
  for (const c of [...candidates.values()].sort((a,b)=>b.n-a.n)) {
    console.log([c.key,c.n,c.other.join(', '),...c.examples].join('\t'));
  }
  for (const v of [...verbHomographs.values()].sort((a,b)=>b.n-a.n)) {
    console.log(['VERB_HOMOGRAPH',v.key,v.n,...v.examples].join('\t'));
  }
}
