// IndexedDB storage for user progress, word/kanji mastery, imported books, settings & AI cache

const DB_NAME = 'mushoku_jp_reader_v1';
const DB_VER = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('wordState')) db.createObjectStore('wordState', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kanjiState')) db.createObjectStore('kanjiState', { keyPath: 'ch' });
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('chapters')) db.createObjectStore('chapters', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('aiCache')) db.createObjectStore('aiCache', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function txGet(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function txGetAll(storeName) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function txPut(storeName, val, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    if (key !== undefined) store.put(val, key);
    else store.put(val);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function txDelete(storeName, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export const DEFAULT_SETTINGS = {
  theme: 'night',
  font: 'serif',
  fontSize: 19,
  furiganaMode: 'smart', // 'smart' | 'all' | 'off'
  furiganaThreshold: 5, // hide <= threshold (5=N5, 4=N5+N4, 3=N5..N3, 0=none)
  hideRepeatedFurigana: true,
  showRareAlways: true,
  hlIdioms: true,
  hlLiterary: true,
  hlHardWords: true,
  hlGlossary: true,
  hlLearning: true,
  lastChapterId: 'mt-218',
  readingMode: 'parts', // 'parts' | 'full'
  partKanjiTarget: 11,
  testSkipJlpt: 0, // 0 = ничего не пропускать, 5 = пропускать N5, 4 = N5+N4
  reviewQuota: 3,
  adaptiveLoad: true,
  enableCompoundTyping: true,
  checkpointMode: 'short', // 'short' | 'full'
  includeExternalInCheckpoint: false,
  tryBeforeFurigana: true,
  autoSaveLookups: true,
  enableAudioAfterAttempt: true,
  quizSize: 10,
  rubySize: 55,
  autoKnownOnQuizPass: true,
  llmProvider: 'gemini',
  llmKey: '',
  llmModel: 'gemini-2.5-flash',
  llmEndpoint: 'https://api.openai.com/v1/chat/completions'
};

export async function loadSettings() {
  const saved = await txGet('kv', 'settings');
  return { ...DEFAULT_SETTINGS, ...(saved || {}) };
}

export async function saveSettings(settings) {
  return txPut('kv', settings, 'settings');
}

export async function getScrollMap() {
  return (await txGet('kv', 'scrollMap')) || {};
}

export async function saveScrollPosition(chapterId, paraIdx, progressPct, partIdx = null) {
  const map = await getScrollMap();
  const prev = map[chapterId] || {};
  map[chapterId] = {
    paraIdx,
    progressPct,
    partIdx: partIdx !== null && partIdx !== undefined ? partIdx : (prev.partIdx ?? 0),
    updatedAt: Date.now()
  };
  return txPut('kv', map, 'scrollMap');
}

export async function getStudyStep() {
  const n = await txGet('kv', 'studyStep');
  return typeof n === 'number' && !Number.isNaN(n) ? n : 0;
}

export async function incrementStudyStep() {
  const next = (await getStudyStep()) + 1;
  await txPut('kv', next, 'studyStep');
  return next;
}

export async function getPartProgressMap() {
  return (await txGet('kv', 'partProgress')) || {};
}

export async function savePartProgress(chapterId, partIdx, resultObj = null, lockedSpan = null) {
  const map = await getPartProgressMap();
  const cur = map[chapterId] || { lastPartIdx: 0, completed: {}, lockedParts: [] };
  cur.lastPartIdx = partIdx;
  if (!Array.isArray(cur.lockedParts)) cur.lockedParts = [];

  if (lockedSpan && typeof lockedSpan.start === 'number' && typeof lockedSpan.end === 'number' && lockedSpan.end > lockedSpan.start) {
    const existingIdx = cur.lockedParts.findIndex((sp) => sp.start === lockedSpan.start);
    if (existingIdx >= 0) {
      cur.lockedParts[existingIdx] = { start: lockedSpan.start, end: lockedSpan.end };
    } else {
      cur.lockedParts.push({ start: lockedSpan.start, end: lockedSpan.end });
    }
    cur.lockedParts.sort((a, b) => a.start - b.start);
    // Prune any overlaps or gaps after this point only if strictly overlapping
    const clean = [];
    for (const sp of cur.lockedParts) {
      if (!clean.length) {
        if (sp.start === 0) clean.push(sp);
      } else if (sp.start === clean[clean.length - 1].end) {
        clean.push(sp);
      }
    }
    if (clean.length) cur.lockedParts = clean;
  }

  if (resultObj) {
    cur.completed = cur.completed || {};
    cur.completed[String(partIdx)] = {
      ...resultObj,
      span: lockedSpan ? { start: lockedSpan.start, end: lockedSpan.end } : (resultObj.span || null),
      passedAt: resultObj.passedAt || Date.now()
    };
  }
  map[chapterId] = cur;
  await txPut('kv', map, 'partProgress');
  return map;
}

export async function getAllWordStates() {
  const rows = await txGetAll('wordState');
  const map = new Map();
  for (const r of rows) map.set(r.id, r);
  return map;
}

export async function setWordState(id, status, meta = {}) {
  if (!status || status === 'unknown') {
    await txDelete('wordState', id);
    return null;
  }
  const prev = await txGet('wordState', id);
  const rec = { ...prev, ...meta, id, status, updatedAt: Date.now() };
  await txPut('wordState', rec);
  return rec;
}

// Serialize competing taps and respect a manual status saved by another tab.
export async function saveLookupWord(card, merge) {
  const db = await openDb();
  return new Promise((resolve,reject)=>{
    const tx = db.transaction('wordState','readwrite');
    const store = tx.objectStore('wordState');
    const req = store.get(card.id);
    let saved;
    req.onsuccess = () => {
      saved = merge(req.result,card);
      if (saved !== req.result) store.put(saved);
    };
    tx.oncomplete = () => resolve(saved);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getAllKanjiStates() {
  const rows = await txGetAll('kanjiState');
  const map = new Map();
  for (const r of rows) map.set(r.ch, r);
  return map;
}

export async function setKanjiState(ch, status, extra = null) {
  if (!status || status === 'unknown') {
    await txDelete('kanjiState', ch);
    return null;
  }
  const existing = await txGet('kanjiState', ch);
  const now = Date.now();
  const rec = {
    ...(existing || {}),
    ...(extra || (status === 'known'
      ? { manualKnown:true, pending:false, nextReviewAt:now + 14 * 86400000, nextReviewStep:null }
      : { manualKnown:false, pending:false, nextReviewAt:now, nextReviewStep:0 })),
    ch,
    status,
    updatedAt: extra?.updatedAt || now
  };
  await txPut('kanjiState', rec);
  return rec;
}

export async function saveImportedBook(bookMeta, chaptersList) {
  await txPut('books', bookMeta);
  for (const ch of chaptersList) {
    await txPut('chapters', ch);
  }
}

export async function getImportedBooks() {
  return txGetAll('books');
}

export async function getImportedChapter(chapterId) {
  return txGet('chapters', chapterId);
}

export async function deleteImportedBook(bookId) {
  const book = await txGet('books', bookId);
  if (book && Array.isArray(book.chapters)) {
    for (const ch of book.chapters) {
      await txDelete('chapters', ch.id);
    }
  }
  await txDelete('books', bookId);
}

export async function getAiCached(key) {
  return txGet('aiCache', key);
}

export async function setAiCached(key, text) {
  return txPut('aiCache', { key, text, updatedAt: Date.now() });
}

export async function getAiThread(key) {
  const rec = await txGet('aiCache', key);
  return Array.isArray(rec?.messages) ? rec.messages : [];
}

export async function setAiThread(key, messages) {
  return txPut('aiCache', { key, messages, updatedAt: Date.now() });
}

export async function deleteAiThread(key) {
  return txDelete('aiCache', key);
}

export async function getStudyLog() {
  const list = await txGet('kv', 'studyLog');
  return Array.isArray(list) ? list : [];
}

export async function appendStudyEvents(newEvents = [], maxItems = 10000) {
  if (!Array.isArray(newEvents) || !newEvents.length) return getStudyLog();
  // Keep fast successive taps in one ordered read-modify-write per event batch.
  const db=await openDb();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('kv','readwrite');
    const store=tx.objectStore('kv');
    const req=store.get('studyLog');
    let list;
    req.onsuccess=()=>{
      list=(Array.isArray(req.result)?req.result:[]).concat(newEvents).slice(-maxItems);
      store.put(list,'studyLog');
    };
    tx.oncomplete=()=>resolve(list);
    tx.onabort=()=>reject(tx.error);
  });
}

export async function clearStudyLog() {
  await txPut('kv', [], 'studyLog');
}

export async function exportFullBackup() {
  const [settings, scrollMap, partProgress, studyStep, studyLog, wordStates, kanjiStates, books, chapters] = await Promise.all([
    loadSettings(),
    getScrollMap(),
    getPartProgressMap(),
    getStudyStep(),
    getStudyLog(),
    txGetAll('wordState'),
    txGetAll('kanjiState'),
    txGetAll('books'),
    txGetAll('chapters')
  ]);
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: { ...settings, llmKey: '' },
    scrollMap,
    partProgress,
    studyStep,
    studyLog,
    wordStates,
    kanjiStates,
    books,
    chapters
  };
}

export async function importFullBackup(data) {
  if (!data || data.version !== 1) throw new Error('Неверный формат резервной копии');
  if (data.settings) {
    const current = await loadSettings();
    const { llmKey, llmEndpoint, llmProvider, llmModel, ...prefs } = data.settings;
    await saveSettings({ ...current, ...prefs });
  }
  if (data.scrollMap) await txPut('kv', data.scrollMap, 'scrollMap');
  if (data.partProgress) await txPut('kv', data.partProgress, 'partProgress');
  if (typeof data.studyStep === 'number') await txPut('kv', data.studyStep, 'studyStep');
  if (Array.isArray(data.studyLog)) await txPut('kv', data.studyLog, 'studyLog');
  for (const w of data.wordStates || []) await txPut('wordState', w);
  for (const k of data.kanjiStates || []) await txPut('kanjiState', k);
  for (const b of data.books || []) await txPut('books', b);
  for (const c of data.chapters || []) await txPut('chapters', c);
}
