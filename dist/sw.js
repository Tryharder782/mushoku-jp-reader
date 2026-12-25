const CACHE_NAME = 'mt-jp-reader-v21.13';
const BOOKS_CACHE = 'mt-jp-books-v1';
const REFRESH_CHAPTERS = ['mt-218', 'mt-219'];
const REFRESH_SET = new Set(REFRESH_CHAPTERS);
const INSTALL_TIMEOUT_MS = 45000;
const REFRESH_TIMEOUT_MS = 8000;
const RETRY_COOLDOWN_MS = 15000;
const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/practice.js',
  './js/context-helper.js',
  './js/db.js',
  './js/dict.js',
  './js/deconjugate.js',
  './js/jp-analyzer.js',
  './js/study-engine.js',
  './js/importer.js',
  './js/llm.js',
  './vendor/jszip.min.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './data/manifest.json',
  './data/idioms-db.json',
  './data/mushoku-glossary.json',
  './data/dict-core.json.gz',
  './data/kanji-db.json.gz',
  './data/novel-history-2.json.gz',
  './data/word-positions.json.gz'
];

function getBaseUrl() {
  if (self.registration && self.registration.scope) {
    return self.registration.scope.endsWith('/')
      ? self.registration.scope
      : self.registration.scope + '/';
  }
  if (self.location && self.location.href) {
    return new URL('./', self.location.href).href;
  }
  return self.location.origin + '/';
}

const BASE_URL = getBaseUrl();
const BASE_PATH = new URL(BASE_URL).pathname;
const CHAPTERS_PATH_PREFIX = BASE_PATH + 'data/chapters/';
const SYNC_MARKER_PREFIX = BASE_PATH + '.sw-chapter-sync/';

const syncedInMemory = new Set();
let allSyncedInMemory = REFRESH_CHAPTERS.length === 0;
let refreshInFlight = null;
let lastRetryAt = 0;

function keepAlive(event, promise) {
  const safe = Promise.resolve(promise).catch(() => {});
  if (event && typeof event.waitUntil === 'function') {
    try {
      event.waitUntil(safe);
    } catch {
      // Ignore InvalidStateError if the browser already closed the extendable event.
    }
  }
  return safe;
}

async function withAbortTimeout(timeoutMs, fn) {
  let timer = null;
  let signal;
  if (typeof AbortController === 'function' && typeof setTimeout === 'function' && timeoutMs > 0) {
    const ctrl = new AbortController();
    signal = ctrl.signal;
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  }
  try {
    return await fn(signal);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function chapterUrl(id) {
  return new URL('data/chapters/' + id + '.json', BASE_URL).href;
}

function syncMarkerUrl(id) {
  return new URL(SYNC_MARKER_PREFIX + id, self.location.origin).href;
}

function parseChapterId(u) {
  if (u.origin !== self.location.origin) return null;
  if (!u.pathname.startsWith(CHAPTERS_PATH_PREFIX) || !u.pathname.endsWith('.json')) return null;
  const id = u.pathname.slice(CHAPTERS_PATH_PREFIX.length, -5);
  return id && !id.includes('/') ? id : null;
}

function parseChapterIdFromUrl(rawUrl) {
  try {
    return parseChapterId(new URL(rawUrl));
  } catch {
    return null;
  }
}

function getContentType(res) {
  return res && res.headers && typeof res.headers.get === 'function'
    ? (res.headers.get('content-type') || '')
    : '';
}

async function isValidChapterResponse(res, chapterId) {
  if (!res || !res.ok || res.status !== 200) return false;
  if (res.type === 'opaque') return false;
  if (/\b(html|xhtml)\b/i.test(getContentType(res))) return false;
  try {
    const data = await res.clone().json();
    return Boolean(
      data &&
      typeof data === 'object' &&
      data.id === chapterId &&
      Array.isArray(data.paragraphs) &&
      data.paragraphs.length > 0 &&
      data.paragraphs[0] &&
      Array.isArray(data.paragraphs[0].t)
    );
  } catch {
    return false;
  }
}

async function isValidShellAssetResponse(pathname, res) {
  if (!res || !res.ok || res.status !== 200) return false;
  if (res.type === 'opaque') return false;
  const ct = getContentType(res);

  try {
    if (pathname.endsWith('.json.gz')) {
      if (/\b(html|xhtml)\b/i.test(ct)) return false;
      const bytes = new Uint8Array(await res.clone().arrayBuffer());
      if (bytes.length < 2) return false;
      if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
      const data = await res.clone().json();
      return Boolean(data && typeof data === 'object');
    }

    if (pathname.endsWith('.json') || pathname.endsWith('.webmanifest')) {
      if (/\b(html|xhtml)\b/i.test(ct)) return false;
      const data = await res.clone().json();
      return Boolean(data && typeof data === 'object');
    }

    if (pathname.endsWith('.js') || pathname.endsWith('.css')) {
      if (/\b(html|xhtml)\b/i.test(ct)) return false;
      const text = (await res.clone().text()).trimStart();
      return Boolean(text && !/^<(!doctype|html\b)/i.test(text));
    }

    if (pathname.endsWith('.png')) {
      if (/\b(html|xhtml)\b/i.test(ct)) return false;
      const bytes = new Uint8Array(await res.clone().arrayBuffer());
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47
      );
    }

    if (pathname.endsWith('/') || pathname.endsWith('.html')) {
      const text = await res.clone().text();
      return text.includes('id="boot-overlay"') || text.includes('id="reader-content"');
    }

    return !/\b(html|xhtml)\b/i.test(ct);
  } catch {
    return false;
  }
}

async function isChapterSynced(cache, id) {
  if (syncedInMemory.has(id)) return true;
  const hit = await cache.match(syncMarkerUrl(id));
  if (hit) {
    syncedInMemory.add(id);
    return true;
  }
  return false;
}

async function markChapterSynced(id, cache) {
  syncedInMemory.add(id);
  if (REFRESH_CHAPTERS.every((c) => syncedInMemory.has(c))) {
    allSyncedInMemory = true;
  }
  if (typeof Response === 'function') {
    const target = cache || (await caches.open(CACHE_NAME));
    await target.put(syncMarkerUrl(id), new Response('1', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    }));
  }
}

async function storeValidatedChapter(books, reqUrl, chapterId, res, existingReqs) {
  const canonicalUrl = chapterUrl(chapterId);
  const extras = (existingReqs || []).filter((r) => r.url !== canonicalUrl);
  if (reqUrl && reqUrl !== canonicalUrl && !extras.some((r) => r.url === reqUrl)) {
    extras.push({ url: reqUrl });
  }
  const needExtraPut = extras.length > 0 && typeof books.delete !== 'function';
  await books.put(canonicalUrl, needExtraPut ? res.clone() : res);
  for (let i = 0; i < extras.length; i++) {
    const target = extras[i].url || extras[i];
    if (typeof books.delete === 'function') await books.delete(target);
    else await books.put(target, i === extras.length - 1 ? res : res.clone());
  }
}

async function matchCachedChapter(books, req, chapterId) {
  return (
    (await books.match(chapterUrl(chapterId))) ||
    (await books.match(req, { ignoreSearch: true }))
  );
}

async function matchCachedShell(cache, req, isDocumentNav) {
  const direct = await cache.match(req, { ignoreSearch: true });
  if (direct) return direct;
  if (isDocumentNav) {
    return (await cache.match(BASE_URL)) || (await cache.match(BASE_URL + 'index.html'));
  }
  return undefined;
}

async function refreshChapterIfCached(cache, books, booksKeys, id) {
  if (await isChapterSynced(cache, id)) return true;

  const matchingReqs = booksKeys.filter((req) => parseChapterIdFromUrl(req.url) === id);
  if (matchingReqs.length === 0) {
    // Chapter was not previously cached offline in this app scope: do not download it proactively.
    await markChapterSynced(id, cache);
    return true;
  }

  try {
    return await withAbortTimeout(REFRESH_TIMEOUT_MS, async (signal) => {
      const canonicalUrl = chapterUrl(id);
      const opts = signal ? { cache: 'reload', signal } : { cache: 'reload' };
      const res = await fetch(canonicalUrl, opts);
      if (!(await isValidChapterResponse(res, id))) return false;

      await storeValidatedChapter(books, null, id, res, matchingReqs);
      await markChapterSynced(id, cache);
      return true;
    });
  } catch {
    return false;
  }
}

function refreshPendingChapters() {
  if (allSyncedInMemory) return Promise.resolve(true);
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const pending = [];
      for (const id of REFRESH_CHAPTERS) {
        if (!(await isChapterSynced(cache, id))) pending.push(id);
      }
      if (pending.length === 0) {
        allSyncedInMemory = true;
        return true;
      }

      const books = await caches.open(BOOKS_CACHE);
      const booksKeys = await books.keys();
      const results = await Promise.all(
        pending.map((id) => refreshChapterIfCached(cache, books, booksKeys, id))
      );
      if (results.every(Boolean)) {
        allSyncedInMemory = true;
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

function schedulePendingRetry(event, isNavigate) {
  if (allSyncedInMemory || refreshInFlight) return;
  const now = Date.now();
  if (!isNavigate && now - lastRetryAt < RETRY_COOLDOWN_MS) return;
  lastRetryAt = now;
  keepAlive(event, refreshPendingChapters());
}

async function handleChapterFetch(event, req, chapterId) {
  const books = await caches.open(BOOKS_CACHE);
  try {
    const res = await fetch(new Request(req, { cache: 'no-cache' }));
    if (await isValidChapterResponse(res, chapterId)) {
      try {
        await storeValidatedChapter(books, req.url, chapterId, res.clone());
        if (REFRESH_SET.has(chapterId)) {
          await markChapterSynced(chapterId);
        }
      } catch {
        // Keep online reading working even if Cache Storage write fails.
      }
      schedulePendingRetry(event, false);
      return res;
    }
    const fallback = await matchCachedChapter(books, req, chapterId);
    if (fallback) return fallback;
    return res;
  } catch (err) {
    const fallback = await matchCachedChapter(books, req, chapterId);
    if (fallback) return fallback;
    throw err;
  }
}

async function handleShellFetch(event, req, url, isCodeOrShell, isDocumentNav) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(isCodeOrShell ? new Request(req, { cache: 'no-cache' }) : req);
    if (await isValidShellAssetResponse(url.pathname, res)) {
      keepAlive(event, cache.put(req, res.clone()));
      if (isDocumentNav) schedulePendingRetry(event, true);
      return res;
    }
    const fallback = await matchCachedShell(cache, req, isDocumentNav);
    if (fallback) return fallback;
    return res;
  } catch (err) {
    const fallback = await matchCachedShell(cache, req, isDocumentNav);
    if (fallback) return fallback;
    throw err;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const fetched = await Promise.all(
      SHELL_ASSETS.map(async (u) => {
        const assetUrl = new URL(u, BASE_URL).href;
        const pathname = new URL(assetUrl).pathname;
        return withAbortTimeout(INSTALL_TIMEOUT_MS, async (signal) => {
          const opts = signal ? { cache: 'reload', signal } : { cache: 'reload' };
          const res = await fetch(assetUrl, opts);
          if (!(await isValidShellAssetResponse(pathname, res))) {
            throw new Error('Invalid shell asset: ' + u);
          }
          return [assetUrl, res];
        });
      })
    );
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(fetched.map(([assetUrl, res]) => cache.put(assetUrl, res)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const oldKeys = keys.filter((k) => k.startsWith('mt-jp-reader-v') && k !== CACHE_NAME);
    const books = await caches.open(BOOKS_CACHE);

    // Preserve chapters from legacy versioned caches (e.g. <= v21.6) before removing them.
    for (const key of oldKeys) {
      const old = await caches.open(key);
      for (const req of await old.keys()) {
        if (parseChapterIdFromUrl(req.url) && !(await books.match(req))) {
          const cached = await old.match(req);
          if (cached) await books.put(req, cached);
        }
      }
    }

    // Refresh only previously cached chapters updated in this version, without deleting old text first.
    await refreshPendingChapters();

    for (const key of oldKeys) {
      await caches.delete(key);
    }

    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(BASE_PATH)) return;
  if (url.pathname === BASE_PATH + 'sw.js') return;

  // Heavy binary .gz dictionaries: cache-first from the active versioned cache (populated with cache:'reload' on install)
  if (url.pathname.endsWith('.json.gz')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        const res = await fetch(new Request(req, { cache: 'reload' }));
        if (await isValidShellAssetResponse(url.pathname, res)) {
          keepAlive(event, cache.put(req, res.clone()));
        }
        return res;
      })
    );
    return;
  }

  // Chapter JSON: network-first with strict JSON validation so HTML/broken responses never overwrite offline text.
  const chapterId = parseChapterId(url);
  if (chapterId) {
    event.respondWith(handleChapterFetch(event, req, chapterId));
    return;
  }

  // App shell & metadata JSON: network-first (bypassing stale HTTP cache for code/metadata) with validated offline fallback.
  const isCodeOrShell =
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('.json') ||
    url.pathname.endsWith('.webmanifest') ||
    url.pathname.endsWith('/');
  const isDocumentNav =
    req.mode === 'navigate' ||
    url.pathname === BASE_PATH ||
    url.pathname === BASE_PATH + 'index.html';
  event.respondWith(handleShellFetch(event, req, url, isCodeOrShell, isDocumentNav));
});
