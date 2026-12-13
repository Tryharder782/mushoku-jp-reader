import { extractKanjiChars, hasKanji, katakanaToHiragana, alignWordReading, normalizeHiraganaAnswer } from './jp-analyzer.js';
import { formatRuGloss } from './context-helper.js';

const SCENE_DIVIDER_RE = /^[\s\u3000―—─\-=＝*＊・◆◇■□●○※]+$/;
const STEP_INTERVALS = [1, 4, 10, 20, 40, 80, 140, 240];
const DAY_INTERVALS = [0.25, 0.5, 1, 3, 7, 14, 30, 60];
const DAY_MS = 24 * 60 * 60 * 1000;

const simIndexCache = new WeakMap();

/**
 * Legacy helper preserved for backward compatibility: returns true for practical N3-N1 / Joyo kanji.
 */
export function isPracticalKanji(ch, kanjiMap, { minExcludeJlpt = 4 } = {}) {
  const k = kanjiMap?.[ch];
  if (!k) return false;
  if (k.j && k.j >= minExcludeJlpt) return false;
  if (k.j && k.j <= 3) return true;
  if (k.g && k.g >= 1 && k.g <= 8) return true;
  if (k.f && k.f > 0 && k.f <= 2000) return true;
  return false;
}

/**
 * Returns true if a kanji should be included in reading chunking & quizzes.
 * Default skipJlpt=0 includes ALL kanji regardless of JLPT level or frequency until user marks them 'known'/'ignore'.
 * Optional skipJlpt=5 skips N5, skipJlpt=4 skips N5+N4.
 */
export function isTargetKanji(ch, kanjiMap, { skipJlpt = 0 } = {}) {
  const k = kanjiMap?.[ch];
  if (!k) return false;
  if (!k.ru?.length && !k.en?.length) return false;
  if (skipJlpt > 0 && k.j && k.j >= skipJlpt) return false;
  return true;
}

function getParagraphPlainText(para) {
  return (para?.t || []).map((t) => t.s || '').join('');
}

function isSceneDividerPara(para) {
  const txt = getParagraphPlainText(para).trim();
  return !txt || SCENE_DIVIDER_RE.test(txt);
}

function scoreBreakBoundary(paragraphs, cutIdx) {
  if (cutIdx <= 0 || cutIdx >= paragraphs.length) return -999;
  const prevPara = paragraphs[cutIdx - 1];
  const nextPara = paragraphs[cutIdx];
  if (isSceneDividerPara(prevPara)) return 120;
  if (isSceneDividerPara(nextPara)) return -20;

  const prevTxt = getParagraphPlainText(prevPara).trim();
  const nextTxt = getParagraphPlainText(nextPara).trim();
  const prevIsDialogue = prevTxt.startsWith('「') || prevTxt.startsWith('『');
  const nextIsDialogue = nextTxt.startsWith('「') || nextTxt.startsWith('『');

  if (prevIsDialogue && !nextIsDialogue) return 50;
  if (!prevIsDialogue && !nextIsDialogue) return 35;
  if (!prevIsDialogue && nextIsDialogue) return 20;
  return 0;
}

/**
 * Deterministic scene-based splitter (retained for compatibility with existing checks).
 */
export function computeChapterParts(chapter, kanjiMap, options = {}) {
  const paragraphs = chapter?.paragraphs || [];
  const total = paragraphs.length;
  if (!total) return [];

  const targetNewKanji = options.targetNewKanji ?? 20;
  const minParas = options.minParas ?? 16;
  const maxParas = options.maxParas ?? 55;
  const lookahead = options.lookahead ?? 8;
  const minTailParas = options.minTailParas ?? 12;
  const minExcludeJlpt = options.minExcludeJlpt ?? 4;

  const seenInChapter = new Set();
  const parts = [];
  let partStart = 0;

  while (partStart < total) {
    const partNewPractical = new Set();
    let chosenCut = total;

    for (let i = partStart; i < total; i++) {
      const txt = getParagraphPlainText(paragraphs[i]);
      for (const kch of extractKanjiChars(txt)) {
        if (isPracticalKanji(kch, kanjiMap, { minExcludeJlpt }) && !seenInChapter.has(kch)) {
          partNewPractical.add(kch);
        }
      }
      const len = i - partStart + 1;
      const remaining = total - (i + 1);
      if (remaining < minTailParas) continue;

      if ((len >= minParas && partNewPractical.size >= targetNewKanji) || len >= maxParas) {
        let bestCut = i + 1;
        let bestScore = scoreBreakBoundary(paragraphs, bestCut);
        const maxProbe = Math.min(total - minTailParas, i + 1 + lookahead);
        for (let probe = i + 1; probe <= maxProbe; probe++) {
          const sc = scoreBreakBoundary(paragraphs, probe) - (probe - (i + 1)) * 1.5;
          if (sc > bestScore) {
            bestScore = sc;
            bestCut = probe;
          }
        }
        chosenCut = bestCut;
        break;
      }
    }

    const finalNewPractical = [];
    const finalNewSet = new Set();
    const finalAllPractical = [];
    const finalAllSet = new Set();
    for (let i = partStart; i < chosenCut; i++) {
      const txt = getParagraphPlainText(paragraphs[i]);
      for (const kch of extractKanjiChars(txt)) {
        if (isPracticalKanji(kch, kanjiMap, { minExcludeJlpt })) {
          if (!finalAllSet.has(kch)) {
            finalAllSet.add(kch);
            finalAllPractical.push(kch);
          }
          if (!seenInChapter.has(kch) && !finalNewSet.has(kch)) {
            finalNewSet.add(kch);
            finalNewPractical.push(kch);
          }
        }
      }
    }
    for (const kch of finalNewPractical) seenInChapter.add(kch);

    parts.push({
      index: parts.length,
      start: partStart,
      end: chosenCut,
      paraCount: chosenCut - partStart,
      newPracticalKanji: finalNewPractical,
      practicalKanji: finalAllPractical,
      newKanji: finalNewPractical,
      allUnknownKanji: finalAllPractical,
      locked: false,
      rareKanjiCount: 0
    });
    partStart = chosenCut;
  }

  return parts;
}

/**
 * Dynamic adaptive chapter splitter:
 * - Preserves completed/locked parts `[start, end)` so finished boundaries never shift.
 * - Dynamically chunks remaining paragraphs to hit `~targetNewKanji` unmastered kanji per part,
 *   so ALL 100% of a part's unmastered kanji fit comfortably in its post-part quiz.
 */
export function computeAdaptiveChapterParts(chapter, kanjiMap, kanjiStates = new Map(), savedChapterProgress = null, options = {}) {
  const paragraphs = chapter?.paragraphs || [];
  const total = paragraphs.length;
  if (!total) return [];

  const targetNewKanji = options.targetNewKanji ?? 11;
  const minParas = options.minParas ?? 3;
  const maxParas = options.maxParas ?? 55;
  const lookahead = options.lookahead ?? 2;
  const skipJlpt = Number(options.skipJlpt ?? 0);

  const isCountedUnknown = (ch) => {
    if (!isTargetKanji(ch, kanjiMap, { skipJlpt })) return false;
    const st = kanjiStates?.get?.(ch)?.status;
    return st !== 'known' && st !== 'ignore';
  };

  const parts = [];
  const seenInChapter = new Set();

  // 1. Restore validated contiguous locked parts starting at 0
  const rawLocked = Array.isArray(savedChapterProgress?.lockedParts) ? savedChapterProgress.lockedParts : [];
  let cursor = 0;
  for (const sp of rawLocked) {
    if (!sp || typeof sp.start !== 'number' || typeof sp.end !== 'number') continue;
    if (sp.start !== cursor || sp.end <= sp.start || sp.end > total) break;

    const partNew = [];
    const partNewSet = new Set();
    const partUnknown = [];
    const partUnknownSet = new Set();
    for (let p = sp.start; p < sp.end; p++) {
      for (const kch of extractKanjiChars(getParagraphPlainText(paragraphs[p]))) {
        if (!isTargetKanji(kch, kanjiMap, { skipJlpt })) continue;
        if (!seenInChapter.has(kch) && !partNewSet.has(kch)) {
          partNewSet.add(kch);
          partNew.push(kch);
        }
        if (isCountedUnknown(kch) && !partUnknownSet.has(kch)) {
          partUnknownSet.add(kch);
          partUnknown.push(kch);
        }
      }
    }
    for (const kch of partNew) seenInChapter.add(kch);

    parts.push({
      index: parts.length,
      start: sp.start,
      end: sp.end,
      paraCount: sp.end - sp.start,
      locked: true,
      newKanji: partNew,
      newPracticalKanji: partNew,
      allUnknownKanji: partUnknown,
      practicalKanji: partUnknown,
      rareKanjiCount: 0
    });
    cursor = sp.end;
  }

  // 2. Dynamically partition remaining paragraphs [cursor .. total) based on live unmastered kanji
  let partStart = cursor;
  while (partStart < total) {
    const partNew = new Set();
    let chosenCut = total;

    for (let i = partStart; i < total; i++) {
      const txt = getParagraphPlainText(paragraphs[i]);
      for (const kch of extractKanjiChars(txt)) {
        if (isCountedUnknown(kch) && !seenInChapter.has(kch)) {
          partNew.add(kch);
        }
      }

      const len = i - partStart + 1;
      const remaining = total - (i + 1);
      if (remaining === 0) break;

      const hitTarget = len >= minParas && partNew.size >= targetNewKanji;
      const hitMax = len >= maxParas;
      if (hitTarget || hitMax) {
        // Gentle lookahead (max 2 paras) avoiding kanji-count explosion!
        let bestCut = i + 1;
        let bestScore = scoreBreakBoundary(paragraphs, bestCut);
        const probeSeen = new Set([...seenInChapter, ...partNew]);
        let extraCount = 0;

        for (let probe = i + 2; probe <= Math.min(total, i + 1 + lookahead); probe++) {
          const addedPara = paragraphs[probe - 1];
          for (const kch of extractKanjiChars(getParagraphPlainText(addedPara))) {
            if (isCountedUnknown(kch) && !probeSeen.has(kch)) {
              probeSeen.add(kch);
              extraCount++;
            }
          }
          if (extraCount > 3 && !isSceneDividerPara(addedPara)) break;
          const sc = scoreBreakBoundary(paragraphs, probe) - (probe - (i + 1)) * 6;
          if (sc > bestScore) {
            bestScore = sc;
            bestCut = probe;
          }
        }

        // Merge tiny tail (1-2 paras with <=4 new kanji) cleanly into this part
        if (total - bestCut > 0 && total - bestCut <= 2) {
          const tailNew = new Set();
          for (let tp = bestCut; tp < total; tp++) {
            for (const kch of extractKanjiChars(getParagraphPlainText(paragraphs[tp]))) {
              if (isCountedUnknown(kch) && !seenInChapter.has(kch) && !partNew.has(kch)) {
                tailNew.add(kch);
              }
            }
          }
          if (tailNew.size <= 4) bestCut = total;
        }

        chosenCut = bestCut;
        break;
      }
    }

    const finalNew = [];
    const finalNewSet = new Set();
    const finalUnknown = [];
    const finalUnknownSet = new Set();
    for (let p = partStart; p < chosenCut; p++) {
      for (const kch of extractKanjiChars(getParagraphPlainText(paragraphs[p]))) {
        if (!isCountedUnknown(kch)) continue;
        if (!finalUnknownSet.has(kch)) {
          finalUnknownSet.add(kch);
          finalUnknown.push(kch);
        }
        if (!seenInChapter.has(kch) && !finalNewSet.has(kch)) {
          finalNewSet.add(kch);
          finalNew.push(kch);
        }
      }
    }
    for (const kch of finalNew) seenInChapter.add(kch);
    for (const kch of finalUnknown) seenInChapter.add(kch);

    parts.push({
      index: parts.length,
      start: partStart,
      end: chosenCut,
      paraCount: chosenCut - partStart,
      locked: false,
      newKanji: finalNew,
      newPracticalKanji: finalNew,
      allUnknownKanji: finalUnknown,
      practicalKanji: finalUnknown,
      rareKanjiCount: 0
    });
    partStart = chosenCut;
  }

  return parts;
}

/**
 * Extracts all word forms & kanji readings encountered inside `[part.start, part.end)`.
 */
export function extractPartKanjiOccurrences(chapter, part, dict) {
  const occMap = new Map();
  const paragraphs = chapter?.paragraphs || [];
  const start = part?.start ?? 0;
  const end = part?.end ?? paragraphs.length;

  for (let pIdx = start; pIdx < end; pIdx++) {
    const toks = paragraphs[pIdx]?.t || [];
    for (const tok of toks) {
      if (tok.p) continue;
      const surface = tok.s || '';
      if (!hasKanji(surface)) continue;

      const entry = tok.d ? dict?.getEntry?.(tok.d) : null;
      const wordForm = surface;
      const wordRead = tok.uncertain ? '' : (tok.r || entry?.r || '');
      const aligned = (hasKanji(wordForm) && wordRead)
        ? alignWordReading(wordForm, wordRead, dict?.kanjiMap)
        : [];
      const readByChar = new Map();
      for (const a of aligned) {
        if (a.char && !readByChar.has(a.char)) {
          readByChar.set(a.char, {
            reading: katakanaToHiragana(a.baseReading || a.matched || ''),
            matched: katakanaToHiragana(a.matched || ''),
            type: a.type || '',
            valid: a.baseReading !== null && a.type !== 'составное'
          });
        }
      }

      const isDaily = entry ? (entry.reg === 'daily' || entry.reg === 'colloquial' || entry.reg === 'business') : false;
      const wordMeaning = entry?.ru?.[0] ? formatRuGloss(entry.ru[0]).split(/[;]/)[0].trim().slice(0, 72) : '';

      for (const ch of extractKanjiChars(wordForm)) {
        let rec = occMap.get(ch);
        if (!rec) {
          rec = {
            ch,
            count: 0,
            seenWords: new Set(),
            seenEntries: [],
            sampleWord: '',
            sampleReading: '',
            sampleDictId: '',
            activeKanjiReading: '',
            activeReadingType: '',
            isDaily: false
          };
          occMap.set(ch, rec);
        }
        rec.count++;
        if (isDaily) rec.isDaily = true;

        const rInfo = readByChar.get(ch);
        if (!rec.seenWords.has(wordForm)) {
          rec.seenWords.add(wordForm);
          if (rInfo?.valid && wordForm.length >= 2 && !wordForm.includes('々')) {
            rec.seenEntries.push({
              id: entry?.id || '',
              surface: wordForm,
              wordReading: wordRead,
              meaningRu: wordMeaning,
              targetReading: rInfo.matched,
              baseReading: rInfo.reading,
              readingType: rInfo.type,
              tier: 1,
              fromNovel: true,
              score: (entry?.c ? 30 : 10) + (wordForm.length === 2 ? 15 : 5)
            });
          }
        }
        rec.seenWords.add(tok.s);

        if (!rec.sampleWord || (!rec.sampleDictId && entry)) {
          rec.sampleWord = wordForm;
          rec.sampleReading = wordRead;
          rec.sampleDictId = entry?.id || '';
          rec.activeKanjiReading = rInfo?.reading || '';
          rec.activeReadingType = rInfo?.type || '';
        }
      }
    }
  }

  return occMap;
}

function conciseKanjiMeaning(kInfo) {
  const arr = (kInfo?.ru?.length ? kInfo.ru : kInfo?.en) || [];
  if (!arr.length) return '';
  const picked = [];
  for (const raw of arr) {
    const clean = formatRuGloss(raw).split(/[;]/)[0].trim();
    if (!clean || picked.includes(clean)) continue;
    picked.push(clean);
    if (picked.length >= 2 || picked.join(', ').length >= 34) break;
  }
  return picked.join(', ');
}

function getAllValidHiraganaReadings(kInfo) {
  const set = new Set();
  if (!kInfo) return set;
  for (const list of [kInfo.on, kInfo.kun]) {
    for (const item of list || []) {
      const rawR = typeof item === 'string' ? item : item.r;
      const clean = katakanaToHiragana(String(rawR || '').replace(/^-|-$/g, '').split('.')[0]);
      if (clean && /^[ぁ-ゖー]+$/.test(clean)) set.add(clean);
    }
  }
  return set;
}

function getPrimaryKanjiReading(kInfo) {
  const firstOn = kInfo?.on?.[0];
  const firstKun = kInfo?.kun?.[0];
  const pick = firstOn || firstKun;
  const raw = typeof pick === 'string' ? pick : pick?.r;
  return katakanaToHiragana(String(raw || '').replace(/^-|-$/g, '').split('.')[0]);
}

function extractStemTokens(str) {
  return new Set(
    String(str || '')
      .toLowerCase()
      .replace(/[^а-яёa-z0-9\s-]/gi, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3)
      .map((w) => w.slice(0, 4))
  );
}

function meaningsOverlap(a, b) {
  const lowA = String(a || '').toLowerCase();
  const lowB = String(b || '').toLowerCase();
  if (!lowA || !lowB) return true;
  if (lowA === lowB || lowA.includes(lowB) || lowB.includes(lowA)) return true;
  const stA = extractStemTokens(lowA);
  const stB = extractStemTokens(lowB);
  for (const s of stA) {
    if (stB.has(s)) return true;
  }
  return false;
}

function deterministicShuffle(arr, seedStr = '') {
  const copy = [...arr];
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  for (let i = copy.length - 1; i > 0; i--) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    const j = (h >>> 0) % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Builds an IDF-weighted radical index over `kanjiMap` for fast visual-similarity queries.
 */
export function buildVisualSimilarityIndex(kanjiMap) {
  if (!kanjiMap || typeof kanjiMap !== 'object') return null;
  if (simIndexCache.has(kanjiMap)) return simIndexCache.get(kanjiMap);

  const entries = [];
  const radDf = new Map();
  for (const [ch, k] of Object.entries(kanjiMap)) {
    if (!k?.rad?.length || !k?.ru?.length) continue;
    const radSet = [...new Set(k.rad)];
    entries.push({ ch, k, radSet });
    for (const r of radSet) radDf.set(r, (radDf.get(r) || 0) + 1);
  }

  const N = Math.max(1, entries.length);
  const idfMap = new Map();
  for (const [r, df] of radDf.entries()) {
    idfMap.set(r, Math.log(1 + N / (1 + df)));
  }

  const norms = new Map();
  const byRad = new Map();
  const byCh = new Map();
  for (const item of entries) {
    let normSq = 0;
    for (const r of item.radSet) {
      const w = idfMap.get(r) || 1;
      normSq += w * w;
      let bucket = byRad.get(r);
      if (!bucket) {
        bucket = [];
        byRad.set(r, bucket);
      }
      bucket.push(item);
    }
    norms.set(item.ch, Math.sqrt(normSq) || 1);
    byCh.set(item.ch, item);
  }

  const idxObj = { idfMap, norms, byRad, byCh, entries };
  simIndexCache.set(kanjiMap, idxObj);
  return idxObj;
}

/**
 * Returns up to `limit` visually similar kanji ranked by IDF-weighted radical cosine + stroke proximity.
 */
export function getVisuallySimilarKanji(targetCh, kanjiMap, limit = 45) {
  const idx = buildVisualSimilarityIndex(kanjiMap);
  if (!idx) return [];
  const target = idx.byCh.get(targetCh);
  if (!target) return [];

  const targetNorm = idx.norms.get(targetCh) || 1;
  const dots = new Map();
  const candInfo = new Map();

  for (const r of target.radSet) {
    const w = idx.idfMap.get(r) || 1;
    const wSq = w * w;
    for (const cand of idx.byRad.get(r) || []) {
      if (cand.ch === targetCh) continue;
      // Prefer Joyo / JLPT candidates as meaningful distractors
      if (!cand.k.j && (!cand.k.g || cand.k.g > 8)) continue;
      dots.set(cand.ch, (dots.get(cand.ch) || 0) + wSq);
      candInfo.set(cand.ch, cand.k);
    }
  }

  const tStrokes = target.k.s || 0;
  const scored = [];
  for (const [candCh, dot] of dots.entries()) {
    const ck = candInfo.get(candCh);
    const cos = dot / (targetNorm * (idx.norms.get(candCh) || 1));
    const sDiff = tStrokes && ck.s ? Math.abs(tStrokes - ck.s) : 99;
    const strokeBoost = sDiff <= 2 ? 0.14 : (sDiff <= 4 ? 0.06 : 0);
    scored.push({
      ch: candCh,
      simScore: Math.min(1.14, cos + strokeBoost),
      k: ck
    });
  }

  scored.sort((a, b) => b.simScore - a.simScore);
  return scored.slice(0, limit);
}

const RENDAKU_UNVOICE = {
  'が': 'か', 'ぎ': 'き', 'ぐ': 'く', 'げ': 'け', 'ご': 'こ',
  'ざ': 'さ', 'じ': 'し', 'ず': 'す', 'ぜ': 'せ', 'ぞ': 'そ',
  'だ': 'た', 'ぢ': 'ち', 'づ': 'つ', 'で': 'て', 'ど': 'と',
  'ば': 'は', 'び': 'ひ', 'ぶ': 'ふ', 'べ': 'へ', 'ぼ': 'ほ',
  'ぱ': 'は', 'ぴ': 'ひ', 'ぷ': 'ふ', 'ぺ': 'へ', 'ぽ': 'ほ'
};

function addForbiddenVariants(set, r) {
  if (!r) return;
  set.add(r);
  if (RENDAKU_UNVOICE[r[0]]) set.add(RENDAKU_UNVOICE[r[0]] + r.slice(1));
  if (r.endsWith('っ') && r.length >= 2) {
    const stem = r.slice(0, -1);
    for (const suf of ['く', 'き', 'つ', 'ち']) set.add(stem + suf);
  }
}

/**
 * Picks hard, non-obvious reading distractors from visually similar kanji & familiar chapter/SRS kanji.
 */
function pickConfusableReadingDistractors({
  targetCh,
  correctReading,
  readingType = '',
  kanjiMap,
  familiarKanjiSet = new Set(),
  seed = ''
}) {
  const targetK = kanjiMap?.[targetCh];
  const targetMean = conciseKanjiMeaning(targetK);
  const forbidden = getAllValidHiraganaReadings(targetK);
  for (const r of [...forbidden, correctReading]) addForbiddenVariants(forbidden, r);

  const visSimilar = getVisuallySimilarKanji(targetCh, kanjiMap, 45);
  const candMap = new Map();
  for (const v of visSimilar) candMap.set(v.ch, v.simScore);
  for (const fch of familiarKanjiSet) {
    if (fch !== targetCh && kanjiMap?.[fch]?.ru?.length && !candMap.has(fch)) {
      candMap.set(fch, 0);
    }
  }

  const scoredReads = new Map(); // reading -> best option object
  const normType = readingType === 'кунъёми' ? 'kun' : (readingType === 'онъёми' ? 'on' : '');

  for (const [candCh, simScore] of candMap.entries()) {
    const ck = kanjiMap[candCh];
    if (!ck) continue;
    const cMean = conciseKanjiMeaning(ck);
    if (cMean && targetMean && meaningsOverlap(cMean, targetMean)) continue;

    const isFam = familiarKanjiSet.has(candCh);
    const lists = [
      { list: ck.on || [], type: 'on' },
      { list: ck.kun || [], type: 'kun' }
    ];

    for (const grp of lists) {
      for (const item of grp.list) {
        const tier = typeof item === 'string' ? 2 : (item.t || 2);
        if (tier > 2) continue;
        const rawR = typeof item === 'string' ? item : item.r;
        const h = katakanaToHiragana(String(rawR || '').replace(/^-|-$/g, '').split('.')[0]);
        if (!h || !/^[ぁ-ゖ]+$/.test(h) || forbidden.has(h)) continue;
        if (h.length > 4) continue;

        const lenDiff = Math.abs(h.length - correctReading.length);
        let sc = simScore * 95 + (isFam ? 36 : 0) + (tier === 1 ? 12 : 0);
        if (normType) sc += (grp.type === normType ? 48 : -15);
        if (lenDiff === 0) sc += 48;
        else if (lenDiff === 1) sc += (correctReading.length >= 2 && h.length === 1 ? -18 : 6);
        else sc -= 38;

        const prev = scoredReads.get(h);
        if (!prev || sc > prev.score) {
          scoredReads.set(h, {
            text: h,
            ch: candCh,
            meaning: cMean,
            reading: h,
            simScore,
            score: sc
          });
        }
      }
    }
  }

  const ranked = [...scoredReads.values()].sort((a, b) => b.score - a.score);
  // Take top 8 best candidates and pick 3 with deterministic variety while avoiding duplicate source kanji
  const chosen = [];
  const usedChars = new Set();
  const topPool = [
    ...ranked.slice(0, 2),
    ...deterministicShuffle(ranked.slice(2, 10), `${seed}:${targetCh}:rpool`),
    ...ranked.slice(10)
  ];
  for (const item of topPool) {
    if (chosen.some((x) => x.text === item.text)) continue;
    if (usedChars.has(item.ch) && chosen.length < 3 && topPool.filter((x) => !usedChars.has(x.ch)).length >= 3 - chosen.length) {
      continue;
    }
    chosen.push(item);
    usedChars.add(item.ch);
    if (chosen.length >= 3) break;
  }

  const moras = ['かい', 'せい', 'こう', 'たい', 'しん', 'けん', 'ほう', 'りょう'];
  for (const fb of moras) {
    if (chosen.length >= 3) break;
    if (!forbidden.has(fb) && !chosen.some((x) => x.text === fb)) {
      chosen.push({ text: fb, ch: '', meaning: '', reading: fb, simScore: 0, score: 0 });
    }
  }

  const confusableNotes = [];
  for (const item of chosen) {
    if (item.ch && item.meaning) {
      confusableNotes.push({ ch: item.ch, reading: item.reading, meaning: item.meaning });
    }
  }
  if (!confusableNotes.length) {
    for (const v of visSimilar.slice(0, 2)) {
      const m = conciseKanjiMeaning(v.k);
      const r = getPrimaryKanjiReading(v.k);
      if (m && r) confusableNotes.push({ ch: v.ch, reading: r, meaning: m });
    }
  }

  const options = deterministicShuffle([correctReading, ...chosen.slice(0, 3).map((x) => x.text)], `${seed}:${targetCh}:ropt`);
  return { options, confusableNotes: confusableNotes.slice(0, 3) };
}

/**
 * Picks visually similar & familiar kanji meanings that differ from the target kanji in both reading and meaning.
 */
function pickConfusableMeaningDistractors({
  targetCh,
  correctMeaning,
  kanjiMap,
  familiarKanjiSet = new Set(),
  seed = ''
}) {
  const targetK = kanjiMap?.[targetCh];
  const targetReads = getAllValidHiraganaReadings(targetK);
  const visSimilar = getVisuallySimilarKanji(targetCh, kanjiMap, 45);

  const candMap = new Map();
  for (const v of visSimilar) candMap.set(v.ch, v.simScore);
  for (const fch of familiarKanjiSet) {
    if (fch !== targetCh && kanjiMap?.[fch]?.ru?.length && !candMap.has(fch)) {
      candMap.set(fch, 0);
    }
  }

  const scored = [];
  for (const [candCh, simScore] of candMap.entries()) {
    const ck = kanjiMap[candCh];
    if (!ck) continue;
    const m = conciseKanjiMeaning(ck);
    if (!m || meaningsOverlap(m, correctMeaning)) continue;
    const r = getPrimaryKanjiReading(ck);
    const sameReadingPenalty = r && targetReads.has(r) ? -45 : 0;
    const jlptBoost = targetK?.j && ck.j === targetK.j ? 12 : 0;
    const famBoost = familiarKanjiSet.has(candCh) ? 35 : 0;
    scored.push({
      text: m,
      ch: candCh,
      reading: r,
      meaning: m,
      simScore,
      score: simScore * 95 + famBoost + jlptBoost + sameReadingPenalty
    });
  }

  // Ensure enough pool even if kanji has sparse radicals
  if (scored.length < 6) {
    for (const [ch, ck] of Object.entries(kanjiMap || {})) {
      if (ch === targetCh || candMap.has(ch) || !ck?.ru?.length) continue;
      if (!isPracticalKanji(ch, kanjiMap, { minExcludeJlpt: 5 })) continue;
      const m = conciseKanjiMeaning(ck);
      if (!m || meaningsOverlap(m, correctMeaning)) continue;
      scored.push({ text: m, ch, reading: getPrimaryKanjiReading(ck), meaning: m, simScore: 0, score: 5 });
      if (scored.length >= 24) break;
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const pool = [
    ...scored.slice(0, 2),
    ...deterministicShuffle(scored.slice(2, 10), `${seed}:${targetCh}:mpool`),
    ...scored.slice(10)
  ];

  const chosen = [];
  for (const item of pool) {
    if (chosen.some((x) => meaningsOverlap(x.text, item.text))) continue;
    chosen.push(item);
    if (chosen.length >= 3) break;
  }

  const fallbacks = ['движение', 'решение', 'граница', 'сила', 'время', 'защита'];
  for (const fb of fallbacks) {
    if (chosen.length >= 3) break;
    if (!meaningsOverlap(fb, correctMeaning) && !chosen.some((x) => meaningsOverlap(x.text, fb))) {
      chosen.push({ text: fb, ch: '', reading: '', meaning: fb });
    }
  }

  const confusableNotes = [];
  for (const v of visSimilar) {
    const vm = conciseKanjiMeaning(v.k);
    const vr = getPrimaryKanjiReading(v.k);
    if (vm && vr && !meaningsOverlap(vm, correctMeaning)) {
      confusableNotes.push({ ch: v.ch, reading: vr, meaning: vm });
      if (confusableNotes.length >= 3) break;
    }
  }

  const options = deterministicShuffle([correctMeaning, ...chosen.slice(0, 3).map((x) => x.text)], `${seed}:${targetCh}:mopt`);
  return { options, confusableNotes };
}

/**
 * Collects distinct alignable word forms (both from the novel AND unseen outside-novel compounds)
 * for multi-form kanji testing.
 */
export function collectKanjiWordForms(ch, occ, dict, currentChIdx = 0) {
  const kanjiMap = dict?.kanjiMap || {};
  if (!dict?.kanjiToEntries?.size && dict?.entries?.length && typeof dict.buildKanjiIndex === 'function') {
    dict.buildKanjiIndex();
  }

  const novelForms = [];
  const seenSurf = new Set();
  const seenNovelWords = new Set();

  // 1a. Words directly read in the current part
  for (const nf of occ?.seenEntries || []) {
    if (seenSurf.has(nf.surface)) continue;
    seenSurf.add(nf.surface);
    seenNovelWords.add(nf.surface);
    novelForms.push({ ...nf });
  }

  // 1b. Words seen in earlier chapters of the novel
  const histArr = dict?.novelHistory?.kanji?.[ch] || [];
  for (const h of histArr) {
    const [hChIdx, , wordBase, readStr, dictId, , uncertain] = h;
    if (uncertain) continue;
    if (typeof currentChIdx === 'number' && hChIdx >= currentChIdx) continue;
    if (!wordBase || wordBase.length < 2 || wordBase.includes('々')) continue;
    seenNovelWords.add(wordBase);
    if (seenSurf.has(wordBase)) continue;
    const e = dictId ? dict.getEntry?.(dictId) : null;
    const r = readStr || e?.r || '';
    if (!r) continue;
    const al = alignWordReading(wordBase, r, kanjiMap);
    if (al.length !== extractKanjiChars(wordBase).length) continue;
    const hit = al.find((a) => a.char === ch && a.matched && a.baseReading !== null && a.type !== 'составное');
    const mh = hit ? katakanaToHiragana(hit.matched) : '';
    if (!mh || !/^[ぁ-ゖ]+$/.test(mh)) continue;

    seenSurf.add(wordBase);
    novelForms.push({
      id: e?.id || '',
      surface: wordBase,
      wordReading: r,
      meaningRu: e?.ru?.[0] ? formatRuGloss(e.ru[0]).split(/[;]/)[0].trim().slice(0, 72) : '',
      targetReading: mh,
      baseReading: katakanaToHiragana(hit.baseReading || mh),
      readingType: hit.type || '',
      tier: hit.tier || 2,
      fromNovel: true,
      score: 28 + (wordBase.length === 2 ? 12 : 4)
    });
  }

  // 2. Outside-novel dictionary compounds
  const outsideForms = [];
  const pool = [...(dict?.kanjiToEntries?.get?.(ch) || [])];
  // Expand scan to all entries if kanjiToEntries has sparse compounds for this kanji
  if (pool.length < 6 && dict?.entries?.length) {
    for (const e of dict.entries) {
      if (!e?.ru?.length || e.reg === 'archaic') continue;
      if ((e.k?.[0] || '').includes(ch)) pool.push(e);
    }
  }

  for (const e of pool) {
    if (!e?.ru?.length || e.reg === 'archaic') continue;
    const surf = e.k?.[0];
    if (!surf || seenSurf.has(surf) || seenNovelWords.has(surf)) continue;
    const chars = [...surf];
    if (chars.length < 2 || chars.length > 4 || surf.includes('々')) continue;

    const al = alignWordReading(surf, e.r, kanjiMap);
    if (al.length !== extractKanjiChars(surf).length) continue;
    const hit = al.find((a) => a.char === ch && a.matched && a.baseReading !== null && a.type !== 'составное');
    const mh = hit ? katakanaToHiragana(hit.matched) : '';
    if (!mh || !/^[ぁ-ゖ]+$/.test(mh)) continue;

    const rTier = hit.tier || 3;
    if (rTier >= 3) continue;
    if (rTier === 2 && !((e.j >= 3) || (e.j >= 1 && hit.type === 'кунъёми'))) continue;

    const inVol20 = Boolean(dict?.novelHistory?.words?.[surf]?.length);
    const isEveryday = Boolean((e.j >= 1 || inVol20) && e.reg !== 'literary' && e.reg !== 'archaic');

    seenSurf.add(surf);
    const jlptScore = e.j >= 4 ? 65 : (e.j === 3 ? 52 : (e.j === 2 ? 34 : (e.j === 1 ? 18 : (inVol20 ? 28 : -50))));
    const sc =
      (rTier === 1 ? 65 : 15) +
      jlptScore +
      (e.c ? 14 : 0) +
      (chars.length === 2 ? 14 : 5) -
      (e.reg === 'literary' ? 28 : 0);

    outsideForms.push({
      id: e.id,
      surface: surf,
      wordReading: e.r,
      meaningRu: formatRuGloss(e.ru[0]).split(/[;]/)[0].trim().slice(0, 72),
      targetReading: mh,
      baseReading: katakanaToHiragana(hit.baseReading || mh),
      readingType: hit.type || '',
      tier: rTier,
      jlpt: e.j || 0,
      isEveryday,
      fromNovel: false,
      score: sc
    });
  }

  novelForms.sort((a, b) => b.score - a.score);
  outsideForms.sort((a, b) => b.score - a.score);
  const everydayOutside = outsideForms.filter((f) => f.isEveryday);
  return { novelForms, outsideForms: everydayOutside.length ? everydayOutside : outsideForms };
}

export function findTransferWordForKanji(ch, dict, seenWords = new Set(), preferredReading = '') {
  const { outsideForms } = collectKanjiWordForms(ch, { seenWords }, dict, 0);
  if (!outsideForms.length) return null;
  const normPref = katakanaToHiragana(preferredReading || '').replace(/^-|-$/g, '').split('.')[0];
  if (normPref) {
    const exact = outsideForms.find((f) => f.targetReading === normPref || f.baseReading === normPref);
    if (exact) return exact;
  }
  return outsideForms[0];
}

function selectMultiWordForms(ch, occ, dict, currentChIdx = 0, { preferNovelFirst = true } = {}) {
  const { novelForms, outsideForms } = collectKanjiWordForms(ch, occ, dict, currentChIdx);
  const allForms = [...novelForms, ...outsideForms];
  if (!allForms.length) return [];

  let formA = null;
  if (preferNovelFirst && novelForms.length) formA = novelForms[0];
  else if (outsideForms.length) formA = outsideForms[0];
  else formA = novelForms[0];

  const remaining = allForms.filter((f) => f.surface !== formA.surface);
  if (!remaining.length) return [formA];

  // Pick Form B maximizing: (1) different reading, (2) opposite source (outside vs novel), (3) different partner kanji
  const partnersA = new Set(extractKanjiChars(formA.surface).filter((x) => x !== ch));
  let formB = null;
  let bestBScore = -999;

  for (const cand of remaining) {
    const diffRead = cand.targetReading !== formA.targetReading && cand.baseReading !== formA.baseReading;
    const diffReadBonus = diffRead
      ? (cand.tier === 1 ? 95 : (cand.tier === 2 && (cand.jlpt || 0) >= 3 ? 55 : 0))
      : 0;
    const diffSource = cand.fromNovel !== formA.fromNovel;
    const partnersB = extractKanjiChars(cand.surface).filter((x) => x !== ch);
    const sharesAllPartners = partnersA.size > 0 && partnersB.every((x) => partnersA.has(x));

    const sc =
      diffReadBonus +
      (diffSource ? 90 : 0) +
      (!sharesAllPartners ? 45 : 0) +
      cand.score;
    if (sc > bestBScore) {
      bestBScore = sc;
      formB = cand;
    }
  }

  return formB ? [formA, formB] : [formA];
}

function makeWordReadingQuestion({ ch, form, occ, kanjiMap, familiarKanjiSet, seed, sourceTag, reviewLabel = '', stage = 1, sameAsA = null }) {
  const kInfo = kanjiMap[ch];
  const meaning = conciseKanjiMeaning(kInfo);
  const { options, confusableNotes } = pickConfusableReadingDistractors({
    targetCh: ch,
    correctReading: form.targetReading,
    readingType: form.readingType,
    kanjiMap,
    familiarKanjiSet,
    seed: `${seed}:${form.surface}`
  });

  let formBadge = form.fromNovel ? 'Слово из ранобэ (без контекста)' : 'Новое сочетание (вне ранобэ)';
  if (sameAsA) {
    if (form.targetReading !== sameAsA.targetReading) {
      formBadge = form.fromNovel ? 'Слово из ранобэ · другое чтение' : 'Новое сочетание · другое чтение';
    } else if (!form.fromNovel && sameAsA.fromNovel) {
      formBadge = 'Новое сочетание (вне ранобэ)';
    } else {
      formBadge = form.fromNovel ? 'Другое слово из ранобэ' : 'Другое слово вне ранобэ';
    }
  }
  if (reviewLabel) {
    formBadge = `${reviewLabel} · ${form.fromNovel ? 'слово из ранобэ' : 'вне ранобэ'}`;
  }

  return {
    id: `${ch}:wr:${form.surface}`,
    ch,
    stage,
    type: 'transfer_reading',
    fromNovel: !!form.fromNovel,
    source: sourceTag,
    formBadge,
    promptLabel: form.fromNovel
      ? 'Узнайте чтение без опоры на предложение'
      : 'Прочитайте кандзи в ДРУГОМ слове (вне текста)',
    transferWord: form.surface,
    wordReading: form.wordReading,
    wordMeaning: form.meaningRu,
    correct: form.targetReading,
    options,
    confusableNotes,
    kanjiMeaning: meaning,
    sampleWord: occ?.sampleWord || '',
    sampleReading: occ?.sampleReading || ''
  };
}

function makeMeaningQuestion({ ch, occ, kanjiMap, familiarKanjiSet, referenceForm, seed, sourceTag, reviewLabel = '', stage = 2 }) {
  const kInfo = kanjiMap[ch];
  const meaning = conciseKanjiMeaning(kInfo);
  const { options, confusableNotes } = pickConfusableMeaningDistractors({
    targetCh: ch,
    correctMeaning: meaning,
    kanjiMap,
    familiarKanjiSet,
    seed
  });

  return {
    id: `${ch}:mn`,
    ch,
    stage,
    type: 'meaning',
    source: sourceTag,
    formBadge: reviewLabel ? `${reviewLabel} · значение` : 'Изолированный кандзи',
    promptLabel: 'Вспомните значение кандзи без контекста',
    correct: meaning,
    options,
    confusableNotes,
    kanjiMeaning: meaning,
    sampleWord: occ?.sampleWord || '',
    sampleReading: occ?.sampleReading || '',
    transferWord: referenceForm?.surface || '',
    transferReading: referenceForm?.wordReading || '',
    transferMeaning: referenceForm?.meaningRu || ''
  };
}

function buildKanjiCardBundle({ ch, occ, dict, currentChIdx, familiarKanjiSet, seed, sourceTag, reviewLabel = '', fullForms = true }) {
  const kanjiMap = dict?.kanjiMap || {};
  const kInfo = kanjiMap[ch];
  if (!kInfo) return [];
  const meaning = conciseKanjiMeaning(kInfo);
  const cards = [];

  const forms = selectMultiWordForms(ch, occ, dict, currentChIdx, {
    preferNovelFirst: sourceTag === 'part'
  });

  if (forms[0]) {
    cards.push(makeWordReadingQuestion({
      ch,
      form: forms[0],
      occ,
      kanjiMap,
      familiarKanjiSet,
      seed: `${seed}:f1`,
      sourceTag,
      reviewLabel,
      stage: 1
    }));
  } else {
    const fallbackRaw = occ?.activeKanjiReading || kInfo.on?.[0]?.r || kInfo.kun?.[0]?.r || '';
    const cleanFallback = katakanaToHiragana(String(fallbackRaw).replace(/^-|-$/g, '').split('.')[0]);
    if (cleanFallback && /^[ぁ-ゖ]+$/.test(cleanFallback)) {
      const { options, confusableNotes } = pickConfusableReadingDistractors({
        targetCh: ch,
        correctReading: cleanFallback,
        readingType: occ?.activeReadingType || '',
        kanjiMap,
        familiarKanjiSet,
        seed: `${seed}:ir`
      });
      cards.push({
        id: `${ch}:ir`,
        ch,
        stage: 1,
        type: 'isolated_reading',
        fromNovel: false,
        source: sourceTag,
        formBadge: reviewLabel ? `${reviewLabel} · чтение` : 'Чтение кандзи',
        promptLabel: 'Выберите чтение этого кандзи (вне текста)',
        correct: cleanFallback,
        options,
        confusableNotes,
        kanjiMeaning: meaning,
        sampleWord: occ?.sampleWord || '',
        sampleReading: occ?.sampleReading || ''
      });
    }
  }

  if (meaning && (fullForms || !cards.length)) {
    cards.push(makeMeaningQuestion({
      ch,
      occ,
      kanjiMap,
      familiarKanjiSet,
      referenceForm: forms[0] || null,
      seed: `${seed}:mn`,
      sourceTag,
      reviewLabel,
      stage: cards.length ? 2 : 1
    }));
  }

  if (fullForms && forms[1]) {
    cards.push(makeWordReadingQuestion({
      ch,
      form: forms[1],
      occ,
      kanjiMap,
      familiarKanjiSet,
      seed: `${seed}:f2`,
      sourceTag,
      reviewLabel,
      stage: 3,
      sameAsA: forms[0]
    }));
  }

  return cards;
}

const PURE_KANJI_2_4_RE = /^[\u4E00-\u9FFF\u3400-\u4DBF]{2,4}$/;
const PURE_KANJI_2_3_RE = /^[\u4E00-\u9FFF\u3400-\u4DBF]{2,3}$/;
const surfaceDictCache = new WeakMap();

function getDictEntriesByWord(word, dict) {
  if (!word) return [];
  if (dict?.bySurface?.get) return dict.bySurface.get(word) || [];
  if (!dict?.entries?.length) return [];
  let map = surfaceDictCache.get(dict);
  if (!map) {
    map = new Map();
    for (const e of dict.entries) {
      for (const kf of e?.k || []) {
        let arr = map.get(kf);
        if (!arr) {
          arr = [];
          map.set(kf, arr);
        }
        arr.push(e);
      }
    }
    surfaceDictCache.set(dict, map);
  }
  return map.get(word) || [];
}

function stripLeadingBalancedParens(str) {
  let s = String(str || '').trim();
  while (s.startsWith('(')) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end > 0) s = s.slice(end + 1).trim();
    else break;
  }
  return s;
}

function cleanCompoundGloss(entry) {
  for (const raw of entry?.ru || []) {
    let s = stripLeadingBalancedParens(formatRuGloss(raw));
    s = s.replace(/^(?:\d+\)\s*|〜[^\s:]+:\s*,?\s*)+/g, '');
    s = stripLeadingBalancedParens(s);
    const cleaned = s
      .replace(/[\[\]]/g, '')
      .split(/[;]/)[0]
      .replace(/\s+/g, ' ')
      .replace(/^[,:\s]+|[,:\s]+$/g, '')
      .trim();
    if (!cleaned || cleaned.length < 3 || /^см\.?\b/i.test(cleaned) || /^\([^)]+\)$/.test(cleaned)) continue;
    return cleaned.slice(0, 68);
  }
  return '';
}

function collectAcceptedReadings(word, primaryReading, dict) {
  const out = [];
  const seen = new Set();
  const add = (r) => {
    const norm = normalizeHiraganaAnswer(String(r || ''));
    if (!norm || !/^[ぁ-ゖー]+$/.test(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  add(primaryReading);
  for (const e of getDictEntriesByWord(word, dict)) {
    if (!e || e.reg === 'archaic' || !e.k?.includes(word)) continue;
    add(e.r);
    for (const alt of e.ra || []) add(alt);
  }
  return out;
}

function buildCompoundKanjiBreakdown(word, reading, kanjiMap) {
  const al = alignWordReading(word, reading, kanjiMap);
  return al
    .filter((seg) => seg?.char)
    .map((seg) => {
      const kInfo = kanjiMap?.[seg.char];
      return {
        ch: seg.char,
        reading: katakanaToHiragana(seg.matched || ''),
        baseReading: katakanaToHiragana(seg.baseReading || seg.matched || ''),
        meaning: conciseKanjiMeaning(kInfo)
      };
    });
}

function addAlignedKanjiReadings(surface, reading, kanjiMap, seenReadsMap) {
  if (!surface || !reading) return;
  const al = alignWordReading(surface, katakanaToHiragana(reading), kanjiMap);
  for (const seg of al) {
    if (!seg?.char) continue;
    let set = seenReadsMap.get(seg.char);
    if (!set) {
      set = new Set();
      seenReadsMap.set(seg.char, set);
    }
    if (seg.baseReading) set.add(katakanaToHiragana(seg.baseReading));
    if (seg.matched) set.add(katakanaToHiragana(seg.matched));
  }
}

/**
 * Extracts multi-kanji compound words seen directly in the current part for free-recall hiragana typing.
 */
export function extractPartCompounds(chapter, part, dict, targetSet = new Set()) {
  const kanjiMap = dict?.kanjiMap || {};
  const paragraphs = chapter?.paragraphs || [];
  const start = Math.max(0, part?.start ?? 0);
  const end = Math.min(paragraphs.length, part?.end ?? paragraphs.length);

  const byWord = new Map();
  const considerWord = (word, rawReading, rawEntry) => {
    if (!word || !PURE_KANJI_2_4_RE.test(word) || byWord.has(word)) return;
    const chars = [...word];
    if (new Set(chars).size < 2 || word.includes('々')) return;

    const entries = getDictEntriesByWord(word, dict);
    const primaryEntry = (rawEntry?.ru?.length ? rawEntry : null)
      || entries.find((e) => e.k?.[0] === word && cleanCompoundGloss(e))
      || entries.find((e) => e.k?.includes(word) && cleanCompoundGloss(e))
      || entries[0];

    const read = normalizeHiraganaAnswer(rawReading || primaryEntry?.r || '');
    if (!read || !/^[ぁ-ゖー]+$/.test(read)) return;

    const al = alignWordReading(word, read, kanjiMap);
    if (al.length !== chars.length) return;
    if (al.some((a) => !a.matched || a.baseReading === null || a.type === 'составное')) return;

    const wordMeaning = cleanCompoundGloss(primaryEntry);
    const targetHitCount = chars.filter((c) => targetSet.has(c)).length;
    if (targetSet.size > 0 && targetHitCount === 0) return;

    const acceptedReadings = [read];
    const sc =
      targetHitCount * 40 +
      (wordMeaning ? 35 : 0) +
      (chars.length <= 3 ? 25 : 0) +
      (chars.length === 2 ? 10 : 0) +
      (primaryEntry?.c ? 12 : 0);

    byWord.set(word, {
      word,
      ch: chars.find((c) => targetSet.has(c)) || chars[0],
      kanjiList: chars,
      reading: read,
      acceptedReadings: acceptedReadings.length ? acceptedReadings : [read],
      wordMeaning,
      kanjiBreakdown: buildCompoundKanjiBreakdown(word, read, kanjiMap),
      sc
    });
  };

  for (let i = start; i < end; i++) {
    for (const tok of paragraphs[i]?.t || []) {
      const surf = tok.s || '';
      if (!hasKanji(surf)) continue;
      if (tok.uncertain) continue;
      if (PURE_KANJI_2_4_RE.test(surf)) {
        const entry = tok.d ? dict?.getEntry?.(tok.d) : null;
        considerWord(surf, tok.r || entry?.r || '', entry);
      } else {
        // Handle katakana+kanji nouns such as ラノア魔法大学 -> 魔法大学 if listed cleanly in dictionary
        const matches = surf.match(/[\u4E00-\u9FFF\u3400-\u4DBF]{2,4}/g) || [];
        for (const sub of matches) {
          const hitEntry = getDictEntriesByWord(sub, dict).find((e) => e.k?.includes(sub) && cleanCompoundGloss(e));
          if (hitEntry) considerWord(sub, hitEntry.r, hitEntry);
        }
      }
    }
  }

  return [...byWord.values()].sort((a, b) => b.sc - a.sc || a.word.length - b.word.length);
}

/**
 * Discovers unseen 2-3 kanji dictionary compounds built strictly from kanji already encountered
 * by the reader up to this point, rejecting jukujikun traps so reading & meaning follow compositionally.
 */
export function findSynthesisCompounds({
  chapter,
  part,
  dict,
  kanjiStates = null,
  targetSet = new Set(),
  reviewSet = new Set(),
  currentChIdx = 0,
  exposedOverride = null,
  seed = ''
}) {
  const kanjiMap = dict?.kanjiMap || {};
  if (!dict?.kanjiToEntries?.size && dict?.entries?.length && typeof dict.buildKanjiIndex === 'function') {
    dict.buildKanjiIndex();
  }

  const exposed = new Set(exposedOverride || []);
  const seenReads = new Map();
  const seenWords = new Set();
  const seenLongSurfs = [];
  const endPara = chapter?.paragraphs ? Math.min(chapter.paragraphs.length, part?.end ?? chapter.paragraphs.length) : 0;
  const startPara = Math.max(0, part?.start ?? 0);

  if (chapter?.paragraphs && !exposedOverride) {
    for (let i = 0; i < endPara; i++) {
      for (const tok of chapter.paragraphs[i]?.t || []) {
        const s = tok.s || '';
        if (s) {
          seenWords.add(s);
          if (i >= startPara || s.length >= 4) seenLongSurfs.push(s);
        }
        if (tok.b) seenWords.add(tok.b);
        for (const k of extractKanjiChars(s)) exposed.add(k);
        if (tok.r && !tok.uncertain) addAlignedKanjiReadings(s, tok.r, kanjiMap, seenReads);
      }
    }
  }

  if (dict?.novelHistory?.kanji && !exposedOverride) {
    const chLimit = currentChIdx >= 0 ? currentChIdx : 0;
    for (const [kch, occs] of Object.entries(dict.novelHistory.kanji)) {
      if (!Array.isArray(occs)) continue;
      for (const occ of occs) {
        if (!Array.isArray(occ) || occ.length < 4) continue;
        if (occ[0] < chLimit || (occ[0] === chLimit && occ[1] < endPara)) {
          exposed.add(kch);
          if (!occ[6]) addAlignedKanjiReadings(occ[2], occ[3], kanjiMap, seenReads);
        }
      }
    }
  }

  if (dict?.novelHistory?.words && !exposedOverride) {
    const chLimit = currentChIdx >= 0 ? currentChIdx : 0;
    for (const [w, occs] of Object.entries(dict.novelHistory.words)) {
      if (Array.isArray(occs) && occs.some((o) => o[0] < chLimit || (o[0] === chLimit && o[1] < endPara))) {
        seenWords.add(w);
      }
    }
  }

  if (kanjiStates) {
    for (const st of kanjiStates.values()) {
      if (!st?.ch) continue;
      if (exposedOverride) {
        exposed.add(st.ch);
        continue;
      }
      if (st.firstChapterId && chapter?.id && st.firstChapterId !== chapter.id) {
        exposed.add(st.ch);
      } else if (typeof st.firstPartStart === 'number' && st.firstPartStart < startPara) {
        exposed.add(st.ch);
      }
    }
  }

  const activeSet = new Set([...targetSet, ...reviewSet]);
  const poolKanji = activeSet.size ? [...activeSet] : [...exposed];
  if (!exposed.size || !poolKanji.length) return [];

  const candidates = new Map();
  for (const anchor of poolKanji) {
    const list = dict?.kanjiToEntries?.get?.(anchor) || [];
    for (const e of list) {
      if (!e || e.reg === 'archaic' || e.reg === 'literary' || !e.k?.length || !e.r || !e.ru?.length) continue;
      const w = e.k[0];
      if (!PURE_KANJI_2_3_RE.test(w) || candidates.has(w) || seenWords.has(w)) continue;
      if (seenLongSurfs.some((ps) => ps.includes(w))) continue;
      const inVol20 = Boolean(dict?.novelHistory?.words?.[w]?.length);
      if (!e.j && !inVol20) continue;

      const chars = [...w];
      if (new Set(chars).size < 2 || w.includes('々')) continue;
      if (!chars.every((c) => exposed.has(c))) continue;
      if (activeSet.size && !chars.some((c) => activeSet.has(c))) continue;

      const wordMeaning = cleanCompoundGloss(e);
      if (!wordMeaning) continue;

      const read = normalizeHiraganaAnswer(e.r);
      if (!read || !/^[ぁ-ゖー]+$/.test(read)) continue;

      // Reject jukujikun / irregular homograph words (e.g. 大人 = おとな vs たいじん)
      const homographs = getDictEntriesByWord(w, dict);
      const hasJukujikun = homographs.some((alt) => {
        if (!alt || alt.reg === 'archaic' || (!alt.c && !alt.j) || !alt.k?.includes(w)) return false;
        const altRead = normalizeHiraganaAnswer(alt.r);
        if (!altRead) return false;
        const altAl = alignWordReading(w, altRead, kanjiMap);
        return !altAl.length || altAl.some((seg) => seg.type === 'составное' || !seg.matched || seg.baseReading === null);
      });
      if (hasJukujikun) continue;

      const al = alignWordReading(w, read, kanjiMap);
      if (al.length !== chars.length) continue;
      if (al.some((a) => !a.matched || a.baseReading === null || a.type === 'составное' || a.tier !== 1)) continue;

      const allOn = al.every((a) => a.type === 'онъёми');
      const allKun = al.every((a) => a.type === 'кунъёми');
      let seenMatchCount = 0;
      for (const a of al) {
        const sr = seenReads.get(a.char);
        if (sr && (sr.has(katakanaToHiragana(a.baseReading)) || sr.has(katakanaToHiragana(a.matched)))) {
          seenMatchCount++;
        }
      }
      const targetHitCount = chars.filter((c) => activeSet.has(c)).length;
      const jlptBoost = e.j >= 4 ? 65 : (e.j === 3 ? 50 : (e.j === 2 ? 32 : (inVol20 ? 25 : 10)));

      const sc =
        seenMatchCount * 45 +
        targetHitCount * 35 +
        jlptBoost +
        (allOn ? 45 : (allKun ? 15 : -25)) +
        (e.c ? 18 : 0) +
        (chars.length === 2 ? 12 : 4);

      const acceptedReadings = collectAcceptedReadings(w, read, dict);
      candidates.set(w, {
        word: w,
        ch: chars.find((c) => activeSet.has(c)) || chars[0],
        kanjiList: chars,
        reading: read,
        acceptedReadings: acceptedReadings.length ? acceptedReadings : [read],
        wordMeaning,
        kanjiBreakdown: buildCompoundKanjiBreakdown(w, read, kanjiMap),
        sc
      });
    }
  }

  const ranked = [...candidates.values()].sort((a, b) => b.sc - a.sc || a.word.localeCompare(b.word));
  if (ranked.length <= 4) return ranked;
  const top = [
    ...ranked.slice(0, 3),
    ...deterministicShuffle(ranked.slice(3, 14), `${seed}:synth`),
    ...ranked.slice(14)
  ];
  // Prefer distinct anchor kanji near the top so synthesis questions span multiple part kanji
  const spread = [];
  const usedFirstCh = new Set();
  const deferred = [];
  for (const item of top) {
    if (!usedFirstCh.has(item.ch)) {
      usedFirstCh.add(item.ch);
      spread.push(item);
    } else {
      deferred.push(item);
    }
  }
  return [...spread, ...deferred];
}

function pickCompoundMeaningDistractors({ targetWord, correctMeaning, kanjiList, dict, seed = '' }) {
  const candMap = new Map();
  for (const kch of kanjiList || []) {
    for (const e of dict?.kanjiToEntries?.get?.(kch) || []) {
      const w = e?.k?.[0];
      if (!w || w === targetWord || !PURE_KANJI_2_3_RE.test(w) || candMap.has(w)) continue;
      const inVol20 = Boolean(dict?.novelHistory?.words?.[w]?.length);
      if (e.reg === 'archaic' || e.reg === 'literary' || (!e.j && !inVol20)) continue;
      const m = cleanCompoundGloss(e);
      if (!m || meaningsOverlap(m, correctMeaning)) continue;
      candMap.set(w, { word: w, reading: katakanaToHiragana(e.r || ''), meaning: m, sc: (e.j ? 50 + e.j * 6 : (inVol20 ? 35 : 5)) });
    }
  }
  if (candMap.size < 8 && dict?.entries?.length) {
    for (const e of dict.entries) {
      if (!e || e.reg === 'archaic' || e.reg === 'literary') continue;
      const w = e.k?.[0];
      if (!w || w === targetWord || !PURE_KANJI_2_3_RE.test(w) || candMap.has(w)) continue;
      const inVol20 = Boolean(dict?.novelHistory?.words?.[w]?.length);
      if (!e.j && !inVol20 && !e.c) continue;
      const m = cleanCompoundGloss(e);
      if (!m || meaningsOverlap(m, correctMeaning)) continue;
      candMap.set(w, { word: w, reading: katakanaToHiragana(e.r || ''), meaning: m, sc: e.j ? 30 + e.j * 4 : (inVol20 ? 20 : 5) });
      if (candMap.size >= 24) break;
    }
  }

  const ranked = [...candMap.values()].sort((a, b) => b.sc - a.sc);
  const pool = [
    ...ranked.slice(0, 2),
    ...deterministicShuffle(ranked.slice(2, 12), `${seed}:${targetWord}:cmpopt`),
    ...ranked.slice(12)
  ];

  const chosen = [];
  for (const item of pool) {
    if (chosen.some((x) => meaningsOverlap(x.meaning, item.meaning))) continue;
    chosen.push(item);
    if (chosen.length >= 3) break;
  }
  const fallbacks = ['документ, бумага', 'правило, порядок', 'исследование', 'соглашение'];
  for (const fb of fallbacks) {
    if (chosen.length >= 3) break;
    if (!meaningsOverlap(fb, correctMeaning) && !chosen.some((x) => meaningsOverlap(x.meaning, fb))) {
      chosen.push({ word: '', reading: '', meaning: fb });
    }
  }

  return {
    options: deterministicShuffle([correctMeaning, ...chosen.slice(0, 3).map((x) => x.meaning)], `${seed}:${targetWord}:cmp`),
    confusableCompounds: chosen.filter((x) => x.word).slice(0, 3)
  };
}

function makeCompoundTypingQuestion({ comp, origin = 'novel' }) {
  const isSynth = origin === 'synthesis';
  return {
    id: `${comp.ch}:ct:${origin}:${comp.word}`,
    ch: comp.ch,
    word: comp.word,
    kanjiList: comp.kanjiList,
    stage: 3,
    type: 'compound_typing',
    compoundOrigin: origin,
    source: 'compound',
    fromNovel: !isSynth,
    formBadge: isSynth ? '🧩 Синтез кандзи · ввод чтения' : '⌨️ Ввод чтения · из ранобэ',
    promptLabel: isSynth
      ? 'Новое слово из изученных кандзи — напишите полное чтение хираганой'
      : 'Напишите полное чтение сочетания из главы на хирагане',
    correct: comp.reading,
    acceptedReadings: comp.acceptedReadings,
    wordMeaning: comp.wordMeaning,
    kanjiBreakdown: comp.kanjiBreakdown,
    options: []
  };
}

function makeCompoundMeaningQuestion({ comp, dict, seed = '' }) {
  const { options, confusableCompounds } = pickCompoundMeaningDistractors({
    targetWord: comp.word,
    correctMeaning: comp.wordMeaning,
    kanjiList: comp.kanjiList,
    dict,
    seed
  });
  return {
    id: `${comp.ch}:cm:synthesis:${comp.word}`,
    ch: comp.ch,
    word: comp.word,
    kanjiList: comp.kanjiList,
    stage: 3,
    type: 'compound_meaning',
    compoundOrigin: 'synthesis',
    source: 'compound',
    fromNovel: false,
    formBadge: '🧩 Синтез кандзи · значение',
    promptLabel: 'Определите значение незнакомого сочетания по смыслу его кандзи',
    correct: comp.wordMeaning,
    wordReading: comp.reading,
    wordMeaning: comp.wordMeaning,
    options,
    kanjiBreakdown: comp.kanjiBreakdown,
    confusableCompounds
  };
}

/**
 * Interleaves questions cleanly so the same kanji (and same compound word) are never tested back-to-back.
 */
function interleaveWithSpacing(waves, seed) {
  const flatWaves = waves.map((w) => deterministicShuffle(w, seed));
  const merged = flatWaves.flat();
  if (merged.length <= 2) return merged;

  const result = [];
  const pending = [...merged];
  const recent = [];
  const recentWords = [];

  while (pending.length) {
    let pickIdx = -1;
    if (result.length === 0) {
      pickIdx = pending.findIndex((q) => q.source === 'part');
    }
    if (pickIdx < 0) {
      pickIdx = pending.findIndex((q) => !recent.includes(q.ch) && (!q.word || !recentWords.includes(q.word)));
    }
    if (pickIdx < 0) {
      pickIdx = pending.findIndex((q) => !recent.includes(q.ch) && (!q.word || q.word !== result[result.length - 1]?.word));
    }
    if (pickIdx < 0) {
      // Relax cooldown if fewer distinct kanji remain
      pickIdx = pending.findIndex((q) => result.length === 0 || (q.ch !== result[result.length - 1].ch && (!q.word || q.word !== result[result.length - 1].word)));
      if (pickIdx < 0) pickIdx = 0;
    }
    const [picked] = pending.splice(pickIdx, 1);
    result.push(picked);
    recent.push(picked.ch);
    if (recent.length > 3) recent.shift();
    if (picked.word) {
      recentWords.push(picked.word);
      if (recentWords.length > 4) recentWords.shift();
    }
  }
  return result;
}

/**
 * Builds the post-part checkpoint quiz covering 100% of unmastered kanji in `[part.start, part.end)`
 * PLUS due SRS reviews from previous parts and previous chapters, using multi-form questions
 * and visually confusable distractors.
 */
export function buildPartQuizDeck({
  chapter,
  part,
  dict,
  kanjiStates,
  settings = {},
  studyStep = 0,
  now = Date.now()
}) {
  const kanjiMap = dict?.kanjiMap || {};
  const skipJlpt = Number(settings.testSkipJlpt ?? 0);
  const reviewQuota = Number(settings.reviewQuota ?? 6);
  const occMap = extractPartKanjiOccurrences(chapter, part, dict);

  // Build familiar kanji pool = whole chapter's kanji + all tracked kanjiStates
  const familiarKanjiSet = new Set();
  for (const p of chapter?.paragraphs || []) {
    for (const kch of extractKanjiChars(getParagraphPlainText(p))) familiarKanjiSet.add(kch);
  }
  for (const kch of kanjiStates?.keys?.() || []) familiarKanjiSet.add(kch);

  // 1. 100% of unmastered target kanji inside the current part!
  const targetItems = [];
  for (const [ch, occ] of occMap.entries()) {
    const st = kanjiStates?.get?.(ch);
    if (st?.status === 'known' || st?.status === 'ignore' || st?.nextReviewAt || st?.pending) continue;
    if (!isTargetKanji(ch, kanjiMap, { skipJlpt })) continue;
    targetItems.push({ ch, occ });
  }
  const targetSet = new Set(targetItems.map((x) => x.ch));

  // 2. Pull up to `reviewQuota` due kanji from earlier parts AND earlier chapters (chronologically gated)!
  const manifestChapters = dict?.manifest?.chapters || dict?.novelHistory?.chapters || [];
  const chIdx = manifestChapters.findIndex((c) => c.id === chapter?.id);
  const currentChIdx = chIdx >= 0 ? chIdx : -1;
  const partStart = Number(part?.start ?? 0);

  const hasAppearedBeforePart = (kch, st) => {
    if (currentChIdx === 0 && partStart === 0) return false;
    const kHist = dict?.novelHistory?.kanji?.[kch];
    if (currentChIdx >= 0 && Array.isArray(kHist) && kHist.length) {
      return kHist.some((occ) => Array.isArray(occ) && occ.length >= 2 && (occ[0] < currentChIdx || (occ[0] === currentChIdx && occ[1] < partStart)));
    }
    if (partStart === 0 && (!st.firstChapterId || st.firstChapterId === chapter?.id)) return false;
    if (st.firstChapterId === chapter?.id && typeof st.firstPartStart === 'number' && st.firstPartStart >= partStart) return false;
    return true;
  };

  const reviewItems = [];
  if (kanjiStates && reviewQuota > 0) {
    const pool = [];
    for (const st of kanjiStates.values()) {
      if (!st?.ch || targetSet.has(st.ch) || !kanjiMap[st.ch]) continue;
      if (st.status !== 'learning' && st.status !== 'known') continue;
      if (st.manualKnown && (!st.nextReviewAt || now < st.nextReviewAt)) continue;
      if (!hasAppearedBeforePart(st.ch, st)) continue;

      if (st.pending && !st.reps && st.firstChapterId === chapter?.id && st.firstPartStart >= partStart) continue;
      const testedRecentlySameStep = st.lastTestedStep !== undefined && st.lastTestedStep >= studyStep;
      const stepDue = st.nextReviewStep != null
        ? studyStep >= st.nextReviewStep
        : (st.reps > 0); // migrate v10 passed kanji seamlessly into review loop!
      const timeDue = Boolean(st.nextReviewAt && now >= st.nextReviewAt);
      const isLearning = st.status === 'learning' && !testedRecentlySameStep && (!st.nextReviewAt || stepDue || timeDue);

      if (!isLearning && !stepDue && !timeDue) continue;

      const crossChapter = Boolean(st.firstChapterId && chapter?.id && st.firstChapterId !== chapter.id);
      const stepOverdue = st.nextReviewStep !== undefined ? Math.max(0, studyStep - st.nextReviewStep) : 2;
      const sc =
        (st.pending ? 135 : isLearning ? 120 : 40) +
        ((st.lapses || 0) * 18) +
        (crossChapter ? 45 : 0) +
        Math.min(60, stepOverdue * 12) +
        (timeDue ? 25 : 0) -
        ((st.srsBox || 0) * 4);

      pool.push({ ch: st.ch, st, sc, crossChapter });
    }
    pool.sort((a, b) => b.sc - a.sc);
    reviewItems.push(...pool.slice(0, reviewQuota));
  }

  const bundleChIdx = currentChIdx >= 0 ? currentChIdx : 999;
  const seed = `${chapter?.id || 'ch'}:${part?.index ?? 0}:s${studyStep}`;

  const wave1 = [];
  const wave2 = [];
  const wave3 = [];

  for (const item of targetItems) {
    const cards = buildKanjiCardBundle({
      ch: item.ch,
      occ: item.occ,
      dict,
      currentChIdx: bundleChIdx,
      familiarKanjiSet,
      seed,
      sourceTag: 'part',
      fullForms: true
    });
    for (const c of cards) {
      if (c.stage === 1) wave1.push(c);
      else if (c.stage === 2) wave2.push(c);
      else wave3.push(c);
    }
  }

  const epNumFor = (firstChapterId) => {
    const m = dict?.manifest?.chapters?.find((x) => x.id === firstChapterId);
    return m?.ep ? `гл. ${m.ep}` : '';
  };

  for (const rItem of reviewItems) {
    const { ch, st, crossChapter } = rItem;
    const chLabel = crossChapter ? epNumFor(st.firstChapterId) : '';
    const reviewLabel = chLabel ? `🔁 Повтор · ${chLabel}` : '🔁 Повтор · прошл. части';
    const needTwoCards = st.status === 'learning' || (st.srsBox || 0) <= 1;

    const cards = buildKanjiCardBundle({
      ch,
      occ: null,
      dict,
      currentChIdx: bundleChIdx,
      familiarKanjiSet,
      seed: `${seed}:rev`,
      sourceTag: 'srs',
      reviewLabel,
      fullForms: needTwoCards
    });
    // Cap review item at 2 cards (1 reading + optional meaning) so new part kanji lead cleanly
    for (const c of cards.slice(0, needTwoCards ? 2 : 1)) {
      if (c.stage === 1) wave1.push(c);
      else wave2.push(c);
    }
  }

  let compoundTypingCount = 0;
  let synthesisCount = 0;
  const synthesisWords = [];

  if (settings.enableCompoundTyping !== false && (targetItems.length > 0 || reviewItems.length > 0)) {
    const novelCompounds = extractPartCompounds(chapter, part, dict, targetSet).slice(0, 3);
    for (let idx = 0; idx < novelCompounds.length; idx++) {
      const card = makeCompoundTypingQuestion({ comp: novelCompounds[idx], origin: 'novel' });
      if (idx === 0) wave2.push(card);
      else wave3.push(card);
      compoundTypingCount++;
    }

    const reviewSet = new Set(reviewItems.map((x) => x.ch));
    const synthPool = findSynthesisCompounds({
      chapter,
      part,
      dict,
      kanjiStates,
      targetSet,
      reviewSet,
      currentChIdx,
      seed
    });
    const typingCount = synthPool.length >= 4 ? 2 : (synthPool.length >= 1 ? 1 : 0);
    const synthTyping = synthPool.slice(0, typingCount);
    const synthMeaning = synthPool.slice(typingCount, typingCount + 2);

    for (const comp of synthTyping) {
      wave3.push(makeCompoundTypingQuestion({ comp, origin: 'synthesis' }));
      compoundTypingCount++;
      synthesisCount++;
      if (!synthesisWords.includes(comp.word)) synthesisWords.push(comp.word);
    }
    for (const comp of synthMeaning) {
      wave3.push(makeCompoundMeaningQuestion({ comp, dict, seed }));
      synthesisCount++;
      if (!synthesisWords.includes(comp.word)) synthesisWords.push(comp.word);
    }
  }

  return {
    targetKanji: targetItems.map((x) => x.ch),
    reviewKanji: reviewItems.map((x) => x.ch),
    dueSrsKanji: reviewItems.map((x) => x.ch),
    compoundTypingCount,
    synthesisCount,
    synthesisWords,
    allCandidateCount: targetItems.length,
    skippedRareCount: 0,
    occMap,
    questions: interleaveWithSpacing([wave1, wave2, wave3], seed)
  };
}

/**
 * Builds a context-free SRS review deck from overdue or 'learning' kanji in user's progress.
 */
export function buildSrsReviewDeck({ dict, kanjiStates, limit = 12, studyStep = 0, settings = {}, now = Date.now() }) {
  const kanjiMap = dict?.kanjiMap || {};
  const familiarKanjiSet = new Set();
  for (const kch of kanjiStates?.keys?.() || []) familiarKanjiSet.add(kch);

  const pool = [];
  for (const st of kanjiStates?.values?.() || []) {
    if (!st?.ch || !kanjiMap[st.ch]) continue;
    if (st.status !== 'learning' && st.status !== 'known') continue;
    if (st.manualKnown && (!st.nextReviewAt || st.nextReviewAt > now)) continue;
    const isDueTime = !st.nextReviewAt || st.nextReviewAt <= now;
    const isDueStep = st.nextReviewStep != null && studyStep >= st.nextReviewStep;
    if (!isDueTime && !isDueStep) continue;

    const sc =
      (st.pending ? 115 : st.status === 'learning' ? 100 : 40) +
      ((st.lapses || 0) * 15) +
      (isDueTime || isDueStep ? 50 : 0) -
      (st.srsBox || 0) * 5;
    pool.push({ ch: st.ch, sc, updatedAt: st.updatedAt || 0 });
  }

  pool.sort((a, b) => b.sc - a.sc || a.updatedAt - b.updatedAt);
  const picked = pool.slice(0, limit);
  const seed = `srs:${Math.floor(now / 60000)}`;
  const wave1 = [];
  const wave2 = [];
  const wave3 = [];

  for (const item of picked) {
    const cards = buildKanjiCardBundle({
      ch: item.ch,
      occ: null,
      dict,
      currentChIdx: 999,
      familiarKanjiSet,
      seed,
      sourceTag: 'srs',
      reviewLabel: '🔁 SRS',
      fullForms: true
    });
    for (const c of cards) {
      if (c.stage === 1) wave1.push(c);
      else if (c.stage === 2) wave2.push(c);
      else wave3.push(c);
    }
  }

  if (settings?.enableCompoundTyping !== false && picked.length >= 2) {
    const exposedOverride = new Set(
      [...(kanjiStates?.values?.() || [])]
        .filter((st) => st?.ch && (st.status === 'known' || st.status === 'learning'))
        .map((st) => st.ch)
    );
    const activeSet = new Set(picked.map((x) => x.ch));
    const synthPool = findSynthesisCompounds({
      chapter: null,
      part: null,
      dict,
      kanjiStates,
      targetSet: activeSet,
      reviewSet: new Set(),
      currentChIdx: 999,
      exposedOverride,
      seed
    });
    if (synthPool[0]) {
      wave3.push(makeCompoundTypingQuestion({ comp: synthPool[0], origin: 'synthesis' }));
    }
    if (synthPool[1]) {
      wave3.push(makeCompoundMeaningQuestion({ comp: synthPool[1], dict, seed }));
    } else if (synthPool[0]) {
      wave3.push(makeCompoundMeaningQuestion({ comp: synthPool[0], dict, seed }));
    }
  }

  return {
    totalDue: pool.length,
    targetKanji: picked.map((x) => x.ch),
    questions: interleaveWithSpacing([wave1, wave2, wave3], seed)
  };
}

/**
 * Dual-loop expanding SRS schedule: advances both step-count (`nextReviewStep`) for cross-part/chapter recall
 * AND wall-clock interval (`nextReviewAt`).
 */
export function applyKanjiSrsResult(prevState, { cleanPass, studyStep = 0, chapterId = '', partStart = undefined, now = Date.now() }) {
  const ch = prevState?.ch;
  const firstChapterId = prevState?.firstChapterId || chapterId || '';
  const firstPartStart = prevState?.firstPartStart !== undefined
    ? prevState.firstPartStart
    : (typeof partStart === 'number' ? partStart : undefined);

  if (cleanPass) {
    const nextBox = Math.min((prevState?.srsBox || 0) + 1, STEP_INTERVALS.length - 1);
    const stepDelta = STEP_INTERVALS[nextBox];
    const dayDelta = DAY_INTERVALS[nextBox];
    return {
      ch,
      status: nextBox >= 2 ? 'known' : 'learning',
      srsBox: nextBox,
      nextReviewStep: studyStep + stepDelta,
      nextReviewAt: now + dayDelta * DAY_MS,
      reps: (prevState?.reps || 0) + 1,
      lapses: prevState?.lapses || 0,
      firstChapterId,
      firstPartStart,
      lastTestedStep: studyStep,
      manualKnown: false,
      updatedAt: now
    };
  }

  return {
    ch,
    status: 'learning',
    srsBox: 0,
    nextReviewStep: studyStep + 1,
    nextReviewAt: now + 6 * 3600 * 1000,
    reps: prevState?.reps || 0,
    lapses: (prevState?.lapses || 0) + 1,
    firstChapterId,
    firstPartStart,
    lastTestedStep: studyStep,
    manualKnown: false,
    updatedAt: now
  };
}
