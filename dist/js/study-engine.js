import { extractKanjiChars, hasKanji, katakanaToHiragana, alignWordReading, normalizeHiraganaAnswer, detectIdioms } from './jp-analyzer.js';
import { formatRuGloss, analyzeWordContext, selectedSense, termSense, checkedChapters } from './context-helper.js';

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
  const rawLocked = Array.isArray(savedChapterProgress?.lockedParts) ? [...savedChapterProgress.lockedParts] : [];
  // Keep an unfinished quiz attached to exactly the paragraphs it tested.
  const draft = options.draftSpan;
  if (draft && draft.start === (rawLocked.at(-1)?.end ?? 0) && draft.end <= total &&
      Number.isInteger(draft.end) && draft.end > draft.start) rawLocked.push(draft);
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
      locked: sp !== draft,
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

  if (!options.adaptiveLoad || parts.length < 3) return parts;
  // Keep saved indices stable even after a jump to a later part.
  const protectedEnd = Math.max(0, ...Object.values(savedChapterProgress?.completed || {})
    .map(item => item?.span?.end || 0), draft?.end || 0);
  return mergeShortParts(parts, paragraphs, kanjiStates, targetNewKanji, protectedEnd, maxParas);
}

function partLength(paragraphs,part) {
  let count = 0;
  for (let i=part.start ?? 0; i<Math.min(part.end ?? paragraphs.length,paragraphs.length); i++)
    count += [...getParagraphPlainText(paragraphs[i])].length;
  return count;
}

// Join at most two neighbouring reading blocks. A character already in SRS
// does not consume another slot for new material.
function mergeShortParts(parts, paragraphs, states, target, protectedEnd, maxParas) {
  const result = [];
  for (let i=0; i<parts.length; i++) {
    const left=parts[i], right=parts[i+1];
    const combined = {...left,index:result.length};
    if (right && !left.locked && !right.locked && left.start>=protectedEnd &&
        partLength(paragraphs,left)<180 && right.end-left.start<=maxParas &&
        partLength(paragraphs,{start:left.start,end:right.end})<=360 &&
        !isSceneDividerPara(paragraphs[left.end-1]) && !isSceneDividerPara(paragraphs[right.start])) {
      const all = [...new Set([...left.allUnknownKanji,...right.allUnknownKanji])];
      const eligible = all.filter(ch=>{
        const s=states.get(ch);
        return !s?.nextReviewAt && !s?.pending;
      });
      if (eligible.length<=target+2) {
        const fresh = [...new Set([...left.newKanji,...right.newKanji])];
        Object.assign(combined,{end:right.end,paraCount:right.end-left.start,merged:true,
          newKanji:fresh,newPracticalKanji:fresh,allUnknownKanji:all,practicalKanji:all});
        i++;
      }
    }
    result.push(combined);
  }
  return result;
}

// The sense that may be asked about a word at this place. An expression can only withdraw it:
// what the whole expression means is shown on the card, but is never an answer for one word.
function askedSense(at, dict) {
  const {phraseHint} = analyzeWordContext({...at,idiom:dict?.getIdiom?.(at.tok.idm)});
  return {phraseHint, sense:phraseHint ? '' : selectedSense(analyzeWordContext(at),at.entry)};
}

// In a quiz the glossary replaces the dictionary answer, but adds no question that was not there.
function quizSense(tok, entry, para, tIdx, dict) {
  const {sense,phraseHint} = askedSense({tok,entry,para,tIdx},dict);
  return {phraseHint, sense:sense && !tok.reviewSense && termSense(dict?.getGlossary?.(tok.g || tok.s)) || sense};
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
      const tIdx = toks.indexOf(tok);
      const {sense:sceneSense,phraseHint} = quizSense(tok,entry,paragraphs[pIdx],tIdx,dict);
      const phrase = toks.slice(Math.max(0,tIdx-3),tIdx+4).map(x=>x.s).join('');
      const wordMeaning = briefSense(sceneSense);

      for (const ch of extractKanjiChars(wordForm)) {
        let rec = occMap.get(ch);
        if (!rec) {
          rec = {
            ch,
            count: 0,
            seenWords: new Set(),
            seenEntries: [], scenes:new Map(),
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
          rec.scenes.set(wordForm,{phrase,sceneSense,wordReading:wordRead,inPhrase:!!phraseHint});
          if (rInfo?.valid && wordForm.length >= 2 && !wordForm.includes('々')) {
            rec.seenEntries.push({
              id: entry?.id || '',
              surface: wordForm,
              wordReading: wordRead,
              meaningRu: wordMeaning, sceneSense, phrase,
              targetReading: rInfo.matched,
              baseReading: rInfo.reading,
              readingType: rInfo.type,
              tier: 1,
              fromNovel: true,
              score: (entry?.c ? 30 : 10) + (wordForm.length === 2 ? 15 : 5)
            });
          }
        } else if (rec.scenes.get(wordForm).inPhrase && wordMeaning && rec.scenes.get(wordForm).wordReading === wordRead) {
          // The word came first inside an expression. Standing alone later, it has a meaning to ask.
          rec.scenes.set(wordForm,{phrase,sceneSense,wordReading:wordRead});
          const form = rec.seenEntries.find(f => f.surface === wordForm);
          if (form) Object.assign(form,{meaningRu:wordMeaning,sceneSense,phrase});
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

// Automatic practice uses positive evidence. A dictionary lookup is not evidence
// that a particular reading occurs in this book.
const pairIndexes = new WeakMap();
function studyIndex(dict) {
  const rows = dict?.novelHistory?.studyPairs;
  if (!rows) return null;
  if (pairIndexes.has(rows)) return pairIndexes.get(rows);
  const pairs = new Map(), byChar = new Map();
  for (const [word,reading,id,chapter,p,sense,phrase,inPhrase] of rows) {
    if (!/^[ぁ-ゖー]+$/.test(reading)) continue;
    const row = {word,reading,id,chapter,p,sense,phrase,inPhrase};
    pairs.set(word+'|'+reading,row);
    for (const ch of new Set(extractKanjiChars(word))) {
      if (!byChar.has(ch)) byChar.set(ch,[]);
      byChar.get(ch).push(row);
    }
  }
  const index = {pairs,byChar};
  pairIndexes.set(rows,index);
  return index;
}

// Does the word stand only inside expressions here? Same matcher and boundary as in the builder:
// なければならない begins inside しなければ and does not take する away.
const quotes = new WeakMap();
function onlyInPhrase(text, word, dict) {
  const all = dict?.compiledIdioms;
  if (!all?.length || !text?.includes(word)) return false;
  if (!quotes.has(all)) quotes.set(all,new Map());
  const seen = quotes.get(all);
  if (!seen.has(text)) seen.set(text,detectIdioms(text,all).filter(m=>all.find(x=>x.idx===m.idiomIdx).item.meaning_ru));
  // A grammar pattern is not a set expression for a kanji word, the builder gives it no hint either.
  const hits = seen.get(text).filter(m=>m.surface!==word && !(hasKanji(word) && m.expr.startsWith('〜')));
  for (let i=text.indexOf(word);i>=0;i=text.indexOf(word,i+1))
    if (!hits.some(m=>m.start<=i && m.end>i)) return false;
  return true;
}

// The index keeps the first place of a word. If it stands inside an expression there, its literal gloss
// is not what the sentence said. Then the meaning comes from the first checked place where the word
// stands alone, once the reader has been there. Without such a place only the reading is left to ask.
function rowSense(row, dict, seen) {
  const gloss = studyEvidence(row.word,row.reading,dict)?.gloss || '', {phrase} = row;
  if (row.inPhrase) {
    const [chapter,p,sense,alone] = row.inPhrase.length ? row.inPhrase : [];
    return sense && seen(chapter,p) ? {gloss:briefSense(sense),phrase:alone} : {gloss:'',phrase};
  }
  if (!gloss || row.sense || row.inPhrase===0) return {gloss,phrase};
  const {words,snippets} = dict.novelHistory;
  const place = [row.word,...dict.getEntry?.(row.id)?.k || []].flatMap(w=>words?.[w] || [])
    .find(([c,p])=>c===row.chapter && p===row.p);
  return {gloss:onlyInPhrase(place ? snippets[place[2]] : row.phrase,row.word,dict) ? '' : gloss,phrase};
}

export function spokenForm(e,word,reading,dict) {
  if (!e?.spokenCandidate || !word || !reading || e.k[0] !== word ||
      katakanaToHiragana(e.r) !== katakanaToHiragana(reading) ||
      !['daily','colloquial'].includes(e.reg) || e.rk?.includes(0) || e.rr?.includes(0)) return false;
  const al = alignWordReading(word,reading,dict.kanjiMap);
  return al.length === extractKanjiChars(word).length && al.every(a =>
    a.matched && a.baseReading && a.tier === 1 && a.type !== 'составное');
}

// Match the label itself, not its letters inside история, военачальник or диалог.
// A shortening that is a word on its own (поэт, спец) counts only with a full stop.
const glossLabel = /(?:^|[^а-яё])(?:(?:устар|архаич|книжн|истор|воен|диал)(?![а-яё])|(?:кн|поэт|редк|спец|см)\.)/i;
const fullGlossLabel = /\(\s*(?:устаревшее|устарелое|архаичное|архаизм|книжное|поэтическое|диалект(?:ное|изм)?)\s*[)\/,;:]/i;

export function briefSense(s) {
  if (!s || glossLabel.test(s) || fullGlossLabel.test(s)) return '';
  const raw = formatRuGloss(s).replace(/премьер\[-министр\]/gi,'премьер-министр');
  // A dictionary field label can precede a gloss, but is never an answer by itself.
  const clean = raw.replace(/^\d+\)\s*/, '').split(/[;；]|\s+\d+\)/)[0].trim();
  if (!/[а-яё]/i.test(clean.replace(/\([^()]*\)/g,'')) ||
      (clean.match(/\(/g)||[]).length !== (clean.match(/\)/g)||[]).length) return '';
  return /[а-яё]/i.test(clean) && !/[ぁ-ヿ]/.test(clean) ? clean : '';
}

export function studyEvidence(word,reading,dict) {
  if (!word || !reading) return null;
  const r = katakanaToHiragana(reading);
  if (!/^[ぁ-ゖー]+$/.test(r)) return null;
  const row = studyIndex(dict)?.pairs.get(word+'|'+r);
  const everyday = getDictEntriesByWord(word,dict).find(e => spokenForm(e,word,r,dict));
  if (!row && !everyday) return null;
  const e = (row?.id && dict.getEntry(row.id)) || everyday;
  const own = briefSense(row?.sense || selectedSense(null,e));
  const term = !row?.sense && own && dict.getGlossary?.(word);
  return {row,gloss:term ? briefSense(termSense(term)) : own,replaced:term ? own : '',common:!!everyday};
}

// Was the card saved inside an expression? One saved before the mark existed is judged by its sentence.
// A sense marked with its own usage (〜で) was matched in the text and stays.
const savedInPhrase = (card,dict) => card.phraseHint ??
  (!card.sceneSense?.startsWith('〜') && onlyInPhrase(card.sentence,card.surface,dict));

// Project saved items onto reviewed occurrences, without deleting user records or grades.
export function applyReadingReviews(words, states, dict) {
  const records = dict?.novelHistory?.reviewed || [];
  const aliases = new Map();
  const superseded = dict?.novelHistory?.superseded || [];
  const chapters = dict?.novelHistory?.chapters || [];
  for (const [id,card] of words) {
    if (!card.sentence || !card.chapterId || !Number.isInteger(card.pIdx)) continue;
    // A row without a reading withdraws the word here, a row with one only that wrong reading,
    // a row of an expression only the literal meaning.
    const withdrawn = superseded.filter(o=>
      o.chapterId===card.chapterId && o.p===card.pIdx && o.word===card.surface);
    const misread = withdrawn.find(o=>o.reading && o.reading===card.reading);
    const automatic = card.fromLookup && !card.customSense;
    // Saved as a part of an expression, with the reading the index has at this very place: 後ろ髪 has
    // no literal meaning left to withdraw, and a pause stored earlier ends.
    const row = card.phraseHint && hasKanji(card.surface) && studyIndex(dict)?.pairs.get(card.surface+'|'+card.reading);
    const sound = row && row.p===card.pIdx && chapters[row.chapter]?.id===card.chapterId;
    if (automatic && (misread || (!sound && withdrawn.some(o=>!o.reading && !o.phrase)))) {
      words.set(id,{...card,superseded:true});
      continue;
    }
    if (automatic && ((sound && card.superseded) || withdrawn.some(o=>o.phrase))) {
      const {superseded:pause,...rest} = card;
      words.set(id,{...rest,phraseHint:true});
      continue;
    }
    if (misread) {
      // Added or edited by the reader: keep the card, the translation and the grades, correct the reading.
      words.set(id,{...card,reading:misread.now,phraseHint:true});
      aliases.set(card.surface+'|'+misread.now,id);
      continue;
    }
    let hit = records.find(r=>r.word===card.surface && r.p===card.pIdx &&
      chapters[r.chapter]?.id===card.chapterId && card.sentence.includes(r.phrase));
    if (!hit || !card.sentence.includes(card.surface)) continue;
    const count = card.sentence.split(card.surface).length-1;
    if (count>1) {
      const same = records.filter(r=>r.word===hit.word && r.chapter===hit.chapter && r.p===hit.p);
      // The repeat may only be part of another word, like 防ぐ in 防ぐべき. A card saved from a reviewed
      // word already carries the reading and meaning of its own place, so there is nothing to guess.
      const own = same.find(r=>card.reviewed && r.reading===card.reading && r.gloss===card.sceneSense);
      if (own) hit = own;
      else if (same.length!==count || same.some(r=>r.reading!==hit.reading || r.gloss!==hit.gloss)) {
        // Saved as a part of an expression, the card asks no meaning, whichever of the words it was.
        if (automatic && !card.phraseHint) words.set(id,{...card,superseded:true});
        continue;
      }
    }
    const changed = card.reading !== hit.reading;
    const corrected = {...card,reading:hit.reading,sceneSense:hit.gloss,
      ru:card.customSense ? card.ru : hit.gloss,reviewed:true,...(card.phraseHint && {phraseHint:false})};
    // An earlier start may have paused the card, and an answer given since then stored the pause.
    delete corrected.superseded;
    words.set(id,corrected);
    if (changed || id !== hit.id) aliases.set(hit.word+'|'+hit.reading,id);
  }
  for (const [ch,st] of states) {
    if (!st.openReviews?.length) continue;
    const misread = o => !o.transfer && superseded.find(x=>x.reading && x.word===o.word && x.reading===o.wordReading &&
      (o.partSource ? x.p===o.partSource.p && x.chapterId===chapters[o.partSource.chapter]?.id
        : o.phrase && x.text.includes(o.phrase)));
    // The answer belonged to the other word. Without the task the kanji returns to its usual reviews.
    st.openReviews = st.openReviews.filter(o=>o.skill!=='meaning' || !misread(o)).map(o=>{
      if (!o.word) return o;
      const fixed = misread(o);
      if (fixed) return {...o,wordReading:fixed.now,reading:fixed.now,acceptedReadings:[fixed.now],wholeOnly:true,gloss:''};
      // Repair previous quizzes that assigned a whole counter to its final kanji.
      if (o.skill==='reading' && !o.wholeOnly && o.word.length>1 && o.wordReading &&
          o.reading===o.wordReading && /[0-9０-９ヶヵ]/.test(o.word)) {
        const part = alignWordReading(o.word,o.wordReading,dict.kanjiMap)
          .find(a=>a.char===ch && a.baseReading)?.matched;
        o = part ? {...o,reading:part,acceptedReadings:[part,o.wordReading]}
          : {...o,wholeOnly:true,acceptedReadings:[o.wordReading]};
      }
      if (o.transfer) return o;
      const matches = records.filter(r=>r.word===o.word && (o.partSource
        ? r.chapter===o.partSource.chapter && r.p===o.partSource.p
        : o.phrase && o.phrase===r.phrase));
      if (matches.length!==1) return o;
      const hit = matches[0];
      if (hit.reading===o.wordReading) return {...o,gloss:hit.gloss,phrase:hit.phrase};
      // Old segment boundaries may no longer be valid. Ask for the whole reading.
      return {...o,wordReading:hit.reading,gloss:hit.gloss,phrase:hit.phrase,
        ...(o.skill==='reading' ? {wholeOnly:true,reading:hit.reading,acceptedReadings:[hit.reading]} : {})};
    });
  }
  return aliases;
}

export function studyCard(card,dict) {
  if (card.superseded && !card.customSense) return null;
  if (!hasKanji(card.surface || '')) {
    if (card.customSense || !card.fromLookup || card.reviewed) return card;
    // Part of a set expression, like しれない of かもしれない: the dictionary gloss is not what the sentence said.
    if (savedInPhrase(card,dict)) return null;
    if (card.surface==='にぎにぎしている' && card.sceneSense!=='сжимает и разжимает пальцы') return null;
    if (card.sceneSense) return card;
    const e = dict?.getEntry?.(card.id);
    if (e && e.ru?.length!==1) return null;
    return card;
  }
  // Legacy hata cards without an example cannot be disambiguated.
  if (card.surface==='傍' && card.reading==='はた' && !card.sentence?.includes('傍から見')) return null;
  const evidence = studyEvidence(card.surface,card.reading,dict);
  if (!evidence) return null;
  const anchored = card.sentence?.includes(card.original || card.surface) && evidence.row;
  if (card.customSense) return card;
  // Saved from a set expression: its literal gloss is not what the sentence said.
  if (card.phraseHint || (card.fromLookup && !card.reviewed && savedInPhrase(card,dict))) return {...card,ru:''};
  if (anchored && card.sceneSense) return {...card,ru:briefSense(card.sceneSense)};
  if (anchored && ['前','目'].includes(card.surface) && card.sentence.split(card.surface).length === 2) {
    const [left,right] = card.sentence.split(card.surface);
    const tok = {s:card.surface,r:card.reading};
    const ctx = analyzeWordContext({tok,para:{t:[{s:left},tok,{s:right[0] || ''}]},tIdx:1});
    return {...card,ru:briefSense(ctx.contextGlosses[0])};
  }
  // A saved lookup with no resolved meaning must not inherit another lemma's gloss.
  const originalEntry = dict.getEntry?.(card.id);
  if (card.fromLookup || (originalEntry && (!anchored || (evidence.row?.id && card.id!==evidence.row.id)))) {
    // Legacy lookups predate sceneSense. Retain an unambiguous dictionary
    // answer from their own entry, never one taken from a different occurrence.
    return {...card,ru:briefSense(selectedSense(null,originalEntry))};
  }
  // A first-occurrence gloss belongs only to its own sentence.
  if (evidence.row?.sense && (!anchored || !evidence.row.phrase || !card.sentence.includes(evidence.row.phrase)))
    return {...card,ru:''};
  return {...card,ru:evidence.gloss,sentence:card.sentence || evidence.row?.phrase || ''};
}

// Only an intentional action on a token in the reader can create a lookup card.
export function lookupWordCard({id, tok, entry, glossary, chapterId, pIdx, para, tIdx,
  readingOnly = false, now = Date.now()}, dict) {
  const surface = tok?.s;
  if (!surface || tok.p || !id || !para || !chapterId) return null;
  const hasHan = hasKanji(surface);
  const grammar = ['prt','aux-v','aux','conj','int','suf'].includes(entry?.pos);
  const symbolWord = surface==='〆られた' && tok.r==='しめられた' && tok.reviewSense;
  if (!hasHan && !symbolWord && (readingOnly || grammar || !/^[ぁ-ゖァ-ヺー]+$/.test(surface))) return null;
  const {sense:sceneSense,phraseHint} = askedSense({tok,entry,glossary,para,tIdx},dict);
  // Kana has no reading to practise, so inside a set expression there is nothing left to ask.
  if (!hasHan && phraseHint) return null;
  // Do not infer an inflected pronunciation from a dictionary headword.
  const reading = tok.uncertain ? '' : (tok.r || (!tok.b && (glossary?.reading || entry?.r)) || '');
  const sentence = para.t.map(t=>t.s).join('');
  const card = {
    id, status:'learning', surface, original:surface, reading, sentence, chapterId, pIdx,
    sceneSense, reg:entry?.reg || (glossary ? 'fantasy' : 'daily'), jlpt:entry?.j || 0,
    phraseHint:!!phraseHint,
    fromLookup:true, reviewed:!!tok.reviewSense, readingOnly, skills:{}, updatedAt:now
  };
  // Save uncertain forms for inspection, but don't bypass the normal study filter.
  if (hasHan) {
    const verified = studyCard(card,dict);
    return {...card,ru:verified?.ru || ''};
  }
  const ru = briefSense(sceneSense || glossary?.meaning_ru ||
    (entry?.ru?.length===1 && !tok.b ? entry.ru[0] : ''));
  return ru ? {...card,reading:symbolWord ? reading : '',ru} : null;
}

// An automatic card stopped by an expression or a correction of the text must not keep the word from
// a place where it stands alone. Only a place checked by hand counts: one without a mark may be another
// expression nobody has marked yet, like わけ in というわけで. The reader's own cards are never moved.
function resumeLookup(previous, candidate, dict) {
  const han = hasKanji(candidate.surface);
  if (previous.status!=='learning' || !previous.fromLookup || previous.customSense || candidate.readingOnly ||
      previous.surface!==candidate.surface || (han && previous.reading!==candidate.reading) ||
      !(candidate.reviewed || (han && checkedChapters.has(candidate.chapterId)))) return null;
  // The record in the database does not know about a pause found at this start,
  // and the new place has to survive the next one.
  const restarted = card => {
    const one = new Map([[card.id,card]]);
    applyReadingReviews(one,new Map(),dict);
    return one.get(card.id);
  };
  const stopped = restarted(previous), was = studyCard(stopped,dict), now = studyCard(restarted(candidate),dict);
  if (!now || (was ? was.ru || !now.ru || !savedInPhrase(stopped,dict) : !han && !now.ru)) return null;
  const {superseded,skills={},past=[],...rest} = previous;
  const {surface,reading,sentence,chapterId,pIdx,sceneSense,ru,updatedAt} = previous;
  // Grades of another answer say nothing about this one. They stay in the record, out of the schedule.
  const {reading:readingSkill,...others} = skills;
  const same = briefSense(ru || sceneSense)===briefSense(candidate.ru);
  return {...rest,...candidate,skills:same ? skills : readingSkill ? {reading:readingSkill} : {},
    past:[...past,{surface,reading,sentence,chapterId,pIdx,sceneSense,ru,updatedAt,...(!same && {skills:others})}]};
}

// «Учу» or «Знаю» pressed on a part of an expression sets the status. The place, the meaning
// and the reader's own translation saved elsewhere stay: there is nothing here to replace them with.
export function manualWordMeta(previous, meta) {
  if (!meta.phraseHint || meta.customSense || !(previous?.ru || previous?.sceneSense))
    return {...meta,...(previous?.superseded && {superseded:false})};
  return {readingOnly:false,...(meta.skills && {skills:meta.skills})};
}

// A second tap on a revealed token opens the meaning. Preserve all prior grades.
export function mergeLookupWord(previous, candidate, dict) {
  if (!candidate) return previous;
  if (!previous) return candidate;
  const resumed = dict && resumeLookup(previous,candidate,dict);
  if (resumed) return resumed;
  // An old dictionary-only card may contain just a label. Attach the first
  // reviewed example on an explicit lookup, preserving grades and user edits.
  if (previous.status==='learning' && !previous.customSense && !previous.sentence &&
      !candidate.readingOnly && candidate.reviewed && candidate.ru &&
      previous.surface===candidate.surface && previous.reading===candidate.reading &&
      !briefSense(previous.ru)) {
    return {...previous,...candidate,skills:previous.skills || {}};
  }
  if (previous.status !== 'learning' || !previous.fromLookup || !previous.readingOnly ||
      candidate.readingOnly || previous.surface !== candidate.surface || previous.reading !== candidate.reading) return previous;
  return {...previous,readingOnly:false,updatedAt:candidate.updatedAt};
}

// A chapter number is not proof that the intervening paragraphs were read.
// Keep this derived scope out of persisted preferences.
export function readScopeFor(progress = {}, viewed = {}) {
  const scope = new Map();
  for (const id of new Set([...Object.keys(progress), ...Object.keys(viewed)])) {
    const state = progress[id] || {};
    const indices = new Set(Object.keys(viewed[id] || {}).filter(k=>viewed[id][k]).map(Number));
    // Navigation also locks a skipped part. Only a finished test or a viewed paragraph counts.
    const spans = Object.values(state.completed || {}).map(c=>c?.span);
    for (const span of spans) {
      if (!span || !Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end > 100000) continue;
      for (let i=span.start; i<span.end; i++) indices.add(i);
    }
    scope.set(id,indices);
  }
  return scope;
}

function reviewPolicy(dict, settings, currentChIdx, maxPara, allowExternal, now, states, standalone=false) {
  const chapters = dict?.manifest?.chapters || dict?.novelHistory?.chapters || [];
  const scope = settings.readScope;
  const seen = (chapter,p) => {
    if (!(standalone && scope) && !(chapter < currentChIdx || (chapter === currentChIdx && p < maxPara))) return false;
    return !scope || !!scope.get(chapters[chapter]?.id)?.has(p);
  };
  const retryGloss = (o,ev) => {
    // The glossary replaced this dictionary answer after the mistake was saved.
    if (ev.replaced && ev.replaced===briefSense(o.gloss)) return ev.gloss;
    if (o.senseVersion===1) return briefSense(o.gloss);
    if (o.phrase && !o.transfer) {
      const hit=dict.novelHistory?.reviewed?.find(r=>r.word===o.word && r.reading===o.wordReading &&
        r.phrase===o.phrase && (!o.partSource || (o.partSource.chapter===r.chapter && o.partSource.p===r.p)));
      if (hit) return briefSense(hit.gloss);
    }
    if (ev.row?.sense && (!o.phrase || o.phrase!==ev.row.phrase)) return '';
    return ev.gloss===briefSense(o.gloss) ? ev.gloss : '';
  };
  const allowed = o => {
    if (o.word==='傍' && o.wordReading==='はた' && !o.phrase?.includes('傍から見')) return false;
    if (o.partSource && dict.novelHistory?.superseded?.some(item=>
        item.word===o.word && !item.phrase && (!item.reading || item.reading===o.wordReading) &&
        item.p===o.partSource.p && item.chapterId===chapters[o.partSource.chapter]?.id)) return false;
    const ev = studyEvidence(o.word,o.wordReading,dict);
    if (!ev || (o.skill==='meaning' && !retryGloss(o,ev))) return false;
    if (o.transfer) return allowExternal && ev.common;
    // A compound can occur inside a longer token before its first standalone index row.
    if (o.partSource) return seen(o.partSource.chapter,o.partSource.p);
    return ev.row ? seen(ev.row.chapter,ev.row.p) : allowExternal && ev.common;
  };
  // Until the word is resolved, its other targets must not trigger 10-minute generic reviews.
  const waiting = new Set();
  for (const st of states?.values?.() || []) {
    if (st.status === 'ignore' || st.manualKnown) continue;
    for (const o of st.openReviews || []) {
      if (!o.groupRetry || !allowed(o)) continue;
      for (const c of o.groupTargets || []) if (c !== st.ch) waiting.add(c);
    }
  }
  const retryFor = st => {
    const o=st?.openReviews?.find(o=>!(o.due > now) && allowed(o));
    return o && {...o,gloss:retryGloss(o,studyEvidence(o.word,o.wordReading,dict))};
  };
  const available = st => {
    if (st.openReviews?.length) return !!retryFor(st);
    if (waiting.has(st.ch)) return false;
    if (allowExternal || !studyIndex(dict)) return true;
    return studyIndex(dict).byChar.get(st.ch)?.some(row=>seen(row.chapter,row.p));
  };
  return {seen,retryFor,available};
}

export function collectKanjiWordForms(ch, occ, dict, currentChIdx = 0, { allowExternal = true, maxPara = Infinity, policy } = {}) {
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
    const ev = studyEvidence(nf.surface,nf.wordReading,dict);
    if (ev) novelForms.push({...nf,
      sourceOrigin: 'part',
      sourceLabel: 'Из этой части',
      meaningRu:briefSense(nf.sceneSense)});
  }

  // 1b. Words seen in earlier parts/chapters of the novel
  const histArr = studyIndex(dict)?.byChar.get(ch) || [];
  for (const row of histArr) {
    const {chapter,p,word:wordBase,reading:r,id:dictId,phrase} = row;
    const isEarlierChapter = chapter < currentChIdx;
    const isEarlierPart = chapter === currentChIdx && typeof p === 'number' && p < maxPara;
    if ((policy ? !policy.seen(chapter,p) : !isEarlierChapter && !isEarlierPart) || wordBase.length < 2 || wordBase.includes('々')) continue;
    seenNovelWords.add(wordBase);
    if (seenSurf.has(wordBase)) continue;
    const e = dictId ? dict.getEntry(dictId) : null;
    const al = alignWordReading(wordBase, r, kanjiMap);
    if (al.length !== extractKanjiChars(wordBase).length) continue;
    const hit = al.find((a) => a.char === ch && a.matched && a.baseReading !== null && a.type !== 'составное');
    const mh = hit ? katakanaToHiragana(hit.matched) : '';
    if (!mh || !/^[ぁ-ゖ]+$/.test(mh)) continue;

    seenSurf.add(wordBase);
    const sourceOrigin = isEarlierPart ? 'earlier_part' : 'earlier_chapter';
    const sourceLabel = isEarlierPart ? 'Из прошлых частей' : 'Из прошлых глав';
    novelForms.push({
      id: e?.id || '',
      surface: wordBase, phrase, row,
      wordReading: r,
      meaningRu: '',
      targetReading: mh,
      baseReading: katakanaToHiragana(hit.baseReading || mh),
      readingType: hit.type || '',
      tier: hit.tier || 2,
      fromNovel: true,
      sourceOrigin,
      sourceLabel,
      score: 28 + (wordBase.length === 2 ? 12 : 4)
    });
  }

  // 2. Outside-novel dictionary compounds (only when external transfer is allowed)
  const outsideForms = [];
  if (allowExternal) {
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
      if (!surf || seenSurf.has(surf) || seenNovelWords.has(surf) || !spokenForm(e,surf,e.r,dict)) continue;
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

      const isEveryday = true;
      seenSurf.add(surf);
      const jlptScore = e.j >= 4 ? 65 : (e.j === 3 ? 52 : (e.j === 2 ? 34 : (e.j === 1 ? 18 : -50)));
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
        meaningRu: briefSense(selectedSense(null,e)),
        targetReading: mh,
        baseReading: katakanaToHiragana(hit.baseReading || mh),
        readingType: hit.type || '',
        tier: rTier,
        jlpt: e.j || 0,
        isEveryday,
        fromNovel: false,
        sourceOrigin: 'external',
        sourceLabel: 'Внешнее слово',
        score: sc
      });
    }
  }

  // A single-character token needs a real phrase to disambiguate its reading.
  if (!novelForms.length && !outsideForms.length) {
    const scene = occ?.scenes?.get(ch);
    const row = histArr.find(x => x.word === ch && (!scene || x.reading === scene.wordReading) && x.phrase?.length > 1 &&
      (occ?.seenWords?.has(ch) || (policy ? policy.seen(x.chapter,x.p) :
        x.chapter < currentChIdx || (x.chapter === currentChIdx && x.p < maxPara))));
    if (row) {
      const origin = occ?.seenWords?.has(ch) ? 'part' : (row.chapter === currentChIdx ? 'earlier_part' : 'earlier_chapter');
      const sourceLabel = origin === 'part' ? 'Из этой части' : (origin === 'earlier_part' ? 'Из прошлых частей' : 'Из прошлых глав');
      const saved = !scene && rowSense(row,dict,policy?.seen || ((c,p)=>c<currentChIdx || (c===currentChIdx && p<maxPara)));
      novelForms.push({surface:ch,wordReading:row.reading,targetReading:row.reading,
        baseReading:row.reading,meaningRu:scene ? briefSense(scene.sceneSense) : saved.gloss,
        phrase:scene ? scene.phrase || row.phrase : saved.phrase,fromNovel:true,sourceOrigin:origin,sourceLabel,score:1});
    }
  }
  novelForms.sort((a, b) => b.score - a.score);
  outsideForms.sort((a, b) => b.score - a.score);
  return { novelForms, outsideForms };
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

function selectMultiWordForms(ch, occ, dict, currentChIdx = 0, { preferNovelFirst = true, familiarKanjiSet = new Set(), previous, allowExternal = true, maxPara = Infinity, policy } = {}) {
  const { novelForms, outsideForms } = collectKanjiWordForms(ch, occ, dict, currentChIdx, { allowExternal, maxPara, policy });
  const rank = f => f.score + (previous?.readings?.[f.targetReading] ? 35 : 0) +
    (extractKanjiChars(f.surface).every(c => c === ch || familiarKanjiSet.has(c)) ? 55 : 0)
    - (previous?.lastWord === f.surface ? 120 : 0);
  if (previous) novelForms.sort((a, b) => rank(b) - rank(a));
  outsideForms.sort((a,b) => rank(b)-rank(a));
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
  const sourceLabel = form.sourceLabel || (form.fromNovel ? 'Из ранобэ' : 'Внешнее слово');
  let formBadge = sourceLabel;
  if (sameAsA) {
    if (form.targetReading !== sameAsA.targetReading) {
      formBadge = `${sourceLabel} · другое чтение`;
    } else if (!form.fromNovel && sameAsA.fromNovel) {
      formBadge = 'Внешнее слово';
    } else {
      formBadge = `${sourceLabel} · другое слово`;
    }
  }
  if (reviewLabel) {
    formBadge = `${reviewLabel} · ${sourceLabel.toLowerCase()}`;
  }

  return {
    id: `${ch}:wr:${form.surface}`,
    ch,
    stage,
    type: 'transfer_reading',
    fromNovel: !!form.fromNovel,
    sourceOrigin: form.sourceOrigin || (form.fromNovel ? 'novel' : 'external'),
    sourceLabel,
    source: sourceTag,
    formBadge,
    promptLabel: form.fromNovel
      ? 'Узнайте чтение без опоры на предложение'
      : 'Прочитайте кандзи в ДРУГОМ слове (вне текста)',
    phrase:form.surface.length === 1 || form.surface.endsWith('れ') ? form.phrase || '' : '',
    transferWord: form.surface,
    wordReading: form.wordReading,
    wordMeaning: form.meaningRu,
    correct: form.targetReading,
    options: [],
    kanjiMeaning: meaning,
    sampleWord: occ?.sampleWord || '',
    sampleReading: occ?.sampleReading || ''
  };
}

function makeMeaningQuestion({ ch, occ, kanjiMap, familiarKanjiSet, referenceForm, seed, sourceTag, reviewLabel = '', stage = 2 }) {
  const meaning = referenceForm.meaningRu;
  const sourceLabel = referenceForm?.sourceLabel || (referenceForm?.fromNovel ? 'Из ранобэ' : 'Внешнее слово');
  return {
    id: `${ch}:mn`,
    ch,
    stage,
    type: 'meaning',
    source: sourceTag,
    sourceOrigin: referenceForm?.sourceOrigin || (referenceForm?.fromNovel ? 'novel' : 'external'),
    sourceLabel,
    formBadge: reviewLabel ? `${reviewLabel} · смысл (${sourceLabel.toLowerCase()})` : `${sourceLabel} · смысл слова`,
    promptLabel: 'Вспомни значение всего слова',
    correct: meaning,
    options: [],
    kanjiMeaning: meaning,
    sampleWord: occ?.sampleWord || '',
    sampleReading: occ?.sampleReading || '',
    phrase:referenceForm?.phrase || '',
    transferWord: referenceForm?.surface || '',
    fromNovel:!!referenceForm?.fromNovel,
    transferReading: referenceForm?.wordReading || '',
    transferMeaning: referenceForm?.meaningRu || ''
  };
}

function buildKanjiCardBundle({ ch, occ, previous, dict, currentChIdx, familiarKanjiSet, seed, sourceTag, reviewLabel = '', fullForms = true, allowExternal = true, maxPara = Infinity, policy }) {
  const kanjiMap = dict?.kanjiMap || {};
  const kInfo = kanjiMap[ch];
  if (!kInfo) return [];
  const cards = [];
  // Replay the original task before selecting transfer examples. Never reuse a saved answer.
  const retry = policy?.retryFor(previous);
  if (sourceTag === 'srs' && retry && studyEvidence(retry.word,retry.wordReading,dict)) {
    const meaning = retry.skill === 'meaning';
    const answer = meaning ? briefSense(retry.gloss) : retry.reading;
    if (answer) return [{
      id:ch+':retry:'+retry.word, ch, stage:1, source:sourceTag, exactRetry:true,
      sourceOrigin: retry.transfer ? 'external' : 'earlier_novel',
      partSource:retry.partSource, groupRetry:retry.groupRetry, groupTargets:retry.groupTargets,
      sourceLabel: 'Повтор · прежняя ошибка',
      formBadge:retry.transfer ? 'Повтор · внешнее слово' : 'Повтор · прежняя ошибка', fromNovel:!retry.transfer,
      transferWord:retry.word, phrase:retry.phrase, correct:answer, options:[],
      ...(meaning ? {type:'meaning',transferReading:retry.wordReading,transferMeaning:answer} :
        {type:'transfer_reading',wordReading:retry.wordReading,wordMeaning:retry.gloss,
          wholeOnly:retry.wholeOnly,acceptedReadings:retry.acceptedReadings})
    }];
  }

  const forms = selectMultiWordForms(ch, occ, dict, currentChIdx, {
    preferNovelFirst: sourceTag === 'part', familiarKanjiSet, previous, allowExternal, maxPara, policy
  });

  for (const f of forms) if (f.row) {
    const {gloss,phrase} = rowSense(f.row,dict,policy.seen);
    Object.assign(f,{meaningRu:gloss,phrase});
  }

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
  }

  let ref = forms.find(f=>f.meaningRu);
  if (!ref && !forms.length) {
    const examples = studyIndex(dict)?.byChar.get(ch) || [];
    for (const row of examples) {
      const isEarlierPart = row.chapter === currentChIdx && ((typeof row.p === 'number' && row.p < maxPara) || occ?.seenWords?.has(row.word));
      if (!policy.seen(row.chapter,row.p)) continue;
      const {gloss,phrase} = rowSense(row,dict,policy.seen);
      if (gloss) {
        const origin = occ?.seenWords?.has(row.word) ? 'part' : (isEarlierPart ? 'earlier_part' : 'earlier_chapter');
        const sourceLabel = origin === 'part' ? 'Из этой части' : (origin === 'earlier_part' ? 'Из прошлых частей' : 'Из прошлых глав');
        ref = {surface:row.word,wordReading:row.reading,meaningRu:gloss,phrase,fromNovel:true,sourceOrigin:origin,sourceLabel};
        break;
      }
    }
  }
  if (!forms.length) {
    // Jukujikun and author ruby are evidence for the whole word only.
    const row = studyIndex(dict)?.byChar.get(ch)?.find(x=>x.word.length>1 &&
      (policy.seen(x.chapter,x.p) || (occ?.scenes?.get(x.word)?.wordReading === x.reading)));
    if (row) {
      const origin = occ?.seenWords?.has(row.word) ? 'part' : (row.chapter === currentChIdx ? 'earlier_part' : 'earlier_chapter');
      const sourceLabel = origin === 'part' ? 'Из этой части' : (origin === 'earlier_part' ? 'Из прошлых частей' : 'Из прошлых глав');
      const {gloss,phrase} = rowSense(row,dict,policy.seen);
      cards.push({type:'transfer_reading',id:ch+':whole:'+row.word,
        ch,source:sourceTag,stage:1,fromNovel:true,wholeOnly:true,phrase,sourceOrigin:origin,sourceLabel,
        formBadge: reviewLabel ? `${reviewLabel} · целиком (${sourceLabel.toLowerCase()})` : `Целиком · ${sourceLabel.toLowerCase()}`,
        transferWord:row.word,wordReading:row.reading,wordMeaning:gloss,
        correct:normalizeHiraganaAnswer(row.reading),options:[]});
    }
  }
  if (ref && (fullForms || !cards.length)) {
    cards.push(makeMeaningQuestion({
      ch,
      occ,
      kanjiMap,
      familiarKanjiSet,
      referenceForm: ref,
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

  for (const q of cards) {
    if (q.type !== 'transfer_reading' || q.wholeOnly) continue;
    const accepted = new Set([q.correct]);
    for (const r of collectAcceptedReadings(q.transferWord,q.wordReading,dict)) {
      const segments = alignWordReading(q.transferWord,r,kanjiMap);
      const matches = segments.filter(a => a.char === ch && a.matched && a.baseReading &&
        (a.tier < 3 || (a.type !== 'нанори' && ownReading(q.transferWord,q.wordReading,r,dict))));
      if (matches.length === 1) accepted.add(katakanaToHiragana(matches[0].matched));
    }
    q.acceptedReadings = [...accepted];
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

// The spelling alone can represent several dictionary entries. A reading
// of a different entry is valid, but does not establish recall of this one.
export function checkReading(q, input, dict) {
  const typed = normalizeHiraganaAnswer(input);
  if (!typed) return 'wrong';
  if (typed === normalizeHiraganaAnswer(q.correct)) return 'target';
  const transfer = q.type === 'transfer_reading';
  if (transfer && typed === normalizeHiraganaAnswer(q.wordReading)) return 'target';
  const word = transfer ? q.transferWord : q.word;
  const primary = transfer ? q.wordReading : q.correct;
  if (q.acceptedReadings?.some(r => normalizeHiraganaAnswer(r) === typed) ||
      (transfer && !q.wholeOnly && ownKanjiReadings(word, primary, q.ch, dict).includes(typed)) ||
      collectAcceptedReadings(word, primary, dict).includes(typed)) return 'alternate';
  return 'wrong';
}

export function readingCue(card, dict) {
  if (collectAcceptedReadings(card.surface, card.reading, dict).length < 2) return '';
  const gloss = (card.ru || '').replace(/^\s*\d+\)\s*/, '').split(/[;（(]/)[0].trim();
  if (gloss && /[а-яёa-z]/i.test(gloss) && !/[ぁ-ヿ]/.test(gloss)) return gloss.slice(0,80);
  return 'Возможны разные чтения';
}

export function automaticReadingWarning(tok,dict) {
  if (tok.author || tok.reviewSense || !hasKanji(tok.s)) return '';
  if (tok.uncertain || !tok.r) return 'Чтение требует проверки';
  if (!tok.b && collectAcceptedReadings(tok.s,tok.r,dict).length > 1)
    return 'Есть несколько чтений. Здесь вариант выбран автоматически.';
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

// A second reading written by hand in our own article (ru-core-overrides or sceneEntries):
// 七人 is ななにん or しちにん; 十歳 is じゅっさい or じっさい.
const ownReading = (word,primary,r,dict) => {
  const p = normalizeHiraganaAnswer(primary);
  return getDictEntriesByWord(word,dict).some(e =>
    (e.ownRa || e.id?.startsWith('ov-')) && e.k?.includes(word) && e.ra?.length &&
    [e.r,...e.ra].map(normalizeHiraganaAnswer).includes(p) &&
    [e.r,...e.ra].map(normalizeHiraganaAnswer).includes(r));
};

// Readings of one highlighted kanji backed by an approved whole-word reading in our own article.
function ownKanjiReadings(word,primary,ch,dict) {
  if (!word || !primary || !ch || !dict?.kanjiMap) return [];
  const out = new Set();
  for (const r of collectAcceptedReadings(word,primary,dict)) {
    if (!ownReading(word,primary,r,dict)) continue;
    const matches = alignWordReading(word,r,dict.kanjiMap)
      .filter(a => a.char === ch && a.matched && a.baseReading && a.type !== 'нанори');
    if (matches.length === 1) out.add(katakanaToHiragana(matches[0].matched));
  }
  return [...out];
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
    if (!seg?.char || !seg.baseReading) continue;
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
  const inPhrase = new Set(); // Words met only inside expressions so far.
  const considerWord = (word, rawReading, rawEntry, {sense:sceneSense,phraseHint} = {}) => {
    if (!word || !PURE_KANJI_2_4_RE.test(word) || (byWord.has(word) && !(inPhrase.has(word) && sceneSense))) return;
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

    const ev = studyEvidence(word,read,dict);
    if (!ev) return;
    const wordMeaning = briefSense(sceneSense ?? selectedSense(null,primaryEntry));
    const targetHitCount = chars.filter((c) => targetSet.has(c)).length;
    if (targetSet.size > 0 && targetHitCount === 0) return;

    if (byWord.has(word) && byWord.get(word).reading!==read) return;
    if (phraseHint) inPhrase.add(word);
    else inPhrase.delete(word);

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
        considerWord(surf, tok.r || entry?.r || '', entry,
          quizSense(tok,entry,paragraphs[i],paragraphs[i].t.indexOf(tok),dict));
      } else {
        // Handle katakana+kanji nouns such as ラノア魔法大学 -> 魔法大学 if listed cleanly in dictionary
        const matches = surf.match(/[\u4E00-\u9FFF\u3400-\u4DBF]{2,4}/g) || [];
        for (const sub of matches) {
          const hitEntry = getDictEntriesByWord(sub, dict).find((e) => e.k?.includes(sub) && cleanCompoundGloss(e));
          if (!hitEntry || !tok.r) continue;
          const [before,after] = surf.split(sub);
          if (hasKanji(before) || hasKanji(after) ||
              katakanaToHiragana(before + hitEntry.r + after) !== katakanaToHiragana(tok.r)) continue;
          considerWord(sub, hitEntry.r, hitEntry);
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
      if (!spokenForm(e,w,e.r,dict)) continue;

      const chars = [...w];
      if (new Set(chars).size < 2 || w.includes('々')) continue;
      if (!chars.every((c) => exposed.has(c))) continue;
      if (activeSet.size && !chars.some((c) => activeSet.has(c))) continue;

      const wordMeaning = briefSense(selectedSense(null,e));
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
      const jlptBoost = e.j >= 4 ? 65 : (e.j === 3 ? 50 : (e.j === 2 ? 32 : 10));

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

function makeCompoundTypingQuestion({ comp, origin = 'novel' }) {
  const isSynth = origin === 'synthesis';
  const sourceLabel = isSynth ? 'Внешнее слово' : 'Из этой части';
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
    sourceOrigin: isSynth ? 'external' : 'part',
    sourceLabel,
    formBadge: isSynth ? 'Внешнее слово · синтез' : 'Из этой части · целиком',
    promptLabel: isSynth
      ? 'Новое слово из изученных кандзи — напишите полное чтение хираганой'
      : 'Напишите полное чтение сочетания из главы на хирагане',
    wordReading: comp.reading,
    correct: comp.reading,
    acceptedReadings: comp.acceptedReadings,
    wordMeaning: comp.wordMeaning,
    kanjiBreakdown: comp.kanjiBreakdown,
    options: []
  };
}

function makeCompoundMeaningQuestion({ comp, dict, seed = '' }) {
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
    options: [],
    kanjiBreakdown: comp.kanjiBreakdown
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
 * and independent recall prompts.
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
  const reviewQuota = Number(settings.reviewQuota ?? 3);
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
    const skippedHere = st?.pending && !st.openedOn && st.firstChapterId === chapter.id && st.firstPartStart === part.start;
    if (st?.status === 'known' || st?.status === 'ignore' || (!skippedHere && (st?.nextReviewAt || st?.pending))) continue;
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

  const allowExternal = settings.includeExternalInCheckpoint ?? !settings.checkpointOnly;
  const bundleChIdx = currentChIdx >= 0 ? currentChIdx : 999;
  const maxPara = currentChIdx >= 0 ? partStart : Infinity;
  const policy = reviewPolicy(dict,settings,bundleChIdx,maxPara,allowExternal,now,kanjiStates);
  const reviewItems = [];
  if (kanjiStates && reviewQuota > 0) {
    const pool = [];
    for (const st of kanjiStates.values()) {
      if (!st?.ch || targetSet.has(st.ch) || !kanjiMap[st.ch]) continue;
      if (st.status !== 'learning' && st.status !== 'known') continue;
      if (st.manualKnown && (!st.nextReviewAt || now < st.nextReviewAt)) continue;
      if (!hasAppearedBeforePart(st.ch, st) || !policy.available(st)) continue;

      if (st.pending && !st.reps && st.firstChapterId === chapter?.id && st.firstPartStart >= partStart) continue;
      const testedRecentlySameStep = st.lastTestedStep !== undefined && st.lastTestedStep >= studyStep;
      const stepDue = st.nextReviewStep != null
        ? studyStep >= st.nextReviewStep
        : (!st.nextReviewAt && st.reps > 0); // migrate v10 passed kanji seamlessly into review loop!
      const timeDue = Boolean(st.nextReviewAt && now >= st.nextReviewAt);
      const isLearning = st.status === 'learning' && !testedRecentlySameStep && (!st.nextReviewAt || stepDue || timeDue);

      if (!isLearning && !stepDue && !timeDue) continue;

      const crossChapter = Boolean(st.firstChapterId && chapter?.id && st.firstChapterId !== chapter.id);
      const stepOverdue = st.nextReviewStep !== undefined ? Math.max(0, studyStep - st.nextReviewStep) : 2;
      const daysSince = (now - (st.updatedAt || st.lastReviewedAt || 0)) / 86400000;
      const ageBonus = daysSince >= 5 ? 70 : (daysSince >= 0.75 ? 40 : 0);
      const overdueDays = st.nextReviewAt ? Math.max(0, (now - st.nextReviewAt) / 86400000) : 0;
      const sc =
        (st.openReviews?.length ? 300 : 0) + (st.pending ? 135 : isLearning ? 120 : 40) +
        ageBonus + Math.min(60, Math.floor(overdueDays * 10)) +
        ((st.lapses || 0) * 18) +
        (crossChapter ? 45 : 0) +
        Math.min(60, stepOverdue * 12) +
        (timeDue ? 25 : 0) -
        ((st.srsBox || 0) * 4);

      // Yesterday's words come first. Older ones return when the text brings them back.
      const open = policy.retryFor(st);
      const due = open?.due || st.nextReviewAt || 0;
      const age = due ? Math.max(0,Math.floor((now - due) / 86400000)) : 0;
      const inText = occMap.has(st.ch);
      if (age >= 7 && !inText) continue;
      const group = age >= 7 ? 2 : open?.opened ? 1 : open ? 0 : inText ? 2 : 3;
      pool.push({ ch: st.ch, st, sc, crossChapter, age, group });
    }
    const groups = [0,1,2,3].map(g => pool.filter(x => x.group === g).sort((a,b) =>
      g < 2 ? a.age - b.age || (a.st.lapses || 0) - (b.st.lapses || 0) || b.sc - a.sc : b.sc - a.sc));
    // Missed, opened, missed, met again in this part. Empty groups give up their turn.
    for (let i=0; reviewItems.length < reviewQuota && groups.slice(0,3).some(g=>g.length); i++) {
      const next = groups[[0,1,0,2][i % 4]].shift();
      if (next) reviewItems.push(next);
    }
    reviewItems.push(...groups[3].slice(0, reviewQuota - reviewItems.length));
  }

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
      fullForms: true,
      allowExternal, policy,
      maxPara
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
    const needTwoCards = st.lastSkill === 'reading' || st.retrySkill === 'meaning' || st.status === 'learning' || (st.srsBox || 0) <= 1;

    const cards = buildKanjiCardBundle({
      ch,
      occ: null,
      dict,
      currentChIdx: bundleChIdx,
      familiarKanjiSet, previous:st,
      seed: `${seed}:rev`,
      sourceTag: 'srs',
      reviewLabel,
      fullForms: needTwoCards,
      allowExternal, policy,
      maxPara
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
  const groups = [];

  if (settings.enableCompoundTyping !== false && (targetItems.length > 0 || reviewItems.length > 0)) {
    const allCompounds = extractPartCompounds(chapter, part, dict, targetSet);
    for (const comp of allCompounds) groups.push(makeCompoundTypingQuestion({comp}));
    const novelCompounds = allCompounds.slice(0,3);
    for (let idx = 0; idx < novelCompounds.length; idx++) {
      const card = makeCompoundTypingQuestion({ comp: novelCompounds[idx], origin: 'novel' });
      if (idx === 0) wave2.push(card);
      else wave3.push(card);
      compoundTypingCount++;
    }

    const reviewSet = new Set(reviewItems.map((x) => x.ch));
    const synthPool = (!allowExternal || settings.checkpointOnly) ? [] : findSynthesisCompounds({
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

  // Bind an actual occurrence to current-part questions, including embedded compounds.
  for (const q of [...groups,...wave1,...wave2,...wave3]) {
    if (currentChIdx < 0 || q.sourceOrigin !== 'part' || q.source === 'srs') continue;
    const word = q.word || q.transferWord;
    for (let p=partStart; p<(part?.end ?? chapter.paragraphs.length); p++) {
      const matches = chapter.paragraphs[p]?.t.some(t=>{
        if (!word || t.uncertain || !t.s.includes(word)) return false;
        const [before,after] = t.s.split(word);
        const reading = t.r || (t.d && dict.getEntry(t.d)?.r);
        return reading && katakanaToHiragana(reading) === katakanaToHiragana(before + (q.wordReading || q.transferReading) + after);
      });
      if (matches) {
        q.partSource = {chapter:currentChIdx,p};
        break;
      }
    }
  }
  return {
    chapterId: chapter?.id || '',
    partChars: part ? partLength(chapter.paragraphs,part) : 0,
    merged: Boolean(part?.merged),
    targetKanji: targetItems.map((x) => x.ch),
    reviewKanji: reviewItems.map((x) => x.ch),
    dueSrsKanji: reviewItems.map((x) => x.ch),
    compoundTypingCount,
    synthesisCount,
    synthesisWords,
    groups,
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

  const allowExternal = settings?.includeExternalInCheckpoint !== undefined
    ? Boolean(settings.includeExternalInCheckpoint)
    : true;
  const manifestChapters = dict?.manifest?.chapters || dict?.novelHistory?.chapters || [];
  let maxReadChIdx = settings?.lastChapterId ? manifestChapters.findIndex((c) => c.id === settings.lastChapterId) : -1;
  for (const st of kanjiStates?.values?.() || []) {
    if (!st?.firstChapterId) continue;
    const idx = manifestChapters.findIndex((c) => c.id === st.firstChapterId);
    if (idx > maxReadChIdx) maxReadChIdx = idx;
  }
  const srsChIdx = maxReadChIdx >= 0 ? maxReadChIdx : 999;
  const srsMaxPara = typeof settings?.maxReadPara === 'number' ? settings.maxReadPara : Infinity;
  const policy = reviewPolicy(dict,settings,srsChIdx,srsMaxPara,allowExternal,now,kanjiStates,true);

  const pool = [];
  for (const st of kanjiStates?.values?.() || []) {
    if (!st?.ch || !kanjiMap[st.ch]) continue;
    const index = studyIndex(dict);
    if (index && !index.byChar.has(st.ch) &&
        (!allowExternal || !(dict.kanjiToEntries?.get(st.ch) || []).some(e=>e.k[0]?.length>=2 && e.k[0].length<=4 &&
          spokenForm(e,e.k[0],e.r,dict)))) continue;
    if (st.status !== 'learning' && st.status !== 'known') continue;
    if (st.manualKnown && (!st.nextReviewAt || st.nextReviewAt > now)) continue;
    const isDueTime = !st.nextReviewAt || st.nextReviewAt <= now;
    const isDueStep = st.nextReviewStep != null && studyStep >= st.nextReviewStep;
    if ((!isDueTime && !isDueStep) || !policy.available(st)) continue;

    const daysSince = (now - (st.updatedAt || st.lastReviewedAt || 0)) / 86400000;
    const ageBonus = daysSince >= 5 ? 70 : (daysSince >= 0.75 ? 40 : 0);
    const sc =
      (st.openReviews?.length ? 300 : 0) + (st.pending ? 115 : st.status === 'learning' ? 100 : 40) +
      ageBonus + ((st.lapses || 0) * 15) +
      (isDueTime || isDueStep ? 50 : 0) -
      (st.srsBox || 0) * 5;
    pool.push({ ch: st.ch, sc, updatedAt: st.updatedAt || 0 });
  }

  pool.sort((a, b) => b.sc - a.sc || a.updatedAt - b.updatedAt);
  const picked = [];
  const seed = `srs:${Math.floor(now / 60000)}`;
  const wave1 = [];
  const wave2 = [];
  const wave3 = [];

  for (const item of pool) {
    if (picked.length >= limit) break;
    const cards = buildKanjiCardBundle({
      ch: item.ch,
      occ: null,
      dict,
      currentChIdx: srsChIdx,
      familiarKanjiSet, previous:kanjiStates.get(item.ch),
      seed,
      sourceTag:'srs',
      reviewLabel:'🔁 SRS',
      fullForms:true,
      allowExternal,
      policy, maxPara: srsMaxPara
    });
    if (!cards.length) continue;
    picked.push(item);
    for (const c of cards) {
      if (c.stage === 1) wave1.push(c);
      else if (c.stage === 2) wave2.push(c);
      else wave3.push(c);
    }
  }

  if (allowExternal && settings?.enableCompoundTyping !== false && picked.length >= 2) {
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
      currentChIdx: srsChIdx,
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
