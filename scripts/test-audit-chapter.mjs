// Does audit-chapter.mjs notice damage? Every fault is planted in memory, no file is written.
// Run after npm run build: node scripts/test-audit-chapter.mjs [dist folder]
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBuild, auditChapter, sameText } from './audit-chapter.mjs';

const app=await openBuild(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)),'..','dist'));
const id='mt-220', source=app.chapter(id), clean=auditChapter(app,id,source);
// Damage is tried on the opening of the chapter, it has doubtful readings and expressions too.
const opening={...source,paragraphs:source.paragraphs.slice(0,130)}, before=auditChapter(app,id,opening);
const kinds=result=>new Set(result.errors.map(x=>x.kind));
const total=x=>Object.values(x).reduce((a,b)=>a+b,0);

// 1. The build itself is clean, every word is counted once, and a second run gives the same answer.
assert.deepEqual(clean.errors,[]);
assert.equal(total(clean.summary.categories),clean.summary.kanjiWords);
assert.equal(total(clean.summary.signs),clean.summary.kanjiSigns);
assert.equal(total(clean.summary.kana),clean.summary.kanaWords);
assert(clean.summary.traced>1000,'Questions were not traced back to the text');
assert.deepEqual(auditChapter(app,id,opening).summary,before.summary);

// 2. Damaged markup.
const find=test=>{ const row=before.rows.find(r=>r.han && test(r)); assert(row,'No sample word in '+id); return row; };
const chosen=find(r=>r.category==='checked' && app.dict.getEntry(r.d).ru.length>3 && !r.tok.idm);
const damaged=(row,change)=>{ const copy=structuredClone(opening); change(copy.paragraphs[row.p].t[row.t]); return copy; };
const markup=(row,change)=>auditChapter(app,id,damaged(row,change));
assert(kinds(markup(chosen,t=>{ t.hint='оборот · смысл'; })).has('подсказка и выбранный смысл вместе'));
assert(kinds(markup(chosen,t=>{ t.reviewSense='см. другое слово'; })).has('выбранный смысл не показан'));
const undone=markup(chosen,t=>{ delete t.reviewSense; }).summary;
assert.equal(undone.categories.checked,before.summary.categories.checked-1);
assert.equal(undone.kanjiSigns,before.summary.kanjiSigns);

// 3. Damaged code: the card or the quiz stops respecting the markup.
const code=change=>kinds(auditChapter({...app,...change},id,opening));
const card=change=>({lookupWordCard:(x,dict)=>{ const c=app.lookupWordCard(x,dict); return c && change(c,x); }});
assert(code({lookupWordCard:(x,dict)=>app.lookupWordCard({...x,tok:{...x.tok,hint:undefined}},dict)}).has('часть выражения стала ответом карточки'));
assert(code(card(c=>({...c,reading:c.reading && 'よみ'}))).has('карточка берёт другое чтение'));
assert(code({studyCard:(c,dict)=>{ const task=app.studyCard(c,dict); return task?.ru ? {...task,ru:'чужой смысл'} : task; }}).has('карточка спросит не то, что показано'));
assert(code({studyCard:(c,dict)=>app.studyCard(c,dict) || c}).has('задание с неподтверждённым чтением'));
const quiz=change=>({buildPartQuizDeck:x=>{ const deck=app.buildPartQuizDeck(x); return {...deck,groups:[],questions:deck.questions.map(change)}; }});
assert(code(quiz(q=>q.sourceOrigin==='part' && q.wordReading ? {...q,wordReading:'よみ'} : q)).has('вопрос с чтением, которого нет в тексте'));
assert(code(quiz(q=>q.sourceOrigin==='part' && q.type==='meaning' ? {...q,correct:'чужой смысл'} : q)).has('вопрос берёт не тот смысл, что выбран'));

// 4. A changed text is reported against the earlier build.
assert.deepEqual(sameText(opening,structuredClone(opening)),{text:true,author:true});
assert.equal(sameText(opening,damaged(chosen,t=>{ t.s+='。'; })).text,false);
assert.equal(sameText(opening,damaged(chosen,t=>{ t.author=true; })).author,false);

console.log('✓ audit-chapter: 11 planted faults noticed,',clean.summary.traced,'questions traced');
