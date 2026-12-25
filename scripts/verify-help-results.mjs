import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeHelpResults as analyze, loadChapterContext, V2112_CONTRAST_KEYS } from './help-results.mjs';
import { readingContrasts } from '../app/js/context-helper.js';
import { report as readingReport } from './reading-results.mjs';

const H = 3600000;
const D = 86400000;
const BASE_TS = Date.parse('2026-01-05T02:00:00.000Z');
const SCOPE = { chapterId: 'mt-219', partsRange: [1, 10] };
const analyzeHelpResults = (data, options) => analyze(data, { ...SCOPE, ...options });

// 1. Input validation
assert.throws(() => analyzeHelpResults({}));
assert.throws(() => analyzeHelpResults({ studyLog: [] }));
assert.throws(() => analyzeHelpResults({ studyLog: [{ ts: NaN, kind: 'lookup' }] }));

// 2. Comprehensive synthetic multi-version fixture covering mt-218 + mt-219 (reread part 1 + new parts 2-3 + outside-range part 22)
const wkA = '1498190|赴く|おもむく'; // in readingContrasts (Движение)
const wkB = '2000001|計画|けいかく';
const wkC = '2000002|準備|じゅんび';
const wkKana = '3000001|やはり|やはり';

const events = [
  // Earlier chapter mt-218 pre-v21.8 lookup (tests cross-chapter delayed reading & version-boundary previous loss)
  { ts: BASE_TS - 30 * H, kind: 'lookup', chapterId: 'mt-218', partIdx: 30, word: '計画', reading: 'けいかく', kanji: '計', skill: 'meaning' },
  { ts: BASE_TS - 29 * H, kind: 'lookup', chapterId: 'mt-218', partIdx: 31, word: '古い', reading: 'ふるい', kanji: '古', skill: 'meaning' },
  { ts: BASE_TS - 28 * H, kind: 'lookup', chapterId: 'mt-218', partIdx: 32, word: '戦場', reading: 'せんじょう', kanji: '戦', skill: 'meaning' },

  // Pre-v21.8 mt-219 part 1 (partIdx=0): first pass (short quiz) + scene_probe + kana_check
  { ts: BASE_TS, kind: 'lookup', chapterId: 'mt-219', partIdx: 0, word: '準備', reading: 'じゅんび', kanji: '準', skill: 'meaning' },
  { ts: BASE_TS + 1000, kind: 'quiz_answer', chapterId: 'mt-219', partIdx: 0, mode: 'short', word: '準備', reading: 'じゅんび', kanji: '準', skill: 'reading', isRetry: false, assisted: true, result: true },
  { ts: BASE_TS + 2000, kind: 'quiz_answer', chapterId: 'mt-219', partIdx: 0, mode: 'short', word: '古い', reading: 'ふるい', kanji: '古', skill: 'reading', isRetry: false, assisted: false, isReturn: true, result: false },
  { ts: BASE_TS + 3000, kind: 'quiz_answer', chapterId: 'mt-219', partIdx: 0, mode: 'short', word: '古い', reading: 'ふるい', kanji: '古', skill: 'reading', isRetry: true, assisted: false, result: true },
  { ts: BASE_TS + 4000, kind: 'kana_check', chapterId: 'mt-219', partIdx: 0, word: '古い', reading: 'ふるい', result: true },
  { ts: BASE_TS + 5000, kind: 'quiz_finish', chapterId: 'mt-219', partIdx: 0, mode: 'short', score: 0 },
  { ts: BASE_TS + 6000, kind: 'scene_probe', chapterId: 'mt-219', partIdx: 0, score: 2 },

  // v21.8: reread of part 1 (partIdx=0)
  // - wkA (contrast word): probe_reveal ONLY (never opened in inspector -> contrast NOT offered)
  // - wkC (準備): probe_reveal -> lookup -> lookup at SAME token (same-position repeated taps, NOT multi-context!)
  // - kana-only word (positioned + unpositioned)
  // - wkB (計画): first positioned lookup in v21.8 part 1 (also had pre-v21.8 lookup in mt-218 -> version-boundary loss for previous!)
  { ts: BASE_TS + 26 * H, version: 'v21.8', kind: 'probe_reveal', chapterId: 'mt-219', partIdx: 0, wordKey: wkA, word: '赴く', reading: 'おもむく', pIdx: 0, tIdx: 0, sentenceStart: 0, samePlace: false, localExample: '出張に赴く。' },
  { ts: BASE_TS + 26 * H + 1000, version: 'v21.8', kind: 'probe_reveal', chapterId: 'mt-219', partIdx: 0, wordKey: wkC, word: '準備', reading: 'じゅんび', pIdx: 0, tIdx: 2, sentenceStart: 0, samePlace: false, localExample: '次の準備へ。' },
  { ts: BASE_TS + 26 * H + 2000, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: wkC, word: '準備', reading: 'じゅんび', pIdx: 0, tIdx: 2, sentenceStart: 0, samePlace: true, localExample: '次の準備へ。' },
  { ts: BASE_TS + 26 * H + 3000, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: wkC, word: '準備', reading: 'じゅんび', pIdx: 0, tIdx: 2, sentenceStart: 0, samePlace: true, localExample: '次の準備へ。' },
  { ts: BASE_TS + 26 * H + 3500, version: 'v21.8', kind: 'help_offer', chapterId: 'mt-219', partIdx: 0, wordKey: wkC, pIdx: 0, tIdx: 2, helpOffered: ['advice'] },
  { ts: BASE_TS + 26 * H + 4000, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: wkKana, word: 'やはり', reading: 'やはり', pIdx: 0, tIdx: 4, sentenceStart: 0, samePlace: false },
  { ts: BASE_TS + 26 * H + 5000, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, word: 'ふむ', reading: 'ふむ', pIdx: 0, tIdx: 5, sentenceStart: 0, samePlace: false },
  { ts: BASE_TS + 26 * H + 6000, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 1, tIdx: 0, sentenceStart: 0, samePlace: false, localExample: '計画を立てる。' },
  // Same-sentence different token position of wkB (tests multiPlace vs multiSentence distinction!)
  { ts: BASE_TS + 26 * H + 7000, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 1, tIdx: 3, sentenceStart: 0, samePlace: false, localExample: '計画を立てる。' },
  // v21.8 re-test of part 1 (duplicate quiz_finish must be deduplicated by quizId!)
  { ts: BASE_TS + 26 * H + 8000, version: 'v21.8', kind: 'quiz_answer', quizId: 101, chapterId: 'mt-219', partIdx: 0, mode: 'full', quizSource: 'srs', word: '古い', reading: 'ふるい', kanji: '古', skill: 'reading', isRetry: false, assisted: false, isReturn: true, result: true },
  { ts: BASE_TS + 26 * H + 9000, version: 'v21.8', kind: 'quiz_answer', quizId: 101, chapterId: 'mt-219', partIdx: 0, mode: 'full', quizSource: 'part', word: '新語', reading: 'しんご', kanji: '新', skill: 'reading', isRetry: false, assisted: false, result: true },
  // Disputed answer on quiz 101 -> excluded from independent accuracy
  { ts: BASE_TS + 26 * H + 9500, version: 'v21.8', kind: 'quiz_answer', quizId: 101, chapterId: 'mt-219', partIdx: 0, mode: 'full', quizSource: 'part', word: '誤問', reading: 'ごもん', kanji: '誤', skill: 'reading', isRetry: false, assisted: false, result: false },
  { ts: BASE_TS + 26 * H + 9600, kind: 'quiz_dispute', chapterId: 'mt-219', partIdx: 0, mode: 'full', word: '誤問', kanji: '誤', disputed: true },
  { ts: BASE_TS + 26 * H + 10000, version: 'v21.8', kind: 'quiz_finish', quizId: 101, chapterId: 'mt-219', partIdx: 0, mode: 'full', partStart: 0, partEnd: 2, partChars: 100, merged: false, mainCount: 3, retryCount: 0 },
  { ts: BASE_TS + 26 * H + 10500, version: 'v21.8', kind: 'quiz_finish', quizId: 101, chapterId: 'mt-219', partIdx: 0, mode: 'full', partStart: 0, partEnd: 2, partChars: 100, merged: false, mainCount: 3, retryCount: 0 },

  // v21.9: NEW part 2 (partIdx=1), 30 hours after v21.8 (tests cross-version delayedReading AND cross-version previous!)
  // - wkB returns in a NEW sentence (part 2, pIdx=2) -> inspector opened, `previous` offered AND opened (`1/1`)!
  // - wkC returns in a NEW sentence (part 2, pIdx=2) -> probe_reveal ONLY (counts in probeOnlyReturnPlaces, NOT inspector!)
  // - wkA (contrast word) opened in inspector -> `contrast` offered, NOT opened (`0/1`)!
  { ts: BASE_TS + 56 * H, version: 'v21.9', kind: 'lookup', chapterId: 'mt-219', partIdx: 1, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 2, tIdx: 0, sentenceStart: 0, samePlace: false, localExample: '別の計画案。' },
  { ts: BASE_TS + 56 * H + 100, version: 'v21.9', kind: 'help_offer', chapterId: 'mt-219', partIdx: 1, wordKey: wkB, pIdx: 2, tIdx: 0, helpOffered: ['advice', 'previous'] },
  { ts: BASE_TS + 56 * H + 200, version: 'v21.9', kind: 'help_open', chapterId: 'mt-219', partIdx: 1, wordKey: wkB, pIdx: 2, tIdx: 0, helpType: 'previous' },
  { ts: BASE_TS + 56 * H + 300, version: 'v21.9', kind: 'probe_reveal', chapterId: 'mt-219', partIdx: 1, wordKey: wkC, word: '準備', reading: 'じゅんび', pIdx: 2, tIdx: 2, sentenceStart: 0, samePlace: false, localExample: '最終準備だ。' },
  { ts: BASE_TS + 56 * H + 400, version: 'v21.9', kind: 'lookup', chapterId: 'mt-219', partIdx: 1, wordKey: wkA, word: '赴く', reading: 'おもむく', pIdx: 3, tIdx: 0, sentenceStart: 0, samePlace: false, localExample: '現地へ赴く。' },
  { ts: BASE_TS + 56 * H + 500, version: 'v21.9', kind: 'help_offer', chapterId: 'mt-219', partIdx: 1, wordKey: wkA, pIdx: 3, tIdx: 0, helpOffered: ['contrast', 'previous'] },
  // Unversioned post-v21.8 side event (kana_check)
  { ts: BASE_TS + 56 * H + 600, kind: 'kana_check', chapterId: 'mt-219', partIdx: 1, word: '戦闘', reading: 'せんとう', result: false },
  // Same-part lookup >20m before quiz 102 (tests cooldownAudit min10to30!)
  { ts: BASE_TS + 56 * H + 700, version: 'v21.9', kind: 'lookup', chapterId: 'mt-219', partIdx: 1, wordKey: '2000003|用意|ようい', word: '用意', reading: 'ようい', pIdx: 3, tIdx: 1, sentenceStart: 0, samePlace: false },

  // Quiz 102 on part 2, 20 min later and >= 24h after the v21.8 lookups.
  // 記憶 was tapped only in v21.8, so it is the one clean cross-version delayed answer.
  { ts: BASE_TS + 26 * H + 500, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: '2000004|記憶|きおく', word: '記憶', reading: 'きおく', pIdx: 1, tIdx: 4, sentenceStart: 10, samePlace: false, localExample: '古い記憶。' },
  { ts: BASE_TS + 56 * H + 20 * 60000, version: 'v21.9', kind: 'quiz_answer', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', quizSource: 'srs', word: '記憶', reading: 'きおく', kanji: '記', skill: 'reading', isRetry: false, assisted: false, isReturn: true, result: true },
  { ts: BASE_TS + 56 * H + 20 * 60000 + 100, version: 'v21.9', kind: 'quiz_answer', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', quizSource: 'part', word: '用意', reading: 'ようい', kanji: '用', skill: 'reading', isRetry: false, assisted: false, result: true },
  // Cross-word target-kanji transfer (unseen tested word 戦闘, target kanji 戦 previously seen ONLY in 戦場!)
  { ts: BASE_TS + 56 * H + 20 * 60000 + 200, version: 'v21.9', kind: 'quiz_answer', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', quizSource: 'part', word: '戦闘', reading: 'せんとう', kanji: '戦', skill: 'reading', isRetry: false, assisted: false, result: true },
  // Partner-kanji-only (NOT target transfer): unseen target 術 with seen partner 戦 -> 戦術
  { ts: BASE_TS + 56 * H + 20 * 60000 + 300, version: 'v21.9', kind: 'quiz_answer', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', quizSource: 'part', word: '戦術', reading: 'せんじゅつ', kanji: '術', skill: 'reading', isRetry: false, assisted: false, result: true },
  // Same-part retry
  { ts: BASE_TS + 56 * H + 20 * 60000 + 400, version: 'v21.9', kind: 'quiz_answer', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', quizSource: 'part', word: '失敗', reading: 'しっぱい', kanji: '失', skill: 'reading', isRetry: false, assisted: false, result: 'unknown' },
  { ts: BASE_TS + 56 * H + 20 * 60000 + 500, version: 'v21.9', kind: 'quiz_answer', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', quizSource: 'part', word: '失敗', reading: 'しっぱい', kanji: '失', skill: 'reading', isRetry: true, assisted: false, result: true },
  { ts: BASE_TS + 56 * H + 20 * 60000 + 600, version: 'v21.9', kind: 'quiz_finish', quizId: 102, chapterId: 'mt-219', partIdx: 1, mode: 'full', partStart: 2, partEnd: 4, partChars: 250, merged: true, mainCount: 5, retryCount: 1 },

  // Outside partsRange event (partIdx=21 = part 22) -> must NOT enter parts 1..10 metrics
  { ts: BASE_TS + 60 * H, version: 'v21.10', kind: 'lookup', chapterId: 'mt-219', partIdx: 21, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 220, tIdx: 0, sentenceStart: 0 }
];

const syntheticBackup = {
  version: 1,
  exportedAt: new Date(BASE_TS + 80 * H).toISOString(),
  settings: {
    checkpointMode: 'full',
    adaptiveLoad: true,
    reviewQuota: 6,
    llmKey: 'TOP-SECRET-API-KEY-DO-NOT-LEAK',
    llmEndpoint: 'https://secret-host.internal/v1'
  },
  partProgress: {
    'mt-219': {
      lockedParts: [
        { start: 0, end: 2 },
        { start: 2, end: 4 }
      ]
    }
  },
  kanjiStates: [
    { ch: '古', status: 'learning', nextReviewAt: BASE_TS + 10 * H, openReviews: [{ word: '古い' }] },
    { ch: '新', status: 'known', nextReviewAt: BASE_TS + 200 * H },
    { ch: '準', status: 'learning', nextReviewAt: BASE_TS - 200 * H } // overdue > 7d
  ],
  wordStates: [
    { id: '1498190', status: 'learning', surface: '赴く', reading: 'おもむく', ru: 'секретный перевод' }
  ],
  studyLog: events
};

// Minimal synthetic chapterData + mock dict to test corpus overlay, drift, and reconstructed load
const syntheticChapter = {
  id: 'mt-219',
  paragraphs: [
    { t: [{ s: '出張に', p: false }, { s: '赴く', r: 'おもむく', d: '1498190' }, { s: '準備', r: 'じゅんび', d: '2000002' }, { s: '。', p: true }] },
    { t: [{ s: '計画', r: 'けいかく', d: '2000001' }, { s: 'と', p: true }, { s: '記憶', r: 'きおく', d: '2000004' }, { s: '。', p: true }] },
    { t: [{ s: '計画', r: 'けいかく', d: '2000001' }, { s: 'の', p: true }, { s: '最終準備', r: 'さいしゅうじゅんび', d: '2000099' }, { s: '。', p: true }] }, // 準備 joined into compound!
    { t: [{ s: '赴く', r: 'おもむく', d: '1498190' }, { s: '用意', r: 'ようい', d: '2000003' }, { s: '。', p: true }] }
  ]
};
const mockEntries = {
  '1498190': { id: '1498190', k: ['赴く'], r: 'おもむく', ru: ['отправляться'] },
  '2000001': { id: '2000001', k: ['計画'], r: 'けいかく', ru: ['план'] },
  '2000002': { id: '2000002', k: ['準備'], r: 'じゅんび', ru: ['подготовка'] },
  '2000003': { id: '2000003', k: ['用意'], r: 'ようい', ru: ['приготовление'] },
  '2000004': { id: '2000004', k: ['記憶'], r: 'きおく', ru: ['память'] },
  '2000099': { id: '2000099', k: ['最終準備'], r: 'さいしゅうじゅんび', ru: ['финальная подготовка'] }
};
const mockDict = {
  getEntry: (id) => mockEntries[id] || null,
  getGlossary: () => null,
  getIdiom: () => null,
  lookupSurface: (s) => Object.values(mockEntries).find((e) => e.k.includes(s)) || null,
  novelHistory: { chapters: [{ id: 'mt-219' }], positions: {} },
  kanjiMap: {}
};

const res = analyzeHelpResults(syntheticBackup, {
  chapterId: 'mt-219',
  partsRange: [1, 10],
  chapterData: syntheticChapter,
  dict: mockDict
});

// --- ASSERTIONS ON META & BOUNDARIES ---
assert.equal(res.meta.chapterId, 'mt-219');
assert.deepEqual(res.meta.partsRange, [1, 10]);
assert.equal(res.meta.chapterEventsOutsideRange, 1); // part 22 excluded
assert.deepEqual(res.meta.versionsPresent, ['v21.8', 'v21.9']);
assert.equal(res.meta.hasV2111, false);
assert.equal(res.meta.unversionedSplit.preVersionedCount, 7);
assert.equal(res.meta.unversionedSplit.postVersionedSideCount, 2); // quiz_dispute + kana_check
assert.deepEqual(res.meta.phaseBoundaries.rereadParts1Based, [1]);
assert.equal(res.meta.phaseBoundaries.newParts1Based[0], 2);
assert.equal(res.meta.settingsFlags.checkpointMode, 'full');
assert.equal(res.meta.settingsFlags.llmKey, undefined);
assert.equal(res.meta.coordinateDrift.reasonCounts.joined_into_compound, 1); // 準備 in pIdx=2 joined into 最終準備

// --- ASSERTIONS ON HELP (PREVIOUS & CONTRAST) ---
// previous offered at 2 unique places in v21.9 (wkB p2t0 -> opened, wkA p3t0 -> not opened) => 1/2 (50.0%)
assert.equal(res.help.overall.previous.differentSentenceReturnPlaces, 3); // wkB p2t0, wkC p2t2, wkA p3t0
assert.equal(res.help.overall.previous.probeOnlyReturnPlaces, 1); // wkC p2t2
assert.equal(res.help.overall.previous.inspectorReturnPlaces, 2); // wkB p2t0, wkA p3t0
assert.equal(res.help.overall.previous.offeredPlaces, 2);
assert.equal(res.help.overall.previous.openedPlaces, 1);
assert.equal(res.help.overall.previous.openedOfOfferedPlaces.text, '1/2 (50.0%)');
assert.equal(res.help.overall.previous.offeredCrossPartPlaces, 2);
assert.equal(res.help.overall.previous.offeredSamePartPlaces, 0);
// wkB had pre-v21.8 lookup in mt-218 and NO positioned prior at p1t0 and p1t3; wkC had pre-v21.8 lookup in mt-219 part 1 and NO positioned prior at p0t2
assert.equal(res.help.overall.previous.lostToPreVersionedBoundary.n, 3);
// contrast: offered 1 (wkA p3t0), opened 0 => 0/1 (0.0%); tapped probe only = 1 (wkA p0t0), inspector = 1 (wkA p3t0)
assert.equal(res.help.overall.contrast.offeredPlaces, 1);
assert.equal(res.help.overall.contrast.openedPlaces, 0);
assert.equal(res.help.overall.contrast.openedOfOfferedPlaces.text, '0/1 (0.0%)');
assert.equal(res.help.overall.contrast.tappedProbeOnlyPlaces, 1);
assert.equal(res.help.overall.contrast.tappedInspectorPlaces, 1);
assert.equal(res.help.overall.contrast.textOccurrences.total, 2);
assert.equal(res.help.overall.contrast.textOccurrences.eligible, 2);
assert.equal(res.help.overall.contrast.textOccurrences.textBuild, 'current_dist');
// A return after the offer counts even when it lies outside partsRange (wkB in part 22)
assert.equal(res.help.overall.previous.downstreamAfterOffer.laterDiffPlaceLookups, 1);
// The text scan covers only the requested parts
const part2 = analyzeHelpResults(syntheticBackup, { partsRange: [2, 2], chapterData: syntheticChapter, dict: mockDict });
assert.equal(part2.help.overall.contrast.textOccurrences.paragraphsScanned, 2);
assert.equal(part2.help.overall.contrast.textOccurrences.total, 1);

// --- ASSERTIONS ON LOOKUPS (DIFFERENT CONTEXTS VS REPEATED TAPS VS KANA) ---
const lk = res.lookups.overallVersioned;
assert.equal(lk.eventBreakdown.kanaOnlyLookupEvents.total, 2);
assert.equal(lk.eventBreakdown.kanaOnlyLookupEvents.positioned, 1);
assert.equal(lk.eventBreakdown.kanaOnlyLookupEvents.unpositioned, 1);
// Kanji positioned events:
// wkA: p0t0(P), p3t0(L) -> 2 places, 2 sentences
// wkC: p0t2(P,L,L), p2t2(P) -> 2 places, 2 sentences, 2 extra same-pos taps
// wkB: p1t0(L), p1t3(L same sent!), p2t0(L diff sent) -> 3 places, 2 sentences, 1 sameSentDiffPos
// 記憶: p1t4(L) -> 1 place, 1 sent
// 用意: p3t1(L) -> 1 place, 1 sent
assert.equal(lk.placeBreakdownKanji.uniqueWords, 5);
assert.equal(lk.placeBreakdownKanji.uniquePlaces, 9);
assert.equal(lk.placeBreakdownKanji.samePosExtraTaps, 2);
// wkC: kana -> card is one normal opening, only the second card opening is a repeat
assert.equal(lk.placeBreakdownKanji.kanaAndCardSteps, 1);
assert.equal(lk.placeBreakdownKanji.sameActionRepeats.text, '1/11 (9.1%)');
assert.equal(lk.multiContext.kanjiAll.sameSentDiffPos, 1);
assert.equal(lk.multiContext.kanjiAll.multiPlaceWords.text, '3/5 (60.0%)');
assert.equal(lk.multiContext.kanjiAll.multiSentenceWords.text, '3/5 (60.0%)');
// Kanji inspector ONLY (excludes probe_reveal wkA p0t0 and wkC p2t2 -> ONLY wkB is multi-sentence in inspector!)
assert.equal(lk.multiContext.kanjiInspectorOnly.multiSentenceWords.text, '1/5 (20.0%)');
// Kanji probe_reveal ONLY (wkA p0t0, wkC p0t2, wkC p2t2 -> ONLY wkC is multi-sentence in probe_reveal!)
assert.equal(lk.multiContext.kanjiProbeRevealOnly.multiSentenceWords.text, '1/2 (50.0%)');
// Kana-only separated cleanly
assert.equal(lk.multiContext.kanaOnly.multiSentenceWords.text, '0/1 (0.0%)');
assert.equal(lk.multiContext.kanaOnly.unpositionedEvents, 1);
// Per-version vs cross-version proof: in v21.8 alone multiSentence is 0/4; in v21.9 alone 0/4; cross-version is 3/5!
assert.equal(res.lookups.byVersion['v21.8'].multiContext.kanjiAll.multiSentenceWords.n, 0);
assert.equal(res.lookups.byVersion['v21.9'].multiContext.kanjiAll.multiSentenceWords.n, 0);
// Shared kanji words between reread part 1 and new part 2: wkA, wkB, wkC = 3
assert.equal(res.lookups.byPhase.sharedKanjiWordsBetweenRereadAndNew, 3);
// Pass 1 vs Pass 2 surface overlap on part 1: 準備 overlapped among {赴く, 準備, 計画, 記憶} -> 1/4
assert.equal(res.lookups.byPhase.firstPassVsRereadSurfaceOverlap.overlapAll.text, '1/4 (25.0%)');
assert.equal(res.lookups.byPhase.firstPassVsRereadSurfaceOverlap.pass1SurfacesTappedAgain.text, '1/1 (100.0%)');

// --- ASSERTIONS ON READING, DISPUTES, COOLDOWN AUDIT, AND DELAYED READING ---
// v21.8: 2 independent hits (古い, 新語), 誤問 disputed -> 2/2 (100.0%)
assert.equal(res.reading.accuracyByVersion['v21.8'].reading.independent.text, '2/2 (100.0%)');
// Cooldown audit in new parts (part 2): 用意 looked up 20m ago (1/1 in min10to30), 戦闘/戦術/失敗 never looked up -> 2/3
assert.equal(res.reading.cooldownAudit.newPartsVersioned.samePartLookedUpOver10mAgo.text, '1/1 (100.0%)');
assert.equal(res.reading.cooldownAudit.newPartsVersioned.samePartOver10mGapBuckets.min10to30.text, '1/1 (100.0%)');
assert.equal(res.reading.cooldownAudit.newPartsVersioned.neverLookedUpInLog.text, '2/3 (66.7%)');
// Delayed reading:
// - Per-version strict 24h: 0/0 in v21.8 and 0/0 in v21.9!
// - Cross-version within v21.8..v21.9: 記憶 (v21.8 lookup -> v21.9 quiz 30h later) => 1/1 (100.0%)!
assert.equal(res.reading.delayedReading.strictPerVersion24h['v21.8'].rate.text, 'нет данных');
assert.equal(res.reading.delayedReading.strictPerVersion24h['v21.9'].rate.text, 'нет данных');
assert.equal(res.reading.delayedReading.strictCrossVersionInVersioned24h.rate.text, '1/1 (100.0%)');
// - Supplementary after retry correction (古い retry ok in pre-v21.8 -> v21.8 quiz 26h later = 1/1 in 20-48h)
assert.equal(res.reading.delayedReading.supplementaryAfterRetryCorrection.versionedOnly.h20to48.text, '1/1 (100.0%)');
// Queue state
assert.equal(res.reading.queueState.overdueLearning, 2);
assert.equal(res.reading.queueState.overdue7dPlus, 1);
assert.equal(res.reading.queueState.totalOpenReviews, 1);

// --- ASSERTIONS ON LOAD PER 1000 CHARS ---
// v21.8 quiz 101 deduplicated: 1 test, 100 chars, 3 main, 0 retry -> 30/1000
assert.equal(res.load.loggedQuizLoad.byVersion['v21.8'].tests, 1);
assert.equal(res.load.loggedQuizLoad.byVersion['v21.8'].questionsPer1000, 30);
// v21.9 quiz 102: 1 test, 250 chars, 5 main, 1 retry -> 20 q/1000, 24 att/1000
assert.equal(res.load.loggedQuizLoad.byVersion['v21.9'].questionsPer1000, 20);
assert.equal(res.load.loggedQuizLoad.byVersion['v21.9'].attemptsPer1000, 24);
assert.equal(res.load.loggedQuizLoad.byVersion['v21.9'].mergedTests, 1);
// Reconstructed pre-versioned short part 1: para 0..1 chars = (3+2+2+1) + (2+1+2+1) = 14 chars, 2 main, 1 retry
assert.equal(res.load.reconstructedPreVersionedQuizLoad.shortParts.chars, 14);
assert.equal(res.load.reconstructedPreVersionedQuizLoad.shortParts.mainQuestions, 2);
assert.equal(res.load.reconstructedPreVersionedQuizLoad.shortParts.retries, 1);

// --- ASSERTIONS ON TRANSFER PROXIES ---
// 戦闘: target 戦 seen in 戦場 (mt-218), unseen tested word -> 1/1
assert.equal(res.transfer.crossWordTargetKanjiQuiz.unseenTestedWord.versioned.text, '1/1 (100.0%)');
// 戦術: target 術 unseen, partner 戦 seen -> NOT target transfer, counted separately -> 1/1
assert.equal(res.transfer.crossWordTargetKanjiQuiz.partnerKanjiOnlySeenEarlierNotTargetTransfer.versioned.text, '1/1 (100.0%)');
assert.equal(res.transfer.laterTextSentenceReencounters.caveat, 'absence_of_tap_does_not_prove_recognition_or_transfer');
assert.equal(res.transfer.directNovelSentenceProbes.preVersionedCount, 1);
assert.equal(res.transfer.directNovelSentenceProbes.versionedPeriodCount, 0);

// --- ASSERTIONS ON PRIVACY / ANONYMIZATION ---
const serialized = JSON.stringify(res);
assert.equal(/[\u3040-\u30FF\u4E00-\u9FFF]/.test(serialized), false, 'Output must not contain Japanese text from user data');
assert.equal(serialized.includes('TOP-SECRET-API-KEY'), false, 'Output must not contain llmKey');
assert.equal(serialized.includes('secret-host.internal'), false, 'Output must not contain llmEndpoint');
assert.equal(serialized.includes('секретный перевод'), false, 'Output must not contain personal translations');

// --- AGREEMENT WITH scripts/reading-results.mjs ON SINGLE-VERSION COHORT ---
const singleVerLog = events.filter((e) => e.version === 'v21.9');
const rr = readingReport({ studyLog: singleVerLog }).versions['v21.9'];
const hr = analyzeHelpResults({ studyLog: singleVerLog }, { chapterId: 'mt-219', partsRange: [1, 10] });
assert.equal(hr.reading.accuracyByVersion['v21.9'].reading.independent.text, rr.reading.independent);
assert.equal(hr.load.loggedQuizLoad.byVersion['v21.9'].questionsPer1000, rr.load.questionsPer1000);
assert.equal(hr.load.loggedQuizLoad.byVersion['v21.9'].attemptsPer1000, rr.load.attemptsPer1000);
assert.equal(hr.help.byVersion['v21.9'].previous.openedOfOfferedPlaces.text, rr.help.previous);
assert.equal(hr.help.byVersion['v21.9'].contrast.openedOfOfferedPlaces.text, rr.help.contrast);

// --- GRACEFUL HANDLING: ANALYTICS-ONLY + PURE PRE-VERSIONED + v21.11 DETECTION ---
const preOnly = analyzeHelpResults({
  studyLog: [
    { ts: BASE_TS, kind: 'lookup', chapterId: 'mt-219', partIdx: 0, word: '準備', reading: 'じゅんび' },
    { ts: BASE_TS + 2 * D, kind: 'quiz_answer', chapterId: 'mt-219', partIdx: 0, word: '準備', reading: 'じゅんび', skill: 'reading', isRetry: false, assisted: false, result: true }
  ]
});
assert.equal(preOnly.meta.versionsPresent.length, 0);
assert.equal(preOnly.meta.hasV2111, false);
assert.equal(preOnly.reading.queueState, null);
assert.equal(preOnly.load.loggedQuizLoad.byPhase.allVersioned, null);
assert.equal(preOnly.reading.delayedReading.strictFullLogLookupToAnyChapter24h.rate.text, '1/1 (100.0%)');

const withV2111 = analyzeHelpResults({
  studyLog: [
    { ts: BASE_TS, version: 'v21.11', kind: 'lookup', chapterId: 'mt-219', partIdx: 5, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 210, tIdx: 0, sentenceStart: 0 }
  ]
});
assert.equal(withV2111.meta.hasV2111, true);
assert.equal(withV2111.help.overall.contrast.catalogVersion, 'v21.8-v21.11');

const withV2112 = analyzeHelpResults({
  studyLog: [
    { ts: BASE_TS, version: 'v21.12', kind: 'lookup', chapterId: 'mt-219', partIdx: 5, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 210, tIdx: 0, sentenceStart: 0 }
  ]
});
assert.equal(withV2112.meta.hasV2111, false);
assert.equal(withV2112.help.overall.contrast.catalogVersion, 'v21.12');

// v21.12 offered 500 words. A word added later was not on its screen.
assert.equal(V2112_CONTRAST_KEYS.size, 500);
// The same words as in commit b8edc97. Removing an old word and adding another keeps the size.
assert.equal(createHash('sha256').update([...V2112_CONTRAST_KEYS].sort().join('\n')).digest('hex'),
  'caffc9bf9121c8ab2af5cbc8e2cc36a1ac648f0ed550ebd7459a2952350bee62');
const tapsOnAdded = (version) => analyzeHelpResults({
  studyLog: [{ ts: BASE_TS, version, kind: 'lookup', chapterId: 'mt-219', partIdx: 5, wordKey: '1570620|罠|わな', word: '罠', reading: 'わな', pIdx: 78, tIdx: 8, sentenceStart: 0 }]
}).help.overall.contrast;
assert.deepEqual(['v21.12', 'v21.13'].map((v) => [tapsOnAdded(v).catalogVersion, tapsOnAdded(v).tappedInspectorPlaces]), [['v21.12', 0], ['current', 1]]);
// Corpus text scanning for v21.12 must also ignore words added after v21.12.
const addedChapter = { id: 'mt-219', paragraphs: [{ t: [{ s: 'それは', p: false }, { s: '罠', r: 'わな', d: '1570620' }, { s: 'だ。', p: false }] }] };
const addedDict = { ...mockDict, getEntry: (id) => (id === '1570620' ? { id: '1570620', k: ['罠'], r: 'わな', ru: ['ловушка'] } : mockDict.getEntry(id)) };
const scanAdded = (version) => analyzeHelpResults({
  partProgress: { 'mt-219': { lockedParts: [{ start: 0, end: 1 }] } },
  studyLog: [{ ts: BASE_TS, version, kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: '1570620|罠|わな', word: '罠', reading: 'わな', pIdx: 0, tIdx: 1, sentenceStart: 0 }]
}, { chapterData: addedChapter, dict: addedDict }).help.overall.contrast.textOccurrences;
assert.deepEqual(['v21.12', 'v21.13'].map((v) => [scanAdded(v).catalog, scanAdded(v).total, scanAdded(v).eligible]), [['v21.12', 0, 0], ['current', 1, 1]]);

// --- A LATER CATALOG MUST NOT REACH EARLIER EVENTS ---
const oldKeys = new Set(['1578850|行く|いく', '1604800|向かう|むかう', wkA, '1221270|帰る|かえる', '1535880|戻る|もどる', '1259290|見る|みる',
  '1259140|見える|みえる', '1589350|思う|おもう', '1281020|考える|かんがえる', '1587040|言う|いう', '1562350|話す|はなす', '1441870|伝える|つたえる']);
const laterKey = readingContrasts.flatMap(([, rows]) => rows.map(([k]) => k)).find((k) => !oldKeys.has(k));
const tapOn = (version, wordKey, partIdx) => ({
  ts: BASE_TS + partIdx * H, version, kind: 'lookup', chapterId: 'mt-219', partIdx, wordKey,
  word: wordKey.split('|')[1], reading: wordKey.split('|')[2], pIdx: partIdx * 2, tIdx: 0, sentenceStart: 0
});
const mixedCatalogs = analyzeHelpResults({
  partProgress: syntheticBackup.partProgress,
  studyLog: [tapOn('v21.10', wkA, 0), ...(laterKey ? [tapOn('v21.10', laterKey, 0), tapOn('v21.12', laterKey, 1)] : [tapOn('v21.12', wkA, 1)])]
}, { chapterData: syntheticChapter, dict: mockDict }).help.overall.contrast;
assert.equal(mixedCatalogs.catalogVersion, 'mixed');
assert.equal(mixedCatalogs.tappedInspectorPlaces, 2); // the v21.10 tap on a word added later is not a contrast word
assert.deepEqual(mixedCatalogs.textOccurrences.byCatalog.map((c) => [c.catalog, c.paragraphsScanned]), [['v21.8-v21.11', 2], ['v21.12', 2]]);
assert.throws(() => analyzeHelpResults(syntheticBackup, { contrastCatalog: 'v21.7' }));

// --- STRICT DELAYED READING EDGE CASES ---
const dBase = BASE_TS;
const mkLk = (ts, version, word, reading) => ({ ts, version, kind: 'lookup', chapterId: 'mt-219', partIdx: 0, word, reading });
const mkQa = (ts, version, word, reading, extra = {}) => ({
  ts, version, kind: 'quiz_answer', chapterId: 'mt-219', partIdx: 0, mode: 'full', skill: 'reading',
  word, reading, isRetry: false, assisted: false, result: true, ...extra
});
// 1) Boundary: 24h - 1ms does NOT qualify; exactly 24h DOES qualify
assert.equal(
  analyzeHelpResults({ studyLog: [mkLk(dBase, 'v21.8', '境界', 'きょうかい'), mkQa(dBase + D - 1, 'v21.9', '境界', 'きょうかい')] })
    .reading.delayedReading.strictCrossVersionInVersioned24h.rate.text,
  'нет данных'
);
assert.equal(
  analyzeHelpResults({ studyLog: [mkLk(dBase, 'v21.8', '境界', 'きょうかい'), mkQa(dBase + D, 'v21.9', '境界', 'きょうかい')] })
    .reading.delayedReading.strictCrossVersionInVersioned24h.rate.text,
  '1/1 (100.0%)'
);
// 2) Intervening touch within 24h excludes from delayedReading
const touchRes = analyzeHelpResults({
  studyLog: [
    mkLk(dBase, 'v21.8', '接触', 'せっしょく'),
    { ...mkLk(dBase + 12 * H, 'v21.9', '接触', 'せっしょく'), kind: 'probe_reveal' },
    mkQa(dBase + 25 * H, 'v21.9', '接触', 'せっしょく')
  ]
}).reading.delayedReading.strictCrossVersionInVersioned24h;
assert.equal(touchRes.rate.text, 'нет данных');
assert.equal(touchRes.excludedRecentTouch, 1);
// 3) Assisted answer excluded
const astRes = analyzeHelpResults({
  studyLog: [mkLk(dBase, 'v21.8', '補助', 'ほじょ'), mkQa(dBase + 26 * H, 'v21.9', '補助', 'ほじょ', { assisted: true })]
}).reading.delayedReading.strictCrossVersionInVersioned24h;
assert.equal(astRes.rate.text, 'нет данных');
assert.equal(astRes.excludedAssisted, 1);
// 4) Missed first delayed answer is NOT replaced by later hit
assert.equal(
  analyzeHelpResults({
    studyLog: [
      mkLk(dBase, 'v21.8', '忘却', 'ぼうきゃく'),
      mkQa(dBase + 26 * H, 'v21.9', '忘却', 'ぼうきゃく', { result: 'unknown' }),
      mkQa(dBase + 72 * H, 'v21.10', '忘却', 'ぼうきゃく', { result: true })
    ]
  }).reading.delayedReading.strictCrossVersionInVersioned24h.rate.text,
  '0/1 (0.0%)'
);

// 5) Tapped words asked only within hours: the strict slice stays empty and the report shows why
const sameDay = analyzeHelpResults({
  studyLog: [mkLk(dBase, 'v21.8', '当日', 'とうじつ'), mkQa(dBase + 4 * H, 'v21.8', '当日', 'とうじつ')]
}).reading.delayedReading;
assert.equal(sameDay.strictCrossVersionInVersioned24h.rate.text, 'нет данных');
assert.deepEqual(sameDay.askedAfterVersionedTap, { mainReadingQuestions: 1, maxHoursSinceFirstTap: 4 });
// 6) One correction is credited with the next attempt only
const corrected = analyzeHelpResults({
  studyLog: [
    mkQa(dBase, 'v21.8', '訂正', 'ていせい', { isRetry: true }),
    mkQa(dBase + 26 * H, 'v21.9', '訂正', 'ていせい', { result: false }),
    mkQa(dBase + 60 * H, 'v21.9', '訂正', 'ていせい')
  ]
}).reading.delayedReading.supplementaryAfterRetryCorrection.allChapter;
assert.equal(corrected.h20to48.text, '0/1 (0.0%)');
assert.equal(corrected.gt48h.text, 'нет данных');

// --- PREVIOUS: AN EARLIER PLACE IN ANOTHER CHAPTER COUNTS, AS IN THE APP ---
const crossChapter = analyzeHelpResults({
  studyLog: [
    { ...tapOn('v21.10', wkB, 0), chapterId: 'mt-218', localExample: '前の章。' },
    { ...tapOn('v21.10', wkB, 1), localExample: '次の章。' },
    { ...tapOn('v21.10', wkB, 1), kind: 'help_offer', helpOffered: ['previous'], ts: BASE_TS + H + 1 }
  ]
}).help.overall.previous;
assert.equal(crossChapter.inspectorReturnPlaces, 1);
assert.equal(crossChapter.offeredCrossPartPlaces, 1);

// --- PREVIOUS BLOCKED REASON (SAME localExample) ---
const blockedSameEx = analyzeHelpResults({
  studyLog: [
    { ts: dBase, version: 'v21.8', kind: 'lookup', chapterId: 'mt-219', partIdx: 0, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 0, tIdx: 0, sentenceStart: 0, localExample: '同じ文。' },
    { ts: dBase + H, version: 'v21.9', kind: 'lookup', chapterId: 'mt-219', partIdx: 1, wordKey: wkB, word: '計画', reading: 'けいかく', pIdx: 1, tIdx: 0, sentenceStart: 0, localExample: '同じ文。' }
  ]
}).help.overall.previous;
assert.equal(blockedSameEx.blockedInspectorReturnPlaces, 1);
assert.equal(blockedSameEx.blockedReasonCounts.same_or_missing_localExample, 1);

// --- THE SCOPE IS ALWAYS EXPLICIT, IN THE FUNCTION AND ON THE COMMAND LINE ---
for (const scope of [undefined, { chapterId: 'mt-219' }, { partsRange: [1, 10] }]) assert.throws(() => analyze(syntheticBackup, scope), /Нужны глава и части/);
const dir = mkdtempSync(path.join(tmpdir(), 'help-results-'));
try {
  const file = path.join(dir, 'log.json');
  writeFileSync(file, JSON.stringify(syntheticBackup));
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./help-results.mjs', import.meta.url)), file, '--no-corpus', ...args], { encoding: 'utf8' });
  for (const args of [[], ['--chapter', 'mt-219'], ['--parts', '1-10']]) {
    const refused = cli(...args);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Использование/);
  }
  for (const [parts, outside] of [['1-10', 1], ['1-22', 0]]) {
    const run = cli('--chapter', 'mt-219', '--parts', parts);
    assert.equal(run.status, 0, run.stderr);
    const { meta } = JSON.parse(run.stdout);
    assert.deepEqual([meta.chapterId, meta.partsRange.join('-'), meta.chapterEventsOutsideRange], ['mt-219', parts, outside]);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// --- OPTIONAL REPO CORPUS LOADER CHECK ---
const ctx = await loadChapterContext('mt-219');
if (ctx) {
  assert.ok(Array.isArray(ctx.chapterData.paragraphs) && ctx.chapterData.paragraphs.length > 200);
  assert.ok(Object.keys(ctx.dict.kanjiMap).length > 1000);
}

console.log('HELP RESULTS P2 OK');
