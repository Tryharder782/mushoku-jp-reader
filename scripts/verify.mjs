import { checkpointSession, readingResults, scheduleCheckpoint, checkpointObservations, remember, chapterPlan, gapFor, record, gradeWord, wordQueue, grammarHint, shortSession, selectFuriganaProbes, pickNextSceneProbeParagraph, summarizeSceneProbes, extendedPartSession, extractReadObstacles, makeStudyEvent, summarizeIndependentReading, summarizeQuizOutcomeLine } from '../app/js/practice.js';
import { DEFAULT_SETTINGS } from '../app/js/db.js';
import { studyEvidence, studyCard, spokenForm, checkReading, readingCue, extractPartKanjiOccurrences, buildSrsReviewDeck } from '../app/js/study-engine.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { startServer } from '../serve.mjs';
import { deconjugate } from '../app/js/deconjugate.js';
import {
  compileIdiomMatchers,
  detectIdioms,
  alignWordReading,
  extractKanjiChars,
  katakanaToHiragana,
  buildRubySegments,
  applyFuriganaVisibility,
  getFuriganaDedupKeys,
  decomposeCompoundWord,
  tokenizeParagraphOffline,
  romajiToHiragana,
  normalizeHiraganaAnswer
} from '../app/js/jp-analyzer.js';
import { DictionaryStore } from '../app/js/dict.js';
import { HISTORY_FILE, readHistory } from './history-format.mjs';
import { formatRuGloss, analyzeWordContext, analyzeKanjiContext } from '../app/js/context-helper.js';
import {
  isPracticalKanji,
  isTargetKanji,
  computeChapterParts,
  computeAdaptiveChapterParts,
  getVisuallySimilarKanji,
  collectKanjiWordForms,
  buildPartQuizDeck,
  applyKanjiSrsResult
} from '../app/js/study-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

function readGzipJson(p) {
  const gz = fs.readFileSync(p);
  return JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
}

async function main() {
  // publish.mjs runs only this file, so every other check of the build is started from here, a few at a time.
  const checks=[...fs.readdirSync(path.join(ROOT,'scripts')).filter(f=>/^verify-.+\.mjs$/.test(f)).map(f=>'scripts/'+f),
    'scripts/test-chapter-refresh.mjs',
    'docs/audit/readings.mjs'];
  assert(checks.length>=10,'Checks are missing: '+checks);
  const left=[...checks], outcome=new Map();
  const run=async()=>{
    for (let f; (f=left.shift());) outcome.set(f,await new Promise(done=>execFile(process.execPath,[f],{cwd:ROOT},
      (error,stdout,stderr)=>done({error,stdout,stderr}))));
  };
  const others=Promise.all([run(),run(),run(),run()]);
  console.log('=== 1. Checking build artifacts ===');
  const required = [
    'index.html',
    'manifest.webmanifest',
    'sw.js',
    'css/app.css',
    'js/app.js',
    'js/context-helper.js',
    'js/db.js',
    'js/dict.js',
    'js/deconjugate.js',
    'js/jp-analyzer.js',
    'js/study-engine.js',
    'js/importer.js',
    'js/llm.js',
    'vendor/jszip.min.js',
    'icons/icon-192.png',
    'icons/icon-512.png',
    'icons/icon-maskable-512.png',
    'data/manifest.json',
    'data/dict-core.json.gz',
    'data/kanji-db.json.gz',
    'data/' + HISTORY_FILE,
    'data/idioms-db.json',
    'data/mushoku-glossary.json'
  ];
  for (const rel of required) {
    assert(fs.existsSync(path.join(DIST, rel)), `Missing dist/${rel}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'data/manifest.json'), 'utf8'));
  assert.equal(manifest.chapters.length, 32, 'Expected 32 Syosetsu chapters');
  for (const c of manifest.chapters) {
    assert(fs.existsSync(path.join(DIST, `data/chapters/${c.id}.json`)), `Missing chapter ${c.id}`);
    assert.equal(typeof c.stats.repeatAdvKanji, 'number', `Missing repeatAdvKanji in ${c.id}`);
    assert.equal(typeof c.stats.newAdvKanji, 'number', `Missing newAdvKanji in ${c.id}`);
  }
  assert.equal(manifest.chapters[0].stats.repeatAdvKanji, 0, 'First chapter mt-218 must have 0 repeated adv kanji');
  assert(manifest.chapters[0].stats.newAdvKanji > 100, 'First chapter mt-218 must have >100 new adv kanji');
  assert(manifest.chapters[1].stats.repeatAdvKanji > 50 && manifest.chapters[1].stats.newAdvKanji > 50, 'Second chapter mt-219 must have both repeated and new adv kanji');
  console.log(`✓ All ${manifest.chapters.length} chapter JSONs and PWA assets exist.`);

  console.log('=== 2. Checking Dictionary, Kanji, and Idiom coverage ===');
  const dictEntries = readGzipJson(path.join(DIST, 'data/dict-core.json.gz'));
  const kanjiPayload = readGzipJson(path.join(DIST, 'data/kanji-db.json.gz'));
  const idiomsDb = JSON.parse(fs.readFileSync(path.join(DIST, 'data/idioms-db.json'), 'utf8'));
  const glossary = JSON.parse(fs.readFileSync(path.join(DIST, 'data/mushoku-glossary.json'), 'utf8'));

  assert(dictEntries.length > 30000, `Expected >30k dict entries, got ${dictEntries.length}`);
  const kanjiCount = Object.keys(kanjiPayload.kanji).length;
  assert(kanjiCount > 2500, `Expected >2500 kanji, got ${kanjiCount}`);
  assert(idiomsDb.length > 500, `Expected >500 idioms, got ${idiomsDb.length}`);

  const kanjiWithRu = Object.values(kanjiPayload.kanji).filter((k) => k.ru && k.ru.length > 0).length;
  assert(kanjiWithRu > 2000, `Expected >2000 kanji with Russian meanings, got ${kanjiWithRu}`);
  console.log(`✓ dict-core: ${dictEntries.length}, kanji: ${kanjiCount} (${kanjiWithRu} with RU), idioms: ${idiomsDb.length}`);

  console.log('=== 3. Running Linguistic & Idiom Tests ===');
  const compiledIdioms = compileIdiomMatchers(idiomsDb);

  // Test A: 俺の息のかかったものばかりだ (user's exact example!)
  const sampleIdiomSentence = '俺の息のかかったものばかりだ';
  const idiomMatches = detectIdioms(sampleIdiomSentence, compiledIdioms);
  assert(idiomMatches.length >= 1, 'Expected idiom match in 俺の息のかかったものばかりだ');
  const ikiIdiom = idiomsDb[idiomMatches[0].idiomIdx];
  assert.equal(ikiIdiom.expr, '息がかかる');
  assert(ikiIdiom.literal_ru.includes('дыхание'), 'Expected Russian literal explanation');
  assert(ikiIdiom.meaning_ru.includes('влиянием'), 'Expected Russian figurative meaning');
  console.log(`✓ Idiom test passed: "${idiomMatches[0].surface}" -> ${ikiIdiom.expr} (${ikiIdiom.meaning_ru.slice(0, 50)}...)`);

  // Test B: Deconjugation & Kanji breakdown of 決意 and 息
  const dec = deconjugate('かかった');
  assert(dec.some((d) => d.base === 'かかる'), 'Expected かかった to deconjugate to かかる');

  const ketsuiAlign = alignWordReading('決意', 'けつい', kanjiPayload.kanji);
  assert.equal(ketsuiAlign.length, 2);
  assert.equal(ketsuiAlign[0].char, '決');
  assert.equal(ketsuiAlign[0].matched, 'けつ');
  assert.equal(ketsuiAlign[1].char, '意');
  assert.equal(ketsuiAlign[1].matched, 'い');
  assert(kanjiPayload.kanji['決'].ru.length > 0, 'Expected Russian meaning for 決');
  assert(kanjiPayload.kanji['決'].rad.length > 0, 'Expected radicals for 決');
  console.log(`✓ Kanji alignment passed: 決意 -> ${ketsuiAlign.map((x) => `${x.char}[${x.matched}, tier=${x.tier}]`).join(' + ')}`);

  // Test C: Offline EPUB/TXT tokenizer simulation
  const bySurface = new Map();
  for (const e of dictEntries) {
    for (const kf of e.k || []) {
      if (!bySurface.has(kf)) bySurface.set(kf, []);
      bySurface.get(kf).push(e);
    }
    if (!bySurface.has(e.r)) bySurface.set(e.r, []);
    bySurface.get(e.r).push(e);
  }
  const glossaryMap = new Map(glossary.map((g) => [g.surface, g]));
  const offlineToks = tokenizeParagraphOffline('ザノバは俺の息のかかった自動人形を調べた。', [], { bySurface }, compiledIdioms, glossaryMap);
  assert(offlineToks.t.some((t) => t.g === 'ザノバ'), 'Expected glossary match ザノバ');
  assert(offlineToks.t.some((t) => t.g === '自動人形'), 'Expected glossary match 自動人形');
  assert(offlineToks.t.some((t) => t.idm !== undefined), 'Expected idiom tag in offline tokenizer');
  console.log('✓ Offline EPUB/TXT tokenizer passed.');

  // Test D: Segmented per-kanji furigana & dedup keys (fixes kakondeiru & mahoudaigaku drift)
  const kakoSegs = buildRubySegments('囲んでいる', 'かこんでいる', kanjiPayload.kanji);
  assert.deepEqual(kakoSegs, [
    { text: '囲', rt: 'かこ' },
    { text: 'んでいる', rt: null }
  ], 'Expected 囲[かこ] + んでいる with null rt');
  assert.deepEqual(getFuriganaDedupKeys(kakoSegs), ['囲:かこ']);

  const ranoaSegs = buildRubySegments('ラノア魔法大学', 'らのあまほうだいがく', kanjiPayload.kanji);
  assert.equal(ranoaSegs[0].text, 'ラノア');
  assert.equal(ranoaSegs[0].rt, null, 'Katakana ラノア must not get furigana');
  assert.deepEqual(ranoaSegs.slice(1), [
    { text: '魔', rt: 'ま' },
    { text: '法', rt: 'ほう' },
    { text: '大', rt: 'だい' },
    { text: '学', rt: 'がく' }
  ]);
  console.log('✓ Segmented furigana tests passed (囲んでいる & ラノア魔法大学).');

  // Test D1b: applyFuriganaVisibility (known kanji hidden + reading-change dedup + LLM chat API)
  const visMap = new Map();
  const v1 = applyFuriganaVisibility([{ text: '人', rt: 'にん' }], { lastReadingMap: visMap, dedup: true });
  assert.equal(v1[0].rt, 'にん', 'First occurrence 人[にん] must be shown');
  const v2 = applyFuriganaVisibility([{ text: '人', rt: 'にん' }], { lastReadingMap: visMap, dedup: true });
  assert.equal(v2[0].rt, null, 'Repeated identical reading 人[にん] must be hidden');
  const v3 = applyFuriganaVisibility([{ text: '人', rt: 'ひと' }], { lastReadingMap: visMap, dedup: true });
  assert.equal(v3[0].rt, 'ひと', 'Changed reading 人[ひと] must be shown again');
  const v4 = applyFuriganaVisibility([{ text: '人', rt: 'にん' }], { lastReadingMap: visMap, dedup: true });
  assert.equal(v4[0].rt, 'にん', 'Returning to 人[にん] after 人[ひと] must be shown again');

  const vNoDedup = applyFuriganaVisibility([{ text: '人', rt: 'にん' }], { lastReadingMap: new Map([['人', 'にん']]), dedup: false });
  assert.equal(vNoDedup[0].rt, 'にん', 'dedup:false must still show repeated reading');

  const vKnown = applyFuriganaVisibility(kakoSegs, {
    lastReadingMap: new Map(),
    dedup: true,
    isKanjiKnown: (c) => c === '囲'
  });
  assert.equal(vKnown[0].rt, null, 'Known kanji 囲 must hide furigana');

  const llmMod = await import('../app/js/llm.js');
  assert.equal(typeof llmMod.chatWithLLM, 'function');
  assert.equal(typeof llmMod.buildSentenceContextPreamble, 'function');
  assert.equal(typeof llmMod.buildAutoAnalysisPrompt, 'function');
  await assert.rejects(
    () => llmMod.chatWithLLM({ messages: [], settings: {} }),
    /API-ключ/,
    'chatWithLLM without key must reject cleanly'
  );
  console.log('✓ Furigana visibility (known kanji + reading change) & LLM chat tests passed.');

  // Test D2: Hierarchical compound word decomposition
  const mockStore = { bySurface, kanjiMap: kanjiPayload.kanji, glossaryMap };
  const decRanoa = decomposeCompoundWord('ラノア魔法大学', 'らのあまほうだいがく', mockStore);
  assert(decRanoa && decRanoa.length === 3, 'Expected 3 parts for ラノア魔法大学');
  assert.deepEqual(decRanoa.map((p) => p.surface), ['ラノア', '魔法', '大学']);
  assert(decRanoa[1].entry?.ru?.length > 0 && decRanoa[2].entry?.ru?.length > 0, 'Expected RU meanings on 魔法 and 大学');

  const decKenkyu = decomposeCompoundWord('研究棟', 'けんきゅうとう', mockStore);
  assert.deepEqual(decKenkyu?.map((p) => p.surface), ['研究', '棟']);

  const decAuto = decomposeCompoundWord('自動人形', 'じどうにんぎょう', mockStore);
  assert.deepEqual(decAuto?.map((p) => p.surface), ['自動', '人形']);

  assert.equal(decomposeCompoundWord('決意', 'けつい', mockStore), null, '2-kanji word 決意 should stay flat');
  console.log('✓ Hierarchical compound decomposition passed (ラノア魔法大学, 研究棟, 自動人形, 決意).');

  // Test E: mt-218 tokenization, register, Russian coverage & balanced parens
  const ch218 = JSON.parse(fs.readFileSync(path.join(DIST, 'data/chapters/mt-218.json'), 'utf8'));
  const dictById = new Map(dictEntries.map((e) => [e.id, e]));
  const allToks218 = ch218.paragraphs.flatMap((p) => p.t);
  assert(allToks218.some((t) => t.s === '研究棟'), 'Expected merged token 研究棟 in mt-218');
  assert(allToks218.some((t) => t.s === '研究室'), 'Expected merged token 研究室 in mt-218');

  for (const tok of allToks218) {
    if (['が', 'し', 'たち', 'クリフ', 'ジンジャー', '難しい', '抱いている'].includes(tok.s) && tok.d) {
      const e = dictById.get(tok.d);
      assert(e.reg !== 'literary' && e.reg !== 'archaic', `Token ${tok.s} must not be classified as ${e.reg}`);
      assert(e.ru && e.ru.length > 0, `Token ${tok.s} must have Russian gloss`);
    }
    if (['は', 'が', 'で', 'を', 'に', 'の', 'と', 'も', 'か'].includes(tok.s) && tok.d) {
      const e = dictById.get(tok.d);
      assert(!e.k || e.k.length === 0, `Particle token ${tok.s} must not resolve to kanji entry ${e.k?.[0]}`);
      const allowedPos = tok.s === 'で' ? ['prt', 'aux-v', 'conj'] : (tok.s === 'の' ? ['prt', 'n'] : ['prt']);
      assert(allowedPos.includes(e.pos), `Particle token ${tok.s} must have valid grammar pos, got ${e.pos}`);
    }
  }

  // Exact regression check for P2: "そこでは..." (reported mobile screenshot bug)
  const p2Tokens = ch218.paragraphs[2].t;
  const p2Wa = p2Tokens.find((t) => t.s === 'は');
  assert(p2Wa && p2Wa.d, 'Expected は in そこでは');
  const p2WaEntry = dictById.get(p2Wa.d);
  assert(!p2WaEntry.k || p2WaEntry.k.length === 0, 'は in そこでは must be kana-only');
  assert.equal(p2WaEntry.pos, 'prt', 'は in そこでは must be prt');

  const corruptedKanjiPrts = dictEntries.filter((e) => e.k?.length > 0 && e.pos === 'prt' && (e.ru?.[0] || '').includes('частица'));
  assert.equal(corruptedKanjiPrts.length, 0, `Found corrupted kanji entries tagged as prt: ${corruptedKanjiPrts.map((x) => x.k[0]).join(', ')}`);

  const toothEntry = dictEntries.find((e) => e.k?.includes('歯') && e.r === 'は');
  assert(toothEntry && toothEntry.pos === 'n' && toothEntry.ru.some((x) => x.includes('зуб')), 'Expected 歯[は] to be noun meaning зуб');

  // Note 1 regression checks: 案 (not 机), 察した (RU 察する), 全体, 気配, and homophones
  const p28 = ch218.paragraphs[28];
  const p29 = ch218.paragraphs[29];
  const p31 = ch218.paragraphs[31];
  const tokZentai = p28.t.find((t) => t.s === '全体');
  assert(tokZentai && tokZentai.d, 'Expected 全体 in P28');
  const eZentai = dictById.get(tokZentai.d);
  assert(eZentai.ru.some((g) => g.includes('общий')), 'Expected 全体 to include общий');

  const tokSasshita = p29.t.find((t) => t.s === '察した');
  assert(tokSasshita && tokSasshita.d, 'Expected 察した in P29');
  const eSasshita = dictById.get(tokSasshita.d);
  assert(eSasshita.k.includes('察する') && eSasshita.ru?.length > 0, `Expected 察した to resolve to RU 察する, got ${eSasshita.k} ru=${eSasshita.ru}`);

  const tokKehai = p29.t.find((t) => t.s === '気配');
  assert(tokKehai && dictById.get(tokKehai.d)?.ru?.[0]?.includes('признак'), 'Expected 気配 to have real RU gloss (not raw см.)');

  const tokAn = p31.t.find((t) => t.s === '案');
  assert(tokAn && tokAn.d, 'Expected 案 in P31');
  const eAn = dictById.get(tokAn.d);
  assert(eAn.r === 'あん' && eAn.k[0] === '案' && eAn.ru.some((g) => g.includes('предложение') || g.includes('план')), `Expected 案[あん], got ${eAn.k}[${eAn.r}]`);

  const p19Naka = ch218.paragraphs[19].t.find((t) => t.s === '中');
  if (p19Naka?.d) {
    assert.equal(dictById.get(p19Naka.d).r, 'なか', 'Expected 中 in P19 to read なか (not チュン)');
  }

  // Note 2, 5, 6 regression checks: novel-history, examples, contextual split
  const nhPath = path.join(DIST, 'data', HISTORY_FILE);
  assert(fs.statSync(nhPath).size < 800 * 1024, `Expected ${HISTORY_FILE} < 800 KB, got ${fs.statSync(nhPath).size}`);
  const novelHistory = readHistory(path.join(DIST, 'data'));

  const store = new DictionaryStore();
  store.entries = dictEntries;
  store.byId = dictById;
  store.bySurface = bySurface;
  store.kanjiMap = kanjiPayload.kanji;
  const direction = {word:'方',correct:'ほう'};
  assert.equal(checkReading(direction,'かた',store),'alternate');
  assert.equal(checkReading(direction,'hou',store),'target');
  assert.equal(checkReading(direction,'かだ',store),'wrong');
  assert.equal(checkReading({word:'今日',correct:'きょう'},'こんにち',store),'alternate');
  assert.equal(readingCue({surface:'方',reading:'ほう',ru:'сторона, направление; способ; (человек — かた)'},store),'сторона, направление');
  for (const [transferWord,correct,wordReading,romaji,wrong] of [
    ['余分','よ','よぶん','yobun','ぶん'], ['現れ','あらわ','あらわれ','araware','あらわる']
  ]) {
    const q = {type:'transfer_reading',transferWord,correct,wordReading,acceptedReadings:[correct]};
    for (const ans of [correct,wordReading,romaji]) assert.equal(checkReading(q,ans,store),'target');
    assert.equal(checkReading(q,wrong,store),'wrong');
    assert.equal(checkReading({type:'compound_typing',word:transferWord,correct:wordReading},correct,store),'wrong');
  }
  console.log('✓ v16.1 alternative, full and partial readings for 方, 今日, 余分, 現れ verified.');
  store.glossaryList = glossary;
  store.glossaryMap = glossaryMap;
  store.novelHistory = novelHistory;
  store.buildKanjiIndex();

  const univExamples = store.getWordCompoundExamples('大学', 5);
  assert(univExamples.length >= 3, 'Expected >=3 compound examples for 大学');
  assert(univExamples.some((x) => x.surface.includes('魔法大学')), 'Expected 魔法大学 / ラノア魔法大学 in 大学 examples');
  assert(univExamples.some((x) => x.surface === '専門大学' || x.surface === '大学院'), 'Expected 専門大学 or 大学院 in 大学 examples');

  const kaiExamples = store.getKanjiCompoundExamples('解', '解除', 'かい', 4);
  assert(kaiExamples.length >= 3, 'Expected >=3 examples for kanji 解');

  const tokKaijo = ch218.paragraphs[35].t.find((t) => t.s === '解除');
  const occKaijo = store.findPriorNovelOccurrences(ch218, 35, tokKaijo, dictById.get(tokKaijo.d));
  const priorKai = occKaijo.byKanji.get('解') || [];
  assert(priorKai.some((x) => x.word === '解雇'), `Expected 解雇 from P27 before 解除 at P35, got ${priorKai.map((x) => x.word)}`);

  const ch219 = JSON.parse(fs.readFileSync(path.join(DIST, 'data/chapters/mt-219.json'), 'utf8'));
  const occAcross = store.findPriorNovelOccurrences(ch219, 0, tokKaijo, dictById.get(tokKaijo.d));
  assert(
    occAcross.exactWord.some((x) => x.chIdx === 0) &&
    (occAcross.byKanji.get('解') || []).some((x) => x.chIdx === 0 && x.word !== '解除'),
    'Expected cross-chapter novel history lookup in mt-219'
  );

  const ctxZentai = analyzeWordContext({
    tok: tokZentai,
    entry: eZentai,
    para: p28,
    tIdx: p28.t.indexOf(tokZentai),
    idiom: null,
    glossary: null,
    prevExactOccurrences: []
  });
  assert(ctxZentai.contextGlosses.length >= 1 && ctxZentai.generalGlosses.length >= 1, 'Expected 全体の前にの to split contextual vs general glosses');
  assert(!formatRuGloss(ctxZentai.contextGlosses[0]).includes('{'), 'formatRuGloss must strip Warodai braces');

  const kCtxKai = analyzeKanjiContext({
    kanjiChar: '解',
    kanjiInfo: kanjiPayload.kanji['解'],
    wordMeaningRu: dictById.get(tokKaijo.d).ru.map(formatRuGloss).join('; '),
    activeAligned: { char: '解', matched: 'かい', baseReading: 'かい' },
    prevKanjiOccurrences: priorKai,
    kanjiMap: kanjiPayload.kanji
  });
  assert(kCtxKai.diffWarning && kCtxKai.diffWarning.text.includes('解雇'), 'Expected kanji context diffWarning referencing 解雇');

  // Note 3 & 4 DOM/CSS structural checks
  const distHtml = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
  const distCss = fs.readFileSync(path.join(DIST, 'css/app.css'), 'utf8');
  assert(distHtml.includes('id="btn-close-sheet"') && distHtml.includes('id="sheet-drag-zone"') && distHtml.includes('id="inspector-pinned"'), 'Expected close button, drag bar & pinned header in index.html');
  const viewReaderEnd = distHtml.indexOf('</section>', distHtml.indexOf('id="view-reader"'));
  assert(viewReaderEnd < distHtml.indexOf('id="inspector-panel"'), '#inspector-panel must sit outside #view-reader inside .main-area');
  assert(distCss.includes('.view:not(.active)') && distCss.includes('display: none !important'), 'Expected explicit .view:not(.active) hide rule in app.css');
  assert(distCss.includes('.insp-tabs') && distCss.includes('.insp-pane.active'), 'Expected tabbed inspector CSS rules in app.css');
  const distAppJs = fs.readFileSync(path.join(DIST, 'js/app.js'), 'utf8');
  assert(distAppJs.includes('ai-prompt-input') && distAppJs.includes('thread:'), 'Expected persistent per-sentence AI chat & custom prompt in dist/js/app.js');
  const readerLayoutBlock = distCss.match(/\.reader-layout\s*\{[^}]*\}/)?.[0] || '';
  assert(!readerLayoutBlock.includes('display: flex'), '.reader-layout must not override .view display:none');
  console.log('✓ Notes 1–6 regression checks passed (案, 察した, 全体, 解除->解雇 history, examples, ctx split, nav CSS, close UX).');

  for (const [kch, kinfo] of Object.entries(kanjiPayload.kanji)) {
    for (const m of kinfo.ru || []) {
      const openC = (m.match(/\(/g) || []).length;
      const closeC = (m.match(/\)/g) || []).length;
      assert.equal(openC, closeC, `Unbalanced parens in kanji ${kch} RU gloss: ${m}`);
      assert(!m.includes('{') && !m.includes('}'), `Warodai braces leaked in kanji ${kch} RU gloss: ${m}`);
    }
  }
  assert(kanjiPayload.kanji['棟'].ru.length > 0, 'Expected Russian gloss on kanji 棟');

  // v10 Homophone, Russian Kanji & Expression Regression Checks
  const eJiten = dictById.get('1316340');
  assert(eJiten && eJiten.ru?.some((g) => g.includes('момент')) && !eJiten.ru.some((g) => g.includes('словарь')), '時点 must mean moment in time, not dictionary');
  const eChara = dictById.get('1923480');
  assert(eChara && eChara.ru?.some((g) => g.includes('персонаж')) && !eChara.ru.some((g) => g.includes('аквилария') || g.includes('проститут')), 'キャラ must mean character, not agarwood/money');
  const eMahjong = dictById.get('1524370');
  assert(eMahjong && eMahjong.ru?.some((g) => g.includes('маджонг')), '麻雀 must mean mahjong');
  const eIchamon = dictById.get('2007310');
  assert(eIchamon && eIchamon.ru?.some((g) => g.includes('придирк') || g.includes('претенз')), 'イチャモン must have Russian gloss');
  const eKachiri = dictById.get('2078020');
  assert(eKachiri && eKachiri.reg === 'onomatopoeia' && eKachiri.ru?.some((g) => g.includes('щёлк')), 'カチリ must be classified as onomatopoeia with RU gloss');
  const eTsuku = dictById.get('1422970');
  assert(eTsuku && eTsuku.ru?.some((g) => g.includes('прибы')) && !eTsuku.ru.some((g) => g.includes('меч')), '着く must mean arrive, not wear a sword');
  const eMoto = dictById.get('1260670');
  assert(eMoto && eMoto.ru?.length && !eMoto.ru.some((g) => g.includes('юань')), '元 must not be polluted by yuan');

  const kizenTok = allToks218.find((t) => t.s === '毅然と' || t.s === '毅然');
  assert(kizenTok && kizenTok.d && dictById.get(kizenTok.d)?.ru?.length > 0, '毅然と must resolve with Russian gloss');

  const interjA = ch218.paragraphs.flatMap((p) => p.t).find((t) => t.s === 'あ');
  assert(interjA && interjA.d !== '1149990' && !dictById.get(interjA.d)?.k?.includes('唖'), 'Interjection あ must never resolve to 唖');

  // Verify 100% Russian coverage & cleanliness across all kanji used in Vol 20
  const usedVol20Kanji = new Set();
  for (const c of manifest.chapters) {
    const ch = JSON.parse(fs.readFileSync(path.join(DIST, `data/chapters/${c.id}.json`), 'utf8'));
    for (const p of ch.paragraphs) {
      for (const t of p.t) {
        for (const m of (t.s || '').match(/[\u4E00-\u9FFF]/g) || []) usedVol20Kanji.add(m);
      }
    }
  }
  for (const kch of usedVol20Kanji) {
    const ki = kanjiPayload.kanji[kch];
    assert(ki && ki.ru?.length > 0, `Vol 20 kanji ${kch} must have Russian gloss`);
    for (const g of ki.ru) {
      assert(!/[\u3040-\u30FF\u4E00-\u9FFF=]/.test(g), `Vol 20 kanji ${kch} gloss must not contain JP chars or '=': ${g}`);
      assert(!/^(?:и|1|в)$/i.test(g.trim()), `Vol 20 kanji ${kch} gloss must not be single stopword: ${g}`);
    }
  }
  for (const mustK of ['隊', '騎', '砦', '衛', '拐', '輩', '陛', '雀', '麻', '然']) {
    assert(kanjiPayload.kanji[mustK]?.ru?.length > 0, `Expected RU gloss on ${mustK}`);
  }
  assert(!kanjiPayload.kanji['然'].ru.includes('и'), '然 gloss must not contain "и"');
  assert(kanjiPayload.kanji['雀'].ru.some((x) => x.includes('воробей')), '雀 gloss must contain воробей');
  assert(!kanjiPayload.kanji['供'].ru.includes('настоящее'), '供 gloss must not be настоящее');
  assert(!kanjiPayload.kanji['抱'].ru.includes('гейша'), '抱 gloss must not be гейша');
  assert(!kanjiPayload.kanji['勤'].ru.some((x) => x.includes('проститут')), '勤 gloss must not include проститутки');
  assert(!kanjiPayload.kanji['務'].ru.some((x) => x.includes('проститут')), '務 gloss must not include проститутки');
  assert(!kanjiPayload.kanji['乳'].ru[0].includes('уст.'), '乳 first gloss must not be уст.');
  assert(!kanjiPayload.kanji['回'].ru[0].includes('игра'), '回 first gloss must not be игра');
  assert(!kanjiPayload.kanji['精'].ru[0].includes('призрак'), '精 first gloss must not be призрак');
  const charaSearch = store.search('キャラ', 10);
  assert.equal(charaSearch.words[0]?.id, '1923480', 'Searching キャラ must rank キャラ (персонаж) #1 above 伽羅');

  // Verify expression / grammar idioms
  for (const exprPhrase of [
    '見殺しにしてはいけない',
    'イチャモンをつける',
    '元に戻して',
    'お前を殺したいのやもしれん',
    '急いで向かわなければいけないのです'
  ]) {
    const m = detectIdioms(exprPhrase, compiledIdioms);
    assert(m.length >= 1, `Expected detectIdioms to match "${exprPhrase}"`);
  }

  // Verify Adaptive Chunking, 100%-Coverage Quizzes, Visual-Similarity Distractors & Dual-Loop SRS (v11)
  const legacyParts = computeChapterParts(ch218, kanjiPayload.kanji);
  assert(legacyParts.some((pt) => pt.end === 258 || pt.end === 459), 'Expected scene break snapping on legacy splitter');

  const adaptParts = computeAdaptiveChapterParts(ch218, kanjiPayload.kanji, new Map(), null, {
    targetNewKanji: 11,
    skipJlpt: 0
  });
  assert(adaptParts.length >= 15, `Expected adaptive chunking on mt-218 to produce >=15 bite-sized parts, got ${adaptParts.length}`);
  assert.equal(adaptParts[0].start, 0);
  assert.equal(adaptParts[adaptParts.length - 1].end, ch218.paragraphs.length);
  for (let idx = 1; idx < adaptParts.length; idx++) {
    assert.equal(adaptParts[idx].start, adaptParts[idx - 1].end, 'Adaptive chapter parts must be contiguous');
  }
  assert(
    adaptParts[0].newKanji.length >= 8 && adaptParts[0].newKanji.length <= 16,
    `Expected Part 1 of mt-218 to have 8..16 new kanji, got ${adaptParts[0].newKanji.length}`
  );

  // Locking Part 1 & marking its kanji known preserves Part 1 boundaries and starts Part 2 right after it
  const lockedState = new Map();
  for (const kch of adaptParts[0].allUnknownKanji) {
    lockedState.set(kch, { ch: kch, status: 'known', srsBox: 1, nextReviewStep: 2, firstChapterId: 'mt-218', reps: 1 });
  }
  const lockedAdapt = computeAdaptiveChapterParts(
    ch218,
    kanjiPayload.kanji,
    lockedState,
    { lockedParts: [{ start: adaptParts[0].start, end: adaptParts[0].end }] },
    { targetNewKanji: 11, skipJlpt: 0 }
  );
  assert.equal(lockedAdapt[0].start, 0);
  assert.equal(lockedAdapt[0].end, adaptParts[0].end, 'Locked Part 1 span must remain invariant');
  assert.equal(lockedAdapt[1].start, adaptParts[0].end, 'Part 2 must start immediately after locked Part 1');
  assert(lockedAdapt[1].newKanji.length >= 8 && lockedAdapt[1].newKanji.length <= 16, 'Part 2 must adapt cleanly around 11 unknown kanji');

  // 100% coverage & multi-form checks on Part 1 (skipJlpt=0, 0 kanji known yet)
  const deckP1 = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[0],
    dict: store,
    kanjiStates: new Map(),
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 1
  });
  for (const kch of adaptParts[0].allUnknownKanji) {
    if (isTargetKanji(kch, kanjiPayload.kanji, { skipJlpt: 0 })) {
      assert(deckP1.targetKanji.includes(kch), `Part 1 kanji ${kch} must be 100% included in quiz (no cap!)`);
    }
  }
  const readingCardsByKanji = new Map();
  let hasNovelCard = false;
  let hasOutsideCard = false;
  for (let qi = 0; qi < deckP1.questions.length; qi++) {
    const q = deckP1.questions[qi];
    if (q.type === 'compound_typing') {
      assert.equal(q.options.length, 0, `Typing question ${q.id} must have 0 options`);
      assert(Array.isArray(q.acceptedReadings) && q.acceptedReadings.includes(q.correct), `Typing question ${q.id} must include correct reading`);
      assert(/^[ぁ-ゖー]+$/.test(q.correct), `Typing question ${q.id} must use hiragana answer, got ${q.correct}`);
    }
    assert.equal(q.options.length,0);
    assert.notEqual(q.type,'isolated_reading');
    if (q.type === 'transfer_reading') {
      if (q.fromNovel) hasNovelCard = true;
      else {
        hasOutsideCard = true;
        if (q.sampleWord) assert.notEqual(q.transferWord, q.sampleWord, 'Outside-novel card must differ from part word');
      }
      readingCardsByKanji.set(q.ch, (readingCardsByKanji.get(q.ch) || 0) + 1);
    }
    if (qi > 0) {
      assert.notEqual(q.ch, deckP1.questions[qi - 1].ch, `Consecutive questions ${qi - 1} & ${qi} must not repeat ${q.ch}`);
      if (q.word && deckP1.questions[qi - 1].word) {
        assert.notEqual(q.word, deckP1.questions[qi - 1].word, `Consecutive questions ${qi - 1} & ${qi} must not repeat word ${q.word}`);
      }
    }
  }
  assert(hasNovelCard && hasOutsideCard, 'Quiz must mix novel words (without context) and outside-novel compounds');
  const multiFormKanjiCount = [...readingCardsByKanji.values()].filter((c) => c >= 2).length;
  assert(multiFormKanjiCount >= Math.floor(deckP1.targetKanji.length * 0.7), `Expected >=70% of Part 1 kanji to have >=2 reading forms, got ${multiFormKanjiCount}/${deckP1.targetKanji.length}`);

  // Visual similarity check
  const simJou = getVisuallySimilarKanji('情', kanjiPayload.kanji, 10).map((x) => x.ch);
  const overlapJou = ['晴', '清', '青', '請', '精', '静'].filter((x) => simJou.includes(x));
  assert(overlapJou.length >= 2, `Expected IDF kradfile similarity for 情 to include >=2 青-family kanji, got ${simJou.join(',')}`);

  // Dual-loop cross-part & cross-chapter SRS verification
  const srsPass = applyKanjiSrsResult(
    { ch: '法', srsBox: 0, reps: 0, lapses: 0 },
    { cleanPass: true, autoKnown: true, studyStep: 1, chapterId: 'mt-218', now: 1000 }
  );
  assert.equal(srsPass.status, 'learning');
  assert.equal(applyKanjiSrsResult(srsPass, { cleanPass: true, studyStep: 2 }).status, 'known');
  assert.equal(srsPass.srsBox, 1);
  assert.equal(srsPass.nextReviewStep, 5, 'First clean pass schedules a four-step interval');
  assert.equal(srsPass.firstChapterId, 'mt-218');

  const reviewStatesP2 = new Map([['法', srsPass]]);
  const deckP2 = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[1],
    dict: store,
    kanjiStates: reviewStatesP2,
    now: 2 * 86400000, // two days after the pass above
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 2
  });
  assert(deckP2.reviewKanji.includes('法'), 'Due kanji 法 from Part 1 must automatically enter Part 2 review queue');

  // Cross-chapter review: kanji learned in mt-218 due during mt-219 Part 1
  const crossStates = new Map([['法', srsPass]]);
  const parts219 = computeAdaptiveChapterParts(ch219, kanjiPayload.kanji, crossStates, null, { targetNewKanji: 11, skipJlpt: 0 });
  const deck219 = buildPartQuizDeck({
    chapter: ch219,
    part: parts219[0],
    dict: store,
    kanjiStates: crossStates,
    now: 2 * 86400000, // two days after the pass above
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 2
  });
  assert(
    deck219.reviewKanji.includes('法') || deck219.targetKanji.includes('法'),
    'Due kanji 法 from mt-218 must resurface in mt-219 checkpoint quiz'
  );

  const srsFail = applyKanjiSrsResult(srsPass, { cleanPass: false, autoKnown: true, studyStep: 2, chapterId: 'mt-218', now: 2000 });
  assert.equal(srsFail.status, 'learning');
  assert.equal(srsFail.srsBox, 0);
  assert.equal(srsFail.lapses, 1);
  assert.equal(srsFail.nextReviewStep, 3);

  // v12 Chronological gating regression ('争' only appears starting at p74)
  const futureLeakStates = new Map([
    ['争', { ch: '争', status: 'learning', srsBox: 0, reps: 0, lapses: 1, nextReviewStep: 0, lastTestedStep: 0 }]
  ]);
  const deckP1Leak = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[0],
    dict: store,
    kanjiStates: futureLeakStates,
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 2
  });
  assert.equal(deckP1Leak.reviewKanji.length, 0, 'Chapter 1 Part 1 must never pull review kanji before they appear');
  const deckP2Leak = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[1],
    dict: store,
    kanjiStates: futureLeakStates,
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 2
  });
  assert(!deckP2Leak.reviewKanji.includes('争'), 'Future kanji 争 (p74) must not enter Part 2 before p74');
  const laterPart = adaptParts.find((pt) => pt.start > 74 && !pt.allUnknownKanji.includes('争'));
  assert(laterPart, 'Expected a later part after p74 without 争 in its own text');
  const deckLater = buildPartQuizDeck({
    chapter: ch218,
    part: laterPart,
    dict: store,
    kanjiStates: futureLeakStates,
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 2
  });
  assert(deckLater.reviewKanji.includes('争'), 'Kanji 争 must enter review queue after its first appearance at p74');
  const souReadQ = deckLater.questions.find(
    (q) => q.ch === '争' && (q.type === 'transfer_reading' || q.type === 'isolated_reading') && q.correct.length >= 2
  );
  assert(souReadQ, 'Expected a >=2-mora reading question for 争 in deckLater');
  assert.equal(souReadQ.options.length,0);
  assert(souReadQ.transferWord.includes('争'));

  // v12 Exact finishQuiz studyStep cycle (quizStep=0 -> next step=1)
  const step0Pass = applyKanjiSrsResult(
    { ch: '法', srsBox: 0, reps: 0, lapses: 0 },
    { cleanPass: true, autoKnown: true, studyStep: 0, chapterId: 'mt-218', partStart: 0, now: 3000 }
  );
  const step0Fail = applyKanjiSrsResult(
    { ch: '魔', srsBox: 0, reps: 0, lapses: 0 },
    { cleanPass: false, autoKnown: true, studyStep: 0, chapterId: 'mt-218', partStart: 0, now: 3000 }
  );
  const deckP2Cycle = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[1],
    dict: store,
    now: 3001, kanjiStates: new Map([['法', step0Pass], ['魔', step0Fail]]),
    settings: { testSkipJlpt: 0, reviewQuota: 6 },
    studyStep: 1
  });
  assert(deckP2Cycle.reviewKanji.includes('魔'), 'Failed kanji 魔 from Part 1 (step 0) must return in Part 2 (step 1)');
  assert(!deckP2Cycle.reviewKanji.includes('法'), 'Clean pass must not return immediately');
  assert.equal(buildSrsReviewDeck({ dict:store, kanjiStates:new Map([['法', step0Pass]]), now:3001, studyStep:4 }).totalDue,1);
  assert.equal(deckP2Cycle.questions[0].source, 'part', 'Question 1 must lead with a current-part kanji');

  // v13 Romaji/Hiragana input & compound synthesis verification
  assert.equal(normalizeHiraganaAnswer('mahōdaigaku'), 'まほうだいがく');
  assert.equal(normalizeHiraganaAnswer('kenkyuushitsu'), 'けんきゅうしつ');
  assert.equal(normalizeHiraganaAnswer('gakkyuu'), 'がっきゅう');
  assert.equal(normalizeHiraganaAnswer('rippou'), 'りっぽう');
  assert.equal(normalizeHiraganaAnswer("fun'iki"), 'ふんいき');
  assert.equal(normalizeHiraganaAnswer('houjin'), 'ほうじん');
  assert.equal(normalizeHiraganaAnswer('besshitsu'), 'べっしつ');
  assert.equal(normalizeHiraganaAnswer('matcha'), 'まっちゃ');
  assert.equal(normalizeHiraganaAnswer('ケンキュウシツ'), 'けんきゅうしつ');
  assert.equal(normalizeHiraganaAnswer('けんきゅうしつ'), 'けんきゅうしつ');
  assert.equal(romajiToHiragana('kenkyuush', { finalize: false }), 'けんきゅうsh');

  assert.equal(deckP1.questions[0].source, 'part', 'Part 1 Q1 must start with a Part 1 single kanji');
  const qKenkyu = deckP1.questions.find((q) => q.type === 'compound_typing' && q.word === '研究室');
  assert(qKenkyu, 'Expected Part 1 compound_typing question for 研究室');
  assert.equal(qKenkyu.correct, 'けんきゅうしつ');
  assert(qKenkyu.acceptedReadings.includes('けんきゅうしつ'));
  assert.equal(qKenkyu.kanjiBreakdown.length, 3);
  assert.equal(qKenkyu.options.length, 0);

  const part1Tokens = new Set();
  const part1KanjiExposed = new Set();
  for (let pi = adaptParts[0].start; pi < adaptParts[0].end; pi++) {
    for (const tok of ch218.paragraphs[pi].t || []) {
      if (tok.s) part1Tokens.add(tok.s);
      if (tok.b) part1Tokens.add(tok.b);
      for (const ch of [...(tok.s || '')]) {
        if (/[\u4E00-\u9FFF\u3400-\u4DBF]/.test(ch)) part1KanjiExposed.add(ch);
      }
    }
  }
  const synthCardsP1 = deckP1.questions.filter((q) => q.compoundOrigin === 'synthesis');
  // With few exposed characters there may be no safe synthesis. Never force a rare example.
  const strictPool = [...new Set(Object.keys(store.kanjiMap))].slice(0,1000);
  const synthCheck = buildSrsReviewDeck({dict:store,kanjiStates:new Map(strictPool.map(ch=>[ch,{ch,status:'learning'}])),limit:25});
  assert(synthCheck.questions.some(q=>q.compoundOrigin==='synthesis'));
  for (const q of synthCheck.questions.filter(q=>q.compoundOrigin==='synthesis'))
    assert(studyEvidence(q.word,q.wordReading,store)?.common);
  for (const sc of synthCardsP1) {
    assert(sc.kanjiList.every((kch) => part1KanjiExposed.has(kch)), `Synthesis word ${sc.word} must use only kanji already seen in Part 1`);
    assert(!part1Tokens.has(sc.word), `Synthesis word ${sc.word} must not have appeared literally in Part 1`);
    assert.notEqual(sc.word, '大人', 'Jukujikun trap 大人 must be excluded from synthesis');
  }

  // v14 Aligned reading tiers & everyday JLPT/novel 80/20 filtering
  assert.equal(kanjiPayload.kanji['度']?.on?.find((x) => x.r === 'ド')?.t, 1, '度 on=ド must be tier 1');
  assert.equal(kanjiPayload.kanji['度']?.on?.find((x) => x.r === 'タク')?.t, 3, '度 on=タク (single-word) must be tier 3 (rare)');
  assert.equal(kanjiPayload.kanji['説']?.on?.find((x) => x.r === 'セツ')?.t, 1, '説 on=セツ must be tier 1');
  assert.equal(kanjiPayload.kanji['説']?.on?.find((x) => x.r === 'ゼイ')?.t, 3, '説 on=ゼイ (遊説) must be tier 3 (rare)');
  assert.equal(kanjiPayload.kanji['朝']?.on?.find((x) => x.r === 'チョウ')?.t, 1, '朝 on=チョウ must remain tier 1');
  assert.equal(kanjiPayload.kanji['朝']?.kun?.find((x) => x.r === 'あさ')?.t, 1, '朝 kun=あさ must remain tier 1');

  const formsSou = collectKanjiWordForms('説', null, store, 0).outsideForms;
  assert(!formsSou.some((f) => f.surface === '遊説'), 'Rare word 遊説 (ぜい) must never be selected for 説');
  assert(formsSou.every((f) => f.tier <= 2), 'All outsideForms for 説 must be common tier <= 2');
  const formsDo = collectKanjiWordForms('度', null, store, 0).outsideForms;
  assert(!formsDo.some((f) => f.surface === '支度'), 'Rare reading 支度 (たく) must never be selected for 度');

  const hasBrokenParen = (str) => {
    let d = 0;
    for (const c of String(str || '')) {
      if (c === '(') d++;
      else if (c === ')') {
        d--;
        if (d < 0) return true;
      }
    }
    return false;
  };
  const dictEntryByWord = new Map();
  for (const de of dictEntries) {
    for (const kf of de.k || []) {
      if (!dictEntryByWord.has(kf)) dictEntryByWord.set(kf, de);
    }
  }
  const bannedWords = new Set(['遊説', '別表', '支度']);
  for (const pt of adaptParts.slice(0, 5)) {
    const dPt = buildPartQuizDeck({
      chapter: ch218,
      part: pt,
      dict: store,
      kanjiStates: new Map(),
      settings: { testSkipJlpt: 0, reviewQuota: 6 },
      studyStep: pt.index + 1
    });
    for (const q of dPt.questions) {
      assert(!bannedWords.has(q.word) && !bannedWords.has(q.transferWord), `Banned rare word appeared in Part ${pt.index + 1}: ${q.word || q.transferWord}`);
      if (q.compoundOrigin === 'synthesis') {
        const entry = dictEntryByWord.get(q.word);
        const inVol20 = Boolean(novelHistory?.words?.[q.word]?.length);
        assert((entry?.j >= 1) || inVol20, `Synthesis word ${q.word} in Part ${pt.index + 1} must be everyday (JLPT or Vol20)`);
        if (q.type === 'compound_meaning') {
          assert(!hasBrokenParen(q.correct), `Synthesis gloss has unmatched ')': ${q.correct}`);
          for (const opt of q.options) assert(!hasBrokenParen(opt), `Synthesis option has unmatched ')': ${opt}`);
        }
        if (pt.index === 1) {
          assert(!['大学', '魔法'].includes(q.word), `Part 2 synthesis must not reuse Part 1 substring ${q.word}`);
        }
      }
    }
  }

  const session = checkpointSession(deckP1,{quizSize:6},new Map(),0);
  assert.deepEqual(session.deferred,[]);
  assert.equal(session.targetKanji.length,12);
  assert.equal(session.readingCount,6);
  assert.equal(session.meaningCount,4);
  assert.deepEqual(new Set(session.questions.flatMap(q=>q.targets || [])),new Set(deckP1.targetKanji));
  const magic = session.questions.find(q=>q.word==='魔法大学');
  assert.deepEqual(magic.targets,[...'魔法大学']);
  const answer = {...magic,answered:true,typedAnswer:'まほうだいがく',isCorrect:true};
  const wrong = {...answer,typedAnswer:'まほうたいがく',isCorrect:false};
  assert.deepEqual(readingResults(wrong).map(k=>k.correct),[true,true,false,true]);
  const vague = {...wrong,typedAnswer:'まほう'};
  assert(readingResults(vague).every(k=>k.uncertain));
  const initial = {ch:'学',status:'learning',lapses:1,srsBox:0};
  const ctx17 = {studyStep:5,now:100};
  const grade = (...queue) => scheduleCheckpoint(initial,checkpointObservations(queue,'学'),ctx17).updated;
  assert.equal(grade(vague).lapses,1);
  assert.equal(grade(vague).retrySkill,'reading');
  assert.equal(grade(vague).readings['がく'],undefined);
  assert.equal(grade(answer).readings['がく'].streak,1);
  assert.equal(grade({...answer,assisted:true}).srsBox,0);
  const both = grade({ch:'学',type:'meaning',answered:true,isCorrect:true},answer,{...answer,isRetry:true});
  assert.equal(both.srsBox,1);
  assert.equal(both.readings['がく'].attempts,1);
  assert.equal(both.meaningStats.hits,1);
  const split = grade({ch:'学',type:'meaning',answered:true,isCorrect:false},answer);
  assert.equal(split.retrySkill,'meaning');
  assert.equal(split.readings['がく'].hits,1);
  const skipped = new Map(session.targetKanji.map(ch=>[ch,{ch,status:'learning',pending:true,
    firstChapterId:ch218.id,firstPartStart:adaptParts[0].start,nextReviewAt:100}]));
  const returned = buildPartQuizDeck({chapter:ch218,part:adaptParts[0],dict:store,kanjiStates:skipped,settings:{checkpointOnly:true}});
  assert.deepEqual(returned.targetKanji,session.targetKanji);
  for (const d of [deckP2,deck219,deckLater]) {
    const cp = checkpointSession(d,{quizSize:6,reviewQuota:10},new Map(),3);
    assert(cp.reviewKanji.length<=3);
    assert.deepEqual(cp.targetKanji,d.targetKanji);
    assert(cp.targetKanji.every(c => cp.questions.some(q=>q.targets?.includes(c) || (q.ch===c && q.type==='meaning'))));
  }
  console.log('✓ v17 checkpoint coverage, per-kanji grading, ambiguous answers, skips and SRS verified.');
  const testSettings = { quizSize: 10, testSkipJlpt: 0 };
  for (const quizSize of [6,10,16,0]) {
    const short = shortSession(deckP1, { quizSize }, new Map(), 0);
    assert(short.questions.length && (!quizSize || short.questions.length <= quizSize));
    const targets = short.questions.filter(q => q.source !== 'compound').map(q=>q.ch);
    assert.equal(new Set(targets).size,targets.length);
    const surfaces = short.questions.map(q=>q.word || (q.type === 'meaning' ? q.ch : q.transferWord));
    assert.equal(new Set(surfaces).size,surfaces.length);
    assert.deepEqual(new Set([...short.targetKanji, ...(short.deferred || [])]), new Set(deckP1.targetKanji));
    assert(short.questions.some(q => q.type === 'compound_typing'));
    assert(short.questions.every(q => q.source === 'compound' || short.targetKanji.includes(q.ch)));
  }
  const word = gradeWord({surface:'囲む', reading:'かこむ', ru:'окружать'}, 'reading', true, 1);
  const prefs = {};
  remember(prefs, word.surface, null, 100);
  assert(wordQueue(new Map([['a',word]]),prefs).every(t=>t.due>=600100));
  const partial = gradeWord(word,'reading','partial',101);
  assert.equal(partial.skills.reading.due,3600101);
  assert.equal(partial.skills.reading.streak,1);
  assert.equal(gapFor({...word,status:'known',original:'囲んで',sentence:'全員で囲んでいた。'}),'全員で＿＿いた。');
  assert.equal(gapFor({...word,sentence:'全員で囲む。'}),'');
  record(prefs,'meaning',true,new Date(2026,1,3));
  assert.equal(prefs.recallHistory['2026-2-3'].meaning.hits,1);
  const t = {s:'決意',r:'けつい',d:'a'};
  const plan = chapterPlan({paragraphs:[{t:[t,t,{...t,uncertain:true}]}]},
    {getEntry:()=>({ru:['решимость']})},new Map(),tok=>tok.d);
  assert.deepEqual([plan.total,plan.before,plan.after,plan.top[0].count],[2,'0.0','100.0',2]);
  const graded = gradeWord(word, 'meaning', false, 1);
  const tasks = wordQueue(new Map([['test', graded]]));
  assert.equal(tasks.length, 2);
  assert.equal(tasks.find(t => t.skill === 'reading').due, 86400001);
  assert.equal(tasks.find(t => t.skill === 'meaning').due, 600001);
  assert.equal(normalizeHiraganaAnswer('annai'), 'あんない');
  assert.equal(store.search('kenkyuushitsu').words[0].k[0], '研究室');
  const sample = tokenizeParagraphOffline('６人を囲んでいる', [], store, compiledIdioms, glossaryMap).t;
  assert.equal(sample.find(t => t.s === '人').r, 'にん');
  assert.equal(sample.at(-1).r, 'かこんでいる');
  assert.equal(grammarHint(sample.at(-1)).form, '囲む → 囲んで → 囲んでいる');
  const contextOf = (idx, surface) => {
    const para = ch218.paragraphs[idx - 1];
    const tIdx = para.t.findIndex(t => t.s === surface);
    const tok = para.t[tIdx];
    return analyzeWordContext({ para, tok, tIdx, entry: store.getEntry(tok.d), glossary:store.getGlossary(surface) });
  };
  assert.match(contextOf(21,'前').contextGlosses[0], /назад/);
  assert.match(contextOf(32,'神子').contextGlosses[0], /дар/);
  const q221 = JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-221.json'),'utf8'));
  const stepDeck = buildPartQuizDeck({ chapter:q221, part:computeAdaptiveChapterParts(q221,store.kanjiMap)[22],
    dict:store, settings:testSettings, kanjiStates:new Map() });
  const pace = stepDeck.groups.find(q => q.word === '一歩');
  assert.equal(pace.correct,'いっぽ');
  assert(!pace.acceptedReadings.includes('いちほ'));
  assert.equal(studyEvidence('上棟式','じょうとうしき',store),null);
  assert.equal(studyCard({surface:'上棟式',reading:'じょうとうしき'},store),null);
  assert(studyEvidence('研究棟','けんきゅうとう',store)?.row);
  assert(!studyEvidence('研究棟','けんきゅうむね',store));
  assert(studyEvidence('囲んでいる','かこんでいる',store)?.row);
  assert(!studyEvidence('一歩','いちほ',store));
  assert(studyEvidence('教室','きょうしつ',store)?.common);
  const waiting = new Map(Object.keys(store.novelHistory.kanji).slice(0,20).map(ch => [ch,{ ch, status:'learning', nextReviewAt:100 }]));
  assert.equal(buildSrsReviewDeck({dict:store, kanjiStates:waiting, limit:0, now:1}).totalDue,0);
  assert.equal(buildSrsReviewDeck({dict:store, kanjiStates:waiting, limit:0, now:101}).totalDue,20);
  const pairKeys = new Set(novelHistory.studyPairs.map(([w,r])=>w+'|'+r));
  for (const ch of Object.keys(novelHistory.kanji)) {
    const forms = collectKanjiWordForms(ch,null,store,999);
    for (const f of forms.outsideForms) {
      const e = store.getEntry(f.id);
      assert(e.spokenCandidate && e.j>=3 && f.tier===1 && e.k[0]===f.surface && e.r===f.wordReading);
      assert(!['literary','archaic'].includes(e.reg));
    }
    for (const f of forms.novelForms) assert(pairKeys.has(f.surface+'|'+f.wordReading));
  }
  assert(!studyEvidence('依然','いぜん',store));
  assert(studyEvidence('依然として','いぜんとして',store)?.row);
  const glasses = buildSrsReviewDeck({dict:store,kanjiStates:new Map([['鏡',{ch:'鏡',status:'learning'}]])});
  const whole = glasses.questions.find(q=>q.wholeOnly);
  assert(whole && whole.transferWord==='眼鏡' && whole.correct==='めがね');
  const result = scheduleCheckpoint({ch:'鏡'},checkpointObservations([{...whole,answered:true,isCorrect:true}],'鏡'),ctx17);
  assert(!result.updated.readings['めがね']);
  console.log('✓ v18 checked external forms and exact text readings against the study index.');
  // P0: independent evidence per word/reading/skill and delayed correction.
  const day = 86400000;
  const assess = (prev,q,step) => scheduleCheckpoint(prev,
    checkpointObservations([{answered:true,...q}],prev.ch),{studyStep:step, now:step*day}).updated;
  const miss = {type:'transfer_reading',ch:'首',transferWord:'首相',wordReading:'しゅしょう',
    correct:'しゅ',source:'srs',isCorrect:false};
  const failedReading = assess({ch:'首'},miss,1);
  const retryDeck = (state,now)=>buildSrsReviewDeck({dict:store,kanjiStates:new Map([[state.ch,state]]),studyStep:18,now});
  assert.equal(retryDeck(failedReading,day+1000).totalDue,0);
  const again = retryDeck(failedReading,day*2).questions[0];
  assert(again.exactRetry && again.transferWord==='首相' && again.correct==='しゅ');
  const other = assess(failedReading,{...miss,transferWord:'首輪',wordReading:'くびわ',correct:'くび',isCorrect:true},2);
  const meaning = {type:'meaning',ch:'首',transferWord:'首相',transferReading:'しゅしょう',
    correct:'премьер-министр',transferMeaning:'премьер-министр',isCorrect:true};
  const afterMeaning = assess(other,meaning,3);
  assert.equal(afterMeaning.status,'learning');
  assert.equal(afterMeaning.openReviews.length,1);
  assert.equal(assess(afterMeaning,{...again,isCorrect:true},4).openReviews.length,0);
  const two = assess(failedReading,{...meaning,isCorrect:false},2);
  assert.equal(two.openReviews.length,2);
  const remaining = assess(two,{...again,isCorrect:true},3);
  assert.equal(retryDeck(remaining,day*4).questions[0].type,'meaning');
  for (const isCorrect of [true,false]) {
    const aided = assess(failedReading,{...miss,isCorrect,assisted:true},2);
    assert.equal(aided.lapses,failedReading.lapses);
    assert.deepEqual(aided.readings,failedReading.readings);
    assert.deepEqual(aided.wordSkills,failedReading.wordSkills);
    assert.equal(aided.openReviews.length,1);
  }
  const glassesAgain = assess(result.updated,{...whole,isCorrect:true},6);
  assert.equal(glassesAgain.status,'learning');
  assert.equal(Object.values(glassesAgain.wordSkills)[0].hits,2);
  assert.equal(studyEvidence('選手','せんしゅ',store)?.gloss,'','No first-sense guess for ambiguous external words');
  {
    const mockEntry = {id:'mock-1',k:['仮語'],r:'かご',ru:['(спорт.)'],reg:'daily',c:1,spokenCandidate:1,j:3};
    const mockDict = {entries:[mockEntry],kanjiMap:store.kanjiMap,bySurface:new Map([['仮語',[mockEntry]]]),
      getEntry:id=>id==='mock-1'?mockEntry:null,novelHistory:{studyPairs:[['仮語','かご','mock-1',0,0,'','']]}};
    assert.equal(studyEvidence('仮語','かご',mockDict)?.gloss,'');
  }
  assert(!studyEvidence('共和国','・・・',store));
  assert.equal(studyEvidence('首相','しゅしょう',store)?.gloss,'премьер-министр');
  const localCard = {surface:'前',reading:'まえ',sentence:'子供の前で'};
  assert.equal(studyCard(localCard,store).ru,'перед, в присутствии');
  assert.equal(studyCard({...localCard,sentence:'半年ほど前'},store).ru,'назад, тому назад');
  assert.match(studyCard({surface:'目',reading:'め',sentence:'１枚目は'},store).ru,/порядковый/);
  for (const pair of ['敵方|てきがた','叩かれた|たたかれた','倒され|たおされ']) assert(pairKeys.has(pair),pair);
  console.log('✓ v19 P0 exact retries, neutral assistance, whole words, gloss and context');

  // P1.1. A single delayed word task survives a missed compound. Hints are neutral.
  {
    const {readScopeFor} = await import('../app/js/study-engine.js');
    const {sceneProbeHistory,checkpointRetryDelays} = await import('../app/js/practice.js');
    const unknown = {...vague,typedAnswer:'',unknown:true};
    const groupStates = magic.targets.map(ch=>assess({ch,srsBox:2,lapses:1},unknown,1));
    assert.equal(groupStates.flatMap(st=>st.openReviews).length,1);
    for (const st of groupStates) {
      assert.equal(st.lapses,1);
      assert.equal(st.srsBox,2);
      assert.deepEqual(st.readings,{});
    }
    const owner = groupStates[0];
    const saved = owner.openReviews[0];
    assert(saved.groupRetry && saved.wholeOnly && saved.partSource && !saved.transfer);
    assert.equal(saved.reading,'まほうだいがく');
    const delay = checkpointRetryDelays();
    assert.deepEqual([saved,{...saved,assisted:true},saved,saved,saved].map(o=>delay([o])),[6,6,6,24,48]);
    assert.equal(assess({ch:owner.ch},{...unknown,assisted:true},1).openReviews.length,0);
    const skipped = readScopeFor({[ch218.id]:{lockedParts:[adaptParts[0]]}});
    assert(!skipped.get(ch218.id).has(saved.partSource.p));
    const scope = readScopeFor({[ch218.id]:{completed:{0:{span:adaptParts[0]}}}});
    const viewed = readScopeFor({}, {[ch218.id]:{[saved.partSource.p]:true}});
    const scopedDeck = (st,readScope,includeExternalInCheckpoint=false,now=day*2) =>
      buildSrsReviewDeck({dict:store,kanjiStates:new Map([[st.ch,st]]),studyStep:18,now,
        settings:{readScope,includeExternalInCheckpoint}});
    assert.equal(scopedDeck(owner,scope,false,day+1000).totalDue,0);
    assert.equal(scopedDeck(owner,new Map()).totalDue,0);
    assert.equal(scopedDeck(owner,viewed).totalDue,1);
    const groupDeck = (first,now) => buildSrsReviewDeck({dict:store,studyStep:18,now,
      kanjiStates:new Map([first,...groupStates.slice(1)].map(st=>[st.ch,st])),
      settings:{readScope:scope,includeExternalInCheckpoint:false}});
    assert.equal(groupDeck(owner,day+1800000).totalDue,0);
    assert.equal(groupDeck(owner,day*2).totalDue,1);
    const replay = scopedDeck(owner,scope).questions[0];
    assert(replay.exactRetry && replay.wholeOnly && replay.groupRetry);
    assert.equal(replay.correct,'まほうだいがく');
    assert.equal(replay.transferWord,'魔法大学');
    const twice = assess(owner,{...replay,isCorrect:false},2);
    assert.equal(groupDeck(twice,2*day+1800000).totalDue,0);
    assert.equal(twice.lapses,1);
    assert.equal(twice.openReviews.length,1);
    const closed = assess(twice,{...replay,isCorrect:true},3);
    assert.equal(closed.openReviews.length,0);
    assert.deepEqual(closed.readings,{});
    assert.equal(scopedDeck(failedReading,scope).totalDue,0);
    assert.equal(scopedDeck(failedReading,scope,true).questions[0].transferWord,'首相');
    const partReviews = (st,readScope) => buildPartQuizDeck({chapter:ch218,part:adaptParts[5],dict:store,
      kanjiStates:new Map([[st.ch,st]]),now:2*day,studyStep:18,
      settings:{readScope,includeExternalInCheckpoint:false,checkpointOnly:true,reviewQuota:6}
    }).questions.filter(q=>q.exactRetry);
    assert.equal(partReviews(failedReading,scope).length,0);
    assert.equal(partReviews(owner,new Map()).length,0);
    assert.equal(partReviews(owner,scope)[0]?.transferWord,'魔法大学');
    const history = sceneProbeHistory({probedParagraphs:{[ch218.id]:[0]},sceneProbes:[
      {chapterId:ch218.id,pIdx:1},{chapterId:'other',pIdx:2}]},ch218.id);
    assert.deepEqual([...history],[0,1]);
    assert.equal(pickNextSceneProbeParagraph(ch218,ch218.paragraphs.length,new Set()),null);
    assert.equal(pickNextSceneProbeParagraph(ch218,0,new Set(ch218.paragraphs.keys())),null);
    console.log('✓ P1.1 whole-word retries, read scope, strict mode and no scene recycling');
  }

  // v20 P1 (06-11): short checkpoint, delayed reviews, kana-first metric, novel-only source, furigana & scene probes
  assert.equal(DEFAULT_SETTINGS.checkpointMode, 'short');
  assert.equal(DEFAULT_SETTINGS.includeExternalInCheckpoint, false);
  assert.equal(DEFAULT_SETTINGS.tryBeforeFurigana, true);

  const strictP1Deck = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[0],
    dict: store,
    kanjiStates: new Map(),
    settings: { ...DEFAULT_SETTINGS, checkpointOnly: true },
    studyStep: 1
  });
  assert(strictP1Deck.questions.length > 0 && strictP1Deck.questions.every((q) => q.fromNovel === true),
    'P1·09 strict novel-only deck must exclude all external words when includeExternalInCheckpoint is false');
  const shortP1 = checkpointSession(strictP1Deck, { ...DEFAULT_SETTINGS, checkpointMode: 'short' }, new Map(), 0);
  assert.equal(shortP1.mode, 'short');
  assert(shortP1.questions.length >= 1 && shortP1.questions.length <= 7, `P1·06 short checkpoint must be <=7 questions, got ${shortP1.questions.length}`);
  assert(shortP1.readingCount <= 3 && shortP1.reviewKanji.length <= 3 && shortP1.meaningCount <= 1);
  assert.deepEqual(shortP1.deferred, [], 'P1·06 short mode must not dump untested kanji into deferred pending debt');
  assert.equal(shortP1.targetKanji.length + shortP1.untested.length, strictP1Deck.targetKanji.length);
  assert.equal(shortP1.allPartTargets.length, strictP1Deck.targetKanji.length);
  const shortWords = shortP1.questions.map((q) => q.word || q.transferWord || q.ch);
  assert.equal(new Set(shortWords).size, shortWords.length, 'P1·06 short checkpoint must not repeat words');
  const hintCand = strictP1Deck.questions.find((q) => q.source === 'part' && q.type === 'transfer_reading' && q.transferWord);
  if (hintCand) {
    const hintedShort = checkpointSession(strictP1Deck, {
      ...DEFAULT_SETTINGS,
      checkpointMode: 'short',
      hints: { h1: { surface: hintCand.transferWord, count: 2, last: Date.now() } }
    }, new Map(), 0);
    assert(hintedShort.questions.some((q) => (q.word || q.transferWord) === hintCand.transferWord || q.targets?.includes(hintCand.ch) || q.ch === hintCand.ch),
      'P1·06 short checkpoint must prioritize recently looked-up word/kanji');
  }

  // P1·07 delayed review priority & 24h/48h retry delay
  const now20 = 100 * day;
  const pausedStates = new Map();
  const occ2 = extractPartKanjiOccurrences(ch218, adaptParts[2], store);
  const earlierPool = Object.entries(store.novelHistory.kanji)
    .filter(([kch, occs]) => !occ2.has(kch) && occs.some((o) => o[0] === 0 && o[1] < adaptParts[2].start)
      && store.novelHistory.studyPairs.some((sp) => sp[3] === 0 && sp[4] < adaptParts[2].start && sp[0].includes(kch) && sp[0].length >= 2))
    .slice(0, 15);
  assert(earlierPool.length >= 6);
  const errKanji = earlierPool[0][0];
  const errPair = store.novelHistory.studyPairs.find((sp) => sp[3] === 0 && sp[4] < adaptParts[2].start && sp[0].includes(errKanji) && sp[0].length >= 2);
  const errAl = alignWordReading(errPair[0], errPair[1], store.kanjiMap).find((a) => a.char === errKanji && a.matched);
  earlierPool.forEach(([kch], i) => {
    const isErr = i === 0 && errPair && errAl;
    const isOld = i === 1 || i === 2;
    pausedStates.set(kch, {
      ch: kch,
      status: 'learning',
      firstChapterId: ch218.id,
      firstPartStart: 0,
      srsBox: isOld ? 1 : 0,
      updatedAt: isOld ? now20 - 10 * day : now20 - 3600000,
      nextReviewAt: now20 - (isOld ? 7 * day : 1000),
      nextReviewStep: isOld ? 1 : 3,
      openReviews: isErr ? [{ word: errPair[0], wordReading: errPair[1], skill: 'reading', reading: katakanaToHiragana(errAl.matched), due: now20 - 3600000 }] : []
    });
  });
  const pausedDeck = buildPartQuizDeck({
    chapter: ch218,
    part: adaptParts[2],
    dict: store,
    kanjiStates: pausedStates,
    settings: { ...DEFAULT_SETTINGS, checkpointOnly: true, reviewQuota: 3 },
    studyStep: 5,
    now: now20
  });
  const pausedShort = checkpointSession(pausedDeck, { ...DEFAULT_SETTINGS, checkpointMode: 'short', reviewQuota: 3, now: now20 }, pausedStates, 5);
  assert(pausedShort.reviewKanji.length <= 3, 'P1·07 review cap must hold <=3 even after long pause');
  assert.equal(pausedShort.reviewKanji[0], earlierPool[0][0], 'P1·07 openReviews error must rank #1 in delayed reviews');
  assert(pausedShort.questions.every((q) => q.fromNovel === true), 'P1·09 paused checkpoint must stay strictly novel-only');
  const delayed48 = scheduleCheckpoint({ ch: '研' }, checkpointObservations([{
    type: 'transfer_reading', ch: '研', transferWord: '研究', wordReading: 'けんきゅう', correct: 'けん', fromNovel: true, answered: true, isCorrect: false
  }], '研'), { studyStep: 10, now: now20, retryDelayHours: 48 });
  assert.equal(delayed48.updated.openReviews[0].due, now20 + 48 * 3600000, 'P1·07 must respect 48h overflow retry delay');
  assert.equal(delayed48.updated.readings['けん']?.streak || 0, 0, 'P1·08 miss must never increment reading streak');

  // P1·08 independent kanaRecognized tracking
  const kanaPrefs = {};
  record(kanaPrefs, 'kanaRecognized', true, new Date(2026, 3, 2));
  record(kanaPrefs, 'kanaRecognized', false, new Date(2026, 3, 2));
  assert.deepEqual(kanaPrefs.recallHistory['2026-4-2'].kanaRecognized, { total: 2, hits: 1, partial: 0 });
  assert.equal(kanaPrefs.recallHistory['2026-4-2'].reading, undefined);

  // P1·09 read-so-far leakage check (same chapter earlier part allowed; later chapter excluded in SRS)
  const earlierWordRow = store.novelHistory.studyPairs.find((r) => r[3] === 0 && r[4] >= adaptParts[0].start && r[4] < adaptParts[1].start && r[0].length >= 2 && !r[0].includes('々'));
  if (earlierWordRow) {
    const chKanji = extractKanjiChars(earlierWordRow[0])[0];
    if (chKanji) {
      const fSoFar = collectKanjiWordForms(chKanji, null, store, 0, { allowExternal: false, maxPara: adaptParts[1].start });
      assert.equal(fSoFar.outsideForms.length, 0, 'P1·09 allowExternal:false must produce 0 outsideForms');
      const pairMinPara = new Map();
      for (const sp of store.novelHistory.studyPairs) {
        const prevMin = pairMinPara.get(`${sp[3]}:${sp[0]}`);
        if (prevMin === undefined || sp[4] < prevMin) pairMinPara.set(`${sp[3]}:${sp[0]}`, sp[4]);
      }
      for (const nf of fSoFar.novelForms) {
        const idx0 = store.novelHistory.studyPairs.find((sp) => sp[0] === nf.surface && sp[1] === nf.wordReading);
        if (idx0) assert(idx0[3] < 0 || pairMinPara.get(`0:${nf.surface}`) < adaptParts[1].start,
          `P1·09 novelForm ${nf.surface} leaked from paragraph >= ${adaptParts[1].start}`);
      }
    }
  }
  const srsStrict = buildSrsReviewDeck({
    dict: store,
    kanjiStates: pausedStates,
    limit: 6,
    studyStep: 5,
    settings: { ...DEFAULT_SETTINGS, lastChapterId: 'mt-218', includeExternalInCheckpoint: false },
    now: now20
  });
  assert(srsStrict.questions.length > 0 && srsStrict.questions.every((q) => q.fromNovel === true),
    'P1·09 standalone SRS with includeExternalInCheckpoint:false must strictly use read novel words');
  for (const q of srsStrict.questions) {
    const w = q.word || q.transferWord;
    const chOccs = store.novelHistory.studyPairs.filter((sp) => sp[0] === w);
    if (chOccs.length) assert(chOccs.some((sp) => sp[3] === 0), `P1·09 SRS leaked future-chapter word ${w}`);
  }

  // P1·10 selectFuriganaProbes & P1·11 scene probe helpers
  const probeSet = selectFuriganaProbes([
    { s: '研究' }, { s: '魔法' }, { s: '研究' }, { s: '大学' }, { s: '教室' }, { s: '先生' }
  ], {
    max: 3,
    isEligible: (tok) => Boolean(tok.s),
    priorityOf: (tok) => ({ 研究: 10, 魔法: 100, 大学: 60, 教室: 40, 先生: 5 }[tok.s] || 0)
  });
  assert.deepEqual([...probeSet].sort((a, b) => a - b), [1, 3, 4], 'P1·10 selectFuriganaProbes must deduplicate and pick top 3 by priority');
  const pickedScene = pickNextSceneProbeParagraph(ch218, 0, new Set());
  assert(pickedScene && pickedScene.text.length >= 10, 'P1·11 pickNextSceneProbeParagraph must find a readable paragraph');
  const nextScene = pickNextSceneProbeParagraph(ch218, pickedScene.pIdx + 1, new Set([pickedScene.pIdx]));
  assert(nextScene && nextScene.pIdx !== pickedScene.pIdx, 'P1·11 must advance past used paragraphs');
  const nowProbe = new Date(2026, 5, 10);
  const probeSummary = summarizeSceneProbes([
    { day: '2026-6-9', score: 1, causes: ['Чтение кандзи'] },
    { day: '2026-6-10', score: 2, causes: ['Чтение кандзи', 'Всё ясно'] }
  ], nowProbe);
  assert.deepEqual({ count: probeSummary.count, avgScore: probeSummary.avgScore, topCause: probeSummary.topCause, todayDone: probeSummary.todayDone },
    { count: 2, avgScore: 1.5, topCause: 'Чтение кандзи', todayDone: 1 });
  console.log('✓ v20 P1 (06-11) short checkpoint, delayed reviews, kana-first, novel-only source, furigana & scene probes verified.');

  // v21.3 — contextual readings and old records from the reader.
  {
    const {applyReadingReviews,automaticReadingWarning} = await import('../app/js/study-engine.js');
    const occurrences = store.novelHistory.reviewed.filter(r=>r.word==='傍');
    assert.equal(occurrences.length,9);
    assert.equal(occurrences.filter(r=>r.reading==='そば').length,8);
    assert.equal(occurrences.find(r=>r.phrase.includes('傍から見')).reading,'はた');
    const para = ch218.paragraphs[263];
    const tok = para.t.find(t=>t.s==='傍');
    assert.equal(tok.r,'そば');
    assert.equal(automaticReadingWarning(tok,store),'');
    assert(automaticReadingWarning({s:'傍',r:'はた'},store));
    assert.equal(automaticReadingWarning({s:'傍',r:'はた',author:true},store),'');
    assert.equal(studyCard({surface:'傍',reading:'はた'},store),null);
    assert(studyCard({surface:'傍',reading:'はた',sentence:'傍から見ていると'},store));
    assert.equal(store.getEntry(tok.d).r,'そば');
    assert.equal(studyEvidence('傍','そば',store).gloss,'рядом, возле');
    const saved = {surface:'傍',reading:'はた',id:'2867582',chapterId:ch218.id,pIdx:263,
      sentence:para.t.map(t=>t.s).join(''),skills:{reading:{reps:3}},status:'learning'};
    const words = new Map([[saved.id,saved]]);
    const old = {word:'傍',wordReading:'はた',reading:'はた',skill:'reading',phrase:'ずっと俺の傍にいてくれた',due:1};
    const states = new Map([['傍',{openReviews:[old]}]]);
    const aliases = applyReadingReviews(words,states,store);
    assert.equal(aliases.get('傍|そば'),saved.id);
    assert.equal(words.get(saved.id).reading,'そば');
    assert.equal(words.get(saved.id).skills.reading.reps,3);
    assert.equal(states.get('傍').openReviews[0].reading,'そば');
    for (const [word,r] of [['隙','すき'],['夜中','よなか'],['物心','ものごころ'],['右腕','みぎうで'],['３日','みっか'],['間','あいだ'],['間','ま'],['側','がわ'],['側','そば'],['印','いん'],['下','もと'],['仇','かたき']])
      assert(studyEvidence(word,r,store)?.row,word+' '+r);
    console.log('✓ v21.3 contextual readings, exact sources and saved reviews');
  }
  // v21.8 — position-aware lookups, not inferred failures.
  {
    const {readingHelp,lookupPosition,priorLookups,readingContrasts,frequentInNovel}=await import('../app/js/context-helper.js');
    const pos=(chapterId,pIdx,word)=>{
      const c=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters',chapterId+'.json'),'utf8'));
      const para=c.paragraphs[pIdx], tIdx=para.t.findIndex(t=>t.s===word);
      assert(tIdx>=0);
      return lookupPosition(chapterId,pIdx,tIdx,para,store.getEntry(para.t[tIdx].d));
    };
    const a=pos('mt-218',258,'赴く'), b=pos('mt-218',424,'赴き');
    const c=pos('mt-219',1,'赴く'), f=pos('mt-235',156,'赴く');
    assert.equal(a.wordKey,b.wordKey);
    assert.equal(b.reading,'おもむき');
    assert.equal(frequentInNovel,15);
    const log=[makeStudyEvent({kind:'lookup',word:'赴く',wordKey:c.wordKey,chapterId:'mt-218'})];
    assert.deepEqual(priorLookups(log,a),{previous:null,samePlace:false,places:1});
    for (const kind of ['probe_reveal','lookup','lookup']) {
      const {samePlace,places}=priorLookups(log,a);
      log.push(makeStudyEvent({...a,kind,samePlace,places}));
    }
    assert.deepEqual(log.slice(1).map(e=>[e.samePlace,e.places]),[[false,1],[true,1],[true,1]]);
    assert.equal(priorLookups(log,a).previous,null);
    assert.equal(priorLookups(log,{...a,tIdx:99,localExample:'other'}).previous,null);
    const second=priorLookups(log,b);
    assert.equal(second.places,2);
    assert.equal(second.previous.localExample,a.localExample);
    log.push(makeStudyEvent({...b,kind:'lookup'}));
    const help=readingHelp(c,priorLookups(log,c),{counts:{total:17}});
    assert.match(help.advice,/чтение/);
    assert.equal(help.previous.word,'赴き');
    assert.deepEqual(help.compare[1].map(([k])=>k.split('|')[1]),['行く','向かう','赴く']);
    assert(!help.familiar);
    const words=new Map([['1578850',{status:'known',surface:'行く',reading:'いく'}]]);
    assert.equal(readingHelp(c,second,{words}).familiar,'行く');
    const shift=readingHelp(f,priorLookups(log,f),{});
    assert(!shift.compare);
    assert.match(shift.note,/любопытство/);
    for (const status of ['known','ignore']) assert.equal(readingHelp(c,second,{status}),null);
    assert.equal(readingHelp(c,second,{blocked:true}),null);
    const other={...a,wordKey:'test|家|いえ',word:'家'};
    assert.equal(readingHelp(other,{}, {counts:{total:14}}),null);
    assert(readingHelp(other,{}, {counts:{total:15}}).advice);
    assert.match(readingHelp(other,{}, {daily:true,meaning:'дом'}).advice,/смысл/);
    assert.equal(readingHelp(other,{}, {daily:true}),null);
    // The first catalogue, checked by hand in v21.8. Later groups may be added, reworded or dropped,
    // these words must keep comparing with each other. verify-contrasts.mjs checks every other row.
    for (const own of [
      ['1578850|行く|いく','1604800|向かう|むかう','1498190|赴く|おもむく'],
      ['1221270|帰る|かえる','1535880|戻る|もどる'],
      ['1259290|見る|みる','1259140|見える|みえる'],
      ['1589350|思う|おもう','1281020|考える|かんがえる'],
      ['1587040|言う|いう','1562350|話す|はなす','1441870|伝える|つたえる']
    ]) for (const key of own) {
      const shown=readingContrasts.find(([,items])=>items.some(([k])=>k===key));
      assert(own.every(k=>shown?.[1].some(([x])=>x===k)),'Original comparison lost: '+key);
    }
    // A word may sit in several groups, so count it once.
    const keys=[...new Set(readingContrasts.flatMap(([,items])=>items.map(([k])=>k)))];
    // 500 words on 23.12.2026, still under review. A few may go, a lost block of the catalogue may not.
    assert(keys.length>=450,'Contrast catalogue shrank to '+keys.length+' words');
    const index=readGzipJson(path.join(DIST,'data/word-positions.json.gz'));
    assert(keys.every(key=>index[key]?.length));
    const hanGroups=Object.entries(index).filter(([key])=>/\p{Script=Han}/u.test(key.split('|')[1]));
    const frequent=hanGroups.filter(([,positions])=>positions.length>=frequentInNovel);
    const {automaticReadingWarning}=await import('../app/js/study-engine.js');
    let coverage=0;
    const chapters=manifest.chapters.map(c=>JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters',c.id+'.json'),'utf8')));
    for (const key of keys) for (const [ci,p,t] of index[key]) {
      const chapter=chapters[ci], para=chapter.paragraphs[p], tok=para.t[t], entry=store.getEntry(tok.d);
      const blocked=tok.author || tok.idm!==undefined || store.getGlossary(tok.g || tok.s) || automaticReadingWarning(tok,store);
      if (readingHelp(lookupPosition(chapter.id,p,t,para,entry),{},{blocked})?.compare) coverage++;
    }
    assert(coverage>0);
    console.log('  Contrast words:',keys.length,'candidates:',coverage,'frequent groups:',frequent.length,'of',hanGroups.length);
    console.log('✓ v21.8 repeated taps, prior examples, contrasts, recommendations and overrides');
  }

  // v21.10 — split words, phrase hints and pauses for misleading fragments.
  {
    const {lookupWordCard}=await import('../app/js/study-engine.js');
    const {readingPreview,selectedSense:pick}=await import('../app/js/context-helper.js');
    const {paragraphs}=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-219.json'),'utf8'));
    const word=(p,s)=>{const t=paragraphs[p].t.find(t=>t.s===s);assert(t,p+' '+s);return t;};
    assert.match(word(114,'藪蛇').reviewSense,/хуже/);
    assert.equal(word(114,'藪蛇').r,'やぶへび');
    assert.match(word(69,'筆頭').reviewSense,/главная/);
    assert.equal(word(161,'抱か').r,'だか');
    assert.equal(word(414,'我').r,'われ');
    const compounds=JSON.parse(fs.readFileSync(path.join(ROOT,'sources/compounds.json'),'utf8'));
    for (const c of compounds) assert(/^[ぁ-ゖー]+$/.test(c.r) && /[а-яё]/i.test(c.ru) && store.getEntry(c.id),c.s);
    let hints=0;
    for (const [pIdx,para] of paragraphs.entries()) for (const [tIdx,tok] of para.t.entries()) {
      if (!tok.hint) continue;
      hints++;
      const entry=store.getEntry(tok.d), args={tok,entry,para,tIdx,pIdx,chapterId:'mt-219',id:tok.d};
      const ctx=analyzeWordContext(args);
      assert.equal(pick(ctx,entry),'');
      assert.deepEqual(readingPreview(ctx,entry,tok,para,tIdx).lines,[tok.hint]);
      assert(!lookupWordCard(args,store)?.ru,'Phrase hint became an answer: '+tok.s);
    }
    assert(hints>30);
    const hair=paragraphs[191], at=hair.t.findIndex(t=>t.s==='後ろ髪');
    const saved=lookupWordCard({id:hair.t[at].d,tok:hair.t[at],entry:store.getEntry(hair.t[at].d),para:hair,tIdx:at,pIdx:191,chapterId:'mt-219'},store);
    assert(saved.phraseHint && studyCard(saved,store).ru==='' && studyCard(saved,store).reading==='うしろがみ');
    const paused=store.novelHistory.superseded;
    assert(paused.some(o=>o.chapterId==='mt-219' && o.p===114 && o.word==='藪'));
    assert(!paused.some(o=>o.word==='冒険'),'Transparent parts stay in study');
    console.log('✓ v21.10 joined words, phrase hints and paused fragments',compounds.length,hints);
  }

  // v21.11 — opened words wait a day, fresh misses lead, the checkpoint is bounded.
  {
    const {openedReviewState,nextStudyDay,openedRecently,noteOpened,viewedPostponed,postponedToSave,CHECKPOINT_MAX}=await import('../app/js/practice.js');
    const now=new Date(2026,11,22,13,0).getTime(), hour=3600000, day=24*hour;
    assert.equal(nextStudyDay(now),new Date(2026,11,23,4,0).getTime());
    assert.equal(nextStudyDay(new Date(2026,11,23,1,0).getTime()),new Date(2026,11,23,9,0).getTime());
    const plain=checkpointSession(deckP1,{checkpointMode:'full',now},new Map(),0);
    assert(plain.questions.length<=CHECKPOINT_MAX && plain.questions.length>=5);
    assert.deepEqual(plain.postponed,[]);
    assert(plain.targetKanji.every(c=>plain.questions.some(q=>q.targets?.includes(c) || q.ch===c)));

    const hints={x:{surface:'魔法大学',form:'魔法大学',count:1,last:now-hour}};
    assert(openedRecently({hints},'魔法大学',now) && !openedRecently({hints},'魔法大学',now+12*hour) && !openedRecently({hints},'大学',now));
    const marks={};
    noteOpened(marks,['城塞'],now);
    assert(openedRecently(marks,'城塞',now+11*hour) && !openedRecently(marks,'城塞',now+12*hour));
    noteOpened(marks,['夢'],now+13*hour);
    assert.deepEqual(Object.keys(marks.openedWords),['夢']);
    const cut=checkpointSession(deckP1,{checkpointMode:'full',now,hints},new Map(),0);
    assert.deepEqual(new Set(cut.postponed.map(x=>x.ch)),new Set('魔法大学'));
    assert.equal(cut.postponed.filter(x=>x.review).length,1,'One word, one task');
    assert(cut.questions.every(q=>![...'魔法大学'].some(c=>q.targets?.includes(c) || q.ch===c)));
    assert(!cut.targetKanji.some(c=>'魔法大学'.includes(c)));
    // The other session kinds keep their previous rules.
    assert.equal(checkpointSession(deckP1,{checkpointMode:'short',now,hints},new Map(),0).postponed,undefined);

    assert.deepEqual(checkpointSession(deckP1,{checkpointMode:'full',now,recentAnswers:{'k:魔':now+hour}},new Map(),0).postponed,[]);
    assert.equal(postponedToSave(cut.postponed,new Map()).length,4);
    assert.equal(postponedToSave(cut.postponed,new Map([['法',{status:'known'}]])).length,0,'A compound is never split');
    assert.equal(postponedToSave(cut.postponed,new Map([['魔',{status:'learning',openReviews:[{}]}]])).length,0);
    const two=[{t:[{s:'魔法大学'}]},{t:[{s:'魔法大学'}]}];
    assert.equal(viewedPostponed(cut.postponed,two,{start:0,end:2},{1:true})[0].review.partSource.p,1);
    assert.equal(viewedPostponed(cut.postponed,two,{start:0,end:2},{}).length,0);
    // The next day the same word comes back exactly, answered without help.
    const states=new Map(cut.postponed.map(item=>[item.ch,{ch:item.ch,status:'learning',
      ...openedReviewState(item,{chapterId:ch218.id,partStart:adaptParts[0].start,now})}]));
    const deckAt=at=>buildPartQuizDeck({chapter:ch218,part:adaptParts[1],dict:store,kanjiStates:states,now:at,
      settings:{checkpointOnly:true,reviewQuota:6,readScope:new Map([[ch218.id,new Set(Array.from({length:adaptParts[1].end},(_,i)=>i))]])}});
    assert.deepEqual(deckAt(now+hour).reviewKanji,[]);
    assert(!buildPartQuizDeck({chapter:ch218,part:adaptParts[0],dict:store,kanjiStates:states,now:now+day,
      settings:{checkpointOnly:true}}).targetKanji.some(c=>'魔法大学'.includes(c)),'Retaking the part must not duplicate a waiting word');
    const next=checkpointSession(deckAt(now+day),{checkpointMode:'full',now:now+day,hints},states,1);
    const again=next.questions.filter(q=>q.source==='srs' && q.exactRetry);
    assert.equal(again.length,1);
    assert.equal(again[0].transferWord,'魔法大学');
    assert.equal(again[0].correct,'まほうだいがく');
    const owner=again[0].ch;
    const passed=scheduleCheckpoint(states.get(owner),checkpointObservations([{...again[0],answered:true,isCorrect:true}],owner),
      {studyStep:2,now:now+day}).updated;
    assert.deepEqual(passed.openReviews,[]);
    assert(!passed.pending);

    // Order: fresh misses before a week-old backlog, which returns only with its text.
    const old=new Map(), at=now+day;
    const inPart=new Set(ch218.paragraphs.slice(adaptParts[1].start,adaptParts[1].end).flatMap(p=>[...p.t.map(t=>t.s).join('')]));
    for (const c of deckP1.targetKanji) old.set(c,{ch:c,status:'learning',lapses:9,reps:1,firstChapterId:ch218.id,
      firstPartStart:adaptParts[0].start,nextReviewAt:at-8*day,updatedAt:at-9*day});
    const back=buildPartQuizDeck({chapter:ch218,part:adaptParts[1],dict:store,kanjiStates:old,now:at,settings:{checkpointOnly:true,reviewQuota:6}});
    assert(back.reviewKanji.every(c=>inPart.has(c)),'Backlog is not forced');
    const away=deckP1.targetKanji.find(c=>!inPart.has(c));
    old.set(away,{...old.get(away),nextReviewAt:at-hour});
    assert(buildPartQuizDeck({chapter:ch218,part:adaptParts[1],dict:store,kanjiStates:old,now:at,
      settings:{checkpointOnly:true,reviewQuota:6}}).reviewKanji.includes(away));

    const {readingPreview,selectedSense:pick}=await import('../app/js/context-helper.js');
    for (const [id,re] of [['1419950',/этап/],['1241750',/логик/],['1310450',/содержание/]]) {
      const e=store.getEntry(id);
      assert.match(pick(null,e) || readingPreview(null,e).lines[0],re);
    }
    const p219=computeAdaptiveChapterParts(ch219,kanjiPayload.kanji,new Map(),null,{targetNewKanji:11,skipJlpt:0});
    for (const part of p219) {
      const toks=ch219.paragraphs.slice(part.start,part.end).flatMap(p=>p.t);
      const hinted=new Set(toks.filter(t=>t.hint).map(t=>t.s));
      for (const t of toks) if (!t.hint) hinted.delete(t.s);
      if (!hinted.size) continue;
      const deck=buildPartQuizDeck({chapter:ch219,part,dict:store,kanjiStates:new Map(),settings:{checkpointOnly:true,reviewQuota:0}});
      assert(!deck.questions.some(q=>q.type==='meaning' && hinted.has(q.transferWord)),'Literal meaning asked: '+[...hinted]);
    }
    const {paragraphs}=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-219.json'),'utf8'));
    for (const r of JSON.parse(fs.readFileSync(path.join(ROOT,'sources/idiom-rejects.json'),'utf8'))) {
      const para=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-'+r.ep+'.json'),'utf8')).paragraphs[r.p];
      assert(!para.idioms?.some(x=>x.expr===r.expr) && !para.t.some(t=>t.hint?.startsWith(r.expr+' ·')),'Rejected idiom '+r.expr);
    }
    assert.match(paragraphs[191].t.find(t=>t.s==='後ろ髪').hint,/тяжёлым сердцем/);
    assert(store.novelHistory.superseded.some(o=>o.p===191 && o.word==='後ろ髪'));
    console.log('✓ v21.11 opened words tomorrow, fresh misses first, bounded checkpoint, idiom hints');
  }

  // v21.12 — three corrected places keep or refuse their cards on purpose.
  {
    const {lookupWordCard,applyReadingReviews}=await import('../app/js/study-engine.js');
    const {readingPreview,occurrenceKey}=await import('../app/js/context-helper.js');
    const place=(chapterId,pIdx,s)=>{
      const para=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters',chapterId+'.json'),'utf8')).paragraphs[pIdx];
      const tIdx=para.t.findIndex(t=>t.s===s), tok=para.t[tIdx];
      assert(tok && para.t.filter(t=>t.s===s).length===1,chapterId+' '+pIdx+' '+s);
      const entry=store.getEntry(tok.d), args={id:tok.d,tok,entry,chapterId,pIdx,para,tIdx};
      return {tok,entry,para,tIdx,card:lookupWordCard(args,store)};
    };
    for (const [p,s,reading,ru,key] of [
      [124,'その上','そのうえ','к тому же, вдобавок','1006880|その上|そのうえ'],
      [379,'察した','さっした','почувствовать, догадаться','1298740|察する|さっする']
    ]) {
      const {tok,entry,card}=place('mt-219',p,s);
      assert.equal(occurrenceKey(tok,entry),key);
      assert.deepEqual([card.reading,card.ru],[reading,ru]);
      // A saved card also survives the corrections applied when the app opens.
      const words=new Map([[card.id,card]]);
      applyReadingReviews(words,new Map(),store);
      const saved=words.get(card.id);
      assert.deepEqual([saved.reading,studyCard(saved,store)?.ru],[reading,ru],s+' fell out of review');
    }
    // あれ of 戦うのであれば is grammar. As a card it would ask «あれ = быть», and あれ alone means «то».
    const {tok,entry,para,tIdx,card}=place('mt-220',400,'あれ');
    assert.deepEqual([tok.d,tok.b,tok.reviewSense,card],['ov-115','ある',undefined,null]);
    assert.deepEqual(readingPreview(analyzeWordContext({tok,entry,para,tIdx}),entry,tok,para,tIdx),
      {label:'Часть выражения',lines:[tok.hint]});
    assert.match(tok.hint,/^であれば · .*если/);
    assert(!store.novelHistory.reviewed.some(r=>r.chapter===2 && r.p===400 && r.word==='あれ'));
    console.log('✓ v21.12 corrected その上, 察した and あれ');
  }

  // v21.7 — compare every indexed position against an independent scan.
  {
    const {readingPreview,selectedSense:pick}=await import('../app/js/context-helper.js');
    const counts={all:[0,0,0,0],second:[0,0,0,0]};
    let reviewed=0;
    for (const {id} of manifest.chapters) {
      const {paragraphs}=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters',id+'.json'),'utf8'));
      for (const [pIdx,para] of paragraphs.entries()) for (const [tIdx,tok] of para.t.entries()) {
        const entry=store.getEntry(tok.d);
        if (!entry || tok.p || store.getGlossary(tok.g||tok.s) || !/[一-龯]/u.test(tok.s)) continue;
        const ctx=analyzeWordContext({tok,entry,para,tIdx,idiom:tok.idm===undefined?null:store.getIdiom(tok.idm)});
        const sense=pick(ctx,entry);
        const preview=readingPreview(ctx,entry,tok,para,tIdx);
        if (['1281170','1532710','1473210','1226620'].includes(tok.d)) {
          assert.ok(tok.reviewSense && sense===tok.reviewSense && !preview,id+' '+pIdx+' '+tok.s);
          reviewed++;
          if(id==='mt-219'&&pIdx===49) assert.match(sense,/колебаться/);
          if(id==='mt-233'&&pIdx===228) assert.match(sense,/заблудиться/);
        }
        const bucket=sense?0:!preview?3:preview.label.startsWith('Вероятный')?1:2;
        counts.all[bucket]++;
        if (id==='mt-219') counts.second[bucket]++;
      }
    }
    assert.equal(reviewed,54);
    assert.equal(counts.second[3],0,'No missing reading glosses on linked kanji words in mt-219');
    const ambiguous={ru:['отказ','{～する} отказывать']};
    assert.deepEqual(readingPreview(null,ambiguous,{}, {t:[{},{s:'された'}]},0).lines,['отказывать']);
    assert.equal(pick(null,ambiguous),'');
    assert.equal(readingPreview(null,{ru:['(см.) けいけんか','(разг.)']}),null);
    assert.deepEqual(readingPreview(null,{ru:['1) один','2) два','3) три','4) четыре']}).lines,['один','два','три']);
    console.log('v21.9 selected / likely / dictionary / unavailable',counts);
    const {occurrenceCounts,selectedSense}=await import('../app/js/context-helper.js');
    const {lookupWordCard}=await import('../app/js/study-engine.js');
    const positions=readGzipJson(path.join(DIST,'data/word-positions.json.gz'));
    const history={...novelHistory,positions};
    const seen=new Map();
    const uses=[];
    for (const [ci,c] of manifest.chapters.entries()) {
      const chapter=JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters',c.id+'.json'),'utf8'));
      for (const [pIdx,para] of chapter.paragraphs.entries()) for (const [tIdx,tok] of para.t.entries()) {
        const entry=store.getEntry(tok.d);
        if (tok.p || tok.uncertain || !entry || !tok.s || (tok.b && !tok.r)) continue;
        const r=katakanaToHiragana((tok.b ? entry.r : tok.r || entry.r) || '');
        if (!/^[ぁ-ゖー]+$/.test(r)) continue;
        const key=[tok.d,tok.b || tok.s,r].join('|');
        const n=seen.get(key) || 0;
        assert.deepEqual(positions[key]?.[n],[ci,pIdx,tIdx],key);
        seen.set(key,n+1);
        if (tok.d==='1498190') {
          const stats=occurrenceCounts(history,tok,entry,c.id,pIdx,tIdx);
          assert.deepEqual(stats,{earlier:uses.length,total:17,chapters:32});
          assert.equal(occurrenceCounts(history,tok,entry,'imported',0,0),null);
          assert.equal(occurrenceCounts(history,{...tok,uncertain:true},entry,c.id,pIdx,tIdx),null);
          const card=lookupWordCard({tok,entry,para,pIdx,tIdx,chapterId:c.id,id:tok.d},store);
          assert.equal(card.reading,tok.r);
          assert.equal(studyCard(card,store).ru,card.ru);
          assert(card.ru,JSON.stringify([ci,pIdx,tok]));
          uses.push(card);
        }
      }
    }
    assert.equal(seen.size,Object.keys(positions).length);
    for (const [key,n] of seen) assert.equal(positions[key].length,n,key);
    assert.equal(uses.length,17);
    const example=ch218.paragraphs[168];
    // Several dictionary meanings and none chosen: only the reading is asked. The book has a chosen
    // meaning here since review-218.json, so the case is made from the same word without it.
    const token={...example.t[5],reviewSense:undefined};
    assert.equal(token.s,'出会い');
    assert(store.getEntry(token.d).ru.length>1);
    const unresolved=lookupWordCard({id:token.d,tok:token,para:example,pIdx:168,tIdx:5,
      chapterId:ch218.id,entry:store.getEntry(token.d)},store);
    assert.equal(unresolved.ru,'');
    assert.deepEqual(wordQueue([studyCard(unresolved,store)]).map(t=>t.skill),['reading']);
    const oldSingle={id:'1155980',surface:'囲んでいる',reading:'かこんでいる',
      sentence:'テーブルを囲んでいる。',fromLookup:true,sceneSense:''};
    assert.match(studyCard(oldSingle,store).ru,/окружать/);
    assert.equal(uses[1].reading,'おもむき');
    assert.match(uses[2].ru,/командировку/);
    assert.match(uses[10].ru,/любопытство/);
    const legacy={surface:'赴く',reading:'おもむく',ru:'(разг.)',skills:{reading:{reps:3}}};
    assert.equal(studyCard(legacy,store).ru,'');
    assert.equal(studyCard({...legacy,customSense:true,ru:'свой'},store).ru,'свой');
    const {mergeLookupWord}=await import('../app/js/study-engine.js');
    const old={...legacy,id:uses[2].id,status:'learning'};
    const repaired=mergeLookupWord(old,uses[2]);
    assert.equal(repaired.sentence,uses[2].sentence);
    assert.equal(repaired.skills.reading.reps,3);
    assert.equal(mergeLookupWord(repaired,uses[2]),repaired);
    for (const change of [{customSense:true},{status:'known'},{status:'ignore'},{sentence:'赴く'}]) {
      const locked={...old,...change};
      assert.equal(mergeLookupWord(locked,uses[2]),locked);
    }
    assert.equal(legacy.skills.reading.reps,3);
    assert.equal(selectedSense(null,{ru:['(разг.)']}),'');
    assert.equal(selectedSense(null,{ru:['первый','второй']}),'');
    const e={id:'test',r:'ほう'}, t={s:'方',r:'ほう'};
    const mock={chapters:[{id:'a'}],positions:{'test|方|ほう':[[0,0,0],[0,0,2]]}};
    assert.equal(occurrenceCounts(mock,t,e,'a',0,2).earlier,1);
    assert.equal(occurrenceCounts(mock,{...t,r:'かた'},e,'a',0,2),null);
    assert.equal(occurrenceCounts(mock,t,{...e,id:'other'},'a',0,2),null);
    assert.equal(occurrenceCounts({},t,e,'a',0,2),null);
    console.log('✓ v21.7 positions, contextual answers and legacy safety',seen.size);
  }

  // v21.6 — the ceiling applies to both modes but never changes independent SRS.
  {
    assert.equal(DEFAULT_SETTINGS.adaptiveLoad,true);
    const samples = [...'空山川火土水'];
    const toy = {paragraphs:samples.map(s=>({t:[{s:s.repeat(25)}]}))};
    const opts = {adaptiveLoad:true,targetNewKanji:1,minParas:1,maxParas:1,lookahead:0};
    const split = (progress=null, extra={}, chapter=toy) =>
      computeAdaptiveChapterParts(chapter,store.kanjiMap,new Map(),progress,{...opts,maxParas:3,...extra});
    const original = split(null,{adaptiveLoad:false});
    const joined = split();
    assert(joined.length<original.length && joined[0].merged);
    assert.equal(joined[0].start,0);
    assert.equal(joined[0].end,2);
    assert.deepEqual(joined[0].newKanji,['空','山']);
    const saved = {lockedParts:[{start:0,end:1}]};
    const frozen = split(saved,{draftSpan:{start:1,end:2}});
    assert.deepEqual(frozen.slice(0,2).map(p=>[p.start,p.end]),[[0,1],[1,2]]);
    assert.equal(saved.lockedParts.length,1);
    assert(frozen[0].locked && !frozen[1].locked);
    assert(!split(null,{maxParas:1}).some(part=>part.merged));
    assert(!split(null,{}, {paragraphs:['空山','川火','土水','星海'].map(s=>({t:[{s}]}))})[0].merged);
    assert(!split(null,{}, {paragraphs:['空'.repeat(180),'山','川','火'].map(s=>({t:[{s}]}))})[0].merged);
    for (const parts of [joined,original,frozen]) {
      for (let i=0;i<parts.length;i++) {
        assert.equal(parts[i].index,i);
        assert.equal(parts[i].start,parts[i-1]?.end ?? 0);
      }
      assert.equal(parts.at(-1).end,samples.length);
    }
    const reviewKanji=samples.slice(0,3);
    const minimal = {targetKanji:[],reviewKanji,questions:reviewKanji.map(ch=>({
      ch,transferWord:ch,type:'transfer_reading',source:'srs',fromNovel:true,correct:'あ'
    }))};
    for (const checkpointMode of ['short','full']) {
      const make=(partChars,reviewQuota,adaptiveLoad=true)=>checkpointSession(
        {...minimal,partChars},{checkpointMode,reviewQuota,adaptiveLoad});
      for(const [size,limit] of [[70,1],[199,1],[200,2],[349,2],[350,3],[660,3]]) {
        const test=make(size,6);
        assert.equal(test.reviewKanji.length,limit);
        assert.equal(test.load.reviewLimit,limit);
        assert.equal(test.questions.length,limit);
        assert.equal(make(size,0).questions.length,0);
        assert.equal(make(size,1).questions.length,1);
      }
      assert.equal(make(90,3,false).questions.length,3);
      const dense=checkpointSession({...minimal,partChars:500,targetKanji:[...'一二三四五六七八九十百千万億']},
        {adaptiveLoad:true,checkpointMode,reviewQuota:3});
      assert.equal(dense.reviewKanji.length,1);
    }
    const event = makeStudyEvent({kind:'quiz_finish',version:'v21.6',quizId:42,partStart:0,partEnd:2,
      adaptiveLoad:true,merged:true,partChars:160,reviewCeiling:3,reviewLimit:1,reviewCount:0,
      mainCount:5,retryCount:2,ms:240000,durationMs:240000});
    assert.equal(event.reviewCount,0);
    assert.equal(event.partStart,0);
    assert.equal(event.reviewLimit,1);
    assert.equal(event.durationMs,240000);
    assert.equal(event.ms,180000);
    assert(event.merged && event.adaptiveLoad && event.partChars===160);
    console.log('✓ v21.6 adaptive boundaries, saved spans, manual limits and quiz telemetry');
  }

  // v21.5 — validate the complete path from the actual paragraph to review.
  {
    const {lookupWordCard,applyReadingReviews} = await import('../app/js/study-engine.js');
    const ch = JSON.parse(fs.readFileSync(path.join(DIST,'data/chapters/mt-219.json'),'utf8'));
    const cards = new Map();
    for (const [pIdx,s,r,b,ru] of [
      [5,'ヶ月','かげつ',undefined,/месяцев/],
      [15,'大幅','おおはば',undefined,/значительно/],
      [41,'にぎにぎしている','','にぎにぎする',/сжимает и разжимает/],
      [42,'経験者','けいけんしゃ',undefined,/человек/],
      [52,'産めよ','うめよ','産む',/^роди$/],
      [67,'〆られた','しめられた','締める',/завершился/]
    ]) {
      const para=ch.paragraphs[pIdx], tIdx=para.t.findIndex(t=>t.s===s);
      const tok=para.t[tIdx], entry=store.getEntry(tok.d);
      assert(!tok.p && !tok.uncertain && entry,s);
      assert.equal(tok.b,b,s);
      const card=lookupWordCard({tok,para,tIdx,pIdx,chapterId:ch.id,entry,id:tok.d},store);
      assert.equal(card.reading,r,s);
      assert.match(studyCard(card,store).ru,ru,s);
      assert.match(analyzeWordContext({tok,para,tIdx,entry}).contextGlosses[0],ru,s);
      cards.set(s,card);
    }
    assert.match(grammarHint(ch.paragraphs[52].t.find(t=>t.s==='産めよ')).note,/приказ/);
    assert.equal(buildRubySegments('〆られた','しめられた',store.kanjiMap)[0].rt,'しめ');
    assert.deepEqual(Object.entries(store.kanjiMap).filter(([,v])=>v.ru.includes('медведь')).map(([k])=>k),['熊']);
    assert(Object.values(store.kanjiMap).every(v=>v.ru.length));
    assert(!dictEntries.some(e=>e.ru?.some(g=>/см\.\)/.test(g))));
    const occ=extractPartKanjiOccurrences(ch,{start:5,end:6},store).get('月');
    assert.equal(occ.seenEntries.find(t=>t.surface==='ヶ月').targetReading,'げつ');
    for (const [word,wordReading,part] of [['ヶ月','かげつ','げつ'],['１枚','いちまい','まい'],
      ['３人','さんにん','にん'],['１階','いっかい','かい']]) {
      const correct=alignWordReading(word,wordReading,store.kanjiMap)[0].matched;
      assert.equal(correct,part);
      const q={type:'transfer_reading',transferWord:word,wordReading,correct};
      for (const ans of [part,wordReading]) assert.equal(checkReading(q,ans,store),'target');
    }
    for (const [s,r] of [['１人','ひとり'],['２０歳','はたち']])
      assert.equal(alignWordReading(s,r,store.kanjiMap)[0].baseReading,null);
    const old = new Map([['2646950',{...cards.get('にぎにぎしている'),id:'2646950',ru:'процветающий',
      sceneSense:'',skills:{meaning:{reps:3}}}],['own',{...cards.get('大幅'),customSense:true,ru:'мой перевод'}],
      ['part',{...cards.get('〆られた'),surface:'られた',ru:'часть'}]]);
    const states=new Map([['月',{openReviews:[{skill:'reading',word:'ヶ月',wordReading:'かげつ',reading:'かげつ',due:1}]}]]);
    const aliases=applyReadingReviews(old,states,store);
    assert.equal(aliases.get('にぎにぎしている|'),'2646950');
    assert.equal(old.get('2646950').skills.meaning.reps,3);
    assert.match(studyCard(old.get('2646950'),store).ru,/сжимает/);
    assert.equal(studyCard(old.get('own'),store).ru,'мой перевод');
    assert.equal(studyCard(old.get('part'),store),null);
    assert.equal(states.get('月').openReviews[0].reading,'げつ');
    assert.equal(states.get('月').openReviews[0].due,1);
    console.log('✓ v21.5 contextual forms, counters, Russian hints and legacy reviews');
  }

  // v21.4 — full manual audit of mt-218 (readings, Warodai ru[0], Kuromoji splits, homographs).
  {
    const toksAt = (pNum) => ch218.paragraphs[pNum - 1].t;
    assert.equal(toksAt(469).find(t => t.s === '行って')?.r, 'いって', 'P469 行って must read いって');
    assert.equal(toksAt(44).find(t => t.s === '通っている')?.r, 'とおっている', 'P44 通っている must read とおっている');
    for (const pNum of [19, 37, 116]) assert.equal(toksAt(pNum).find(t => t.s === '印')?.r, 'いん', `P${pNum} 印 must read いん`);
    for (const pNum of [126, 127]) assert.equal(toksAt(pNum).find(t => t.s === '下')?.r, 'もと', `P${pNum} 下 must read もと`);
    assert.equal(toksAt(319).find(t => t.s === '後')?.r, 'あと', 'P319 後 must read あと');
    assert.equal(toksAt(344).find(t => t.s === '後')?.r, 'のち', 'P344 後 must read のち');
    assert.equal(toksAt(369).find(t => t.s === '後')?.r, 'あと', 'P369 後 must read あと');
    assert.equal(toksAt(147).find(t => t.s === '二つ名')?.r, 'ふたつな', 'P147 二つ名 must stay merged');
    assert.equal(toksAt(422).find(t => t.s === '剣聖')?.r, 'けんせい', 'P422 剣聖 must stay merged');
    assert.equal(toksAt(182).find(t => t.s === '攻め入ら')?.r, 'せめいら', 'P182 攻め入ら must merge stem reading');
    assert(dictById.get(toksAt(22).find(t => t.s === 'バック')?.d)?.ru?.[0]?.length > 0, 'P22 バック must have RU gloss');
    assert.equal(toksAt(225).find(t => t.s === 'おりません')?.d, '1577985', 'P225 おりません must link to 1577985 (居る/おる)');
    assert.equal(toksAt(441).find(t => t.s === 'ならない')?.d, 'ov-116', 'P441 ならない must link to ov-116 (なる)');
    for (const pNum of [278, 280, 354]) assert.equal(toksAt(pNum).find(t => t.s === 'いつも通り')?.r, 'いつもどおり', `P${pNum} いつも通り`);
    assert(!toksAt(7).some(t => t.s === 'そうで'), 'P7 must not merge そうで into 総出');
    assert(!toksAt(301).some(t => t.s === 'そうだ'), 'P301 must not merge そうだ into 操舵');
    const p245Naku = toksAt(245).find(t => t.s === 'なく');
    assert(!dictById.get(p245Naku?.d)?.k?.includes('鳴く'), 'P245 なく must not resolve to 鳴く');
    assert(toksAt(269).some(t => t.s === 'てことは') && !toksAt(269).some(t => t.s === 'てこ'), 'P269 てことは must merge');
    assert(toksAt(327).some(t => t.s === 'てことは') && !toksAt(327).some(t => t.s === 'てこ'), 'P327 てことは must merge');
    assert(toksAt(360).some(t => t.s === 'パックリ') && !toksAt(360).some(t => t.s === 'クリ'), 'P360 パックリ must merge');
    assert(!dictById.get(toksAt(383).find(t => t.s === 'キリ')?.d)?.k?.includes('桐'), 'P383 キリ must not resolve to 桐');
    assert(!dictById.get(toksAt(364).find(t => t.s === 'もともと')?.d)?.k?.includes('最も'), 'P364 もともと must not resolve to 最も');
    assert.notEqual(dictById.get(toksAt(17).find(t => t.s === '現在')?.d)?.ru?.[0], '1', 'P17 現在 must not have bare "1"');
    assert(!/^\(см\.\)/.test(dictById.get(toksAt(68).find(t => t.s === '行く')?.d)?.ru?.[0] || ''), 'P68 行く must not lead with (см.)');
    assert(dictById.get(toksAt(15).find(t => t.s === '余')?.d)?.ru?.[0]?.startsWith('я '), 'P15 余 must lead with монархическое я');
    const ch234 = JSON.parse(fs.readFileSync(path.join(DIST, 'data/chapters/mt-234.json'), 'utf8'));
    const ch235 = JSON.parse(fs.readFileSync(path.join(DIST, 'data/chapters/mt-235.json'), 'utf8'));
    const itte234 = ch234.paragraphs[196].t.find(t => t.s === '行っ');
    const itte235 = ch235.paragraphs[93].t.find(t => t.s === '行っ');
    assert(itte234?.r === 'いっ' && itte234?.b === '行く', 'mt-234 P197 行ったり来たり must be 行く[いっ]');
    assert(itte235?.r === 'いっ' && itte235?.b === '行く', 'mt-235 P94 行ったり来たり must be 行く[いっ]');
    console.log('✓ v21.4 mt-218 manual audit fixes verified.');
  }
  // v21.2 — intentional reader taps, no synthetic failure and no accidental reset.
  {
    const {lookupWordCard,mergeLookupWord} = await import('../app/js/study-engine.js');
    const tap = (surface,overrides={})=>{
      const pIdx = ch218.paragraphs.findIndex(p=>p.t.some(tok=>tok.s===surface));
      const para = ch218.paragraphs[pIdx];
      const tIdx = para.t.findIndex(tok=>tok.s===surface);
      const tok = para.t[tIdx];
      return lookupWordCard({id:tok.d || surface,tok,entry:store.getEntry(tok.d),pIdx,para,tIdx,
        chapterId:ch218.id,now:100,...overrides},store);
    };
    const tasksFor = (card,prefs={})=>wordQueue([studyCard(card,store)].filter(Boolean),prefs);
    assert.equal(DEFAULT_SETTINGS.autoSaveLookups,true);
    const revealed = tap('研究棟',{readingOnly:true});
    assert.equal(revealed.status,'learning');
    assert.equal(revealed.reading,'けんきゅうとう');
    assert.deepEqual(revealed.skills,{});
    assert.deepEqual(tasksFor(revealed).map(t=>t.skill),['reading']);
    const graded = gradeWord(revealed,'reading',true,200);
    const opened = mergeLookupWord(graded,tap('研究棟'));
    assert.deepEqual(opened.skills,graded.skills);
    assert.deepEqual(tasksFor(opened).map(t=>t.skill).sort(),['meaning','reading']);
    assert.equal(mergeLookupWord(opened,revealed),opened);
    assert.equal(mergeLookupWord(opened,tap('研究棟')),opened);
    for (const status of ['known','ignore','learning']) {
      const manual = {...graded,fromLookup:false,status,ru:'мой перевод',customSense:true};
      assert.equal(mergeLookupWord(manual,tap('研究棟')),manual);
      if (status!=='learning') assert.equal(tasksFor(manual).length,0);
    }
    const inflected = tap('囲んでいる');
    assert.equal(inflected.surface,'囲んでいる');
    assert.equal(inflected.reading,'かこんでいる');
    assert(inflected.sentence.includes(inflected.surface));
    assert(inflected.ru && inflected.fromLookup);
    const prefs = {};
    remember(prefs,inflected.surface,null,100);
    assert(tasksFor(inflected,prefs).every(t=>t.due===600100 && !t.misses));
    assert.deepEqual(tasksFor(tap('テーブル')).map(t=>t.skill),['meaning']);
    assert.equal(tap('の',{entry:{pos:'prt',ru:['частица']}}),null);
    const uncertain = tap('研究棟',{tok:{s:'研究棟',r:'けんきゅうとう',uncertain:true}});
    assert.equal(uncertain.reading,'');
    assert.equal(tasksFor(uncertain).length,0);
    console.log('✓ v21.2 reader lookups, preserved forms and progress, cooldown and filters');
  }

  // v21 P2 (16-20): extended pass & 3-bucket breakdown, accurate chapterPlan & obstacles, grammar hints, post-attempt audio flag & study analytics
  assert.equal(DEFAULT_SETTINGS.enableAudioAfterAttempt, true);
  assert(shortP1.targetBreakdown, 'P2·16 shortCheckpointSession must include targetBreakdown');
  const bdAll = [...shortP1.targetBreakdown.tested, ...shortP1.targetBreakdown.seenOnly, ...shortP1.targetBreakdown.unreliable];
  assert.equal(new Set(bdAll).size, bdAll.length, 'P2·16 targetBreakdown buckets must be disjoint');
  assert.deepEqual(new Set(bdAll), new Set(strictP1Deck.targetKanji), 'P2·16 targetBreakdown must partition all part target kanji');
  const extP1 = extendedPartSession(strictP1Deck, { ...DEFAULT_SETTINGS }, new Map(), 0, new Set(shortP1.targetKanji));
  assert.equal(extP1.mode, 'extended');
  assert(extP1.targetKanji.every((c) => !shortP1.targetKanji.includes(c)), 'P2·16 extendedPartSession must not repeat already tested kanji');
  if (shortP1.targetBreakdown.seenOnly.length > 0) {
    assert(extP1.questions.length > 0 && extP1.targetKanji.length > 0, 'P2·16 extendedPartSession must cover remaining seenOnly targets');
  }

  for (const meta of manifest.chapters) {
    const chObj = JSON.parse(fs.readFileSync(path.join(DIST, `data/chapters/${meta.id}.json`), 'utf8'));
    const keyFn = (tok, ent) => ent?.id || 's:' + (tok.b || tok.s);
    const p0 = chapterPlan(chObj, store, new Map(), keyFn);
    assert(p0.top.every((x) => Boolean(x.ru)), `P2·17 ${meta.id} chapterPlan.top must not contain empty glosses`);
    const pKnown = chapterPlan(chObj, store, new Map(p0.top.map((t) => [t.id, { ...t, status: 'known' }])), keyFn);
    const pSkills = chapterPlan(chObj, store, new Map(p0.top.map((t) => [t.id, {
      ...t, status: 'learning', skills: { reading: { streak: 2 }, meaning: { streak: 2 } }
    }])), keyFn);
    assert.equal(pKnown.before, p0.after, `P2·17 ${meta.id} manual known coverage mismatch`);
    assert.equal(pSkills.before, p0.after, `P2·17 ${meta.id} 2-skill mastery coverage mismatch`);
  }

  const obstacles = extractReadObstacles({
    hints: { h1: { surface: '教室', count: 2, last: now20 } }
  }, new Map([['研', { ch: '研', openReviews: [{ word: '研究棟', wordReading: 'けんきゅうとう', due: now20 - 1000 }] }]]),
  new Map([['w1', { id: 'w1', surface: '男女', reading: 'だんじょ', status: 'learning', skills: { reading: { misses: 2 }, meaning: { misses: 0 } } }]]),
  { limit: 3, now: now20 });
  assert.deepEqual(obstacles.map((x) => x.surface), ['研究棟', '男女', '教室'], 'P2·17 extractReadObstacles must rank openReviews > word misses > hints');

  const gMulti = grammarHint({ s: '行かなければ', b: '行く' }, { t: [{ s: '行かなければ', b: '行く' }, { s: 'いけない' }] }, 0);
  assert(gMulti.construction.includes('なければ') && gMulti.withoutEnding, 'P2·18 grammarHint must explain multi-token 〜なければいけない');
  const gPass = grammarHint({ s: '叩かれた', b: '叩く' });
  const gNegPast = grammarHint({ s: '笑えなかった', b: '笑う' });
  assert(gPass.note && gPass.withoutEnding && gNegPast.note && gNegPast.withoutEnding, 'P2·18 passive and past-negative must return note + withoutEnding');

  const clampEv = makeStudyEvent({ kind: 'quiz_answer', partIdx: 0, result: false, ms: 999999 }, now20);
  assert.equal(clampEv.ms, 180000);
  assert.equal(clampEv.partIdx, 0);
  assert.equal(clampEv.result, false);
  const tLog = [
    makeStudyEvent({ kind: 'lookup', word: '研究棟', kanji: '研', result: false }, now20 - 2 * day),
    makeStudyEvent({ kind: 'quiz_answer', word: '研究棟', kanji: '研', isRetry: true, assisted: false, result: true }, now20 - 2 * day + 60000),
    makeStudyEvent({ kind: 'quiz_answer', word: '研究棟', kanji: '研', isReturn: true, assisted: false, result: true, ms: 3200 }, now20 - day),
    makeStudyEvent({ kind: 'quiz_answer', word: '男女', kanji: '男', result: false }, now20 - 2 * day),
    makeStudyEvent({ kind: 'quiz_answer', word: '男女', kanji: '男', isReturn: true, assisted: true, result: true }, now20 - day),
    makeStudyEvent({ kind: 'kana_check', word: '男女', result: true }, now20 - day),
    makeStudyEvent({ kind: 'audio_play', word: '研究棟', reading: 'けんきゅうとう' }, now20 - day)
  ];
  const indepSum = summarizeIndependentReading(tLog, new Map([['魔', { ch: '魔', openReviews: [{ word: '魔法', due: now20 }] }]]), { windowDays: 7, now: now20 });
  assert.equal(indepSum.independentHits, 1, 'P2·20 must count clean delayed return as independent');
  assert.equal(indepSum.withHelp, 1, 'P2·20 must not count assisted return as independent');
  assert.equal(indepSum.pendingReturn, 1, 'P2·20 must track openReviews awaiting return');
  assert.equal(indepSum.kanaRecognizedHits, 1);
  assert.equal(indepSum.audioPlays, 1);
  const outLine = summarizeQuizOutcomeLine([
    { source: 'srs', answered: true, isCorrect: true, word: '研究棟', ch: '研' },
    { source: 'srs', answered: true, isCorrect: true, assisted: true, word: '男女', ch: '男' }
  ], new Map(), tLog, now20);
  assert(outLine.includes('1 сам без помощи') && outLine.includes('1 с подсказкой'), `P2·20 unexpected outcome line: ${outLine}`);
  console.log('✓ v21 P2 (16-20) extended session, chapterPlan accuracy, grammar hints, audio pref & analytics verified.');
  let partsChecked = 0;
  const readings = {一件:'いっけん', 一歩:'いっぽ', 被告人:'ひこくにん', 王都:'おうと'};
  for (const meta of manifest.chapters) {
    const chapter = JSON.parse(fs.readFileSync(path.join(DIST, 'data/chapters', meta.id + '.json'), 'utf8'));
    for (const para of chapter.paragraphs) for (const t of para.t) {
      if (readings[t.s] && !t.author) assert.equal(t.r, readings[t.s]);
    }
    for (const part of computeAdaptiveChapterParts(chapter, store.kanjiMap)) {
      const keys = [...extractPartKanjiOccurrences(chapter, part, store).keys()];
      assert.deepEqual(new Set(keys.filter(k => isTargetKanji(k, store.kanjiMap))), new Set(part.allUnknownKanji), meta.id + ' part ' + part.index);
      partsChecked++;
    }
  }
  console.log('✓ v16 free recall, reading, grammar, context, schedules and kanji targets verified in ' + partsChecked + ' parts.');
  const distSw = fs.readFileSync(path.join(DIST, 'sw.js'), 'utf8');
  assert(distSw.includes('mt-jp-reader-v21.13') && distSw.includes('./js/practice.js') && distSw.includes('./js/study-engine.js'), 'Expected v21.13 SW & study-engine.js cached');
  console.log('✓ v14 aligned reading tiers, everyday JLPT/novel filter, synthesis dedup & UI checks passed.');

  let totalDictToks = 0;
  let ruDictToks = 0;
  let mt218Tot = 0;
  let mt218Ru = 0;
  for (const c of manifest.chapters) {
    const ch = JSON.parse(fs.readFileSync(path.join(DIST, `data/chapters/${c.id}.json`), 'utf8'));
    for (const p of ch.paragraphs) {
      for (const t of p.t) {
        if (t.p || !t.d) continue;
        totalDictToks++;
        if (c.id === 'mt-218') mt218Tot++;
        if (dictById.get(t.d)?.ru?.length) {
          ruDictToks++;
          if (c.id === 'mt-218') mt218Ru++;
        }
      }
    }
  }
  const ruRatio = ruDictToks / Math.max(1, totalDictToks);
  const ru218Ratio = mt218Ru / Math.max(1, mt218Tot);
  assert(ruRatio >= 0.99, `Expected >=99% Russian coverage across all 32 chapters, got ${(ruRatio * 100).toFixed(2)}%`);
  assert(ru218Ratio >= 0.995, `Expected >=99.5% Russian coverage in mt-218, got ${(ru218Ratio * 100).toFixed(2)}%`);
  console.log(`✓ Russian dictionary coverage across 32 chapters: ${(ruRatio * 100).toFixed(2)}% (${ruDictToks}/${totalDictToks}), mt-218: ${(ru218Ratio * 100).toFixed(2)}%.`);

  console.log('=== 4. HTTP Smoke Test ===');
  const server = await startServer(4179);
  try {
    for (const u of ['/', '/manifest.webmanifest', '/js/context-helper.js', '/js/study-engine.js', '/data/manifest.json', '/data/dict-core.json.gz', '/data/' + HISTORY_FILE, '/data/chapters/mt-218.json']) {
      const res = await fetch(`http://127.0.0.1:4179${u}`);
      assert.equal(res.status, 200, `Expected 200 for ${u}`);
      assert.equal(res.headers.get('content-encoding'), null, 'Must not double-encode .gz');
    }
    console.log('✓ HTTP smoke test passed (200 OK on shell, manifest, gzipped dict, and chapter JSON).');
  } finally {
    server.close();
  }

  console.log('=== 5. Separate checks ===');
  await others;
  for (const f of checks) {
    const {error,stdout}=outcome.get(f);
    console.log((error ? '✗ ' : '✓ ')+f);
    process.stdout.write(stdout);
  }
  const failed=checks.filter(f=>outcome.get(f).error);
  if (failed.length) throw Error(failed.map(f=>f+' failed\n'+(outcome.get(f).stderr || outcome.get(f).error.message)).join('\n'));

  console.log('\nALL VERIFICATIONS PASSED!');
}

main().catch((err) => {
  console.error('VERIFY FAILED:', err);
  process.exit(1);
});
