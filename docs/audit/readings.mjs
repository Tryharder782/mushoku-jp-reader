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
const candidates=new Map();
const verbHomographs=new Map();
let checked=0, reviewed=0, ambiguous=0;
for (const m of dict.manifest.chapters) {
  const chapter=JSON.parse(fs.readFileSync('dist/data/chapters/'+m.id+'.json'));
  for (const [p,para] of chapter.paragraphs.entries()) {
    for (const [i,t] of para.t.entries()) {
      if (t.reviewSense) {
        const entry = dict.getEntry(t.d);
        const card = lookupWordCard({id:t.d,tok:t,entry,chapterId:m.id,pIdx:p,para,tIdx:i},dict);
        assert(card?.ru && studyCard(card,dict)?.ru && t.reviewSense.startsWith(card.ru),
          m.id+' ¶'+(p+1)+' '+t.s+' lost its contextual meaning');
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
assert(reviewed>0 && reviewed===dict.novelHistory.reviewed.length);
console.log({checked,reviewed,ambiguous,remainingPairs:candidates.size,verbHomographSuspicious:[...verbHomographs.values()].reduce((s,x)=>s+x.n,0)});
if (process.argv.includes('--list')) {
  for (const c of [...candidates.values()].sort((a,b)=>b.n-a.n)) {
    console.log([c.key,c.n,c.other.join(', '),...c.examples].join('\t'));
  }
  for (const v of [...verbHomographs.values()].sort((a,b)=>b.n-a.n)) {
    console.log(['VERB_HOMOGRAPH',v.key,v.n,...v.examples].join('\t'));
  }
}
