// Word boundaries, articles and idioms of mt-220 in a finished build.
// Run: node scripts/verify-boundaries-220.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { boundaries220, entries220, makeBoundaryFixer, ownArticles } from './scene-220.mjs';
import { readHistory } from './history-format.mjs';
import { buildRubySegments, hasKanji, katakanaToHiragana } from '../app/js/jp-analyzer.js';
import { deconjugate } from '../app/js/deconjugate.js';
import { DictionaryStore } from '../app/js/dict.js';
import { occurrenceKey } from '../app/js/context-helper.js';
import { applyReadingReviews, briefSense, lookupWordCard, studyCard } from '../app/js/study-engine.js';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DATA=path.join(path.resolve(process.argv[2] || path.join(ROOT,'dist')),'data');
const json=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const gz=f=>JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA,f))));

const source=json(path.join(ROOT,'sources/syosetsu/ep-220.json')).paragraphs;
const paras=json(path.join(DATA,'chapters/mt-220.json')).paragraphs;
const core=gz('dict-core.json.gz'), byId=new Map(core.map(e=>[e.id,e]));
const history=readHistory(DATA);
const positions=gz('word-positions.json.gz');
const kanjiMap=gz('kanji-db.json.gz').kanji;
const chapterId='mt-220', CH=history.chapters.findIndex(c=>c.id===chapterId);
const review=fs.readdirSync(path.join(ROOT,'sources')).filter(f=>/^review-\d+\.json$/.test(f))
  .flatMap(f=>json(path.join(ROOT,'sources',f))).filter(r=>r.ep===220);
globalThis.fetch=async u=>new Response(fs.readFileSync(path.join(DATA,'..',u.replace('./',''))));
const dict=new DictionaryStore();
await dict.init();
const surface=n=>n.s ?? n;
const hira=katakanaToHiragana;
const places=(tokens,words)=>tokens.flatMap((_,i)=>words.every((s,k)=>tokens[i+k]?.s===s) ? [i] : []);

// 1. The author's text and furigana are untouched.
assert.equal(paras.length,source.length);
for (const [p,para] of paras.entries()) {
  const text=source[p].text;
  assert.equal(para.t.map(t=>t.s).join(''),text,'Text ¶'+p);
  // This chapter has no author furigana, so none may appear. Any future one must survive.
  const rubies=source[p].rubies || [];
  let at=0;
  for (const t of para.t) {
    const from=at, to=at+=t.s.length, own=rubies.filter(r=>r.start<to && r.end>from);
    assert.equal(!!t.author,own.length>0,'Author furigana ¶'+p+' '+t.s);
    for (const r of own) assert(hira(t.r).includes(hira(r.rt)),'Author furigana ¶'+p+' '+r.rt);
  }
}

// 2. New articles are unique, complete and all of them are used.
assert.equal(byId.size,core.length,'Duplicate article ids');
assert.equal(new Set(entries220.map(e=>e.id)).size,entries220.length);
for (const e of entries220) {
  assert.deepEqual(byId.get(e.id)?.ru,e.ru,'Article '+e.id);
  assert(/^[ぁ-ゖァ-ヺー]+$/.test(e.r) && e.ru.every(x=>/[а-яё]/i.test(x)),'Article text '+e.id);
  assert(boundaries220.some(row=>row.now.some(n=>n.d===e.id)),'Unused article '+e.id);
}
const linked=new Set(boundaries220.flatMap(row=>[row.from,...row.now.map(n=>n.d)]));
for (const [id,name] of Object.entries(ownArticles)) {
  assert.equal(byId.get(id)?.r+' '+byId.get(id)?.pos,name,'Renumbered article '+id);
  assert(linked.has(id),'Unused number '+id);
}

// Cards as the app saves them on a tap, and what the next start of the app does to them.
const tap=(p,i,tok=paras[p].t[i])=>lookupWordCard({id:tok.d || 's:'+tok.s,tok,entry:byId.get(tok.d),
  glossary:dict.getGlossary(tok.g || tok.s),chapterId,pIdx:p,para:paras[p],tIdx:i,now:1},dict);
const restart=card=>{
  const words=new Map([[card.id,card]]);
  applyReadingReviews(words,new Map(),dict);
  return words.get(card.id);
};
const asks=card=>{ const c=card && studyCard(card,dict); return c && [c.reading,c.ru]; };
const skills={meaning:{streak:3},reading:{streak:2}};
// Whatever happens to a card, the user's own wording, grades and status stay.
const keepsUserData=(card,where)=>{
  const own=restart({...card,customSense:true,ru:'моё слово',skills});
  assert.deepEqual([own.ru,own.skills,own.status,own.superseded],['моё слово',skills,'learning',undefined],where+': own meaning');
  for (const status of ['learning','known','ignore']) {
    const c=restart({...card,skills,status});
    assert.deepEqual([c.skills,c.status],[skills,status],where+': grades');
  }
};

// 3. Every correction is in the chapter, with readings that fit the text and the article.
// Rows with a reading withdraw only that reading, see verify-old-readings.mjs.
const paused=new Set(history.superseded.filter(x=>x.chapterId===chapterId && !x.reading && !x.phrase).map(x=>x.p+'|'+x.word));
const stopped=new Set(review.filter(r=>r.pause).map(r=>r.p+'|'+r.s));
let kept=0, viaGlossary=0, oldCards=0;
for (const row of boundaries220) {
  const tokens=paras[row.p].t, was=row.was.split('|'), now=row.now.map(surface), where='¶'+row.p+' '+row.was;
  if (tokens.some(t=>t.g && t.s===was.join(''))) { viaGlossary++; continue; }
  const at=places(tokens,now), sameWords=was.join('|')===now.join('|');
  assert.equal(at.length,1,where);
  for (const [k,n] of row.now.entries()) {
    if (!n.s) continue;
    const i=at[0]+k, t=tokens[i], e=byId.get(n.d);
    assert.equal(t.d,n.d,where);
    assert.equal(t.b,n.b,where);
    assert.deepEqual(t.rs,n.rs,where);
    assert(!t.uncertain && !t.author && !t.g,where);
    // The meaning is either the one written here or the one review-220 chose for this very word.
    const chosen=sameWords && review.find(r=>r.p===row.p && r.s===n.s && (r.ru || r.hint)) || n;
    if (chosen!==n && (chosen.ru!==n.ru || chosen.hint!==n.hint)) kept++;
    assert.deepEqual([t.reviewSense,t.hint],[chosen.ru,chosen.hint],where+': meaning');
    assert(!(t.hint && t.reviewSense),where+': hint and answer together');
    assert(e.ru?.some(g=>/[а-яё]/i.test(g.replace(/\([^()]*\)/g,''))) || !(n.ru || n.hint),where+': article without a translation');
    assert.equal(hasKanji(t.s),!!t.r,where+': reading');
    if (t.r) {
      assert.equal(t.r,n.r,where);
      assert(/^[ぁ-ゖー]+$/.test(t.r),where);
      const segs=buildRubySegments(t.s,t.r,kanjiMap);
      assert.equal(hira(segs.map(x=>x.rt || x.text).join('')),t.r,where+': furigana');
      assert(segs.every(x=>hasKanji(x.text) || !x.rt),where+': furigana over kana');
      assert(history.studyPairs.some(x=>x[0]===t.s && x[1]===t.r),where+': no reading to practise');
      assert(!history.studyPairs.some(x=>x[0]===t.s && x[1]!==t.r && x[3]===CH && x[4]===row.p),where+': old reading in practice');
    }
    const said=hira(t.r || t.s).replace('ぅ','う'), own=[e.r,...(e.ra || []),...(e.k || [])].filter(Boolean).map(hira);
    // Forms the app itself can take apart. なる (なり) and あれ (であれば) are fixed grammar.
    if (!n.b) assert(own.includes(said) || own.includes(hira(t.s)),where+': '+said+' is not '+own);
    else if (n.rs) assert(deconjugate(n.s).some(x=>(x.base ?? x.word ?? x.surface ?? x)===n.b) || n.s==='だ',where+': form of '+n.b);
    const key=occurrenceKey(t,e);
    if (key) assert(positions[key]?.some(x=>x.join()===[CH,row.p,i].join()),where+': not counted as '+key);
    if (t.reviewSense) {
      assert(briefSense(t.reviewSense),where+': this meaning cannot be an answer');
      assert(history.reviewed.some(x=>x.chapter===CH && x.p===row.p && x.word===t.s && x.id===t.d &&
        x.reading===(t.r || '') && x.gloss===t.reviewSense),where+': old card is not repaired');
    }

    const fresh=tap(row.p,i);
    if (asks(fresh)) assert.deepEqual(asks(restart(fresh)),asks(fresh),where+': a new card stops after a restart');
    if (!sameWords || row.from===n.d) continue;
    // The card the previous article gave on the same tap. It may stop or learn the new meaning,
    // but it must not ask anything that a new tap on this word would not.
    const old=byId.get(row.from), before=old && tap(row.p,i,{s:t.s,d:row.from,...(t.r && {r:hira(old.r)}),reviewSense:'прежний смысл'});
    if (!before) continue;
    oldCards++;
    if (!asks(fresh)) stopped.add(row.p+'|'+t.s);
    const after=asks(restart(before));
    if (after) assert.deepEqual(after,asks(fresh),where+': old card asks another word');
    keepsUserData(before,where);
  }
  if (!sameWords) {
    assert(!places(tokens,was).length,where+': old boundary');
    for (const s of was) if (!tokens.some(t=>t.s===s)) {
      const piece={...tap(row.p,at[0]),id:'old',surface:s,original:s,reading:'',ru:'прежний смысл',sceneSense:'прежний смысл',
        reviewed:false,readingOnly:false,fromLookup:true,status:'learning',skills,chapterId,pIdx:row.p,sentence:source[row.p].text};
      assert(paused.has(row.p+'|'+s) && !asks(restart(piece)),where+': '+s+' is not paused');
      keepsUserData(piece,where+' '+s);
    }
  }
}
assert(oldCards>20,'Old cards were not checked: '+oldCards);

// A pause reaches every card saved from this word here, so a word that still stands needs a reason:
// it was relinked above, stopped by the review, or gives no answer of its own.
for (const key of paused) {
  const [p,word]=key.split('|'), standing=paras[p].t.filter(t=>t.s===word);
  assert(!standing.length || stopped.has(key) || standing.every(t=>t.hint && (t.uncertain || !hasKanji(t.s))),'Needless pause ¶'+key);
}

// 4. Hints are not answers.
for (const [p,para] of paras.entries()) for (const t of para.t) if (t.hint && !para.t.some(x=>x.s===t.s && x.reviewSense))
  assert(!history.reviewed.some(x=>x.chapter===CH && x.p===p && x.word===t.s),'Hint became an answer ¶'+p+' '+t.s);

// 5. False idioms are gone together with their marks, the real ones stay.
const idioms=p=>(paras[p].idioms || []).map(x=>x.expr);
for (const [p,expr] of [[2,'下に出る'],[14,'下に出る'],[233,'〜をはじめ'],[427,'肩を持つ']])
  assert(!idioms(p).includes(expr),'False idiom ¶'+p+' '+expr);
assert(idioms(233).includes('〜に対して'));
assert.equal(paras[120].t.find(t=>t.s==='により').idm,235);
assert(paras[156].t.find(t=>t.s==='さしておく').idm!=null);
for (const [p,para] of paras.entries()) {
  const own=new Set((para.idioms || []).map(x=>x.idiomIdx)), marked=new Set(para.t.map(t=>t.idm).filter(x=>x!=null));
  for (const t of para.t) assert(t.idm==null || own.has(t.idm),'Orphan idiom mark ¶'+p+' '+t.s);
  for (const x of para.idioms || []) assert(marked.has(x.idiomIdx),'Idiom without words ¶'+p+' '+x.expr);
}

// 6. Unconfirmed sword readings are left to the review data, not joined here.
for (const word of ['誘剣','迷剣','幻惑剣'])
  assert(!boundaries220.some(r=>r.now.some(n=>n.s===word)) && !entries220.some(e=>e.k.includes(word)),word);

// 7. The fixer refuses changed data instead of guessing.
{
  const run=(p,tokens,ep=220)=>{ const gone=makeBoundaryFixer(byId).apply(ep,p,tokens); return {tokens,gone}; };
  const oukoku=()=>[{s:'王',r:'おう',d:'1629200'},{s:'国王',r:'こくおう',d:'1286160'},{s:'都',r:'と',d:'1621470'}];
  const ok=run(361,oukoku());
  assert.deepEqual([ok.tokens.map(t=>t.s),ok.gone],[['王国','王都'],['王','国王','都']]);
  assert.equal(run(361,oukoku(),219).tokens.length,3,'Other chapters stay as they are');
  assert.throws(()=>run(361,oukoku().slice(1)),/Stale or ambiguous/);
  assert.throws(()=>run(361,[...oukoku(),...oukoku()]),/Stale or ambiguous/);
  for (const mark of [{author:1},{g:'王国'},{idm:7},{p:1}]) {
    const tokens=oukoku(); Object.assign(tokens[1],mark);
    assert.throws(()=>run(361,tokens),/Protected token/,JSON.stringify(mark));
  }
  assert.throws(()=>makeBoundaryFixer(new Map()).apply(220,361,oukoku()),/Unknown article/);

  assert.throws(()=>run(10,[{s:'夜闇',r:'よやみ',d:'1'}]),/Changed article/);
  assert.throws(()=>run(10,[{s:'夜闇',r:'やあん',d:'1536400',author:1}]),/Changed article/);
  const own=run(10,[{s:'夜闇',r:'よやみ',d:'1536400',reviewSense:'своё значение'}]).tokens[0];
  assert.deepEqual([own.d,own.reviewSense],['2872053','своё значение'],'review-220 wins');
  const hinted=run(10,[{s:'夜闇',r:'よやみ',d:'1536400',hint:'часть'}]).tokens[0];
  assert.deepEqual([hinted.hint,hinted.reviewSense],['часть',undefined],'A hint never turns into an answer');
  assert.deepEqual(run(166,[{s:'ご',d:'2147630'},{s:'武運',r:'ぶうん',d:'1498370'}]).gone,['ご'],'A prefix stops old cards');
  const no=run(387,[{s:'いえ',d:'1008860'}]);
  assert.deepEqual([no.tokens[0].reviewSense,no.gone],['нет (вежливое возражение)',['いえ']],'A note on grammar stops old cards');
  assert.deepEqual(run(281,[{s:'つば',d:'1408410'}]).gone,[],'A new meaning repairs old cards instead');
  assert.deepEqual(run(278,[{s:'くい',d:'1279450'},{s:'くい',d:'1279450'}]).gone,['くい'],'Listed once');
  const shifted=new Map(byId).set('ov-18',byId.get('ov-87'));
  assert.throws(()=>makeBoundaryFixer(shifted).apply(220,355,[{s:'知って',d:'1420470'},{s:'そう',d:'ov-87'},{s:'無',d:'1529520'},{s:'さそう',d:'1541900'}]),
    /Renumbered article ov-18/);
  assert.equal(run(120,[{s:'により',d:'1314640',idm:235}]).tokens[0].idm,235);

  const leo={s:'レオ',g:'レオ'};
  assert.deepEqual(run(3,[leo]).tokens,[{s:'レオ',g:'レオ'}],'The glossary wins');
  assert.throws(()=>makeBoundaryFixer(byId).finish(),/Unmatched boundaries/);
}

// 8. A card saved from a reviewed word outlives a restart in every chapter, even when the word repeats
// inside another one, as 防ぐ in 防ぐべき. A card that does not say which place it came from still stops.
let repeated=0;
for (const {id} of history.chapters) for (const [pIdx,para] of json(path.join(DATA,'chapters',id+'.json')).paragraphs.entries())
  for (const [tIdx,tok] of para.t.entries()) {
    if (!tok.reviewSense) continue;
    const card=lookupWordCard({id:tok.d,tok,entry:byId.get(tok.d),chapterId:id,pIdx,para,tIdx,now:1},dict), task=asks(card);
    if (!task) continue;
    const where=id+' ¶'+pIdx+' '+tok.s;
    assert.deepEqual(asks(restart(card)),task,where+': stops after a restart');
    const count=card.sentence.split(tok.s).length-1, same=para.t.filter(t=>t.s===tok.s && t.reviewSense);
    if (count===same.length && same.every(t=>t.r===tok.r && t.reviewSense===tok.reviewSense)) continue;
    repeated++;
    const stored=restart({...card,skills,superseded:true});
    assert.deepEqual([asks(stored),stored.skills],[task,skills],where+': a stored pause stays');
    for (const other of [{reviewed:false},{sceneSense:'другой смысл'},{reading:'べつ'}])
      assert.equal(asks(restart({...card,...other})),null,where+': guessed its place '+JSON.stringify(other));
  }
assert(repeated>20,'Repeated words were not checked: '+repeated);

const joins=boundaries220.filter(r=>r.was!==r.now.map(surface).join('|')).length;
console.log(`✓ mt-220 boundaries: ${joins} structural, ${boundaries220.length-joins} relinked, ${entries220.length} articles`+
  (kept?`; ${kept} senses kept from review-220`:'')+(viaGlossary?`; ${viaGlossary} left to the glossary`:''));
