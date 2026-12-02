import { deconjugate } from './deconjugate.js';

// Shared Japanese linguistic analysis utilities (Node build & Browser offline EPUB/TXT import)

export const KANJI_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3005]/;
export const KANJI_GLOBAL_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u3005]/g;
export const HIRAGANA_RE = /^[\u3041-\u309Fー]+$/;
export const KATAKANA_RE = /^[\u30A1-\u30FFー]+$/;
export const KANA_ONLY_RE = /^[\u3041-\u309F\u30A1-\u30FFー]+$/;
export const PUNCT_RE = /^[\s\u3000、。！？「」『』（）()［］\[\]…‥・―—〜～,.!?：:；;'"＂＇*＊※●○◎◆◇★☆]+$/;

export function katakanaToHiragana(str) {
  if (!str) return '';
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x30a1 && code <= 0x30f6) {
      out += String.fromCharCode(code - 0x60);
    } else {
      out += str[i];
    }
  }
  return out;
}

export function hiraganaToKatakana(str) {
  if (!str) return '';
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x3041 && code <= 0x3096) {
      out += String.fromCharCode(code + 0x60);
    } else {
      out += str[i];
    }
  }
  return out;
}

export function hasKanji(str) {
  return KANJI_RE.test(str || '');
}

export function extractKanjiChars(str) {
  if (!str) return [];
  const out = [];
  for (const ch of str) {
    if (KANJI_RE.test(ch) && ch !== '々') out.push(ch);
  }
  return out;
}

/**
 * Compiles idiom pattern list into RegExp objects once.
 * @param {Array} idiomsDb
 */
export function compileIdiomMatchers(idiomsDb) {
  const compiled = [];
  for (let idx = 0; idx < idiomsDb.length; idx++) {
    const item = idiomsDb[idx];
    if (!item.pattern) continue;
    try {
      const re = new RegExp(item.pattern, 'g');
      compiled.push({ idx, item, re });
    } catch {
      // Ignore malformed patterns safely
    }
  }
  return compiled;
}

/**
 * Detects non-overlapping idioms/set expressions inside a paragraph string.
 * Curated idioms (lower idx / curated:true) take priority over auto-extracted JMdict ones.
 */
export function detectIdioms(text, compiledIdioms) {
  if (!text || !compiledIdioms?.length) return [];
  const candidates = [];
  for (const entry of compiledIdioms) {
    entry.re.lastIndex = 0;
    let m;
    while ((m = entry.re.exec(text)) !== null) {
      if (!m[0]) break;
      candidates.push({
        start: m.index,
        end: m.index + m[0].length,
        surface: m[0],
        idiomIdx: entry.idx,
        curated: !!entry.item.curated,
        expr: entry.item.expr
      });
    }
  }
  if (!candidates.length) return [];

  // Prefer curated, then longer match, then earlier position
  candidates.sort((a, b) => {
    if (a.curated !== b.curated) return a.curated ? -1 : 1;
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted = [];
  for (const c of candidates) {
    const overlaps = accepted.some((x) => !(c.end <= x.start || c.start >= x.end));
    if (!overlaps) accepted.push(c);
  }
  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

// Rendaku & consonant assimilation helpers for aligning kanji readings inside compound words
const RENDAKU_MAP = {
  'か': 'が', 'き': 'ぎ', 'く': 'ぐ', 'け': 'げ', 'こ': 'ご',
  'さ': 'ざ', 'し': 'じ', 'す': 'ず', 'せ': 'ぜ', 'そ': 'ぞ',
  'た': 'だ', 'ち': 'ぢ', 'つ': 'づ', 'て': 'で', 'と': 'ど',
  'は': 'ばぱ', 'ひ': 'びぴ', 'ふ': 'ぶぷ', 'へ': 'べぺ', 'ほ': 'ぼぽ'
};

function expandReadingVariants(baseReading) {
  const r = katakanaToHiragana(baseReading.replace(/^-|-$/g, '').split('.')[0]);
  if (!r) return [];
  const variants = new Set([r]);

  // Rendaku on first mora
  const first = r[0];
  if (RENDAKU_MAP[first]) {
    for (const voiced of RENDAKU_MAP[first]) {
      variants.add(voiced + r.slice(1));
    }
  }
  // Sokuon contraction on last mora (つく -> っ, く -> っ, つ -> っ, き -> っ, ち -> っ)
  if (r.length >= 2 && 'くきつち'.includes(r[r.length - 1])) {
    variants.add(r.slice(0, -1) + 'っ');
    for (const v of [...variants]) {
      if (v.length >= 2 && 'くきつち'.includes(v[v.length - 1])) {
        variants.add(v.slice(0, -1) + 'っ');
      }
    }
  }
  return [...variants];
}

/**
 * Aligns a kanji word and its kana reading to individual kanji characters,
 * identifying which reading of each kanji is active and its rarity tier!
 * Returns array of { char, reading, type, tier, tierLabel, okurigana }
 */
export function alignWordReading(kanjiWord, fullReading, kanjiMap) {
  if (!kanjiWord || !fullReading) return [];
  const readingHira = katakanaToHiragana(fullReading);
  const chars = [...kanjiWord];

  // Collect kanji positions + kana segments
  const segs = chars.map((ch, idx) => ({
    ch,
    isKanji: KANJI_RE.test(ch),
    idx
  }));

  // Strip shared trailing okurigana from word & reading first to simplify alignment
  let wEnd = segs.length;
  let rEnd = readingHira.length;
  while (wEnd > 0 && !segs[wEnd - 1].isKanji) {
    const chHira = katakanaToHiragana(segs[wEnd - 1].ch);
    if (rEnd > 0 && readingHira[rEnd - 1] === chHira) {
      wEnd--;
      rEnd--;
    } else {
      break;
    }
  }

  let wStart = 0;
  let rStart = 0;
  while (wStart < wEnd && !segs[wStart].isKanji) {
    const chHira = katakanaToHiragana(segs[wStart].ch);
    if (rStart < rEnd && readingHira[rStart] === chHira) {
      wStart++;
      rStart++;
    } else {
      break;
    }
  }

  const coreSegs = segs.slice(wStart, wEnd);
  const coreReading = readingHira.slice(rStart, rEnd);

  // Backtracking solver matching each kanji in coreSegs against its known readings
  function solve(si, ri, prevChar) {
    if (si === coreSegs.length) {
      return ri === coreReading.length ? [] : null;
    }
    const seg = coreSegs[si];
    if (!seg.isKanji) {
      const chHira = katakanaToHiragana(seg.ch);
      if (coreReading.startsWith(chHira, ri)) {
        const rest = solve(si + 1, ri + chHira.length, seg.ch);
        if (rest) return [{ char: seg.ch, isKanji: false, matched: chHira }, ...rest];
      }
      return null;
    }

    // Iteration mark 々 repeats previous kanji's reading possibilities
    const targetCh = seg.ch === '々' && prevChar ? prevChar : seg.ch;
    const kInfo = kanjiMap?.[targetCh];
    const candidates = [];

    if (kInfo) {
      const addList = (list, type) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
          // item can be string or { r, t } (t: 1=common, 2=medium, 3=rare)
          const rawR = typeof item === 'string' ? item : item.r;
          const tier = typeof item === 'string' ? 2 : (item.t || 2);
          const cleanBase = katakanaToHiragana(rawR.replace(/^-|-$/g, '').split('.')[0]);
          for (const variant of expandReadingVariants(rawR)) {
            if (coreReading.startsWith(variant, ri)) {
              candidates.push({
                char: seg.ch,
                isKanji: true,
                matched: variant,
                baseReading: cleanBase,
                rawReading: rawR,
                type,
                tier,
                score: (tier === 1 ? 10 : tier === 2 ? 5 : 1) + variant.length * 2
              });
            }
          }
        }
      };
      addList(kInfo.on, 'онъёми');
      addList(kInfo.kun, 'кунъёми');
      addList(kInfo.nan, 'нанори');
    }

    // Sort candidates best score first
    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      const rest = solve(si + 1, ri + cand.matched.length, targetCh);
      if (rest) return [cand, ...rest];
    }
    return null;
  }

  const matched = solve(0, 0, null);
  if (matched) {
    return matched.filter((x) => x.isKanji).map((x) => ({
      char: x.char,
      matched: x.matched,
      baseReading: x.baseReading,
      rawReading: x.rawReading,
      type: x.type,
      tier: x.type === 'нанори' ? 3 : x.tier,
      tierLabel: readingTierLabel(x.type === 'нанори' ? 3 : x.tier, x.type)
    }));
  }

  // Fallback when jukujikun / ateji / irregular reading cannot be cleanly split
  const kanjiList = extractKanjiChars(kanjiWord);
  if (kanjiList.length === 1) {
    return [{
      char: kanjiList[0],
      matched: coreReading || readingHira,
      baseReading: coreReading || readingHira,
      rawReading: coreReading || readingHira,
      type: 'особое',
      tier: 3,
      tierLabel: 'Особое / нестандартное (дзюкудзикун/атэдзи)'
    }];
  }
  return kanjiList.map((ch) => ({
    char: ch,
    matched: coreReading || readingHira,
    baseReading: null,
    rawReading: null,
    type: 'составное',
    tier: 3,
    tierLabel: 'Слитное/особое чтение слова (熟字訓)'
  }));
}

export function readingTierLabel(tier, type = '') {
  if (type === 'нанори') return 'Именное чтение (нанори)';
  if (tier === 1) return 'Основное (частое в современном японском)';
  if (tier === 2) return 'Среднее (употребляется в ряде слов)';
  return 'Редкое / книжное чтение';
}

export const REGISTER_META = {
  daily: {
    label: 'Повседневное',
    advice: 'Живое слово: активно используется в обычной речи и книгах — стоит учить.',
    color: 'daily'
  },
  colloquial: {
    label: 'Разговорное',
    advice: 'Живая разговорная речь и диалоги (в официальных письмах не употребляется).',
    color: 'colloquial'
  },
  business: {
    label: 'Деловое / формальное',
    advice: 'Используется в работе, новостях и официальной речи.',
    color: 'business'
  },
  keigo: {
    label: 'Кэйго (вежливое)',
    advice: 'Почтительная или скромная форма речи — важно для понимания иерархии.',
    color: 'keigo'
  },
  literary: {
    label: 'Книжное / литературное',
    advice: 'В быту почти не говорят — встречается в книгах и публицистике; достаточно узнавать.',
    color: 'literary'
  },
  archaic: {
    label: 'Архаизм / устаревшее',
    advice: 'Устаревшая лексика или старинная речь — не нужно учить для разговора.',
    color: 'archaic'
  },
  fantasy: {
    label: 'Фэнтези / термин MT',
    advice: 'Термин мира Mushoku Tensei или фэнтези-лексика.',
    color: 'fantasy'
  },
  idiom: {
    label: 'Идиома (慣用句)',
    advice: 'Устойчивое выражение: смысл не складывается буквально из отдельных слов.',
    color: 'idiom'
  }
};

const GRAMMAR_POS = new Set(['prt', 'aux-v', 'aux', 'ctr', 'pn', 'conj', 'num', 'suf', 'pref', 'int']);

/**
 * Classifies a JMdict entry's practical register for Russian N4-N3 learners.
 */
export function classifyRegister(miscTags = [], fieldTags = [], isCommon = false, jlpt = 0, hasRareKanji = false, hasRareReading = false, posList = []) {
  const misc = new Set(miscTags);
  const field = new Set(fieldTags);
  const isGrammar = posList.some((p) => GRAMMAR_POS.has(p));

  if (!isCommon && jlpt < 3 && (misc.has('arch') || misc.has('obs') || (misc.has('rare') && !isGrammar))) {
    return 'archaic';
  }
  if (misc.has('hon') || misc.has('hum') || misc.has('pol')) {
    return 'keigo';
  }
  if (misc.has('col') || misc.has('sl') || misc.has('fam') || misc.has('chn') || misc.has('male') || misc.has('fem') || misc.has('vulg')) {
    return 'colloquial';
  }
  if (isGrammar) {
    return 'daily';
  }
  if (misc.has('form') || misc.has('lit') || misc.has('poet') || (hasRareKanji && !isCommon) || (hasRareReading && !isCommon)) {
    return 'literary';
  }
  if (field.has('bus') || field.has('law') || field.has('econ') || field.has('pol')) {
    return 'business';
  }
  if (jlpt >= 3 || isCommon) {
    return 'daily';
  }
  if (misc.has('uk')) {
    return isCommon ? 'daily' : 'literary';
  }
  return 'literary';
}

const KANJI_RUN_RE = /([\u4E00-\u9FFF\u3400-\u4DBF\u3005ヶ]+)/;

function splitKanjiRuns(surface) {
  const parts = surface.split(KANJI_RUN_RE).filter(Boolean);
  return parts.map((p) => ({ text: p, isKanji: KANJI_RUN_RE.test(p) }));
}

function alignCoreToSegments(coreSurf, coreRead, kanjiMap) {
  if (!coreSurf) return [];
  if (!coreRead) return [{ text: coreSurf, rt: null }];
  if (!hasKanji(coreSurf)) return [{ text: coreSurf, rt: null }];

  const runs = splitKanjiRuns(coreSurf);
  if (runs.length === 1 && runs[0].isKanji) {
    const kChars = [...coreSurf];
    if (kChars.length === 1) {
      return [{ text: coreSurf, rt: coreRead }];
    }
    const aligned = alignWordReading(coreSurf, coreRead, kanjiMap);
    if (
      aligned.length === kChars.length &&
      aligned.every((a) => a.matched && a.baseReading !== null && a.type !== 'составное') &&
      aligned.map((a) => a.matched).join('') === coreRead
    ) {
      return aligned.map((a) => ({ text: a.char, rt: a.matched }));
    }
    return [{ text: coreSurf, rt: coreRead }];
  }

  // Has internal non-kanji anchor(s), e.g., 取り直 -> と + り + なお
  const midIdx = runs.findIndex((r, idx) => idx > 0 && idx < runs.length - 1 && !r.isKanji);
  if (midIdx > 0) {
    const midKana = katakanaToHiragana(runs[midIdx].text);
    const leftSurf = runs.slice(0, midIdx).map((r) => r.text).join('');
    const rightSurf = runs.slice(midIdx + 1).map((r) => r.text).join('');
    const minLeft = extractKanjiChars(leftSurf).length || 1;
    const minRight = extractKanjiChars(rightSurf).length || 1;
    let searchFrom = minLeft;
    while (searchFrom <= coreRead.length - midKana.length - minRight) {
      const hit = coreRead.indexOf(midKana, searchFrom);
      if (hit < 0) break;
      const leftSegs = alignCoreToSegments(leftSurf, coreRead.slice(0, hit), kanjiMap);
      const rightSegs = alignCoreToSegments(rightSurf, coreRead.slice(hit + midKana.length), kanjiMap);
      return [...leftSegs, { text: runs[midIdx].text, rt: null }, ...rightSegs];
    }
  }

  return [{ text: coreSurf, rt: coreRead }];
}

/**
 * Splits surface + reading into crisp ruby segments so okurigana and katakana
 * NEVER get furigana, and multi-kanji compounds align per-kanji when possible.
 * @returns {Array<{ text: string, rt: string|null }>}
 */
export function buildRubySegments(surface, reading, kanjiMap) {
  if (!surface) return [];
  if (!reading || !hasKanji(surface)) return [{ text: surface, rt: null }];
  const rHira = katakanaToHiragana(reading);
  if (!rHira || rHira === katakanaToHiragana(surface)) {
    return [{ text: surface, rt: null }];
  }

  const runs = splitKanjiRuns(surface);
  const prefixSegs = [];
  const suffixSegs = [];
  let left = 0;
  let right = runs.length;
  let rStart = 0;
  let rEnd = rHira.length;

  // Strip leading non-kanji prefixes that match reading (e.g. ラノア, お, ご)
  while (left < right && !runs[left].isKanji) {
    const k = katakanaToHiragana(runs[left].text);
    if (k && rHira.startsWith(k, rStart) && rStart + k.length < rEnd) {
      prefixSegs.push({ text: runs[left].text, rt: null });
      rStart += k.length;
      left++;
    } else {
      break;
    }
  }

  // Strip trailing non-kanji okurigana/suffixes that match reading (e.g. んでいる, った, す)
  while (right > left && !runs[right - 1].isKanji) {
    const k = katakanaToHiragana(runs[right - 1].text);
    if (k && rEnd - rStart > k.length && rHira.slice(rStart, rEnd).endsWith(k)) {
      suffixSegs.unshift({ text: runs[right - 1].text, rt: null });
      rEnd -= k.length;
      right--;
    } else {
      break;
    }
  }

  const coreSurf = runs.slice(left, right).map((r) => r.text).join('');
  const coreRead = rHira.slice(rStart, rEnd);
  const coreSegs = alignCoreToSegments(coreSurf, coreRead, kanjiMap);
  return [...prefixSegs, ...coreSegs, ...suffixSegs];
}

/**
 * Returns deduplication keys ("kanji:reading") for all kanji segments that have furigana.
 */
export function getFuriganaDedupKeys(segments) {
  const keys = [];
  for (const seg of segments) {
    if (seg.rt && hasKanji(seg.text)) {
      keys.push(`${seg.text}:${seg.rt}`);
    }
  }
  return keys;
}

/**
 * Client-side offline tokenizer for imported EPUB / TXT files.
 * Produces token arrays compatible with pre-built Syosetsu chapters!
 */
export function tokenizeParagraphOffline(text, rubySpans, dictIndex, compiledIdioms, glossaryMap) {
  if (!text) return { t: [] };

  // Build ruby map by start index
  const rubyByStart = new Map();
  if (Array.isArray(rubySpans)) {
    for (const rb of rubySpans) {
      rubyByStart.set(rb.start, rb);
    }
  }

  const idioms = detectIdioms(text, compiledIdioms);
  const idiomAt = (pos) => idioms.find((id) => pos >= id.start && pos < id.end);

  const tokens = [];
  let i = 0;

  while (i < text.length) {
    // 1. Check author explicit <ruby> tag starting here
    const rb = rubyByStart.get(i);
    if (rb && rb.end > i) {
      const surf = text.slice(i, rb.end);
      const gl = glossaryMap?.get(surf);
      const entry = findBestEntry(surf, rb.rt, dictIndex);
      const idMatch = idiomAt(i);
      const tok = buildCompactToken(surf, entry?.r || katakanaToHiragana(rb.rt), entry, gl, idMatch, rb.rt);
      tokens.push(tok);
      i = rb.end;
      continue;
    }

    const ch = text[i];

    // 2. Whitespace / punctuation runs
    if (PUNCT_RE.test(ch)) {
      let j = i + 1;
      while (j < text.length && PUNCT_RE.test(text[j]) && !rubyByStart.has(j)) j++;
      tokens.push({ s: text.slice(i, j), p: 1 });
      i = j;
      continue;
    }

    // 3. Glossary match (characters, places, MT terms)
    let matchedGlossary = null;
    for (let len = Math.min(12, text.length - i); len >= 2; len--) {
      const sub = text.slice(i, i + len);
      if (glossaryMap?.has(sub)) {
        matchedGlossary = { surf: sub, gl: glossaryMap.get(sub) };
        break;
      }
    }
    if (matchedGlossary) {
      const { surf, gl } = matchedGlossary;
      const isLoreEntity = gl.category === 'Персонаж' || gl.category === 'Локация';
      const entry = isLoreEntity ? null : findBestEntry(surf, null, dictIndex);
      const idMatch = idiomAt(i);
      tokens.push(buildCompactToken(surf, gl.reading, entry, gl, idMatch));
      i += surf.length;
      continue;
    }

    // 4. Longest-match dictionary lookup + deconjugation (up to 12 chars)
    let bestMatch = null;
    const maxLen = Math.min(12, text.length - i);
    for (let len = maxLen; len >= 1; len--) {
      if (len > 1 && rubyByStart.has(i + len - 1)) continue;
      const sub = text.slice(i, i + len);
      if (PUNCT_RE.test(sub[sub.length - 1])) continue;

      // Exact match
      const exactList = dictIndex.bySurface.get(sub);
      if (exactList && exactList.length) {
        // Avoid matching single kana particle when longer kanji/compound starts inside? No, longest loop tries longer first.
        // Skip single-kanji low-priority match if followed by okurigana that deconjugates cleanly
        const bestE = pickBestDictEntry(exactList, sub);
        if (len === 1 && !hasKanji(sub) && bestE.pos === 'prt') {
          bestMatch = { surf: sub, entry: bestE, base: sub, reasons: null };
          break;
        }
        bestMatch = { surf: sub, entry: bestE, base: sub, reasons: null };
        break;
      }

      // Deconjugation match (only for >= 2 chars)
      if (len >= 2) {
        const deconvs = deconjugate(sub);
        let foundDeconv = null;
        for (const d of deconvs) {
          const list = dictIndex.bySurface.get(d.base);
          if (list && list.length) {
            const candidate = pickBestDictEntry(list, d.base, d.targetPos);
            if (candidate && isPosCompatible(candidate.pos, d.targetPos)) {
              foundDeconv = { surf: sub, entry: candidate, base: d.base, reasons: d.reasons };
              break;
            }
          }
        }
        if (foundDeconv) {
          bestMatch = foundDeconv;
          break;
        }
      }
    }

    if (bestMatch) {
      const idMatch = idiomAt(i);
      const tok = buildCompactToken(
        bestMatch.surf,
        bestMatch.entry?.r || '',
        bestMatch.entry,
        null,
        idMatch,
        null,
        bestMatch.base !== bestMatch.surf ? bestMatch.base : null,
        bestMatch.reasons
      );
      tokens.push(tok);
      i += bestMatch.surf.length;
      continue;
    }

    // 5. Fallback: group contiguous katakana or ascii/digits or single char
    if (KATAKANA_RE.test(ch)) {
      let j = i + 1;
      while (j < text.length && KATAKANA_RE.test(text[j]) && !rubyByStart.has(j)) j++;
      const surf = text.slice(i, j);
      tokens.push({ s: surf, idm: idiomAt(i)?.idiomIdx });
      i = j;
      continue;
    }

    tokens.push({ s: ch, idm: idiomAt(i)?.idiomIdx });
    i += 1;
  }

  return {
    t: tokens,
    idioms: idioms.length ? idioms : undefined
  };
}

function isPosCompatible(entryPos, targetPos) {
  if (!targetPos || !entryPos) return true;
  if (targetPos === 'adj-i') return entryPos.includes('adj-i');
  if (targetPos === 'v1') return entryPos.includes('v1');
  if (targetPos === 'v5') return entryPos.includes('v5');
  if (targetPos === 'vs') return entryPos.includes('vs');
  if (targetPos === 'vk') return entryPos.includes('vk');
  return true;
}

function pickBestDictEntry(list, surface, targetPos = null) {
  if (!list || !list.length) return null;
  if (list.length === 1) return list[0];
  let best = list[0];
  let bestScore = -999;
  for (const e of list) {
    let sc = 0;
    if (e.c) sc += 20;
    if (e.j) sc += (6 - e.j) * 3;
    if (e.k && e.k.includes(surface)) sc += 15;
    if (targetPos && isPosCompatible(e.pos, targetPos)) sc += 12;
    if (e.ru && e.ru.length) sc += 20;
    if (sc > bestScore) {
      bestScore = sc;
      best = e;
    }
  }
  return best;
}

function findBestEntry(surface, reading, dictIndex) {
  const list = dictIndex?.bySurface?.get(surface);
  if (list && list.length) {
    if (reading) {
      const hira = katakanaToHiragana(reading);
      const exact = list.find((e) => katakanaToHiragana(e.r) === hira);
      if (exact) return exact;
    }
    return pickBestDictEntry(list, surface);
  }
  return null;
}

function buildCompactToken(surf, reading, entry, gl, idMatch, forcedRuby = null, base = null, reasons = null) {
  const tok = { s: surf };
  const hiraReading = forcedRuby ? katakanaToHiragana(forcedRuby) : (reading ? katakanaToHiragana(reading) : '');
  if (hiraReading && hasKanji(surf) && hiraReading !== katakanaToHiragana(surf)) {
    tok.r = hiraReading;
  } else if (forcedRuby && forcedRuby !== surf) {
    tok.r = forcedRuby;
  }
  if (entry?.id) tok.d = entry.id;
  if (base) tok.b = base;
  if (reasons?.length) tok.rs = reasons;
  if (gl) tok.g = gl.surface;
  if (idMatch) tok.idm = idMatch.idiomIdx;
  return tok;
}
