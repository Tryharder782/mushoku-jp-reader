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
