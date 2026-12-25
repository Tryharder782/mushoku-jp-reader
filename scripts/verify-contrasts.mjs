// «Чем отличается?»: source modules from app/js against the book data in dist/data.
// Run: node scripts/verify-contrasts.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DATA=path.join(ROOT,'dist/data');
globalThis.fetch=async url=>new Response(fs.readFileSync(path.join(DATA,String(url).replace(/^\.\/data\//,''))));
const {DictionaryStore}=await import('../app/js/dict.js');
const {automaticReadingWarning}=await import('../app/js/study-engine.js');
const {readingContrasts,readingHelp,lookupPosition}=await import('../app/js/context-helper.js');

const store=new DictionaryStore();
await store.init();
const json=f=>JSON.parse(fs.readFileSync(path.join(DATA,f),'utf8'));
const index=JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA,'word-positions.json.gz'))));
const chapters=json('manifest.json').chapters.map(c=>json('chapters/'+c.id+'.json'));
const han=/\p{Script=Han}/u;
const lemma=key=>key.split('|')[1];
const first=['mt-218','mt-219','mt-220'];

// Same conditions as the word card in app.js.
const blocked=tok=>!!(tok.author || tok.idm!==undefined || store.getGlossary(tok.g || tok.s) || automaticReadingWarning(tok,store));
const at=(id,p,t)=>{
  const para=chapters.find(c=>c.id===id).paragraphs[p], tok=para.t[t], entry=store.getEntry(tok.d);
  return {tok,entry,pos:lookupPosition(id,p,t,para,entry)};
};
const helpFor=(pos,options={})=>readingHelp(pos,{},options);
const compared=(pos,words)=>helpFor(pos,{words})?.compare?.[1].map(([key])=>lemma(key));

// 1. Every group is well formed and rests on real articles of the book.
{
  const labels=new Set();
  for (const [label,rows] of readingContrasts) {
    assert(/^[А-ЯЁ]/.test(label) && !labels.has(label),'Group label: '+label);
    labels.add(label);
    assert(rows.length>=2 && rows.length<=4,label+': '+rows.length+' rows');
    assert.equal(new Set(rows.map(r=>r[0])).size,rows.length,label+': repeated word');
    assert.equal(new Set(rows.map(r=>r[1])).size,rows.length,label+': equal explanations show no difference');
    for (const [key,detail,ja,ru,...rest] of rows) {
      const [id,word,reading]=key.split('|'), entry=store.getEntry(id), where=label+' / '+word;
      assert(entry,where+': no article');
      assert(index[key]?.length,where+': not in the book');
      // あなた is a kana article, kept as a neighbour of 貴様 and お前.
      assert((han.test(word) || word==='あなた') && /^[ぁ-ゖァ-ヺー]+$/.test(reading),where+': '+reading);
      assert(/[а-яё]/i.test(detail) && detail.length<=90,where+': '+detail);
      // Inflected examples keep the kanji of the word.
      assert(ja && [...word].filter(c=>han.test(c)).every(c=>ja.includes(c)) && ja.length<=24,where+': '+ja);
      assert(/[а-яё]/i.test(ru) && !rest.length,where+': '+ru);
    }
    const seen=rows.some(([key])=>index[key].some(([ci])=>first.includes(chapters[ci].id)));
    assert(seen,label+': no use in '+first.join(', '));
  }
  console.log('✓ groups:',readingContrasts.length,'words:',new Set(readingContrasts.flatMap(([,rows])=>rows.map(r=>r[0]))).size);
}

// 2. Examples are ours, not lines copied from the book.
{
  const book=chapters.map(c=>c.paragraphs.map(p=>p.t.map(t=>t.s).join('')).join('\n')).join('\n');
  const long=readingContrasts.flatMap(([,rows])=>rows.map(r=>r[2])).filter(ja=>ja.length>=12 && book.includes(ja));
  assert.deepEqual(long,[],'Copied from the book');
}

// 3. Requested words, on their real places.
{
  const cases=[
    ['mt-219',6,13,['思う','考える','考慮']],
    ['mt-219',49,4,['迷う','悩む','困る','戸惑う']],
    ['mt-219',50,4,['配慮','考慮','遠慮']],
    ['mt-219',61,0,['断る','拒否','却下','拒絶']]
  ];
  for (const [id,p,t,words] of cases) {
    const {tok,pos}=at(id,p,t), help=helpFor(pos);
    assert(!blocked(tok),pos.word);
    assert.deepEqual(help.compare[1].map(([key])=>lemma(key)),words);
    assert(!help.familiar,'No status, nothing is called familiar: '+pos.word);
    for (const status of ['known','ignore']) assert.equal(helpFor(pos,{status}),null);
    assert.equal(helpFor(pos,{blocked:true}),null);
  }
}

// 4. A word is familiar only after the reader's own «Знаю» on this article, writing and reading.
{
  const {pos}=at('mt-219',6,13); // 考慮する
  const id='1281020'; // 考える
  const card=(surface,reading,status='known')=>({status,surface,reading});
  const form=(surface,reading)=>'form:'+JSON.stringify([id,surface,reading]);
  const familiar=entries=>helpFor(pos,{words:new Map(entries)}).familiar;
  assert.equal(familiar([[id,card('考える','かんがえる')]]),'考える');
  assert.equal(familiar([[id,card('考えた','かんがえた')]]),'考える','Inflected form');
  assert.equal(familiar([[form('考えて','かんがえて'),card('考えて','かんがえて')]]),'考える','Separate form card');
  assert.deepEqual(compared(pos,new Map([[id,card('考える','かんがえる')]])),['考える','考慮','思う'],'Known word, then the word on screen');
  for (const [why,entries] of Object.entries({
    learning:[[id,card('考える','かんがえる','learning')]],
    ignored:[[id,card('考える','かんがえる','ignore')]],
    'one form is still being learned':[[id,card('考える','かんがえる')],[form('考えて','かんがえて'),card('考えて','かんがえて','learning')]],
    'other writing':[[id,card('かんがえる','かんがえる')]],
    'other reading':[[id,card('考える','こうえる')]],
    'no reading':[[id,card('考える','')]],
    'other article':[['1281021',card('考える','かんがえる')]],
    'the word itself':[['1281170',card('考慮','こうりょ')]],
    empty:[]
  })) assert(!familiar(entries),why);
  // The group with the known word wins over the first one.
  assert.deepEqual(compared(pos,new Map([['1473210',card('配慮','はいりょ')]])),['配慮','考慮','遠慮']);
  assert.deepEqual(compared(pos),['思う','考える','考慮']);
}

// 5. Grammar, idioms and figurative uses stay silent, the plain use nearby does not.
{
  const cases=[
    // chapter, paragraph, token, word on screen, comparison expected
    ['mt-218',240,13,'言って',false], // なんだかんだ言って
    ['mt-218',244,13,'間違い',false], // 間違いなく
    ['mt-218',268,11,'高い',false], // 可能性が高い
    ['mt-218',304,9,'入れる',false], // 手に入れる
    ['mt-219',41,9,'言わん',false], // と言わんばかり
    ['mt-219',114,1,'思う',false], // 思うところはある
    ['mt-219',139,22,'調子',false], // 調子に乗る
    ['mt-219',287,7,'食わない',false], // 気に食わない
    ['mt-219',488,2,'返す',false], // 踵を返す
    ['mt-221',143,0,'仮に',false], // 仮にも
    ['mt-221',258,21,'抱いていない',false], // 悪い感情を抱く
    ['mt-222',342,1,'言え',false], // さらに言えば
    ['mt-222',460,5,'聞こえる',false], // 頼もしく聞こえる
    ['mt-232',314,9,'我',false], // 我に返る
    ['mt-234',368,16,'出した',false], // 笑い出した
    ['mt-235',249,2,'見れ',false], // 彼女から見れば
    ['mt-235',361,4,'見る',false], // 反応を見るに
    ['mt-240',197,7,'用',false], // 緊急用
    ['mt-248',195,9,'言って',false], // 年齢から言って
    ['mt-218',268,9,'可能性',true],
    ['mt-226',379,4,'用',true], // 火急の用
    ['mt-226',401,4,'見る',true], // ここから見ると
    ['mt-231',85,4,'思った',true], // 無理だろうと思った
    ['mt-246',220,6,'返した',true] // 手紙を返した
  ];
  for (const [id,p,t,word,expected] of cases) {
    const {pos}=at(id,p,t);
    assert.equal(pos.word,word,id+' '+p+' '+t);
    assert.equal(!!helpFor(pos)?.compare,expected,pos.localExample);
  }
  // Written by hand: these forms are rare in the book.
  const say=(key,word,text)=>!!helpFor({chapterId:'mt-218',wordKey:key,word,localExample:text,localSense:''})?.compare;
  assert(!say('1589350|思う|おもう','思う','明日は行こうと思う'));
  assert(say('1589350|思う|おもう','思う','明日は雨だと思う'));
  assert(!say('1589350|思う|おもう','思う','雨だと思うが、行こうと思う'),'One doubtful place in the clip is enough');
  assert(!say('1158870|違い|ちがい','違い','雨に違いない'));
  assert(say('1158870|違い|ちがい','違い','二つの違いを話す'));
  assert(!say('1283190|高い|たかい','高い','背が高い'));
  assert(say('1283190|高い|たかい','高い','この店は値段が高い'));
  const go='1498190|赴く|おもむく';
  assert(!helpFor({chapterId:'mt-218',wordKey:go,word:'赴く',localExample:'興味の赴くままに',localSense:'куда влечёт любопытство'})?.compare);
}

// 6. No comparison without the sentence: imported books keep no local example.
{
  const id='mt-219', para=chapters.find(c=>c.id===id).paragraphs[6], entry=store.getEntry(para.t[13].d);
  const pos=lookupPosition('imported-1',6,13,para,entry);
  assert.equal(pos.wordKey,'1281170|考慮|こうりょ');
  assert(!pos.localExample && !helpFor(pos)?.compare);
}

// 7. Comparisons are display only: no other module may read them as an answer key.
for (const file of fs.readdirSync(path.join(ROOT,'app/js'),{recursive:true}).map(String).filter(f=>f.endsWith('.js') && f!=='context-helper.js'))
  assert(!/readingContrasts/.test(fs.readFileSync(path.join(ROOT,'app/js',file),'utf8')),file);

// 8. Coverage by real uses. Before = the 12 words and exceptions of v21.11, copied here because dist gets rebuilt.
{
  const old=new Set(['1578850|行く|いく','1604800|向かう|むかう','1498190|赴く|おもむく','1221270|帰る|かえる','1535880|戻る|もどる',
    '1259290|見る|みる','1259140|見える|みえる','1589350|思う|おもう','1281020|考える|かんがえる','1587040|言う|いう','1562350|話す|はなす','1441870|伝える|つたえる']);
  const shownBefore=pos=>{
    const base=lemma(pos.wordKey), left=pos.localExample.split(pos.word)[0];
    return old.has(pos.wordKey) && !(base==='赴く' && pos.localSense==='куда влечёт любопытство') &&
      !(['行く','見る'].includes(base) && /[てで]$/.test(left)) && !(base==='見える' && /(?:ように|そうに|く)$/.test(left));
  };
  const stats=ids=>{
    const s={uses:0,before:0,after:0,words:new Set()};
    for (const ch of chapters.filter(c=>ids.includes(c.id))) ch.paragraphs.forEach((para,p)=>para.t.forEach((tok,t)=>{
      if (tok.p || !han.test(tok.s) || blocked(tok)) return;
      const entry=tok.d ? store.getEntry(tok.d) : null;
      if (!entry) return;
      const pos=lookupPosition(ch.id,p,t,para,entry);
      if (!pos.wordKey) return;
      s.uses++;
      if (shownBefore(pos)) s.before++;
      const help=helpFor(pos);
      if (!help?.compare) return;
      assert(help.compare[1].some(([key])=>key===pos.wordKey),'Foreign group for '+pos.wordKey);
      s.after++;
      s.words.add(pos.wordKey);
    }));
    return s;
  };
  const show=(name,s)=>console.log('  '+name+':',s.before,'→',s.after,'of',s.uses,
    '('+(100*s.before/s.uses).toFixed(1)+'% → '+(100*s.after/s.uses).toFixed(1)+'%), words',s.words.size);
  for (const id of [...first,'mt-221']) show(id,stats([id]));
  // Exact uses of the 12 old words, so changed tokens never pass unnoticed. v21.11 had 71+108+85=264.
  // In mt-220 review-220.json made three of them parts of longer words, and chose the meaning of one
  // 行く that used to be blocked as having several readings. review-218.json chose the meaning of eight
  // more such words in mt-218. If a number moves, explain it here first.
  const tokens=(p,id='mt-220')=>chapters.find(c=>c.id===id).paragraphs[p].t;
  const joined=[[176,'行ってらっしゃい'],[210,'行ってまいります'],[406,'連れ帰れる']];
  for (const [p,word] of joined) assert(tokens(p).some(t=>t.s===word),'mt-220 '+p+' '+word+' is not one word');
  const opened={'mt-220':[[403,'行く']],'mt-218':[[102,'見える'],...[67,110,134,255,339,340,428].map(p=>[p,'行く'])]};
  for (const [id,places] of Object.entries(opened)) for (const [p,word] of places) {
    const tok=tokens(p,id).find(t=>t.s===word);
    assert(tok?.reviewSense && !blocked(tok) && blocked({...tok,reviewSense:undefined}),id+' '+p+' '+word);
  }
  // Two potential forms were filed under 帰れる, now under 帰る.
  const relinked=[[313,'帰れない'],[315,'帰れます']];
  for (const [p,word] of relinked) assert.equal(tokens(p).find(t=>t.s===word)?.b,'帰る','mt-220 '+p+' '+word);
  const expected={'mt-218':71+opened['mt-218'].length,'mt-219':108,'mt-220':85-joined.length+opened['mt-220'].length+relinked.length};
  for (const id of first) assert.equal(stats([id]).before,expected[id],'Uses of the 12 old words in '+id);
  const start=stats(first), all=stats(chapters.map(c=>c.id));
  show('mt-218–220',start);
  show('all '+chapters.length,all);
  assert.equal(start.before,Object.values(expected).reduce((a,b)=>a+b),'The three chapters add up');
  assert(start.after>=start.uses*.45,'Early chapters lost coverage');
  assert(all.after>=all.uses*.33,'Book lost coverage');
}
console.log('✓ contrasts OK');
