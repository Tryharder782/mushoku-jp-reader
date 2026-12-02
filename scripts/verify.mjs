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
  getFuriganaDedupKeys,
  decomposeCompoundWord,
  tokenizeParagraphOffline
} from '../app/js/jp-analyzer.js';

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
  }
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
    for (const u of ['/', '/manifest.webmanifest', '/data/manifest.json', '/data/dict-core.json.gz', '/data/chapters/mt-218.json']) {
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
