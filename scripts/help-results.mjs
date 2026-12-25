import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  readingContrasts,
  occurrenceKey,
  occurrenceCounts,
  lookupPosition,
  readingHelp
} from '../app/js/context-helper.js';
import { extractKanjiChars } from '../app/js/jp-analyzer.js';
import { automaticReadingWarning } from '../app/js/study-engine.js';

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const SESSION_GAP_MS = 1800000;
const CURRENT_CONTRAST_KEYS = new Set(readingContrasts.flatMap(([, rows]) => rows.map(([k]) => k)));
// Exact 5-group / 12-word catalog and guard shipped in v21.8-v21.11 (docs/audit/help-21.8.md, 46e103e).
// Later versions use the catalog in the working copy. If it changes again, freeze the previous one here the same way.
const V218_CONTRAST_KEYS = new Set([
  '1578850|行く|いく', '1604800|向かう|むかう', '1498190|赴く|おもむく',
  '1221270|帰る|かえる', '1535880|戻る|もどる',
  '1259290|見る|みる', '1259140|見える|みえる',
  '1589350|思う|おもう', '1281020|考える|かんがえる',
  '1587040|言う|いう', '1562350|話す|はなす', '1441870|伝える|つたえる'
]);
// The catalog of v21.12 is the current one without these words. No word was dropped and no guard of an older
// word changed since then, so readingHelp answers for both.
const ADDED_AFTER_V2112 = new Set([
  '1570620|罠|わな', '1173340|餌|えさ', '1218130|企み|たくらみ', '1309630|思惑|おもわく', '1432670|追放|ついほう', '1992980|国外追放|こくがいついほう',
  '1518730|亡命|ぼうめい', '1416520|脱出|だっしゅつ', '1536010|問題|もんだい', '1225630|疑問|ぎもん', '1335210|従う|したがう', '1451150|働く|はたらく',
  '1304760|仕える|つかえる', '1202230|皆殺し|みなごろし', '1299050|殺害|さつがい', '1299100|殺人|さつじん', '1396240|全滅|ぜんめつ',
  '1413530|大型|おおがた', '1232180|巨大|きょだい', '1476060|莫大|ばくだい', '1414870|大幅|おおはば', '1587590|今まで|いままで', '1335400|従来|じゅうらい',
  '1401310|相変わらず|あいかわらず', '1459400|内容|ないよう', '1351760|詳細|しょうさい', '1351730|詳しい|くわしい', '1310450|旨|むね',
  '1459460|内乱|ないらん', '1481090|反乱|はんらん', '1782390|権力争い|けんりょくあらそい', '1437710|撤回|てっかい', '1199030|解除|かいじょ',
  '1472100|廃止|はいし', '2842204|無効化|むこうか', '1327720|手紙|てがみ', '1654010|書状|しょじょう', '1344200|書類|しょるい', '1220930|機嫌|きげん',
  '1352860|上機嫌|じょうきげん', '1491820|不機嫌|ふきげん', '1414790|大半|たいはん', '1414580|大抵|たいてい', '1414470|大体|だいたい',
  '1219260|基本的|きほんてき', '1263120|減る|へる', '1263110|減らす|へらす', '1263210|減少|げんしょう', '1434250|低下|ていか', '1388170|先ほど|さきほど',
  '1388300|先日|せんじつ', '2216900|この前|このまえ', '1355710|城|しろ', '1615100|城塞|じょうさい', '1181460|王宮|おうきゅう', '1228460|宮廷|きゅうてい'
]);
export const V2112_CONTRAST_KEYS = new Set([...CURRENT_CONTRAST_KEYS].filter((k) => !ADDED_AFTER_V2112.has(k)));
const V218_TO_V2111_VERSIONS = new Set(['v21.8', 'v21.9', 'v21.10', 'v21.11']);
const SAFE_SETTINGS_KEYS = [
  'furiganaMode', 'furiganaThreshold', 'hideRepeatedFurigana', 'showRareAlways',
  'readingMode', 'partKanjiTarget', 'testSkipJlpt', 'reviewQuota', 'adaptiveLoad',
  'enableCompoundTyping', 'checkpointMode', 'includeExternalInCheckpoint',
  'tryBeforeFurigana', 'autoSaveLookups', 'enableAudioAfterAttempt', 'supportMode'
];

function isUnrelatedContrastV218(pos) {
  if (pos.wordKey === '1498190|赴く|おもむく' && pos.localSense === 'куда влечёт любопытство') return true;
  const [, base] = String(pos.wordKey || '').split('|');
  const prefix = pos.localExample?.split(pos.word)[0] || '';
  return (
    (base === '行く' && /[てで]$/.test(prefix)) ||
    (base === '見る' && /[てで]$/.test(prefix)) ||
    (base === '見える' && /(?:ように|そうに|く)$/.test(prefix))
  );
}

const hasKanji = (s) => /\p{Script=Han}/u.test(String(s || ''));
const isAnswer = (e) => e.kind === 'quiz_answer';
const isMain = (e) => isAnswer(e) && e.isRetry === false;
const isIndependent = (e) => isMain(e) && e.assisted === false && !e.disputed;
const isLookup = (e) => e.kind === 'lookup' || e.kind === 'probe_reveal';
const isPositioned = (e) => Boolean(e.wordKey && e.chapterId && Number.isInteger(e.pIdx) && Number.isInteger(e.tIdx) && e.pIdx >= 0 && e.tIdx >= 0);
const hasSentence = (e) => isPositioned(e) && Number.isInteger(e.sentenceStart) && e.sentenceStart >= 0;
const placeKey = (e) => JSON.stringify([e.wordKey, e.chapterId, e.pIdx, e.tIdx]);
const sentenceKey = (e) => JSON.stringify([e.chapterId, e.pIdx, e.sentenceStart]);
const pairKey = (e) => (e.word && e.reading ? JSON.stringify([e.word, e.reading]) : null);

function frac(n, d) {
  return {
    n,
    d,
    pct: d ? +((100 * n) / d).toFixed(1) : null,
    text: d ? `${n}/${d} (${((100 * n) / d).toFixed(1)}%)` : 'нет данных'
  };
}

function round2(x) {
  return Number.isFinite(x) ? +x.toFixed(2) : null;
}

function countBy(list, fn) {
  const out = {};
  for (const x of list) {
    const k = fn(x);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function countSessions(events) {
  let sessions = 0;
  let last = null;
  for (const e of events) {
    if (last === null || e.ts - last >= SESSION_GAP_MS) sessions++;
    last = e.ts;
  }
  return sessions;
}

function dateSpan(events) {
  if (!events.length) return null;
  return {
    from: new Date(events[0].ts).toISOString(),
    to: new Date(events[events.length - 1].ts).toISOString()
  };
}

function partSpan1Based(events) {
  const parts = events.map((e) => e.partIdx).filter(Number.isInteger);
  if (!parts.length) return null;
  return [Math.min(...parts) + 1, Math.max(...parts) + 1];
}

function applyDisputes(sortedLog) {
  const out = sortedLog.slice();
  let latest;
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    if (isAnswer(e)) latest = i;
    if (e.kind === 'quiz_finish') latest = undefined;
    if (
      e.kind === 'quiz_dispute' &&
      latest !== undefined &&
      ['word', 'kanji', 'chapterId', 'partIdx', 'mode'].every((k) => out[latest][k] === e[k])
    ) {
      out[latest] = { ...out[latest], disputed: true };
    }
  }
  return out;
}

function baseWordKey(tok, entry) {
  if (tok.g && (!entry || !entry.k?.includes(tok.s) || entry.k[0] !== tok.s)) return `g:${tok.g}`;
  if (entry?.id) return entry.id;
  if (tok.g) return `g:${tok.g}`;
  return `s:${tok.b || tok.s}`;
}

function analyzeMultiContext(events) {
  const words = new Map();
  const seenPos = new Set();
  const seenSentByWord = new Map();
  let samePosExtraTaps = 0;
  let sameSentDiffPos = 0;
  let diffSentReturnPlaces = 0;
  const returnMeta = [];

  for (const e of events) {
    if (!hasSentence(e)) continue;
    const pl = placeKey(e);
    const s = sentenceKey(e);
    if (!words.has(e.wordKey)) {
      words.set(e.wordKey, { places: new Set(), sentences: new Set(), parts: new Set(), firstEv: e });
    }
    const rec = words.get(e.wordKey);
    if (seenPos.has(pl)) {
      samePosExtraTaps++;
    } else {
      seenPos.add(pl);
      if (!seenSentByWord.has(e.wordKey)) seenSentByWord.set(e.wordKey, new Map());
      const ss = seenSentByWord.get(e.wordKey);
      if (ss.size > 0) {
        if (ss.has(s)) {
          sameSentDiffPos++;
        } else {
          diffSentReturnPlaces++;
          const firstEv = [...ss.values()][0];
          const gapH = (e.ts - firstEv.ts) / HOUR_MS;
          returnMeta.push({
            place: pl,
            diffPart: Number.isInteger(e.partIdx) && Number.isInteger(firstEv.partIdx) && e.partIdx !== firstEv.partIdx,
            gapH
          });
        }
      }
      if (!ss.has(s)) ss.set(s, e);
    }
    rec.places.add(pl);
    rec.sentences.add(s);
    if (Number.isInteger(e.partIdx)) rec.parts.add(e.partIdx);
  }

  const lookupPlaces = new Set(events.filter((e) => hasSentence(e) && e.kind === 'lookup').map(placeKey));
  const vals = [...words.values()];
  const uniquePlaces = vals.reduce((n, w) => n + w.places.size, 0);
  const multiPlace = vals.filter((w) => w.places.size > 1).length;
  const multiSent = vals.filter((w) => w.sentences.size > 1).length;
  const multiPart = vals.filter((w) => w.parts.size > 1).length;

  return {
    events: events.filter(hasSentence).length,
    uniqueWords: words.size,
    uniquePlaces,
    samePosExtraTaps,
    sameSentDiffPos,
    diffSentReturnPlaces,
    multiPlaceWords: frac(multiPlace, words.size),
    multiSentenceWords: frac(multiSent, words.size),
    multiPartWords: frac(multiPart, words.size),
    returnBreakdown: {
      diffPart: returnMeta.filter((r) => r.diffPart).length,
      samePartDiffSent: returnMeta.filter((r) => !r.diffPart).length,
      gapGe24h: returnMeta.filter((r) => r.gapH >= 24).length,
      gap1to24h: returnMeta.filter((r) => r.gapH >= 1 && r.gapH < 24).length,
      gapLt1h: returnMeta.filter((r) => r.gapH < 1).length,
      atReturnInspector: returnMeta.filter((r) => lookupPlaces.has(r.place)).length,
      atReturnProbeOnly: returnMeta.filter((r) => !lookupPlaces.has(r.place)).length
    }
  };
}

function summarizeLookupSlice(events) {
  const lkAll = events.filter(isLookup);
  const kanjiEvs = lkAll.filter((e) => hasKanji(e.word));
  const kanaEvs = lkAll.filter((e) => !hasKanji(e.word));
  const posKanji = kanjiEvs.filter(hasSentence);
  const posKana = kanaEvs.filter(hasSentence);

  const placesKanji = new Set(posKanji.map(placeKey));
  const placesLk = new Set(posKanji.filter((e) => e.kind === 'lookup').map(placeKey));
  const placesPr = new Set(posKanji.filter((e) => e.kind === 'probe_reveal').map(placeKey));
  const probeOnlyPlaces = [...placesPr].filter((p) => !placesLk.has(p)).length;
  const probeThenLookupPlaces = [...placesPr].filter((p) => placesLk.has(p)).length;
  const lookupOnlyPlaces = [...placesLk].filter((p) => !placesPr.has(p)).length;
  // A hidden word needs two taps to open its card (kana, then card). Only the same action again is a repeat.
  const sameActionRepeats =
    posKanji.filter((e) => e.kind === 'lookup').length - placesLk.size +
    posKanji.filter((e) => e.kind === 'probe_reveal').length - placesPr.size;

  return {
    eventBreakdown: {
      totalEvents: lkAll.length,
      kanjiProbeRevealEvents: kanjiEvs.filter((e) => e.kind === 'probe_reveal').length,
      kanjiLookupEvents: kanjiEvs.filter((e) => e.kind === 'lookup').length,
      kanaOnlyLookupEvents: {
        total: kanaEvs.filter((e) => e.kind === 'lookup').length,
        positioned: posKana.filter((e) => e.kind === 'lookup').length,
        unpositioned: kanaEvs.filter((e) => e.kind === 'lookup' && !hasSentence(e)).length
      },
      kanaOnlyProbeRevealEvents: kanaEvs.filter((e) => e.kind === 'probe_reveal').length,
      samePlaceFlaggedLookups: lkAll.filter((e) => e.kind === 'lookup' && e.samePlace === true).length
    },
    placeBreakdownKanji: {
      positionedEvents: posKanji.length,
      uniqueWords: new Set(posKanji.map((e) => e.wordKey)).size,
      uniquePlaces: placesKanji.size,
      samePosExtraTaps: posKanji.length - placesKanji.size,
      samePosExtraTapShare: frac(posKanji.length - placesKanji.size, posKanji.length),
      kanaAndCardSteps: probeThenLookupPlaces,
      sameActionRepeats: frac(sameActionRepeats, posKanji.length),
      probeOnlyPlaces,
      probeThenLookupPlaces,
      lookupOnlyPlaces
    },
    multiContext: {
      kanjiAll: analyzeMultiContext(posKanji),
      kanjiInspectorOnly: analyzeMultiContext(posKanji.filter((e) => e.kind === 'lookup')),
      kanjiProbeRevealOnly: analyzeMultiContext(posKanji.filter((e) => e.kind === 'probe_reveal')),
      kanaOnly: {
        ...analyzeMultiContext(posKana),
        unpositionedEvents: kanaEvs.length - posKana.length
      },
      allPositioned: analyzeMultiContext(lkAll.filter(hasSentence))
    }
  };
}

function summarizeHelpSlice(events) {
  const inspKanji = new Set(events.filter((e) => e.kind === 'lookup' && isPositioned(e) && hasKanji(e.word)).map(placeKey));
  const inspAll = new Set(events.filter((e) => e.kind === 'lookup' && isPositioned(e)).map(placeKey));
  const offerEvs = events.filter((e) => e.kind === 'help_offer' && isPositioned(e));
  const openEvs = events.filter((e) => e.kind === 'help_open' && isPositioned(e));
  const offerPlaces = new Set(offerEvs.map(placeKey));

  const byType = (type) => {
    const offEv = offerEvs.filter((e) => Array.isArray(e.helpOffered) && e.helpOffered.includes(type));
    const offPl = new Set(offEv.map(placeKey));
    const opEv = openEvs.filter((e) => e.helpType === type);
    const opPl = new Set(opEv.map(placeKey));
    const openedAmongOffered = [...offPl].filter((p) => opPl.has(p)).length;
    return {
      offeredPlaces: offPl.size,
      offeredEvents: offEv.length,
      shareOfKanjiInspector: frac(offPl.size, inspKanji.size),
      openedPlaces: openedAmongOffered,
      openedEvents: opEv.length,
      openedOfOfferedPlaces: frac(openedAmongOffered, offPl.size),
      openedOfOfferedEvents: frac(opEv.length, offEv.length)
    };
  };

  return {
    kanjiInspectorPlaces: inspKanji.size,
    allInspectorPlaces: inspAll.size,
    helpOfferEvents: offerEvs.length,
    helpOfferPlaces: offerPlaces.size,
    advice: {
      offeredPlaces: byType('advice').offeredPlaces,
      offeredEvents: byType('advice').offeredEvents,
      shareOfKanjiInspector: byType('advice').shareOfKanjiInspector
    },
    previous: byType('previous'),
    contrast: byType('contrast')
  };
}

function summarizeAccuracy(events) {
  const out = {};
  for (const skill of ['reading', 'meaning']) {
    const mainEvs = events.filter((e) => isMain(e) && e.skill === skill);
    const indep = mainEvs.filter(isIndependent);
    const assisted = mainEvs.filter((e) => e.assisted === true);
    const retries = events.filter((e) => isAnswer(e) && e.isRetry === true && e.skill === skill);
    const isSrs = (e) => e.quizSource === 'srs' || (e.quizSource === undefined && e.isReturn === true);
    const srsIndep = indep.filter(isSrs);
    const partIndep = indep.filter((e) => !isSrs(e));
    out[skill] = {
      mainTotal: mainEvs.length,
      independent: frac(indep.filter((e) => e.result === true).length, indep.length),
      independentPart: frac(partIndep.filter((e) => e.result === true).length, partIndep.length),
      independentSrs: frac(srsIndep.filter((e) => e.result === true).length, srsIndep.length),
      independentOutcomes: {
        correct: indep.filter((e) => e.result === true).length,
        partial: indep.filter((e) => e.result === 'partial').length,
        wrong: indep.filter((e) => e.result === false).length,
        unknown: indep.filter((e) => e.result === 'unknown').length
      },
      assisted: frac(assisted.length, mainEvs.length),
      retries: retries.length
    };
  }
  return out;
}

function evalStrictDelayedReading(events, { minGapMs = DAY_MS, startFilter = () => true, endFilter = () => true } = {}) {
  const first = new Map();
  let hits = 0;
  let total = 0;
  let qualifiedMain = 0;
  let excludedAssisted = 0;
  let excludedRecentTouch = 0;

  for (const e of events) {
    const k = pairKey(e);
    if (!k) continue;
    if (isLookup(e) && startFilter(e) && !first.has(k)) {
      first.set(k, { ts: e.ts, previous: e.ts, done: false });
    }
    const item = first.get(k);
    if (item && isLookup(e)) item.previous = e.ts;
    if (!item || item.done || !isAnswer(e) || e.skill !== 'reading') continue;
    if (e.ts - item.ts >= minGapMs && isMain(e)) {
      item.done = true;
      if (endFilter(e)) {
        qualifiedMain++;
        if (!isIndependent(e)) excludedAssisted++;
        else if (e.ts - (item.previous ?? item.ts) < minGapMs) excludedRecentTouch++;
        else {
          total++;
          if (e.result === true) hits++;
        }
      }
    }
    item.previous = e.ts;
  }

  return {
    rate: frac(hits, total),
    qualifiedMain,
    excludedAssisted,
    excludedRecentTouch
  };
}

function summarizeLoggedLoad(events) {
  const finishes = new Map();
  for (const e of events) {
    if (
      e.kind === 'quiz_finish' &&
      e.quizId &&
      Number.isFinite(e.partChars) &&
      e.partChars > 0 &&
      Number.isInteger(e.mainCount) &&
      e.mainCount >= 0 &&
      Number.isInteger(e.retryCount) &&
      e.retryCount >= 0
    ) {
      finishes.set(e.quizId, e);
    }
  }
  if (!finishes.size) return null;

  const list = [...finishes.values()];
  const quizIds = new Set(finishes.keys());
  const mainAns = events.filter((e) => isMain(e) && quizIds.has(e.quizId));
  const chars = list.reduce((n, e) => n + e.partChars, 0);
  const mainQuestions = list.reduce((n, e) => n + e.mainCount, 0);
  const retries = list.reduce((n, e) => n + e.retryCount, 0);
  const attempts = mainQuestions + retries;
  const readingMain = mainAns.filter((e) => e.skill === 'reading').length;
  const meaningMain = mainAns.filter((e) => e.skill === 'meaning').length;
  const assistedMain = mainAns.filter((e) => e.assisted === true).length;
  const indepMain = mainAns.filter(isIndependent).length;
  const srsMain = mainAns.filter((e) => e.quizSource === 'srs').length;
  const mergedTests = list.filter((e) => e.merged === true).length;

  return {
    tests: list.length,
    chars,
    avgPartChars: round2(chars / list.length),
    mergedTests,
    mainQuestions,
    readingMain,
    meaningMain,
    assistedMain,
    indepMain,
    srsMain,
    retries,
    attempts,
    questionsPer1000: round2((1000 * mainQuestions) / chars),
    attemptsPer1000: round2((1000 * attempts) / chars),
    assistedPer1000: round2((1000 * assistedMain) / chars),
    indepPer1000: round2((1000 * indepMain) / chars)
  };
}

function partCharLengths(lockedParts, chapterData) {
  if (!Array.isArray(lockedParts) || !Array.isArray(chapterData?.paragraphs)) return null;
  return lockedParts.map((sp) => {
    let c = 0;
    for (let i = sp.start; i < sp.end; i++) {
      c += (chapterData.paragraphs[i]?.t || []).map((t) => t.s).join('').length;
    }
    return c;
  });
}

export async function loadChapterContext(chapterId, repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  const chPath = path.join(repoRoot, 'dist/data/chapters', `${chapterId}.json`);
  const dataDir = path.join(repoRoot, 'dist/data');
  if (!existsSync(chPath) || !existsSync(path.join(dataDir, 'manifest.json'))) return null;

  const { DictionaryStore } = await import(pathToFileURL(path.join(repoRoot, 'app/js/dict.js')).href);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const rel = String(u).replace(/^\.\/data\//, '');
    return new Response(readFileSync(path.join(dataDir, rel)));
  };
  try {
    const dict = new DictionaryStore();
    await dict.init();
    const chapterData = JSON.parse(readFileSync(chPath, 'utf8'));
    return { chapterData, dict };
  } finally {
    globalThis.fetch = prevFetch;
  }
}

export function analyzeHelpResults(data, options = {}) {
  if (!Array.isArray(data?.studyLog) || !data.studyLog.length || data.studyLog.some((e) => !Number.isFinite(e?.ts) || !e.kind)) {
    throw new Error('Нужен экспорт с непустым журналом событий studyLog');
  }

  // No default scope: a silent one would hide every event outside it.
  if (!options.chapterId || !options.partsRange) throw new Error('Нужны глава и части: chapterId и partsRange');
  const { chapterId } = options;
  const [minPart1, maxPart1] = options.partsRange;
  const minPartIdx = minPart1 - 1;
  const maxPartIdx = maxPart1 - 1;
  const chapterData = options.chapterData || null;
  const dict = options.dict || null;

  const sortedLog = applyDisputes([...data.studyLog].sort((a, b) => a.ts - b.ts));
  const chapterAll = sortedLog.filter((e) => e.chapterId === chapterId);
  const inRange = chapterAll.filter(
    (e) => Number.isInteger(e.partIdx) && e.partIdx >= minPartIdx && e.partIdx <= maxPartIdx
  );
  const outsideRange = chapterAll.length - inRange.length;

  const versionedEvents = inRange.filter((e) => Boolean(e.version));
  const firstVersionedTs = versionedEvents.length ? versionedEvents[0].ts : Infinity;
  const unvPre = inRange.filter((e) => !e.version && e.ts < firstVersionedTs);
  const unvPost = inRange.filter((e) => !e.version && e.ts >= firstVersionedTs);

  const versionNames = [...new Set(versionedEvents.map((e) => e.version))];
  const catalogMode = options.contrastCatalog || 'auto';
  if (!['auto', 'v21.8-v21.11', 'v21.12', 'current'].includes(catalogMode)) {
    throw new Error('Каталог сравнений: auto, v21.8-v21.11, v21.12 или current');
  }
  // The catalog belongs to the event version. A later, larger catalog must not be applied to earlier taps.
  const catalogOf = (version) => {
    if (options.contrastKeys) return 'custom';
    if (catalogMode !== 'auto') return catalogMode;
    return V218_TO_V2111_VERSIONS.has(version) ? 'v21.8-v21.11' : version === 'v21.12' ? 'v21.12' : 'current';
  };
  const catalogKeys = (catalog) =>
    catalog === 'custom' ? options.contrastKeys : catalog === 'v21.8-v21.11' ? V218_CONTRAST_KEYS
      : catalog === 'v21.12' ? V2112_CONTRAST_KEYS : CURRENT_CONTRAST_KEYS;
  const contrastCatalogs = [...new Set(versionNames.map(catalogOf))];
  const contrastCatalogVersion = contrastCatalogs.length > 1 ? 'mixed' : (contrastCatalogs[0] ?? null);
  const inOwnCatalog = (e) => catalogKeys(catalogOf(e.version)).has(e.wordKey);
  const versionsMeta = {};
  if (unvPre.length) {
    versionsMeta.unversioned_pre = {
      eventCount: unvPre.length,
      partRange: partSpan1Based(unvPre),
      dateRange: dateSpan(unvPre),
      kinds: countBy(unvPre, (e) => e.kind)
    };
  }
  for (const v of versionNames) {
    const evs = versionedEvents.filter((e) => e.version === v);
    versionsMeta[v] = {
      eventCount: evs.length,
      partRange: partSpan1Based(evs),
      dateRange: dateSpan(evs),
      kinds: countBy(evs, (e) => e.kind)
    };
  }
  if (unvPost.length) {
    versionsMeta.unversioned_post_side = {
      eventCount: unvPost.length,
      partRange: partSpan1Based(unvPost),
      dateRange: dateSpan(unvPost),
      kinds: countBy(unvPost, (e) => e.kind)
    };
  }

  // Classify reread beginning vs new parts dynamically:
  // Any part that had a completed pre-versioned quiz_finish before firstVersionedTs is reread when revisited in versioned logs.
  const preTestedParts = new Set(
    options.rereadPartIdxs ??
      unvPre.filter((e) => e.kind === 'quiz_finish' && Number.isInteger(e.partIdx)).map((e) => e.partIdx)
  );
  const isRereadPart = (e) => Number.isInteger(e.partIdx) && preTestedParts.has(e.partIdx);
  const isNewPart = (e) => Number.isInteger(e.partIdx) && !preTestedParts.has(e.partIdx);

  const rereadVersioned = versionedEvents.filter(isRereadPart);
  const newVersioned = versionedEvents.filter(isNewPart);

  // Detect parts that span multiple versions
  const overlapPartsByVersion = {};
  for (let p = minPartIdx; p <= maxPartIdx; p++) {
    const pVers = [...new Set(inRange.filter((e) => e.partIdx === p && (e.version || e.ts < firstVersionedTs)).map((e) => e.version || 'unversioned_pre'))];
    if (pVers.length > 1) overlapPartsByVersion[`part_${p + 1}`] = pVers;
  }

  // Safe settings allowlist (never keys/endpoints/models)
  const settingsFlags = data.settings
    ? Object.fromEntries(SAFE_SETTINGS_KEYS.filter((k) => data.settings[k] !== undefined).map((k) => [k, data.settings[k]]))
    : null;

  // --- HELP AVAILABILITY & OPENING ---
  const wordStatesMap = new Map((data.wordStates || []).map((w) => [w.id, w]));
  const helpOverallBase = summarizeHelpSlice(versionedEvents);

  // Full funnel for `previous` across versioned events (cross-version!)
  const offersByPlace = new Map();
  for (const e of versionedEvents) {
    if (e.kind === 'help_offer' && isPositioned(e)) {
      const pl = placeKey(e);
      if (!offersByPlace.has(pl)) offersByPlace.set(pl, []);
      offersByPlace.get(pl).push(e);
    }
  }
  const priorByWordKey = new Map();
  const prevReturnAllPlaces = new Set();
  const prevReturnInspectorPlaces = new Set();
  const prevReturnProbeOnlyPlaces = new Set();
  const prevBlockedReasons = {};
  let prevBlockedPlacesCount = 0;
  const blockedPlaceSeen = new Set();

  // As in the app, an earlier place may lie in another chapter or outside partsRange.
  const versionedAnywhere = sortedLog.filter((e) => Boolean(e.version));
  const inRangeSet = new Set(versionedEvents);
  for (const e of versionedAnywhere) {
    if (!isLookup(e) || !hasSentence(e) || !hasKanji(e.word)) continue;
    const priors = priorByWordKey.get(e.wordKey) || [];
    if (!inRangeSet.has(e)) {
      priorByWordKey.set(e.wordKey, [...priors, e]);
      continue;
    }
    const diffSentPriors = priors.filter((p) => !(p.chapterId === e.chapterId && p.pIdx === e.pIdx && p.sentenceStart === e.sentenceStart));
    const pl = placeKey(e);
    if (diffSentPriors.length > 0) {
      prevReturnAllPlaces.add(pl);
      if (e.kind === 'lookup') {
        prevReturnInspectorPlaces.add(pl);
        const offersAtPl = offersByPlace.get(pl) || [];
        const hasPrev = offersAtPl.some((o) => Array.isArray(o.helpOffered) && o.helpOffered.includes('previous'));
        if (!hasPrev && !blockedPlaceSeen.has(pl)) {
          blockedPlaceSeen.add(pl);
          prevBlockedPlacesCount++;
          let reason = 'no_help_offer_at_place';
          if (chapterData && dict) {
            const para = chapterData.paragraphs?.[e.pIdx];
            const tok = para?.t?.[e.tIdx];
            const warn = tok ? automaticReadingWarning(tok, dict) : null;
            const gl = tok ? (tok.g ? dict.getGlossary(tok.g) : dict.getGlossary(tok.s)) : null;
            const idiom = tok?.idm !== undefined ? dict.getIdiom(tok.idm) : null;
            const ws = wordStatesMap.get(e.wordKey.split('|')[0]);
            if (warn) reason = 'automatic_reading_warning';
            else if (tok?.author) reason = 'author_ruby';
            else if (gl) reason = 'glossary';
            else if (idiom) reason = 'idiom';
            else if (['known', 'ignore'].includes(ws?.status)) reason = `status_${ws.status}`;
            else if (diffSentPriors.every((p) => !p.localExample || p.localExample === e.localExample)) reason = 'same_or_missing_localExample';
          } else if (diffSentPriors.every((p) => !p.localExample || p.localExample === e.localExample)) {
            reason = 'same_or_missing_localExample';
          }
          prevBlockedReasons[reason] = (prevBlockedReasons[reason] || 0) + 1;
        }
      } else {
        prevReturnProbeOnlyPlaces.add(pl);
      }
    }
    if (!priorByWordKey.has(e.wordKey)) priorByWordKey.set(e.wordKey, []);
    priorByWordKey.get(e.wordKey).push(e);
  }
  for (const pl of prevReturnInspectorPlaces) prevReturnProbeOnlyPlaces.delete(pl);

  // Split offered `previous` places into cross-part vs same-part, and check downstream outcomes after offer
  const offeredPrevFirstByPlace = new Map();
  for (const e of versionedEvents) {
    if (e.kind === 'help_offer' && isPositioned(e) && Array.isArray(e.helpOffered) && e.helpOffered.includes('previous')) {
      const pl = placeKey(e);
      if (!offeredPrevFirstByPlace.has(pl)) offeredPrevFirstByPlace.set(pl, e);
    }
  }
  let offeredCrossPartPlaces = 0;
  let offeredSamePartPlaces = 0;
  let downstreamLaterLookups = 0;
  let downstreamLaterQuizzes = 0;
  for (const [pl, ev] of offeredPrevFirstByPlace) {
    const priors = (priorByWordKey.get(ev.wordKey) || []).filter((p) => p.ts < ev.ts && placeKey(p) !== pl);
    const hasDiffPartPrior = priors.some(
      (p) => p.chapterId !== ev.chapterId || (Number.isInteger(p.partIdx) && p.partIdx !== ev.partIdx)
    );
    if (hasDiffPartPrior) offeredCrossPartPlaces++;
    else offeredSamePartPlaces++;

    const [dictId, baseWord] = ev.wordKey.split('|');
    const placeWords = new Set(
      versionedEvents.filter((x) => isLookup(x) && isPositioned(x) && placeKey(x) === pl && x.word).map((x) => x.word)
    );
    if (baseWord) placeWords.add(baseWord);
    downstreamLaterLookups += versionedAnywhere.filter(
      (x) => isLookup(x) && x.ts > ev.ts && x.wordKey === ev.wordKey && placeKey(x) !== pl
    ).length;
    downstreamLaterQuizzes += versionedAnywhere.filter(
      (x) =>
        isMain(x) &&
        x.ts > ev.ts &&
        (placeWords.has(x.word) || (dict && x.word && dict.lookupSurface(x.word, x.reading)?.id === dictId))
    ).length;
  }

  // Version-boundary loss for `previous`: versioned kanji inspector places whose exact word had a pre-v21.8 lookup (anywhere in log) and NO positioned prior
  const preVersionedLookupWords = new Set(
    sortedLog.filter((e) => !e.version && e.ts < firstVersionedTs && isLookup(e) && e.word).map((e) => e.word)
  );
  const versionedKanjiInspectorByPlace = new Map();
  for (const e of versionedEvents) {
    if (e.kind === 'lookup' && hasSentence(e) && hasKanji(e.word)) {
      const pl = placeKey(e);
      if (!versionedKanjiInspectorByPlace.has(pl)) versionedKanjiInspectorByPlace.set(pl, e);
    }
  }
  let hadPreVersionedPrior = 0;
  let lostToVersionBoundary = 0;
  for (const [pl, e] of versionedKanjiInspectorByPlace) {
    if (preVersionedLookupWords.has(e.word)) {
      hadPreVersionedPrior++;
      if (!prevReturnInspectorPlaces.has(pl)) lostToVersionBoundary++;
    }
  }

  // Contrast funnel from log + optional corpus text
  const contrastLogPlacesProbe = new Set(
    versionedEvents.filter((e) => e.kind === 'probe_reveal' && isPositioned(e) && inOwnCatalog(e)).map(placeKey)
  );
  const contrastLogPlacesInspector = new Set(
    versionedEvents.filter((e) => e.kind === 'lookup' && isPositioned(e) && inOwnCatalog(e)).map(placeKey)
  );
  const contrastTappedProbeOnly = [...contrastLogPlacesProbe].filter((p) => !contrastLogPlacesInspector.has(p)).length;

  const lockedParts = data.partProgress?.[chapterId]?.lockedParts || null;
  const rangeParts = Array.isArray(lockedParts) ? lockedParts.slice(minPartIdx, maxPartIdx + 1) : [];
  const minPara = rangeParts.length ? rangeParts[0].start : 0;
  const maxPara = rangeParts.length ? rangeParts[rangeParts.length - 1].end : (chapterData?.paragraphs?.length ?? 0);
  const paraToPartIdx = (pIdx) =>
    Array.isArray(lockedParts) ? lockedParts.findIndex((sp) => pIdx >= sp.start && pIdx < sp.end) : -1;

  let contrastTextOccurrences = null;
  let coordinateDrift = null;
  let laterTextSentenceReencounters = null;

  if (chapterData && dict && maxPara > 0) {
    const lastPara = Math.min(maxPara, chapterData.paragraphs.length);
    const textOccsByKey = new Map();
    for (let pIdx = minPara; pIdx < lastPara; pIdx++) {
      const para = chapterData.paragraphs[pIdx];
      for (let tIdx = 0; tIdx < (para.t || []).length; tIdx++) {
        const tok = para.t[tIdx];
        if (tok.p || !hasKanji(tok.s)) continue;
        const entry = tok.d ? dict.getEntry(tok.d) : null;
        const key = occurrenceKey(tok, entry);
        if (!key) continue;
        const pos = lookupPosition(chapterId, pIdx, tIdx, para, entry);
        if (!textOccsByKey.has(key)) textOccsByKey.set(key, []);
        textOccsByKey.get(key).push({ pIdx, tIdx, partIdx: paraToPartIdx(pIdx), sentenceStart: pos.sentenceStart });
      }
    }

    // Availability in the text under one catalog. Parts without events of that catalog are not counted.
    const scanContrastText = (catalog) => {
      const keys = catalogKeys(catalog);
      const partsRead = new Set(versionedEvents.filter((e) => catalogOf(e.version) === catalog).map((e) => e.partIdx));
      const out = {
        catalog,
        paragraphsScanned: 0,
        totalKanjiTokens: 0,
        total: 0,
        eligible: 0,
        blocked: 0,
        partsReread: { total: 0, eligible: 0 },
        partsNew: { total: 0, eligible: 0 },
        blockReasons: {}
      };
      for (let pIdx = minPara; pIdx < lastPara; pIdx++) {
        const para = chapterData.paragraphs[pIdx];
        const pPart = paraToPartIdx(pIdx);
        if (Array.isArray(lockedParts) && !partsRead.has(pPart)) continue;
        out.paragraphsScanned++;
        for (let tIdx = 0; tIdx < (para.t || []).length; tIdx++) {
          const tok = para.t[tIdx];
          if (tok.p) continue;
          const kanjiTok = hasKanji(tok.s);
          if (kanjiTok) out.totalKanjiTokens++;
          const entry = tok.d ? dict.getEntry(tok.d) : null;
          const key = occurrenceKey(tok, entry);
          if (!key || !keys.has(key)) continue;
          const pos = lookupPosition(chapterId, pIdx, tIdx, para, entry);
          const phase = pPart < 0 ? null : preTestedParts.has(pPart) ? out.partsReread : out.partsNew;
          out.total++;
          if (phase) phase.total++;

          const warn = automaticReadingWarning(tok, dict);
          const gl = tok.g ? dict.getGlossary(tok.g) : dict.getGlossary(tok.s);
          const idiom = tok.idm !== undefined ? dict.getIdiom(tok.idm) : null;
          const baseState = wordStatesMap.get(baseWordKey(tok, entry));
          const wState = wordStatesMap.get(entry?.id || `s:${tok.b || tok.s}`);
          const known = [wState?.status, baseState?.status].some((st) => ['known', 'ignore'].includes(st));
          const metaBlocked = Boolean(warn || gl || idiom || tok.author || ['known', 'ignore'].includes(baseState?.status));
          const compareAllowed = !['v21.12', 'current'].includes(catalog)
            ? (!metaBlocked && kanjiTok && !known && Boolean(pos.localExample) && !isUnrelatedContrastV218(pos))
            : Boolean(
                readingHelp(pos, { previous: null }, {
                  counts: occurrenceCounts(dict.novelHistory, tok, entry, chapterId, pIdx, tIdx),
                  meaning: '',
                  words: wordStatesMap,
                  status: wState?.status,
                  blocked: metaBlocked,
                  daily: false
                })?.compare
              );
          if (compareAllowed) {
            out.eligible++;
            if (phase) phase.eligible++;
            continue;
          }
          out.blocked++;
          const reason = !kanjiTok
            ? 'no_kanji'
            : known
              ? 'status_known_or_ignore'
              : warn
                ? 'automatic_reading_warning'
                : idiom
                  ? 'idiom'
                  : gl
                    ? 'glossary'
                    : tok.author
                      ? 'author_ruby'
                      : 'unrelated_or_figurative';
          out.blockReasons[reason] = (out.blockReasons[reason] || 0) + 1;
        }
      }
      return out;
    };
    const scans = contrastCatalogs.map(scanContrastText);
    // Tokens and warnings come from the build next to this script, not from the build the reader had.
    if (scans.length === 1) contrastTextOccurrences = { textBuild: 'current_dist', ...scans[0] };
    else if (scans.length) contrastTextOccurrences = { textBuild: 'current_dist', catalog: 'mixed', byCatalog: scans };

    // Coordinate & wordKey drift against current chapterData tokenization (e.g. v21.10 compound joins)
    let positionedKanjiEvents = 0;
    let exactCoordMatch = 0;
    let sameParaKeyMatch = 0;
    let missingInCurrentChapter = 0;
    const driftByVersion = {};
    const driftReasons = {};
    for (const e of versionedEvents) {
      if (!isLookup(e) || !isPositioned(e) || !hasKanji(e.word)) continue;
      positionedKanjiEvents++;
      const para = chapterData.paragraphs[e.pIdx];
      const tok = para?.t?.[e.tIdx];
      const entry = tok?.d ? dict.getEntry(tok.d) : null;
      const curKey = tok ? occurrenceKey(tok, entry) : '';
      if (curKey === e.wordKey) {
        exactCoordMatch++;
        continue;
      }
      const inPara = (para?.t || []).some((t) => {
        const en = t.d ? dict.getEntry(t.d) : null;
        return occurrenceKey(t, en) === e.wordKey;
      });
      if (inPara) {
        sameParaKeyMatch++;
        const k = `${e.version}|shifted_tIdx`;
        driftByVersion[k] = (driftByVersion[k] || 0) + 1;
      } else {
        missingInCurrentChapter++;
        const k = `${e.version}|key_changed`;
        driftByVersion[k] = (driftByVersion[k] || 0) + 1;
        const exactSurf = (para?.t || []).find((t) => t.s === e.word);
        const superTok = (para?.t || []).find((t) => t.s.length > e.word.length && t.s.includes(e.word));
        const subTok = (para?.t || []).find((t) => t.s.length < e.word.length && e.word.includes(t.s) && hasKanji(t.s));
        const reason = exactSurf
          ? 'same_surface_diff_reading_or_dict'
          : superTok
            ? 'joined_into_compound'
            : subTok
              ? 'split_token'
              : 'other_boundary_change';
        driftReasons[reason] = (driftReasons[reason] || 0) + 1;
      }
    }
    coordinateDrift = {
      positionedKanjiEvents,
      exactCoordMatch,
      sameParaKeyMatch,
      missingInCurrentChapter,
      byVersion: driftByVersion,
      reasonCounts: driftReasons
    };

    // Later text sentence re-encounters of words looked up in versioned logs (drift-safe by wordKey+pIdx+sentenceStart)
    const firstByKanjiKey = new Map();
    for (const e of versionedEvents) {
      if (!isLookup(e) || !hasSentence(e) || !hasKanji(e.word)) continue;
      if (!firstByKanjiKey.has(e.wordKey)) firstByKanjiKey.set(e.wordKey, e);
    }
    const tappedSentKey = new Set(
      versionedEvents.filter((e) => isLookup(e) && hasSentence(e)).map((e) => `${e.wordKey}|${e.pIdx}|${e.sentenceStart}`)
    );
    const tappedLookupSentKey = new Set(
      versionedEvents.filter((e) => e.kind === 'lookup' && hasSentence(e)).map((e) => `${e.wordKey}|${e.pIdx}|${e.sentenceStart}`)
    );

    let wordsWithLater = 0;
    let driftMissingKeys = 0;
    let laterOccSents = 0;
    let laterTappedAny = 0;
    let laterTappedLookup = 0;
    let laterTappedProbeOnly = 0;
    let laterNewPartSents = 0;
    let laterNewPartTapped = 0;

    for (const [wk, first] of firstByKanjiKey) {
      const occs = textOccsByKey.get(wk);
      if (!occs?.length) {
        driftMissingKeys++;
        continue;
      }
      const seenLater = new Set();
      const later = [];
      for (const o of occs) {
        if (!((o.pIdx > first.pIdx) || (o.pIdx === first.pIdx && o.sentenceStart > first.sentenceStart))) continue;
        const sk = `${wk}|${o.pIdx}|${o.sentenceStart}`;
        if (seenLater.has(sk)) continue;
        seenLater.add(sk);
        later.push({ ...o, sk });
      }
      if (!later.length) continue;
      wordsWithLater++;
      for (const o of later) {
        laterOccSents++;
        const any = tappedSentKey.has(o.sk);
        const lk = tappedLookupSentKey.has(o.sk);
        if (any) {
          laterTappedAny++;
          if (lk) laterTappedLookup++;
          else laterTappedProbeOnly++;
        }
        if (o.partIdx >= 0 && Number.isInteger(first.partIdx) && o.partIdx > first.partIdx) {
          laterNewPartSents++;
          if (any) laterNewPartTapped++;
        }
      }
    }

    laterTextSentenceReencounters = {
      lookedUpKanjiWords: firstByKanjiKey.size,
      driftMissingCurrentKeys: driftMissingKeys,
      wordsWithLaterSentenceInRange: wordsWithLater,
      laterSentenceEncounters: laterOccSents,
      tappedAgain: frac(laterTappedAny, laterOccSents),
      tappedLookup: laterTappedLookup,
      tappedProbeOnly: laterTappedProbeOnly,
      noTapRecorded: frac(laterOccSents - laterTappedAny, laterOccSents),
      inLaterPart: {
        total: laterNewPartSents,
        tappedAgain: frac(laterNewPartTapped, laterNewPartSents),
        noTapRecorded: frac(laterNewPartSents - laterNewPartTapped, laterNewPartSents)
      },
      caveat: 'absence_of_tap_does_not_prove_recognition_or_transfer'
    };
  }

  const help = {
    overall: {
      ...helpOverallBase,
      previous: {
        ...helpOverallBase.previous,
        differentSentenceReturnPlaces: prevReturnAllPlaces.size,
        probeOnlyReturnPlaces: prevReturnProbeOnlyPlaces.size,
        inspectorReturnPlaces: prevReturnInspectorPlaces.size,
        blockedInspectorReturnPlaces: prevBlockedPlacesCount,
        blockedReasonCounts: prevBlockedReasons,
        offeredOfInspectorReturns: frac(helpOverallBase.previous.offeredPlaces, prevReturnInspectorPlaces.size),
        offeredCrossPartPlaces,
        offeredSamePartPlaces,
        hadPreVersionedExactWordPriorPlaces: hadPreVersionedPrior,
        lostToPreVersionedBoundary: frac(lostToVersionBoundary, versionedKanjiInspectorByPlace.size),
        downstreamAfterOffer: {
          laterDiffPlaceLookups: downstreamLaterLookups,
          laterMainQuizzes: downstreamLaterQuizzes
        }
      },
      contrast: {
        ...helpOverallBase.contrast,
        catalogVersion: contrastCatalogVersion,
        tappedProbeOnlyPlaces: contrastTappedProbeOnly,
        tappedInspectorPlaces: contrastLogPlacesInspector.size,
        textOccurrences: contrastTextOccurrences
      }
    },
    byVersion: Object.fromEntries(versionNames.map((v) => [v, summarizeHelpSlice(versionedEvents.filter((e) => e.version === v))])),
    byPhase: {
      rereadVersioned: summarizeHelpSlice(rereadVersioned),
      newPartsVersioned: summarizeHelpSlice(newVersioned)
    }
  };

  // --- LOOKUPS: DIFFERENT CONTEXTS SEPARATELY FROM REPEATED TAPS AND KANA ---
  const rereadKanjiKeys = new Set(
    rereadVersioned.filter((e) => isLookup(e) && hasSentence(e) && hasKanji(e.word)).map((e) => e.wordKey)
  );
  const newKanjiKeys = new Set(
    newVersioned.filter((e) => isLookup(e) && hasSentence(e) && hasKanji(e.word)).map((e) => e.wordKey)
  );
  const sharedKanjiWordsBetweenRereadAndNew = [...rereadKanjiKeys].filter((k) => newKanjiKeys.has(k)).length;

  // Pass 1 (pre-v21.8) vs Pass 2 (reread) surface-level overlap on reread parts (approximate: Pass 1 has no wordKey/coords)
  const pass1RereadEvs = unvPre.filter((e) => isLookup(e) && isRereadPart(e) && hasKanji(e.word));
  const pass1Surfaces = new Set(pass1RereadEvs.map((e) => e.word));
  const pass2AllSurfaces = new Set(rereadVersioned.filter((e) => isLookup(e) && hasKanji(e.word)).map((e) => e.word));
  const pass2LkSurfaces = new Set(rereadVersioned.filter((e) => e.kind === 'lookup' && hasKanji(e.word)).map((e) => e.word));
  const pass2PrSurfaces = new Set(rereadVersioned.filter((e) => e.kind === 'probe_reveal' && hasKanji(e.word)).map((e) => e.word));
  const intersectCount = (a, b) => [...a].filter((x) => b.has(x)).length;

  const lookups = {
    overallVersioned: summarizeLookupSlice(versionedEvents),
    byVersion: Object.fromEntries(versionNames.map((v) => [v, summarizeLookupSlice(versionedEvents.filter((e) => e.version === v))])),
    byPhase: {
      rereadVersioned: summarizeLookupSlice(rereadVersioned),
      newPartsVersioned: summarizeLookupSlice(newVersioned),
      sharedKanjiWordsBetweenRereadAndNew,
      firstPassVsRereadSurfaceOverlap: preTestedParts.size
        ? {
            approximateSurfaceOnly: true,
            pass1KanjiLookupEvents: pass1RereadEvs.length,
            pass1UniqueKanjiSurfaces: pass1Surfaces.size,
            rereadUniqueKanjiSurfaces: pass2AllSurfaces.size,
            overlapAll: frac(intersectCount(pass2AllSurfaces, pass1Surfaces), pass2AllSurfaces.size),
            pass1SurfacesTappedAgain: frac(intersectCount(pass1Surfaces, pass2AllSurfaces), pass1Surfaces.size),
            caveat: 'app_prefers_to_hide_kana_of_previously_tapped_words',
            overlapInspector: frac(intersectCount(pass2LkSurfaces, pass1Surfaces), pass2LkSurfaces.size),
            overlapProbeReveal: frac(intersectCount(pass2PrSurfaces, pass1Surfaces), pass2PrSurfaces.size)
          }
        : null
    }
  };

  // --- INDEPENDENT READING, 10-MINUTE COOLDOWN AUDIT, AND DELAYED READING ---
  const lookupsByWord = new Map();
  const cooldownRows = [];
  for (const e of sortedLog) {
    if (
      e.chapterId === chapterId &&
      Number.isInteger(e.partIdx) &&
      e.partIdx >= minPartIdx &&
      e.partIdx <= maxPartIdx &&
      Boolean(e.version) &&
      isIndependent(e) &&
      e.skill === 'reading' &&
      e.quizSource !== 'srs'
    ) {
      const priorLks = (lookupsByWord.get(e.word) || []).filter((x) => x.ts < e.ts);
      const samePartV = priorLks.filter((x) => x.ch === chapterId && x.partIdx === e.partIdx && x.versioned);
      const samePartPre = priorLks.filter((x) => x.ch === chapterId && x.partIdx === e.partIdx && !x.versioned);
      const earlierOnly = priorLks.filter((x) => x.ch !== chapterId || x.partIdx !== e.partIdx);
      const isNew = !preTestedParts.has(e.partIdx);
      let cat = 'never_looked_up_in_log';
      let gapMin = null;
      if (samePartV.length) {
        cat = 'same_part_looked_up_over_10m_ago';
        gapMin = (e.ts - samePartV[samePartV.length - 1].ts) / 60000;
      } else if (samePartPre.length) {
        cat = 'same_part_looked_up_pre_versioned';
        gapMin = (e.ts - samePartPre[samePartPre.length - 1].ts) / 60000;
      } else if (earlierOnly.length) {
        cat = 'earlier_part_only_looked_up';
        gapMin = (e.ts - earlierOnly[earlierOnly.length - 1].ts) / 60000;
      }
      cooldownRows.push({ isNew, cat, gapMin, ok: e.result === true });
    }
    if (isLookup(e) && e.word) {
      if (!lookupsByWord.has(e.word)) lookupsByWord.set(e.word, []);
      lookupsByWord.get(e.word).push({ ts: e.ts, ch: e.chapterId, partIdx: e.partIdx, versioned: Boolean(e.version) });
    }
  }

  // How long after the first tap were tapped words asked at all? Explains an empty strict slice.
  const firstTapTs = new Map();
  const askedAfterTapH = [];
  for (const e of versionedEvents) {
    const k = pairKey(e);
    if (!k) continue;
    if (isLookup(e) && !firstTapTs.has(k)) firstTapTs.set(k, e.ts);
    else if (isMain(e) && e.skill === 'reading' && firstTapTs.has(k)) askedAfterTapH.push((e.ts - firstTapTs.get(k)) / HOUR_MS);
  }

  const summarizeCooldown = (rows) => {
    const byCat = (c) => {
      const sub = rows.filter((r) => r.cat === c);
      return frac(sub.filter((r) => r.ok).length, sub.length);
    };
    const over10 = rows.filter((r) => r.cat === 'same_part_looked_up_over_10m_ago');
    return {
      totalIndependentPartReading: frac(rows.filter((r) => r.ok).length, rows.length),
      samePartLookedUpOver10mAgo: byCat('same_part_looked_up_over_10m_ago'),
      samePartOver10mGapBuckets: {
        min10to30: frac(over10.filter((r) => r.gapMin < 30 && r.ok).length, over10.filter((r) => r.gapMin < 30).length),
        min30to60: frac(over10.filter((r) => r.gapMin >= 30 && r.gapMin < 60 && r.ok).length, over10.filter((r) => r.gapMin >= 30 && r.gapMin < 60).length),
        min60plus: frac(over10.filter((r) => r.gapMin >= 60 && r.ok).length, over10.filter((r) => r.gapMin >= 60).length)
      },
      samePartLookedUpPreVersioned: byCat('same_part_looked_up_pre_versioned'),
      earlierPartOnlyLookedUp: byCat('earlier_part_only_looked_up'),
      neverLookedUpInLog: byCat('never_looked_up_in_log')
    };
  };

  // Delayed reading: strict P2 (first lookup -> first main reading >= 24h) + supplementary (any prior exposure >= 24h)
  const inChapterRange = (e) => e.chapterId === chapterId && Number.isInteger(e.partIdx) && e.partIdx >= minPartIdx && e.partIdx <= maxPartIdx;
  const inVersionedRange = (e) => inChapterRange(e) && Boolean(e.version);

  const strictPerVersion24h = Object.fromEntries(
    versionNames.map((v) => [v, evalStrictDelayedReading(versionedEvents.filter((e) => e.version === v), { minGapMs: DAY_MS })])
  );

  // Supplementary: >=24h since ANY prior touch (lookup OR reading quiz) of exact (word, reading)
  const lastTouch = new Map();
  const anyPriorRows = [];
  for (const e of sortedLog) {
    const k = pairKey(e);
    if (!k) continue;
    const prev = lastTouch.get(k);
    if (isMain(e) && e.skill === 'reading' && inChapterRange(e) && isIndependent(e) && prev && e.ts - prev.ts >= DAY_MS) {
      anyPriorRows.push({
        versioned: Boolean(e.version),
        version: e.version || 'unversioned_pre',
        gapH: (e.ts - prev.ts) / HOUR_MS,
        srs: e.quizSource === 'srs' || (e.quizSource === undefined && e.isReturn === true),
        ok: e.result === true
      });
    }
    if (isLookup(e) || (isAnswer(e) && e.skill === 'reading')) {
      lastTouch.set(k, { ts: e.ts });
    }
  }
  const anyPriorV = anyPriorRows.filter((r) => r.versioned);
  const anyPriorPre = anyPriorRows.filter((r) => !r.versioned);

  // Supplementary: the previous attempt at this pair was a correct same-quiz retry (20-48h vs >48h), as in load-21.11.md.
  // Any later attempt ends that state, otherwise one correction is credited with several later answers.
  const lastRetryOk = new Map();
  const afterRetryRows = [];
  for (const e of sortedLog) {
    const k = pairKey(e);
    if (!k) continue;
    if (!isAnswer(e) || e.skill !== 'reading') continue;
    const prev = lastRetryOk.get(k);
    if (e.isRetry === true && e.result === true) lastRetryOk.set(k, { ts: e.ts });
    else lastRetryOk.delete(k);
    if (inChapterRange(e) && isIndependent(e)) {
      if (prev && e.ts - prev.ts >= 20 * HOUR_MS) {
        afterRetryRows.push({
          versioned: Boolean(e.version),
          gapH: (e.ts - prev.ts) / HOUR_MS,
          ok: e.result === true
        });
      }
    }
  }
  const summarizeRetryBands = (rows) => ({
    h20to48: frac(rows.filter((r) => r.gapH <= 48 && r.ok).length, rows.filter((r) => r.gapH <= 48).length),
    gt48h: frac(rows.filter((r) => r.gapH > 48 && r.ok).length, rows.filter((r) => r.gapH > 48).length)
  });

  const kcPre = unvPre.filter((e) => e.kind === 'kana_check');
  const kcPost = unvPost.filter((e) => e.kind === 'kana_check');
  const kcAll = inRange.filter((e) => e.kind === 'kana_check');
  const spPre = unvPre.filter((e) => e.kind === 'scene_probe' && [0, 1, 2].includes(e.score));
  const spPost = inRange.filter((e) => e.ts >= firstVersionedTs && e.kind === 'scene_probe' && [0, 1, 2].includes(e.score));

  let queueState = null;
  if (Array.isArray(data.kanjiStates)) {
    const expTs = data.exportedAt ? Date.parse(data.exportedAt) : sortedLog[sortedLog.length - 1].ts;
    const ks = data.kanjiStates;
    const learning = ks.filter((k) => k.status === 'learning');
    queueState = {
      totalKanji: ks.length,
      known: ks.filter((k) => k.status === 'known').length,
      learning: learning.length,
      overdueLearning: learning.filter((k) => k.nextReviewAt && k.nextReviewAt <= expTs).length,
      overdue7dPlus: learning.filter((k) => k.nextReviewAt && expTs - k.nextReviewAt >= 7 * DAY_MS).length,
      kanjiWithOpenReviews: ks.filter((k) => Array.isArray(k.openReviews) && k.openReviews.length > 0).length,
      totalOpenReviews: ks.reduce((n, k) => n + (Array.isArray(k.openReviews) ? k.openReviews.length : 0), 0)
    };
  }

  const reading = {
    accuracyByPhase: {
      preVersioned: summarizeAccuracy(unvPre),
      rereadVersioned: summarizeAccuracy(rereadVersioned),
      newPartsVersioned: summarizeAccuracy(newVersioned),
      allVersioned: summarizeAccuracy(versionedEvents)
    },
    accuracyByVersion: {
      ...(unvPre.length ? { unversioned_pre: summarizeAccuracy(unvPre) } : {}),
      ...Object.fromEntries(versionNames.map((v) => [v, summarizeAccuracy(versionedEvents.filter((e) => e.version === v))]))
    },
    cooldownAudit: {
      caveat: 'no_logged_tap_does_not_prove_that_kana_was_hidden',
      allVersioned: summarizeCooldown(cooldownRows),
      newPartsVersioned: summarizeCooldown(cooldownRows.filter((r) => r.isNew))
    },
    delayedReading: {
      strictPerVersion24h,
      askedAfterVersionedTap: {
        mainReadingQuestions: askedAfterTapH.length,
        maxHoursSinceFirstTap: askedAfterTapH.length ? round2(Math.max(...askedAfterTapH)) : null
      },
      strictCrossVersionInVersioned24h: evalStrictDelayedReading(versionedEvents, { minGapMs: DAY_MS }),
      strictCrossVersionInVersioned12h: evalStrictDelayedReading(versionedEvents, { minGapMs: 12 * HOUR_MS }),
      strictChapterAnyLookupToVersioned24h: evalStrictDelayedReading(inRange, { minGapMs: DAY_MS, endFilter: inVersionedRange }),
      strictFullLogLookupToVersioned24h: evalStrictDelayedReading(sortedLog, { minGapMs: DAY_MS, endFilter: inVersionedRange }),
      strictFullLogLookupToAnyChapter24h: evalStrictDelayedReading(sortedLog, { minGapMs: DAY_MS, endFilter: inChapterRange }),
      supplementaryAnyPriorExposure24h: {
        caveat: 'includes_srs_returns_biased_toward_prior_errors',
        toVersioned: {
          rate: frac(anyPriorV.filter((r) => r.ok).length, anyPriorV.length),
          srsCount: anyPriorV.filter((r) => r.srs).length,
          partCount: anyPriorV.filter((r) => !r.srs).length,
          gap24to48h: frac(anyPriorV.filter((r) => r.gapH <= 48 && r.ok).length, anyPriorV.filter((r) => r.gapH <= 48).length),
          gapOver48h: frac(anyPriorV.filter((r) => r.gapH > 48 && r.ok).length, anyPriorV.filter((r) => r.gapH > 48).length),
          byVersion: Object.fromEntries(
            versionNames.map((v) => {
              const sub = anyPriorV.filter((r) => r.version === v);
              return [v, frac(sub.filter((r) => r.ok).length, sub.length)];
            })
          )
        },
        toPreVersioned: frac(anyPriorPre.filter((r) => r.ok).length, anyPriorPre.length),
        toAnyChapter: frac(anyPriorRows.filter((r) => r.ok).length, anyPriorRows.length)
      },
      supplementaryAfterRetryCorrection: {
        allChapter: summarizeRetryBands(afterRetryRows),
        versionedOnly: summarizeRetryBands(afterRetryRows.filter((r) => r.versioned))
      }
    },
    kanaCheck: {
      preVersioned: frac(kcPre.filter((e) => e.result === true).length, kcPre.length),
      postVersioned: frac(kcPost.filter((e) => e.result === true).length, kcPost.length),
      total: frac(kcAll.filter((e) => e.result === true).length, kcAll.length)
    },
    sceneProbes: {
      preVersioned: { count: spPre.length, byScore: [0, 1, 2].map((s) => spPre.filter((e) => e.score === s).length) },
      versionedPeriod: { count: spPost.length, byScore: [0, 1, 2].map((s) => spPost.filter((e) => e.score === s).length) }
    },
    queueState
  };

  // --- LOAD PER 1000 CHARACTERS ---
  const partChars = partCharLengths(lockedParts, chapterData);
  let reconstructedPreVersionedQuizLoad = null;
  let readingInteractionLoadPer1000 = null;

  if (partChars) {
    const sumRange = (idxs) => idxs.reduce((n, i) => n + (partChars[i] || 0), 0);
    const preFinishes = unvPre.filter((e) => e.kind === 'quiz_finish' && Number.isInteger(e.partIdx));
    if (preFinishes.length) {
      const recon = (finList) => {
        if (!finList.length) return null;
        const chars = sumRange(finList.map((f) => f.partIdx));
        if (!chars) return null;
        const ans = unvPre.filter((e) => isAnswer(e) && finList.some((f) => f.partIdx === e.partIdx && f.mode === e.mode));
        const mainQuestions = ans.filter((e) => !e.isRetry).length;
        const retries = ans.filter((e) => e.isRetry).length;
        const attempts = mainQuestions + retries;
        return {
          reconstructed: true,
          tests: finList.length,
          chars,
          avgPartChars: round2(chars / finList.length),
          mainQuestions,
          retries,
          attempts,
          questionsPer1000: round2((1000 * mainQuestions) / chars),
          attemptsPer1000: round2((1000 * attempts) / chars)
        };
      };
      reconstructedPreVersionedQuizLoad = {
        source: 'quiz_answer_plus_lockedParts_text',
        shortParts: recon(preFinishes.filter((f) => f.mode === 'short')),
        fullParts: recon(preFinishes.filter((f) => f.mode === 'full')),
        allPreVersioned: recon(preFinishes)
      };
    }

    const rereadIdxs = [...preTestedParts].filter((i) => i >= minPartIdx && i <= maxPartIdx);
    const newIdxs = [];
    for (let i = minPartIdx; i <= maxPartIdx; i++) if (!preTestedParts.has(i)) newIdxs.push(i);
    const rereadChars = sumRange(rereadIdxs);
    const newChars = sumRange(newIdxs);
    const phaseDensity = (evs, chars) => {
      if (!chars) return null;
      const lkEvs = evs.filter(isLookup);
      const posAll = new Set(lkEvs.filter(isPositioned).map(placeKey));
      const posKanji = new Set(lkEvs.filter((e) => isPositioned(e) && hasKanji(e.word)).map(placeKey));
      return {
        chars,
        rawEvents: lkEvs.length,
        rawEventsPer1000: round2((1000 * lkEvs.length) / chars),
        uniquePositionedPlaces: posAll.size,
        uniquePositionedPlacesPer1000: round2((1000 * posAll.size) / chars),
        uniqueKanjiPlaces: posKanji.size,
        uniqueKanjiPlacesPer1000: round2((1000 * posKanji.size) / chars)
      };
    };

    readingInteractionLoadPer1000 = {
      firstPassPreVersionedRereadParts: rereadChars
        ? {
            chars: rereadChars,
            rawLookupEvents: unvPre.filter((e) => isLookup(e) && isRereadPart(e)).length,
            rawLookupEventsPer1000: round2((1000 * unvPre.filter((e) => isLookup(e) && isRereadPart(e)).length) / rereadChars),
            unpositioned: true
          }
        : null,
      rereadPartsVersioned: phaseDensity(rereadVersioned, rereadChars),
      newPartsVersioned: phaseDensity(newVersioned, newChars)
    };
  }

  const load = {
    loggedQuizLoad: {
      byVersion: Object.fromEntries(versionNames.map((v) => [v, summarizeLoggedLoad(versionedEvents.filter((e) => e.version === v))])),
      byPhase: {
        rereadVersioned: summarizeLoggedLoad(rereadVersioned),
        newPartsVersioned: summarizeLoggedLoad(newVersioned),
        allVersioned: summarizeLoggedLoad(versionedEvents)
      }
    },
    reconstructedPreVersionedQuizLoad,
    readingInteractionLoadPer1000
  };

  // --- POSSIBLE SIGNS OF TRANSFER TO A NEW CONTEXT ---
  const seenWordCtx = new Map();
  const seenKanjiWordsCtx = new Map();
  const targetUnseenWordRows = [];
  const targetAlsoSeenWordRows = [];
  const partnerOnlyRows = [];
  const sameWordNewPartNonSrsNoSamePartLk = [];
  const sameWordNewPartNonSrsWithSamePartLk = [];

  for (const e of sortedLog) {
    if (isMain(e) && e.skill === 'reading' && inChapterRange(e) && isIndependent(e)) {
      const sw = seenWordCtx.get(e.word);
      const targetCh = e.kanji;
      const targetWm = targetCh ? seenKanjiWordsCtx.get(targetCh) : null;
      const otherTargetWords = targetWm ? [...targetWm.keys()].filter((w) => w !== e.word) : [];

      const allKs = extractKanjiChars(e.word || '');
      const otherPartnerWords = allKs.some((k) => {
        if (k === targetCh) return false;
        const wm = seenKanjiWordsCtx.get(k);
        return wm && [...wm.keys()].some((w) => w !== e.word);
      });

      const rec = { versioned: Boolean(e.version), ok: e.result === true };
      if (otherTargetWords.length > 0 && !sw) targetUnseenWordRows.push(rec);
      else if (otherTargetWords.length > 0 && sw) targetAlsoSeenWordRows.push(rec);
      else if (!sw && otherTargetWords.length === 0 && otherPartnerWords) partnerOnlyRows.push(rec);

      const isSrs = e.quizSource === 'srs' || (e.quizSource === undefined && e.isReturn === true);
      if (sw && !isSrs) {
        const hadEarlierPartOrCh = sw.chs.size > 1 || [...sw.chs].some((c) => c !== chapterId) || [...sw.parts].some((p) => p !== e.partIdx);
        const hadSamePartLookup = sw.samePartLookupParts.has(`${e.chapterId}|${e.partIdx}`);
        if (hadEarlierPartOrCh) {
          if (hadSamePartLookup) sameWordNewPartNonSrsWithSamePartLk.push(rec);
          else sameWordNewPartNonSrsNoSamePartLk.push(rec);
        }
      }
    }

    if (isLookup(e) || (isAnswer(e) && e.skill === 'reading')) {
      const w = e.word;
      if (w) {
        if (!seenWordCtx.has(w)) {
          seenWordCtx.set(w, { chs: new Set(), parts: new Set(), samePartLookupParts: new Set() });
        }
        const sw = seenWordCtx.get(w);
        if (e.chapterId) sw.chs.add(e.chapterId);
        if (Number.isInteger(e.partIdx)) sw.parts.add(e.partIdx);
        if (isLookup(e) && e.chapterId && Number.isInteger(e.partIdx)) {
          sw.samePartLookupParts.add(`${e.chapterId}|${e.partIdx}`);
        }
        const ks = new Set([...(e.kanji ? [e.kanji] : []), ...extractKanjiChars(w)]);
        for (const k of ks) {
          if (!seenKanjiWordsCtx.has(k)) seenKanjiWordsCtx.set(k, new Set());
          seenKanjiWordsCtx.get(k).add(w);
        }
      }
    }
  }

  const splitFrac = (rows) => ({
    versioned: frac(rows.filter((r) => r.versioned && r.ok).length, rows.filter((r) => r.versioned).length),
    allChapter: frac(rows.filter((r) => r.ok).length, rows.length)
  });

  const transfer = {
    caveat: 'quizzes_do_not_show_novel_sentences_and_may_accept_partial_word_reading',
    crossWordTargetKanjiQuiz: {
      unseenTestedWord: splitFrac(targetUnseenWordRows),
      testedWordAlsoSeenEarlier: splitFrac(targetAlsoSeenWordRows),
      partnerKanjiOnlySeenEarlierNotTargetTransfer: splitFrac(partnerOnlyRows)
    },
    sameWordNewPartNonSrsQuiz: {
      withoutSamePartLookup: splitFrac(sameWordNewPartNonSrsNoSamePartLk),
      withSamePartLookupOver10mAgo: splitFrac(sameWordNewPartNonSrsWithSamePartLk)
    },
    laterTextSentenceReencounters,
    directNovelSentenceProbes: {
      versionedPeriodCount: spPost.length,
      preVersionedCount: spPre.length
    }
  };

  return {
    meta: {
      chapterId,
      partsRange: [minPart1, maxPart1],
      exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : null,
      totalLogEvents: sortedLog.length,
      logAtCap: sortedLog.length >= 10000,
      chapterEventsInRange: inRange.length,
      chapterEventsOutsideRange: outsideRange,
      dateRange: dateSpan(inRange),
      sessionsEstimate: {
        chapterInRange: countSessions(inRange),
        totalLog: countSessions(sortedLog)
      },
      versionsPresent: versionNames,
      hasV2111: versionNames.includes('v21.11'),
      versions: versionsMeta,
      unversionedSplit: {
        preVersionedCount: unvPre.length,
        preVersionedKinds: countBy(unvPre, (e) => e.kind),
        postVersionedSideCount: unvPost.length,
        postVersionedSideKinds: countBy(unvPost, (e) => e.kind)
      },
      phaseBoundaries: {
        rereadParts1Based: [...preTestedParts].filter((i) => i >= minPartIdx && i <= maxPartIdx).sort((a, b) => a - b).map((i) => i + 1),
        newParts1Based: Array.from({ length: maxPartIdx - minPartIdx + 1 }, (_, k) => k + minPartIdx)
          .filter((i) => !preTestedParts.has(i))
          .map((i) => i + 1),
        overlapPartsByVersion
      },
      settingsFlags,
      coordinateDrift
    },
    help,
    lookups,
    reading,
    load,
    transfer
  };
}

function parseCliArgs(argv) {
  let file = null;
  let chapterId = null;
  let partsRange = null;
  let useCorpus = true;
  let contrastCatalog = 'auto';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--chapter' && argv[i + 1]) {
      chapterId = argv[++i];
    } else if (arg === '--parts' && argv[i + 1]) {
      const m = /^(\d+)-(\d+)$/.exec(argv[++i]);
      if (!m) throw new Error('Формат --parts: start-end, например 1-49');
      partsRange = [Number(m[1]), Number(m[2])];
    } else if (arg === '--contrast-catalog' && argv[i + 1]) {
      contrastCatalog = argv[++i];
    } else if (arg === '--no-corpus') {
      useCorpus = false;
    } else if (!arg.startsWith('-') && !file) {
      file = arg;
    }
  }
  return { file, chapterId, partsRange, useCorpus, contrastCatalog };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { file, chapterId, partsRange, useCorpus, contrastCatalog } = parseCliArgs(process.argv.slice(2));
  if (!file || !chapterId || !partsRange) throw new Error('Использование: node scripts/help-results.mjs <backup-or-analytics.json> --chapter mt-220 --parts 1-49 [--contrast-catalog auto|v21.8-v21.11|v21.12|current] [--no-corpus]');
  const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const ctx = useCorpus ? await loadChapterContext(chapterId) : null;
  const result = analyzeHelpResults(raw, {
    chapterId,
    partsRange,
    contrastCatalog,
    chapterData: ctx?.chapterData || null,
    dict: ctx?.dict || null
  });
  console.log(JSON.stringify(result, null, 2));
}
