import assert from 'node:assert/strict';
import { report } from './reading-results.mjs';
const day=86400000;
const pos={version:'v21.8',chapterId:'mt-219',wordKey:'1|赴く|おもむく',pIdx:0,tIdx:0};
const open={...pos,ts:1,kind:'lookup',word:'赴く',reading:'おもむく',sentenceStart:0};
const q={...open,kind:'quiz_answer',ts:day+1,skill:'reading',isRetry:false,assisted:false,result:true};
const end={version:pos.version,kind:'quiz_finish',quizId:1,mainCount:2,retryCount:1,partChars:200,ts:day+10};
const run=(...events)=>report({studyLog:events}).versions[pos.version];
const r=run(q,open,open,{...open,tIdx:2},{...open,pIdx:1,word:'赴き',reading:'おもむき'},
  {...pos,kind:'help_offer',ts:2,helpOffered:['contrast','previous']},
  ...[3,4].map(ts=>({...pos,kind:'help_open',ts,helpType:'contrast'})),
  {...q,isRetry:true,ts:day+2},end,end);
assert.equal(r.positions.places,3);
assert.equal(r.positions.multipleSentences,'1/1 (100.0%)');
assert.equal(r.help.contrast,'1/1 (100.0%)');
assert.equal(r.help.previous,'0/1 (0.0%)');
assert.equal(r.load.attemptsPer1000,15);
assert.equal(r.load.questionsPer1000,10);
assert.equal(r.delayedReading,'1/1 (100.0%)');
assert.equal(r.reading.retries,1);
for (const change of [{ts:day},{assisted:true},{isRetry:true},{reading:'other'},{skill:'meaning'},{version:'v21.9'}])
  assert.equal(run(open,{...q,...change}).delayedReading,'нет данных');
assert.equal(run(open,{...open,ts:day},q).delayedReading,'нет данных');
assert.equal(run(open,q,{...q,kind:'quiz_dispute',ts:day+2}).reading.independent,'нет данных');
assert.equal(run(open,{...q,result:'unknown'}, {...q,ts:day*3}).delayedReading,'0/1 (0.0%)');
assert.equal(run(open,{...open,tIdx:2}).positions.multipleSentences,'0/1 (0.0%)');
assert.equal(run(q).load,null);
assert.throws(()=>report({studyLog:[]}));
console.log('P2 OK');
