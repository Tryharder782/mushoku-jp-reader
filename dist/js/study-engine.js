import { extractKanjiChars, hasKanji, katakanaToHiragana, alignWordReading } from './jp-analyzer.js';
import { formatRuGloss } from './context-helper.js';

const SCENE_DIVIDER_RE = /^[\s\u3000―—─\-=＝*＊・◆◇■□●○※]+$/;
const INTERVAL_DAYS = [0, 1, 3, 7, 14, 30, 60];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Returns true if kanji is a practical learning target:
 * excludes basic N5/N4 by default, keeps N3/N2/N1, Joyo (grade 1-8), or top-2000 freq.
 * Archaic/hyougai/rare kanji return false so they don't bloat quizzes unless user starred them.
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
  if (isSceneDividerPara(nextPara)) return -20; // keep divider at the end of current part, not top of next

  const prevTxt = getParagraphPlainText(prevPara).trim();
  const nextTxt = getParagraphPlainText(nextPara).trim();
  const prevIsDialogue = prevTxt.startsWith('「') || prevTxt.startsWith('『');
  const nextIsDialogue = nextTxt.startsWith('「') || nextTxt.startsWith('『');

  if (prevIsDialogue && !nextIsDialogue) return 50; // dialogue ended, back to narration
  if (!prevIsDialogue && !nextIsDialogue) return 35; // narration break
  if (!prevIsDialogue && nextIsDialogue) return 20; // narration into new dialogue
  return 0; // mid-dialogue exchange
}

/**
 * Deterministically partitions a chapter into bite-sized reading parts at natural boundaries.
 * Does NOT depend on mutable user mastery state so part boundaries stay stable while studying.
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
    const partAllPractical = new Set();
    const partRare = new Set();

    let chosenCut = total;
    for (let i = partStart; i < total; i++) {
      const txt = getParagraphPlainText(paragraphs[i]);
      for (const kch of extractKanjiChars(txt)) {
        if (isPracticalKanji(kch, kanjiMap, { minExcludeJlpt })) {
          partAllPractical.add(kch);
          if (!seenInChapter.has(kch)) partNewPractical.add(kch);
        } else {
          const info = kanjiMap?.[kch];
          if (!info?.j || info.j < minExcludeJlpt) partRare.add(kch);
        }
      }

      const len = i - partStart + 1;
      const remaining = total - (i + 1);
      if (remaining < minTailParas) continue;

      const hitTarget = len >= minParas && partNewPractical.size >= targetNewKanji;
      const hitMax = len >= maxParas;
      if (hitTarget || hitMax) {
        let bestCut = i + 1;
        let bestScore = scoreBreakBoundary(paragraphs, bestCut) - 0;
        const maxProbe = Math.min(total - minTailParas, i + 1 + lookahead);
        for (let probe = i + 1; probe <= maxProbe; probe++) {
          const distPenalty = (probe - (i + 1)) * 1.5;
          const sc = scoreBreakBoundary(paragraphs, probe) - distPenalty;
          if (sc > bestScore) {
            bestScore = sc;
            bestCut = probe;
          }
        }
        chosenCut = bestCut;
        break;
      }
    }

    // Recompute exact sets cleanly up to chosenCut (since lookahead may have extended part by a few paragraphs)
    const finalNewPractical = [];
    const finalNewSet = new Set();
    const finalAllPractical = [];
    const finalAllSet = new Set();
    const finalRareSet = new Set();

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
        } else {
          const info = kanjiMap?.[kch];
          if (!info?.j || info.j < minExcludeJlpt) finalRareSet.add(kch);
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
      rareKanjiCount: finalRareSet.size
    });

    partStart = chosenCut;
  }

  return parts;
}

/**
 * Extracts how each kanji appeared inside a reading part [part.start, part.end)
 * so we know which words were just read and which readings appeared.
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
      const surface = tok.b || tok.s || '';
      if (!hasKanji(surface)) continue;

      const entry = tok.d ? dict?.getEntry?.(tok.d) : null;
      const wordForm = entry?.k?.[0] || surface;
      const wordRead = entry?.r || tok.r || '';
      const aligned = (hasKanji(wordForm) && wordRead)
        ? alignWordReading(wordForm, wordRead, dict?.kanjiMap)
        : [];
      const readByChar = new Map();
      for (const a of aligned) {
        if (a.char && !readByChar.has(a.char)) {
          readByChar.set(a.char, katakanaToHiragana(a.baseReading || a.matched || ''));
        }
      }

      const isDaily = entry ? (entry.reg === 'daily' || entry.reg === 'colloquial' || entry.reg === 'business') : false;
      const chars = extractKanjiChars(wordForm);
      for (const ch of chars) {
        let rec = occMap.get(ch);
        if (!rec) {
          rec = {
            ch,
            count: 0,
            seenWords: new Set(),
            sampleWord: '',
            sampleReading: '',
            sampleDictId: '',
            activeKanjiReading: '',
            isDaily: false
          };
          occMap.set(ch, rec);
        }
        rec.count++;
        rec.seenWords.add(wordForm);
        rec.seenWords.add(tok.s);
        if (isDaily) rec.isDaily = true;
        if (!rec.sampleWord || (!rec.sampleDictId && entry)) {
          rec.sampleWord = wordForm;
          rec.sampleReading = wordRead;
          rec.sampleDictId = entry?.id || '';
          rec.activeKanjiReading = readByChar.get(ch) || '';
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

function pickMeaningDistractors(targetCh, correctMeaning, kanjiMap, seed) {
  const targetK = kanjiMap?.[targetCh];
  const targetJlpt = targetK?.j || 0;
  const poolSame = [];
  const poolOther = [];

  for (const [ch, k] of Object.entries(kanjiMap || {})) {
    if (ch === targetCh || !k?.ru?.length) continue;
    if (!isPracticalKanji(ch, kanjiMap, { minExcludeJlpt: 5 })) continue;
    const m = conciseKanjiMeaning(k);
    if (!m || meaningsOverlap(m, correctMeaning)) continue;
    if (targetJlpt && k.j === targetJlpt) poolSame.push(m);
    else poolOther.push(m);
  }

  const ordered = [
    ...deterministicShuffle(poolSame, `${seed}:${targetCh}:same`),
    ...deterministicShuffle(poolOther, `${seed}:${targetCh}:oth`)
  ];
  const chosen = [];
  for (const m of ordered) {
    if (chosen.some((x) => meaningsOverlap(x, m))) continue;
    chosen.push(m);
    if (chosen.length >= 3) break;
  }
  const fallbacks = ['движение', 'решение', 'граница', 'сила', 'время', 'защита'];
  for (const fb of fallbacks) {
    if (chosen.length >= 3) break;
    if (!meaningsOverlap(fb, correctMeaning) && !chosen.some((x) => meaningsOverlap(x, fb))) {
      chosen.push(fb);
    }
  }
  return deterministicShuffle([correctMeaning, ...chosen.slice(0, 3)], `${seed}:${targetCh}:opt`);
}

function pickReadingDistractors(targetCh, correctReading, kanjiMap, seed) {
  const kInfo = kanjiMap?.[targetCh];
  const forbidden = getAllValidHiraganaReadings(kInfo);
  forbidden.add(correctReading);

  const sameLen = [];
  const nearLen = [];
  const seen = new Set();

  for (const [ch, k] of Object.entries(kanjiMap || {})) {
    if (ch === targetCh || !k) continue;
    if (!isPracticalKanji(ch, kanjiMap, { minExcludeJlpt: 5 })) continue;
    const candidates = [...(k.on || []), ...(k.kun || [])];
    for (const item of candidates) {
      const tier = typeof item === 'string' ? 2 : (item.t || 2);
      if (tier > 2) continue;
      const rawR = typeof item === 'string' ? item : item.r;
      const h = katakanaToHiragana(String(rawR || '').replace(/^-|-$/g, '').split('.')[0]);
      if (!h || !/^[ぁ-ゖ]+$/.test(h) || forbidden.has(h) || seen.has(h)) continue;
      seen.add(h);
      const diff = Math.abs(h.length - correctReading.length);
      if (diff === 0) sameLen.push(h);
      else if (diff === 1 && h.length >= 1 && h.length <= 4) nearLen.push(h);
      if (sameLen.length >= 120) break;
    }
    if (sameLen.length >= 120) break;
  }

  const ordered = [
    ...deterministicShuffle(sameLen, `${seed}:${targetCh}:rl0`),
    ...deterministicShuffle(nearLen, `${seed}:${targetCh}:rl1`)
  ];
  const chosen = [];
  for (const r of ordered) {
    if (!chosen.includes(r)) chosen.push(r);
    if (chosen.length >= 3) break;
  }
  const moras = ['かい', 'せい', 'こう', 'たい', 'しん', 'けん', 'ほう', 'りょう'];
  for (const fb of moras) {
    if (chosen.length >= 3) break;
    if (!forbidden.has(fb) && !chosen.includes(fb)) chosen.push(fb);
  }
  return deterministicShuffle([correctReading, ...chosen.slice(0, 3)], `${seed}:${targetCh}:ropt`);
}

/**
 * Finds a DIFFERENT common/JLPT compound word containing `ch` (not seen in current part!)
 * to break story context-guessing and test genuine kanji transfer recognition.
 */
export function findTransferWordForKanji(ch, dict, seenWords = new Set(), preferredReading = '') {
  const kanjiMap = dict?.kanjiMap || {};
  if (!dict?.kanjiToEntries?.size && dict?.entries?.length && typeof dict.buildKanjiIndex === 'function') {
    dict.buildKanjiIndex();
  }
  const pool = dict?.kanjiToEntries?.get?.(ch) || [];
  const normPref = katakanaToHiragana(preferredReading || '').replace(/^-|-$/g, '').split('.')[0];
  const candidates = [];

  for (const e of pool) {
    if (!e?.ru?.length || e.reg === 'archaic' || (!e.c && !e.j)) continue;
    const surf = e.k?.[0];
    if (!surf || seenWords.has(surf)) continue;
    const chars = [...surf];
    if (chars.length < 2 || chars.length > 4) continue;
    if (surf.includes('々')) continue;

    const aligned = alignWordReading(surf, e.r, kanjiMap);
    const kChars = extractKanjiChars(surf);
    if (aligned.length !== kChars.length) continue;

    const hit = aligned.find((a) => a.char === ch && a.matched && a.baseReading !== null && a.type !== 'составное');
    if (!hit) continue;

    const matchedHira = katakanaToHiragana(hit.matched);
    if (!matchedHira || !/^[ぁ-ゖ]+$/.test(matchedHira)) continue;

    const sameRead = Boolean(normPref && (matchedHira === normPref || katakanaToHiragana(hit.baseReading || '') === normPref));
    const sc =
      (sameRead ? 80 : 0) +
      (hit.tier === 1 ? 30 : (hit.tier === 2 ? 12 : 0)) +
      (e.c ? 25 : 0) +
      (e.j ? e.j * 4 : 0) +
      (chars.length === 2 ? 16 : 6) -
      (e.reg === 'literary' ? 12 : 0);

    candidates.push({
      id: e.id,
      surface: surf,
      wordReading: e.r,
      meaningRu: formatRuGloss(e.ru[0]).split(/[;]/)[0].trim().slice(0, 72),
      targetReading: matchedHira,
      readingType: hit.type || '',
      sameRead,
      score: sc
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function buildKanjiQuestions({ ch, occ, dict, seed, twoStage = true }) {
  const kInfo = dict?.kanjiMap?.[ch];
  if (!kInfo) return [];
  const meaning = conciseKanjiMeaning(kInfo);
  const questions = [];

  // Stage 1: Transfer-Word Reading (no furigana, unseen compound!) or Isolated Reading fallback
  const seenWords = occ?.seenWords || new Set();
  const transfer = findTransferWordForKanji(ch, dict, seenWords, occ?.activeKanjiReading || '');

  if (transfer) {
    questions.push({
      id: `${ch}:tr`,
      ch,
      stage: 1,
      type: 'transfer_reading',
      promptLabel: 'Прочитайте кандзи в ДРУГОМ слове (без опоры на сюжет)',
      transferWord: transfer.surface,
      wordReading: transfer.wordReading,
      wordMeaning: transfer.meaningRu,
      correct: transfer.targetReading,
      options: pickReadingDistractors(ch, transfer.targetReading, dict.kanjiMap, `${seed}:tr`),
      kanjiMeaning: meaning,
      sampleWord: occ?.sampleWord || '',
      sampleReading: occ?.sampleReading || ''
    });
  } else {
    const fallbackRaw = occ?.activeKanjiReading
      || kInfo.on?.[0]?.r
      || kInfo.kun?.[0]?.r
      || '';
    const cleanFallback = katakanaToHiragana(String(fallbackRaw).replace(/^-|-$/g, '').split('.')[0]);
    if (cleanFallback && /^[ぁ-ゖ]+$/.test(cleanFallback)) {
      questions.push({
        id: `${ch}:ir`,
        ch,
        stage: 1,
        type: 'isolated_reading',
        promptLabel: 'Выберите основное чтение этого кандзи (вне текста)',
        correct: cleanFallback,
        options: pickReadingDistractors(ch, cleanFallback, dict.kanjiMap, `${seed}:ir`),
        kanjiMeaning: meaning,
        sampleWord: occ?.sampleWord || '',
        sampleReading: occ?.sampleReading || ''
      });
    }
  }

  // Stage 2: Isolated Bare-Kanji Meaning (when twoStage and Russian meaning exists)
  if ((twoStage || !questions.length) && meaning) {
    questions.push({
      id: `${ch}:mn`,
      ch,
      stage: twoStage ? 2 : 1,
      type: 'meaning',
      promptLabel: 'Вспомните значение изолированного кандзи',
      correct: meaning,
      options: pickMeaningDistractors(ch, meaning, dict.kanjiMap, `${seed}:mn`),
      kanjiMeaning: meaning,
      sampleWord: occ?.sampleWord || '',
      sampleReading: occ?.sampleReading || '',
      transferWord: transfer?.surface || '',
      transferReading: transfer?.wordReading || '',
      transferMeaning: transfer?.meaningRu || ''
    });
  }

  return questions;
}

/**
 * Builds an active-recall quiz deck for the end of a reading part + up to 2 due SRS review kanji.
 */
export function buildPartQuizDeck({ chapter, part, dict, kanjiStates, settings = {}, now = Date.now() }) {
  const maxKanji = Number(settings.quizSize || 8);
  const kanjiMap = dict?.kanjiMap || {};
  const occMap = extractPartKanjiOccurrences(chapter, part, dict);

  const candidates = [];
  let skippedRareCount = 0;

  for (const [ch, occ] of occMap.entries()) {
    const st = kanjiStates?.get?.(ch);
    if (st?.status === 'known' || st?.status === 'ignore') continue;

    const kInfo = kanjiMap[ch];
    if (!kInfo || (!kInfo.ru?.length && !kInfo.en?.length)) continue;

    const practical = isPracticalKanji(ch, kanjiMap);
    if (!practical && st?.status !== 'learning') {
      if (!kInfo.j || kInfo.j <= 3) skippedRareCount++;
      continue;
    }

    let score = 0;
    if (st?.status === 'learning' || (st?.lapses || 0) > 0) score += 100;
    if (kInfo.j === 3) score += 42;
    else if (kInfo.j === 2) score += 34;
    else if (kInfo.j === 1) score += 22;
    else if (kInfo.g >= 1 && kInfo.g <= 8) score += 16;
    score += Math.min(occ.count, 5) * 6;
    if (occ.isDaily) score += 10;
    if (part?.newPracticalKanji?.includes(ch)) score += 8;

    candidates.push({ ch, occ, score, kInfo });
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosenPart = candidates.slice(0, maxKanji);
  const chosenSet = new Set(chosenPart.map((c) => c.ch));

  // Pull up to 2 overdue SRS kanji from previous parts/chapters
  const dueSrs = [];
  if (kanjiStates) {
    const duePool = [];
    for (const st of kanjiStates.values()) {
      if (!st?.ch || chosenSet.has(st.ch)) continue;
      if (st.status !== 'known' && st.status !== 'learning') continue;
      if (st.nextReviewAt && st.nextReviewAt <= now && kanjiMap[st.ch]) {
        duePool.push({ st, overdue: now - st.nextReviewAt });
      }
    }
    duePool.sort((a, b) => b.overdue - a.overdue);
    dueSrs.push(...duePool.slice(0, 2).map((x) => x.st.ch));
  }

  const seed = `${chapter?.id || 'ch'}:${part?.index ?? 0}`;
  const stage1 = [];
  const stage2 = [];

  for (const item of chosenPart) {
    const qs = buildKanjiQuestions({ ch: item.ch, occ: item.occ, dict, seed, twoStage: true });
    for (const q of qs) {
      q.source = 'part';
      if (q.stage === 1) stage1.push(q);
      else stage2.push(q);
    }
  }
  for (const srsCh of dueSrs) {
    const qs = buildKanjiQuestions({ ch: srsCh, occ: null, dict, seed: `${seed}:srs`, twoStage: false });
    if (qs[0]) {
      qs[0].source = 'srs';
      stage1.push(qs[0]);
    }
  }

  const questions = [
    ...deterministicShuffle(stage1, `${seed}:s1`),
    ...deterministicShuffle(stage2, `${seed}:s2`)
  ];

  return {
    targetKanji: chosenPart.map((x) => x.ch),
    dueSrsKanji: dueSrs,
    allCandidateCount: candidates.length,
    skippedRareCount,
    occMap,
    questions
  };
}

/**
 * Builds a context-free SRS review deck from overdue or 'learning' kanji in user's progress.
 */
export function buildSrsReviewDeck({ dict, kanjiStates, limit = 10, now = Date.now() }) {
  const kanjiMap = dict?.kanjiMap || {};
  const pool = [];

  for (const st of kanjiStates?.values?.() || []) {
    if (!st?.ch || !kanjiMap[st.ch]) continue;
    if (st.status !== 'learning' && st.status !== 'known') continue;
    const isDue = !st.nextReviewAt || st.nextReviewAt <= now;
    if (st.status === 'known' && !isDue) continue;

    const score =
      (st.status === 'learning' ? 100 : 40) +
      ((st.lapses || 0) * 15) +
      (isDue ? 50 : 0) -
      (st.srsBox || 0) * 5;
    pool.push({ ch: st.ch, score, updatedAt: st.updatedAt || 0 });
  }

  pool.sort((a, b) => b.score - a.score || a.updatedAt - b.updatedAt);
  const picked = pool.slice(0, limit);
  const seed = `srs:${Math.floor(now / 60000)}`;
  const stage1 = [];
  const stage2 = [];

  for (const item of picked) {
    const qs = buildKanjiQuestions({ ch: item.ch, occ: null, dict, seed, twoStage: true });
    for (const q of qs) {
      q.source = 'srs';
      if (q.stage === 1) stage1.push(q);
      else stage2.push(q);
    }
  }

  return {
    targetKanji: picked.map((x) => x.ch),
    questions: [...deterministicShuffle(stage1, seed), ...deterministicShuffle(stage2, seed)]
  };
}

/**
 * Updates Leitner / SM-2 interval schedule for a kanji after quiz completion.
 */
export function applyKanjiSrsResult(prevState, { cleanPass, autoKnown = true, now = Date.now() }) {
  const ch = prevState?.ch;
  if (cleanPass) {
    const nextBox = Math.min((prevState?.srsBox || 0) + 1, INTERVAL_DAYS.length - 1);
    const intervalMs = INTERVAL_DAYS[nextBox] * DAY_MS;
    return {
      ch,
      status: autoKnown ? 'known' : (prevState?.status || 'learning'),
      srsBox: nextBox,
      nextReviewAt: now + intervalMs,
      reps: (prevState?.reps || 0) + 1,
      lapses: prevState?.lapses || 0,
      updatedAt: now
    };
  }
  return {
    ch,
    status: 'learning',
    srsBox: 0,
    nextReviewAt: now + 12 * 3600 * 1000,
    reps: prevState?.reps || 0,
    lapses: (prevState?.lapses || 0) + 1,
    updatedAt: now
  };
}
