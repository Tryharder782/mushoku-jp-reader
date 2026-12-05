import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { startServer } from '../serve.mjs';
import { deconjugate } from '../app/js/deconjugate.js';
import {
  compileIdiomMatchers,
  detectIdioms,
  alignWordReading,
  buildRubySegments,
  applyFuriganaVisibility,
  getFuriganaDedupKeys,
  decomposeCompoundWord,
  tokenizeParagraphOffline
} from '../app/js/jp-analyzer.js';
import { DictionaryStore } from '../app/js/dict.js';
import { formatRuGloss, analyzeWordContext, analyzeKanjiContext } from '../app/js/context-helper.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

function readGzipJson(p) {
  const gz = fs.readFileSync(p);
  return JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
}

async function main() {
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
    'js/importer.js',
    'js/llm.js',
    'vendor/jszip.min.js',
    'icons/icon-192.png',
    'icons/icon-512.png',
    'icons/icon-maskable-512.png',
    'data/manifest.json',
    'data/dict-core.json.gz',
    'data/kanji-db.json.gz',
    'data/novel-history.json.gz',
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
  const nhPath = path.join(DIST, 'data/novel-history.json.gz');
  assert(fs.statSync(nhPath).size < 550 * 1024, `Expected novel-history.json.gz < 550 KB, got ${fs.statSync(nhPath).size}`);
  const novelHistory = readGzipJson(nhPath);

  const store = new DictionaryStore();
  store.entries = dictEntries;
  store.byId = dictById;
  store.bySurface = bySurface;
  store.kanjiMap = kanjiPayload.kanji;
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

  let totalDictToks = 0;
  let ruDictToks = 0;
  for (const c of manifest.chapters) {
    const ch = JSON.parse(fs.readFileSync(path.join(DIST, `data/chapters/${c.id}.json`), 'utf8'));
    for (const p of ch.paragraphs) {
      for (const t of p.t) {
        if (t.p || !t.d) continue;
        totalDictToks++;
        if (dictById.get(t.d)?.ru?.length) ruDictToks++;
      }
    }
  }
  const ruRatio = ruDictToks / Math.max(1, totalDictToks);
  assert(ruRatio > 0.97, `Expected >97% Russian coverage across all 32 chapters, got ${(ruRatio * 100).toFixed(2)}%`);
  console.log(`✓ Russian dictionary coverage across 32 chapters: ${(ruRatio * 100).toFixed(2)}% (${ruDictToks}/${totalDictToks}).`);

  console.log('=== 4. HTTP Smoke Test ===');
  const server = await startServer(4179);
  try {
    for (const u of ['/', '/manifest.webmanifest', '/js/context-helper.js', '/data/manifest.json', '/data/dict-core.json.gz', '/data/novel-history.json.gz', '/data/chapters/mt-218.json']) {
      const res = await fetch(`http://127.0.0.1:4179${u}`);
      assert.equal(res.status, 200, `Expected 200 for ${u}`);
      assert.equal(res.headers.get('content-encoding'), null, 'Must not double-encode .gz');
    }
    console.log('✓ HTTP smoke test passed (200 OK on shell, manifest, gzipped dict, and chapter JSON).');
  } finally {
    server.close();
  }

  console.log('\nALL VERIFICATIONS PASSED!');
}

main().catch((err) => {
  console.error('VERIFY FAILED:', err);
  process.exit(1);
});
