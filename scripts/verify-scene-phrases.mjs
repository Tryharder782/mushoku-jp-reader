// Consistency check for curated idioms, spoiler-free glossary notes, and key mt-220 scene phrases.
// Run after the final build: node scripts/verify-scene-phrases.mjs [dist folder]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readHistory } from './history-format.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.resolve(process.argv[2] || path.join(ROOT, 'dist'));
const DATA = path.join(DIST, 'data');
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const gz = (f) => JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA, f))));

const load = (f) => import(pathToFileURL(path.join(DIST, 'js', f)));
const { DictionaryStore } = await load('dict.js');
const { applyReadingReviews, briefSense, checkReading, lookupWordCard, studyCard } = await load('study-engine.js');
const { analyzeWordContext, readingPreview, selectedSense } = await load('context-helper.js');

const store = new DictionaryStore();
store.manifest = json(path.join(DATA, 'manifest.json'));
store.idiomsDb = json(path.join(DATA, 'idioms-db.json'));
store.glossaryList = json(path.join(DATA, 'mushoku-glossary.json'));
for (const g of store.glossaryList) store.glossaryMap.set(g.surface, g);
store.kanjiMap = gz('kanji-db.json.gz').kanji;
store.novelHistory = readHistory(DATA);
store.entries = gz('dict-core.json.gz');
for (const e of store.entries) {
  store.byId.set(e.id, e);
  for (const s of new Set([...(e.k || []), e.r, ...(e.ra || [])])) {
    if (!s) continue;
    if (!store.bySurface.has(s)) store.bySurface.set(s, []);
    store.bySurface.get(s).push(e);
  }
}

const chapters = store.manifest.chapters.map((c) => json(path.join(DATA, 'chapters', c.id + '.json')));
const mt220 = chapters.find((c) => c.id === 'mt-220');
assert(mt220, 'mt-220 not found in dist');
const at220 = (p, s, n = 1) => {
  const found = mt220.paragraphs[p].t.map((tok, tIdx) => [tok, tIdx]).filter(([tok]) => tok.s === s);
  assert(found.length >= n, `mt-220 ¶${p} missing ${s}`);
  const [tok, tIdx] = found[n - 1];
  return { tok, tIdx, para: mt220.paragraphs[p], pIdx: p, chapterId: 'mt-220', entry: store.getEntry(tok.d) };
};

// 1. 気が引ける: built idioms-db matches source, has no guilt/remorse contradiction, and aligns with mt-220 p410.
const srcIdioms = json(path.join(ROOT, 'sources/curated-idioms.json'));
const srcKi = srcIdioms.find((x) => x.expr === '気が引ける');
const builtKi = store.idiomsDb.find((x) => x.expr === '気が引ける');
assert(srcKi && builtKi, '気が引ける missing from idioms');
assert.equal(builtKi.meaning_ru, srcKi.meaning_ru, 'dist/data/idioms-db.json is stale for 気が引ける');
assert.equal(builtKi.note_ru, srcKi.note_ru, 'dist/data/idioms-db.json note_ru is stale for 気が引ける');
for (const field of [builtKi.meaning_ru, builtKi.note_ru]) {
  assert.doesNotMatch(field, /совест|виноват/i, '気が引ける still claims guilt/remorse');
}
assert.match(builtKi.meaning_ru, /неловк|стесня/i);
assert.match(builtKi.meaning_ru, /не решаться|противиться/i);

const kiHits = [];
for (const ch of chapters) {
  ch.paragraphs.forEach((para, pIdx) => {
    for (const m of para.idioms || []) if (m.expr === '気が引ける') kiHits.push(`${ch.id}#p${pIdx}`);
  });
}
assert.deepEqual(kiHits, ['mt-220#p410'], 'Unexpected 気が引ける occurrences in corpus: ' + kiHits.join(', '));
for (const surf of ['気', '引ける']) {
  const x = at220(410, surf);
  assert.equal(store.getIdiom(x.tok.idm)?.expr, '気が引ける', `p410 ${surf} idiom link`);
  assert.match(x.tok.hint || '', /^気が引ける · не решаться/, `p410 ${surf} hint`);
  assert.doesNotMatch(x.tok.hint, /совест|виноват/i, `p410 ${surf} hint`);
  assert.equal(selectedSense(analyzeWordContext({ ...x, idiom: builtKi }), x.entry), '', `p410 ${surf} literal sense`);
  const card = lookupWordCard({ id: x.tok.d, ...x }, store);
  assert.equal(card?.ru, '', `p410 ${surf} should not create a literal meaning answer`);
}
// The particle has no hint of its own: a tap on it shows the idiom's meaning.
{
  const ga = at220(410, 'が');
  assert.equal(store.getIdiom(ga.tok.idm)?.expr, '気が引ける', 'p410 が idiom link');
  assert.equal(selectedSense(analyzeWordContext({ ...ga, idiom: builtKi }), ga.entry), srcKi.meaning_ru, 'p410 が');
}

// 2. Glossary checks: verified entries match sources, have no spoilers/hallucinations, and pass briefSense.
const srcGlossary = json(path.join(ROOT, 'sources/mushoku-glossary.json'));
const srcGlossMap = new Map(srcGlossary.map((g) => [g.surface, g]));
const glossaryChecks = [
  ['クリフ', /Милисион|возвращается|арке Милиса/i, /Милис/],
  ['ランドルフ', /повар|телохранитель/i, /死神.*рыцарь/i],
  ['ランドルフ・マリーアン', /Лаксус|Учился|повар/i, /死神/],
  ['北神流', /Рюдо|Орстед/i, /三大流派/],
  ['ララ', /телепати|В будущем/i, /Рудеуса и Рокси.*219/],
  ['シルヴァリル', /Белый Ворон|Хаоса|12 фамильяр/i, /Пергиуса/],
  ['王竜王国', /угрожа|Напало/i, /держава.*218/],
  ['ノルン', /бывш/i, /глава студсовета/],
  ['ジュリ', /大将|ご主人様|спасённ/i, /グランドマスター.*マスター/],
  ['ロキシー', /армией/i, /先生/],
  ['ジンジャー', /бывш/i, /親衛隊/]
];
for (const [name, forbidden, required] of glossaryChecks) {
  const built = store.getGlossary(name);
  const src = srcGlossMap.get(name);
  assert(built && src, `Glossary entry missing: ${name}`);
  assert.deepEqual(
    [built.meaning_ru, built.note_ru],
    [src.meaning_ru, src.note_ru],
    `dist/data/mushoku-glossary.json is stale for ${name}`
  );
  const full = `${built.meaning_ru} ${built.note_ru}`;
  assert.doesNotMatch(full, forbidden, `${name} contains forbidden text`);
  assert.match(full, required, `${name} missing expected neutral text`);
  assert(briefSense(built.meaning_ru), `${name} meaning_ru fails briefSense`);
}

// 3. Key mt-220 scene phrase invariants: であれば (p400 あれ), 町中 (p383/387), 術 (p92), 誘剣/迷剣 (p74/76/77).
{
  const are = at220(400, 'あれ');
  assert.deepEqual([are.tok.d, are.tok.b, are.tok.reviewSense], ['ov-115', 'ある', undefined]);
  assert.match(are.tok.hint || '', /^であれば · /);
  assert.deepEqual(readingPreview(analyzeWordContext(are), are.entry, are.tok, are.para, are.tIdx), {
    label: 'Часть выражения',
    lines: [are.tok.hint]
  });
  assert.equal(lookupWordCard({ id: are.tok.d, ...are }, store), null, 'p400 あれ must not create a card');
  const legacyAre = {
    id: 'ov-115', status: 'learning', surface: 'あれ', original: 'あれ', reading: '',
    sentence: are.para.t.map((t) => t.s).join(''), chapterId: 'mt-220', pIdx: 400,
    fromLookup: true, reviewed: false, readingOnly: false, skills: {}, ru: 'быть, являться', sceneSense: 'быть, являться'
  };
  const reopened = new Map([[legacyAre.id, structuredClone(legacyAre)]]);
  applyReadingReviews(reopened, new Map(), store);
  assert.equal(studyCard(reopened.get(legacyAre.id), store), null, 'legacy p400 あれ card must be paused');
}
{
  const m383 = at220(383, '町中');
  const m387 = at220(387, '町中');
  assert.deepEqual([m383.tok.r, m383.tok.d], ['まちなか', '1611620']);
  assert.deepEqual([m387.tok.r, m387.tok.d], ['まちじゅう', '1980830']);
  assert.equal(checkReading({ type: 'reading', word: '町中', correct: 'まちじゅう' }, 'まちなか', store), 'alternate');
  assert.equal(checkReading({ type: 'reading', word: '町中', correct: 'まちなか' }, 'まちじゅう', store), 'alternate');
}
for (const [p, s] of [[92, '術'], [74, '誘'], [74, '迷'], [76, '誘'], [77, '迷']]) {
  const x = at220(p, s);
  assert.deepEqual([x.tok.uncertain, x.tok.r, Boolean(x.tok.hint)], [true, undefined, true], `p${p} ${s}`);
  const card = lookupWordCard({ id: x.tok.d, ...x }, store);
  assert.deepEqual([card?.reading, card?.ru], ['', ''], `p${p} ${s} card`);
  assert.equal(studyCard(card, store), null, `p${p} ${s} must not schedule tasks`);
}

console.log(`✓ scene phrases: 気が引ける (${kiHits.length} hit), ${glossaryChecks.length} glossary entries, mt-220 phrases`);
