import { compileIdiomMatchers, katakanaToHiragana, hasKanji } from './jp-analyzer.js';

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

export class DictionaryStore {
  constructor() {
    this.entries = [];
    this.byId = new Map();
    this.bySurface = new Map();
    this.kanjiMap = {};
    this.radicalsRu = {};
    this.idiomsDb = [];
    this.compiledIdioms = [];
    this.glossaryList = [];
    this.glossaryMap = new Map();
    this.manifest = null;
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
    const kanjiPayload = await fetchMaybeGzipJson('./data/kanji-db.json.gz');
    this.kanjiMap = kanjiPayload.kanji || {};
    this.radicalsRu = kanjiPayload.radicals || {};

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
    const qHira = katakanaToHiragana(q);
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
      const kMatch = (e.k || []).some((kf) => kf === q || kf.startsWith(q));
      const rMatch = e.r === qHira || e.r.startsWith(qHira);
      if ((e.k || []).includes(q) || e.r === qHira) {
        exactWords.push(e);
      } else if (kMatch || rMatch) {
        partialWords.push(e);
      } else if (isAsciiOrCyr && qLow.length >= 2) {
        const hitRu = (e.ru || []).some((g) => g.toLowerCase().includes(qLow));
        const hitEn = !hitRu && (e.en || []).some((g) => g.toLowerCase().includes(qLow));
        if (hitRu || hitEn) partialWords.push(e);
      }
      if (exactWords.length + partialWords.length >= limit * 2) break;
    }

    partialWords.sort((a, b) => (b.c || 0) - (a.c || 0) || (b.j || 0) - (a.j || 0));
    const words = [...exactWords, ...partialWords].slice(0, limit);

    return { words, kanji: kanjiHits, idioms: idiomHits };
  }
}
