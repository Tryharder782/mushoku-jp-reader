// Run from the project root after build. No personal history or remote requests.
import fs from 'node:fs';
import {katakanaToHiragana} from '../app/js/jp-analyzer.js';
import {DictionaryStore} from '../app/js/dict.js';
import {analyzeWordContext} from '../app/js/context-helper.js';
import {lookupWordCard,studyCard,studyEvidence} from '../app/js/study-engine.js';
global.fetch=async u=>new Response(fs.readFileSync(u.replace('./data/','dist/data/')));
const dict=new DictionaryStore();
await dict.init();
const counts=new Map();
function mark(category,key,at) {
  if (!counts.has(category)) counts.set(category,new Map());
  const bucket=counts.get(category);
  const row=bucket.get(key) || {key,first:at,n:0};
  row.n++;
  bucket.set(key,row);
}
for (const {id:chapterId} of dict.manifest.chapters) {
  const chapter=JSON.parse(fs.readFileSync('dist/data/chapters/'+chapterId+'.json'));
  for (const [pIdx,para] of chapter.paragraphs.entries()) for (const [tIdx,tok] of para.t.entries()) {
    if (tok.p) continue;
    const entry=dict.getEntry(tok.d), glossary=dict.getGlossary(tok.g || tok.s);
    const key=(tok.d || '?')+'|'+(tok.b || tok.s), at=[chapterId,pIdx,tIdx];
    const flag=name=>mark(name,key,at);
    flag('tokens');
    if (tok.uncertain) flag('uncertain');
    if (!entry) { flag('unlinked'); continue; }
    flag('linked');
    if (entry.reg==='literary' && entry.c) flag('commonLiterary');
    if (!tok.b && tok.r && entry.r && ![entry.r,...(entry.ra || [])].some(r=>
      katakanaToHiragana(r)===katakanaToHiragana(tok.r))) flag(tok.author?'authorRuby':'readingCheck');
    const args={tok,entry,glossary,para,tIdx,pIdx,chapterId,id:tok.d};
    const ctx=analyzeWordContext(args);
    const local=ctx.contextGlosses.length===1 ? ctx.contextGlosses[0] : '';
    if (tok.reviewSense) flag('reviewSense');
    if (!local && entry.ru?.length>1) flag('multiple');
    if (!local && !entry.ru?.length) flag('missingRu');
    if (!/\p{Script=Han}/u.test(tok.s)) continue;
    if (tok.reviewSense) flag('reviewedHan');
    if (!local && entry.ru?.length>1) flag('multipleHan');
    flag('han');
    const card=lookupWordCard(args,dict);
    const task=card && studyCard(card,dict);
    if (!task) {flag('paused');continue;}
    if (task.ru) {
      flag('hasAnswer');
      if (!/[а-яё]/i.test(task.ru.replace(/\([^)]*\)/g,'')) || /см\./i.test(task.ru)) flag('labelAnswer');
      if (!local && entry.ru?.length>1) flag('ambiguousAnswer');
      if (task.ru!==card.ru || task.reading!==card.reading) flag('cardMismatch');
      const ev=studyEvidence(tok.s,task.reading,dict);
      if (ev?.gloss && ev.gloss!==task.ru) flag('checkFirstExample');
    }
  }
}
const report={};
for (const [name,group] of counts) {
  const rows=[...group.values()].sort((a,b)=>b.n-a.n);
  console.log(name,group.size,rows.reduce((n,r)=>n+r.n,0));
  if (['readingCheck','uncertain','missingRu','checkFirstExample','multiple'].includes(name))
    report[name]=rows.slice(0,name==='multiple' ? 60 : rows.length);
}
if (process.argv.includes('--list')) fs.writeFileSync('docs/audit/card-candidates.json',JSON.stringify(report,null,1)+'\n');
for (const key of ['labelAnswer','ambiguousAnswer','cardMismatch']) {
  if (counts.has(key)) throw Error('Unexpected automatic answers: '+key);
}
