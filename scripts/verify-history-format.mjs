// The packed index of earlier places loses nothing, and versions of the app never misread each other's file.
// Run after the final build: node scripts/verify-history-format.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packHistory, readHistory } from './history-format.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DIST=path.resolve(process.argv[2] || path.join(ROOT,'dist')), DATA=path.join(DIST,'data');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const load=f=>import(pathToFileURL(path.join(DIST,'js',f)));
const {DictionaryStore,HISTORY_FILE}=await load('dict.js');
const {extractKanjiChars,hasKanji,katakanaToHiragana}=await load('jp-analyzer.js');
const PREVIOUS='novel-history.json.gz';

// What the published reader gets when only these files can be reached.
async function open(files) {
  globalThis.fetch=async url=>{
    const name=path.basename(url);
    if (!/history/.test(name)) return new Response('[]');
    return name in files ? new Response(files[name]) : new Response('',{status:404});
  };
  const dict=new DictionaryStore();
  await dict.init();
  return dict.novelHistory && JSON.parse(JSON.stringify({...dict.novelHistory,positions:undefined}));
}
const file=fs.readFileSync(path.join(DATA,HISTORY_FILE)), history=readHistory(DATA);
assert.deepEqual(await open({[HISTORY_FILE]:file}),history,'The app restores another index than the checks do');

// 1. The restored rows match the text of the chapters.
const byId=new Map(JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA,'dict-core.json.gz')))).map(e=>[e.id,e]));
const joined=new Set(json(path.join(ROOT,'sources/compounds.json')).map(c=>c.s));
const chapters=history.chapters.map(c=>json(path.join(DATA,'chapters',c.id+'.json')));
const reviewed=[], kanji={}, met=new Set();
const at=(chapter,p,test)=>chapters[chapter].paragraphs[p].t.some(t=>!t.p && test(t));
const shown=t=>(t.b && byId.get(t.d)?.r) || t.r || '';
for (const [chapter,{paragraphs}] of chapters.entries()) for (const [p,{t:tokens}] of paragraphs.entries()) for (const [i,t] of tokens.entries()) {
  if (t.p) continue;
  // Every confirmed meaning reaches the cards saved earlier.
  if (t.reviewSense && !t.uncertain && !joined.has(t.s)) reviewed.push({word:t.s,reading:t.r || '',id:t.d,chapter,p,gloss:t.reviewSense,
    phrase:tokens.slice(Math.max(0,i-3),i+4).map(x=>x.s).join('')});
  const word=t.b || t.s;
  if (!hasKanji(word) || met.has(word)) continue;
  met.add(word);
  for (const ch of new Set(extractKanjiChars(word))) {
    const rows=(kanji[ch] ||= []);
    if (rows.length<5) rows.push([chapter,p,word,shown(t),t.d || '',history.words[word]?.[0][2],!!t.uncertain]);
  }
}
assert.deepEqual(history.reviewed,reviewed);
assert.equal(JSON.stringify(history.kanji),JSON.stringify(kanji));
assert.deepEqual(Object.keys(history.words),[...met]);
for (const [word,rows] of Object.entries(history.words)) for (const [c,p,snippet,reading,id] of rows) {
  assert(at(c,p,t=>(t.b || t.s)===word && shown(t)===reading && (t.d || '')===id),'Earlier place of '+word);
  assert(history.snippets[snippet],'Snippet of '+word);
}
for (const [word,reading,id,c,p,,phrase] of history.studyPairs) {
  assert(at(c,p,t=>t.s===word && katakanaToHiragana(t.r || (!t.b && byId.get(t.d)?.r) || '')===reading && (t.d || '')===id),'Study pair '+word);
  assert(!phrase || chapters[c].paragraphs[p].t.map(t=>t.s).join('').includes(phrase),'Phrase of '+word);
}

// 2. The builder refuses data that would come back different.
const refused=(name,change)=>{ const h=structuredClone(history); change(h); assert.throws(()=>packHistory(h),/does not restore/,name); };
packHistory(history);
refused('new field',h=>{ h.reviewed[5].note='x'; });
refused('missing gloss',h=>{ delete h.reviewed[5].gloss; });
refused('longer study pair',h=>{ h.studyPairs[5].push('x'); });
refused('new section',h=>{ h.extra=[1]; });
refused('kanji row',h=>{ Object.values(h.kanji)[0][0][3]='よみ'; });
refused('kanji row lost',h=>{ Object.values(h.kanji)[0].pop(); });
refused('kanji order',h=>{ h.kanji=Object.fromEntries(Object.entries(h.kanji).reverse()); });
const empty={reviewed:[],superseded:[],studyPairs:[],chapters:[],snippets:[],words:{},kanji:{}};
packHistory(empty);

// 3. Updating. New code reads the previous file as it is, and a failed download never stops the app.
const small={...empty,reviewed:[{word:'顔',reading:'かお'}],studyPairs:[['顔','かお','1',0,0,'','']]};
const older=zlib.gzipSync(JSON.stringify(small));
assert.deepEqual(await open({[PREVIOUS]:older}),small);
assert.deepEqual(await open({[HISTORY_FILE]:'broken',[PREVIOUS]:older}),small);
assert.deepEqual(await open({[HISTORY_FILE]:file,[PREVIOUS]:older}),history,'The previous file wins over the new one');
assert.equal(await open({}),null);
// Previous code knows only the previous name, so nothing in the new layout may be published under it.
assert.notEqual(HISTORY_FILE,PREVIOUS);
assert.deepEqual(fs.readdirSync(DATA).filter(f=>f.startsWith('novel-history')),[HISTORY_FILE]);
const cached=[...fs.readFileSync(path.join(DIST,'sw.js'),'utf8').match(/SHELL_ASSETS = \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map(m=>m[1]);
assert.deepEqual(cached.filter(f=>f.includes('history')),['./data/'+HISTORY_FILE],'The app and its offline cache use different files');
for (const f of cached) assert(fs.existsSync(path.join(DIST,f)),'Offline cache asks for a missing file: '+f);

console.log(`✓ history format: ${reviewed.length} corrections, ${history.studyPairs.length} pairs, ${met.size} words, ${Object.keys(kanji).length} kanji restored, ${(file.length/1024).toFixed(1)} KB`);
