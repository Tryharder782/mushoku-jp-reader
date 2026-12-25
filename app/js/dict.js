import { normalizeHiraganaAnswer, compileIdiomMatchers, katakanaToHiragana, hasKanji, extractKanjiChars } from './jp-analyzer.js';
import { formatRuGloss } from './context-helper.js';

/**
 * Fetches JSON or gzipped JSON cleanly regardless of server Content-Encoding headers.
 * Checks magic bytes 0x1f 0x8b before invoking DecompressionStream('gzip').
 */
async function fetchMaybeGzipJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([bytes]).stream().pipeThrough(ds);
      const text = await new Response(stream).text();
      return JSON.parse(text);
    }
    throw new Error('Браузер не поддерживает DecompressionStream("gzip")');
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  return JSON.parse(text);
}

// A new layout gets a new name, so code and data of different versions never meet:
// an older reader does not find this file instead of misreading it.
export const HISTORY_FILE = 'novel-history-2.json.gz';
const REVIEWED = ['word', 'reading', 'id', 'chapter', 'p', 'gloss', 'phrase'];

// Restores the index from its packed form, see scripts/history-format.mjs.
export function unpackHistory({ reviewed, superseded, studyPairs, chapters, snippets, words, uncertain }) {
  const rows = (columns) => (columns[0] || []).map((_, i) => columns.map((c) => c[i]));
  // The first five words with each kanji, in the order the book introduces them.
  const kanji = {};
  const doubtful = new Set(uncertain);
  for (const [word, [[chapter, p, snippet, reading, id]]] of Object.entries(words)) {
    for (const ch of new Set(extractKanjiChars(word))) {
      const places = (kanji[ch] ||= []);
      if (places.length < 5) places.push([chapter, p, word, reading, id, snippet, doubtful.has(word)]);
    }
  }
  return {
    reviewed: rows(reviewed).map((r) => Object.fromEntries(REVIEWED.map((k, i) => [k, r[i]]))),
    superseded, studyPairs: rows(studyPairs), chapters, snippets, words, kanji
  };
}

export class DictionaryStore {
  constructor() {
    this.entries = [];
    this.byId = new Map();
    this.bySurface = new Map();
    this.kanjiToEntries = new Map();
    this.kanjiMap = {};
    this.radicalsRu = {};
    this.idiomsDb = [];
    this.compiledIdioms = [];
    this.glossaryList = [];
    this.glossaryMap = new Map();
    this.manifest = null;
    this.novelHistory = null;
  }

  buildKanjiIndex() {
    this.kanjiToEntries.clear();
    for (const e of this.entries) {
      if (!e.ru?.length || (!e.c && !e.j)) continue;
      const primary = e.k?.[0];
      if (!primary || !hasKanji(primary)) continue;
      const chars = new Set(extractKanjiChars(primary));
      for (const ch of chars) {
        let arr = this.kanjiToEntries.get(ch);
        if (!arr) {
          arr = [];
          this.kanjiToEntries.set(ch, arr);
        }
        arr.push(e);
      }
    }
  }

  async init(onProgress = () => {}) {
    onProgress(20, 'Загрузка оглавления и глоссария...');
    const [manifest, idiomsDb, glossaryList] = await Promise.all([
      fetch('./data/manifest.json').then((r) => r.json()),
      fetch('./data/idioms-db.json').then((r) => r.json()),
      fetch('./data/mushoku-glossary.json').then((r) => r.json())
    ]);
    this.manifest = manifest;
    this.idiomsDb = idiomsDb;
    this.compiledIdioms = compileIdiomMatchers(idiomsDb);
    this.glossaryList = glossaryList;
    for (const g of glossaryList) this.glossaryMap.set(g.surface, g);

    onProgress(48, 'Распаковка базы кандзи и чтений...');
    const [kanjiPayload, novelHistory, positions] = await Promise.all([
      fetchMaybeGzipJson('./data/kanji-db.json.gz'),
      // Offline in the middle of an update the cache may still hold only the previous file.
      fetchMaybeGzipJson('./data/' + HISTORY_FILE).then(unpackHistory)
        .catch(() => fetchMaybeGzipJson('./data/novel-history.json.gz')).catch(() => null),
      fetchMaybeGzipJson('./data/word-positions.json.gz').catch(() => null)
    ]);
    this.kanjiMap = kanjiPayload.kanji || {};
    this.radicalsRu = kanjiPayload.radicals || {};
    this.novelHistory = novelHistory || null;
    if (this.novelHistory && positions) this.novelHistory.positions=positions;

    onProgress(75, 'Распаковка японско-русского словаря...');
    const dictEntries = await fetchMaybeGzipJson('./data/dict-core.json.gz');
    this.entries = dictEntries;

    onProgress(92, 'Индексация словаря для мгновенного поиска...');
    for (const e of dictEntries) {
      this.byId.set(e.id, e);
      const addSurf = (s) => {
        if (!s) return;
        let arr = this.bySurface.get(s);
        if (!arr) {
          arr = [];
          this.bySurface.set(s, arr);
        }
        arr.push(e);
      };
      for (const kf of e.k || []) addSurf(kf);
      addSurf(e.r);
      for (const rf of e.ra || []) addSurf(rf);
    }
    this.buildKanjiIndex();
    onProgress(100, 'Готово');
  }

  getEntry(id) {
    return this.byId.get(id) || null;
  }

  getKanji(ch) {
    return this.kanjiMap[ch] || null;
  }

  getRadicalMeaning(radChar) {
    return this.radicalsRu[radChar] || '';
  }

  getIdiom(idx) {
    return idx !== undefined && idx !== null ? this.idiomsDb[idx] || null : null;
  }

  getGlossary(surface) {
    return this.glossaryMap.get(surface) || null;
  }

  lookupSurface(surface, reading = null) {
    const list = this.bySurface.get(surface);
    if (!list || !list.length) return null;
    if (reading) {
      const hira = katakanaToHiragana(reading);
      const exact = list.find((e) => katakanaToHiragana(e.r) === hira);
      if (exact) return exact;
    }
    return list.find((e) => e.c) || list[0];
  }

  search(query, limit = 40) {
    const q = (query || '').trim();
    if (!q) return { words: [], kanji: [], idioms: [] };
    const qLow = q.toLowerCase();
    const qHira = /^[a-z'-]+$/i.test(q) ? normalizeHiraganaAnswer(q) : katakanaToHiragana(q);
    const isAsciiOrCyr = /^[\x00-\x7F\u0400-\u04FF\s-]+$/.test(q);

    // Kanji matches
    const kanjiHits = [];
    for (const ch of q) {
      if (hasKanji(ch) && this.kanjiMap[ch]) {
        kanjiHits.push({ ch, ...this.kanjiMap[ch] });
      }
    }
    if (isAsciiOrCyr && qLow.length >= 2) {
      for (const [ch, k] of Object.entries(this.kanjiMap)) {
        if ((k.ru || []).some((m) => m.toLowerCase().includes(qLow)) || (k.en || []).some((m) => m.toLowerCase().includes(qLow))) {
          kanjiHits.push({ ch, ...k });
          if (kanjiHits.length >= 16) break;
        }
      }
    }

    // Idiom matches
    const idiomHits = [];
    for (let idx = 0; idx < this.idiomsDb.length; idx++) {
      const idm = this.idiomsDb[idx];
      if (
        idm.expr.includes(q) ||
        (idm.reading && idm.reading.includes(qHira)) ||
        (idm.meaning_ru && idm.meaning_ru.toLowerCase().includes(qLow))
      ) {
        idiomHits.push({ idx, ...idm });
        if (idiomHits.length >= 15) break;
      }
    }

    // Word matches
    const exactWords = [];
    const partialWords = [];
    for (const e of this.entries) {
      const eHira = katakanaToHiragana(e.r);
      const kMatch = (e.k || []).some((kf) => kf === q || kf.startsWith(q));
      const rMatch = e.r === q || e.r.startsWith(q) || eHira === qHira || eHira.startsWith(qHira);
      if (e.ra?.some(r => katakanaToHiragana(r) === qHira) || (e.k || []).includes(q) || e.r === q || eHira === qHira) {
        exactWords.push(e);
        if (exactWords.length >= limit) break;
      } else if (kMatch || rMatch) {
        if (partialWords.length < limit * 2) partialWords.push(e);
      } else if (isAsciiOrCyr && qLow.length >= 2) {
        if (partialWords.length < limit * 2) {
          const hitRu = (e.ru || []).some((g) => g.toLowerCase().includes(qLow));
          const hitEn = !hitRu && (e.en || []).some((g) => g.toLowerCase().includes(qLow));
          if (hitRu || hitEn) partialWords.push(e);
        }
      }
    }

    exactWords.sort((a, b) => (b.c || 0) - (a.c || 0) || (b.j || 0) - (a.j || 0));
    partialWords.sort((a, b) => (b.c || 0) - (a.c || 0) || (b.j || 0) - (a.j || 0));
    const words = [...exactWords, ...partialWords].slice(0, limit);

    return { words, kanji: kanjiHits, idioms: idiomHits };
  }

  /**
   * Returns real Japanese compound words & MT glossary terms containing `word`
   * (e.g. 大学 -> ラノア魔法大学, 魔法大学, 専門大学, 大学院, 大学生).
   */
  getWordCompoundExamples(word, limit = 5) {
    if (!word || word.length < 1 || !hasKanji(word)) return [];
    const seen = new Set([word]);
    const cands = [];

    for (const g of this.glossaryList) {
      if (g.surface && g.surface.length > word.length && g.surface.includes(word) && !seen.has(g.surface)) {
        seen.add(g.surface);
        cands.push({
          id: '',
          glossary: g.surface,
          surface: g.surface,
          reading: g.reading || '',
          meaning: String(g.meaning_ru || '').split(/[.;—]/)[0].trim().slice(0, 72),
          jlpt: 0,
          isGlossary: true,
          score: 120 - g.surface.length
        });
      }
    }

    for (const e of this.entries) {
      if (!e.ru?.length || e.reg === 'archaic') continue;
      const surf = e.k?.[0];
      if (!surf || surf.length <= word.length || !surf.includes(word) || seen.has(surf)) continue;
      if (surf.length > word.length + 6) continue;
      seen.add(surf);
      const inNovelBoost = this.novelHistory?.words?.[surf] ? 22 : 0;
      const sc =
        (e.c ? 50 : 0) +
        (e.j ? e.j * 6 : 0) +
        inNovelBoost -
        (surf.length - word.length) * 4;
      cands.push({
        id: e.id,
        glossary: '',
        surface: surf,
        reading: e.r || '',
        meaning: formatRuGloss(e.ru[0]).split(/[;]/)[0].trim().slice(0, 72),
        jlpt: e.j || 0,
        isGlossary: false,
        score: sc
      });
    }

    cands.sort((a, b) => b.score - a.score);
    return cands.slice(0, limit);
  }

  /**
   * Returns common Russian-glossed words demonstrating a single kanji `kanjiChar`,
   * preferring words using `activeReading` plus key everyday compounds.
   */
  getKanjiCompoundExamples(kanjiChar, excludeWord = '', activeReading = '', limit = 4) {
    if (!kanjiChar) return [];
    if (!this.kanjiToEntries.size && this.entries.length) {
      this.buildKanjiIndex();
    }
    const pool = this.kanjiToEntries.get(kanjiChar) || [];
    const normActive = katakanaToHiragana(activeReading || '').replace(/^-|-$/g, '').split('.')[0];
    const seen = new Set(excludeWord ? [excludeWord] : []);
    const sameReadList = [];
    const otherList = [];

    for (const e of pool) {
      if (!e.ru?.length || e.reg === 'archaic') continue;
      const surf = e.k?.[0];
      if (!surf || seen.has(surf) || surf === kanjiChar && !e.c) continue;
      if ([...surf].length > 5) continue;
      seen.add(surf);

      const eHira = katakanaToHiragana(e.r || '');
      const sameReading = Boolean(normActive && normActive.length >= 1 && eHira.includes(normActive));
      const inNovelBoost = this.novelHistory?.words?.[surf] ? 18 : 0;
      const lenBonus = [...surf].length === 2 ? 12 : ([...surf].length <= 3 ? 8 : 0);
      const sc = (e.c ? 40 : 0) + (e.j ? e.j * 5 : 0) + inNovelBoost + lenBonus;

      const item = {
        id: e.id,
        surface: surf,
        reading: e.r || '',
        meaning: formatRuGloss(e.ru[0]).split(/[;]/)[0].trim().slice(0, 68),
        jlpt: e.j || 0,
        sameReading,
        score: sc
      };
      if (sameReading) sameReadList.push(item);
      else otherList.push(item);
    }

    sameReadList.sort((a, b) => b.score - a.score);
    otherList.sort((a, b) => b.score - a.score);

    const out = [];
    const maxSame = Math.min(sameReadList.length, otherList.length ? Math.max(2, limit - 1) : limit);
    out.push(...sameReadList.slice(0, maxSame));
    for (const o of otherList) {
      if (out.length >= limit) break;
      out.push(o);
    }
    if (out.length < limit) {
      for (const s of sameReadList.slice(maxSame)) {
        if (out.length >= limit) break;
        out.push(s);
      }
    }
    return out;
  }

  /**
   * Finds earlier sentences in the current chapter and previous chapters
   * using either the exact same word or the same kanji in different combinations.
   */
  findPriorNovelOccurrences(currentChapter, pIdx, tok, entry) {
    const wordBase = tok?.b || tok?.s || '';
    const targetKanji = extractKanjiChars(wordBase);
    const exactWord = [];
    const byKanji = new Map();
    const seenKanjiWords = new Map();
    for (const ch of targetKanji) {
      byKanji.set(ch, []);
      seenKanjiWords.set(ch, new Set([wordBase]));
    }
    if (!wordBase || !currentChapter?.paragraphs) {
      return { exactWord, byKanji };
    }

    const makeLiveSnippet = (para, surf) => {
      const full = (para?.t || []).map((x) => x.s).join('');
      if (full.length <= 54) return full;
      const idx = surf ? full.indexOf(surf) : -1;
      if (idx < 0) return `${full.slice(0, 52)}…`;
      const pad = Math.floor((54 - surf.length) / 2);
      let start = Math.max(0, idx - Math.max(8, pad));
      let end = Math.min(full.length, start + 54);
      if (end === full.length) start = Math.max(0, end - 54);
      return `${start > 0 ? '…' : ''}${full.slice(start, end)}${end < full.length ? '…' : ''}`;
    };

    const meaningShortFor = (dictId, surf) => {
      const e = dictId ? this.getEntry(dictId) : this.lookupSurface(surf);
      if (!e?.ru?.length) return '';
      return formatRuGloss(e.ru[0]).split(/[.;]/)[0].trim().slice(0, 56);
    };

    // 1. Scan strictly earlier paragraphs in the currently open chapter (newest first)
    for (let pi = pIdx - 1; pi >= 0; pi--) {
      const para = currentChapter.paragraphs[pi];
      if (!para?.t) continue;
      for (const t of para.t) {
        if (t.p) continue;
        const tb = t.b || t.s;
        if (!tb) continue;

        if (tb === wordBase && exactWord.length < 2) {
          if (!exactWord.some((x) => x.pIdx === pi && x.chIdx === -1)) {
            exactWord.push({
              chIdx: -1,
              pIdx: pi,
              where: `ранее в этой главе (абз. ${pi + 1})`,
              snippet: makeLiveSnippet(para, t.s),
              word: tb,
              reading: (t.b && this.getEntry(t.d)?.r) || t.r || this.getEntry(t.d)?.r || '',
              dictId: t.d || ''
            });
          }
        } else if (tb !== wordBase && hasKanji(tb)) {
          const tChars = extractKanjiChars(tb);
          for (const kch of targetKanji) {
            if (!tChars.includes(kch)) continue;
            const list = byKanji.get(kch);
            const seenW = seenKanjiWords.get(kch);
            if (list.length < 3 && !seenW.has(tb)) {
              seenW.add(tb);
              list.push({
                chIdx: -1,
                pIdx: pi,
                where: `ранее в этой главе (абз. ${pi + 1})`,
                snippet: makeLiveSnippet(para, t.s),
                word: tb,
                reading: t.r || this.getEntry(t.d)?.r || '',
                dictId: t.d || '',
                meaningShort: meaningShortFor(t.d, tb)
              });
            }
          }
        }
      }
    }

    // 2. Scan earlier chapters via prebuilt novel history
    if (this.novelHistory?.chapters?.length) {
      const curChIdx = this.novelHistory.chapters.findIndex((c) => c.id === currentChapter.id);
      if (curChIdx > 0) {
        const formatHistWhere = (occChIdx, occPIdx) => {
          const chMeta = this.novelHistory.chapters[occChIdx];
          const chNum = occChIdx + 1;
          const shortTitle = chMeta?.ep ? `гл. ${chNum} (эп. ${chMeta.ep})` : (chMeta?.id || `гл. ${chNum}`);
          return `${shortTitle}, абз. ${occPIdx + 1}`;
        };

        const wordOccs = (this.novelHistory.words?.[wordBase] || []).filter((o) => o[0] < curChIdx);
        for (let i = wordOccs.length - 1; i >= 0 && exactWord.length < 3; i--) {
          const [occCh, occP, sIdx, occR, occD] = wordOccs[i];
          exactWord.push({
            chIdx: occCh,
            pIdx: occP,
            where: formatHistWhere(occCh, occP),
            snippet: this.novelHistory.snippets?.[sIdx] || '',
            word: wordBase,
            reading: occR || this.getEntry(occD)?.r || '',
            dictId: occD || ''
          });
        }

        for (const kch of targetKanji) {
          const list = byKanji.get(kch);
          const seenW = seenKanjiWords.get(kch);
          if (list.length >= 3) continue;
          const kOccs = (this.novelHistory.kanji?.[kch] || []).filter((o) => o[0] < curChIdx);
          for (let i = kOccs.length - 1; i >= 0 && list.length < 3; i--) {
            const [occCh, occP, occWord, occR, occD, sIdx] = kOccs[i];
            if (seenW.has(occWord)) continue;
            seenW.add(occWord);
            list.push({
              chIdx: occCh,
              pIdx: occP,
              where: formatHistWhere(occCh, occP),
              snippet: this.novelHistory.snippets?.[sIdx] || '',
              word: occWord,
              reading: occR || this.getEntry(occD)?.r || '',
              dictId: occD || '',
              meaningShort: meaningShortFor(occD, occWord)
            });
          }
        }
      }
    }

    return { exactWord, byKanji };
  }
}
