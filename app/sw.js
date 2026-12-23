const CACHE_NAME = 'mt-jp-reader-v21.12';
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
  './data/novel-history.json.gz',
  './data/word-positions.json.gz'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        SHELL_ASSETS.map(async (u) => {
          try {
            const res = await fetch(new Request(u, { cache: 'reload' }));
            if (res && res.ok) await cache.put(u, res);
          } catch {
            // Keep install resilient offline
          }
        })
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(async keys => {
      const books = await caches.open('mt-jp-books-v1');
      for (const key of keys.filter(k => k.startsWith('mt-jp-reader-v') && k !== CACHE_NAME)) {
        const old = await caches.open(key);
        for (const req of await old.keys()) {
          if (req.url.includes('/data/chapters/') && !await books.match(req)) {
            await books.put(req, await old.match(req));
          }
        }
        await caches.delete(key);
      }
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Heavy binary .gz dictionaries: cache-first from the active versioned cache (populated with cache:'reload' on install)
  if (url.pathname.endsWith('.json.gz')) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          return fetch(new Request(req, { cache: 'reload' })).then((res) => {
            if (res && res.ok) cache.put(req, res.clone());
            return res;
          });
        })
      )
    );
    return;
  }

  // App shell & chapter JSON: network-first (bypassing stale HTTP cache for code) with offline cache fallback
  const isCodeOrShell =
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('/');
  event.respondWith(
    fetch(isCodeOrShell ? new Request(req, { cache: 'no-cache' }) : req)
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(url.pathname.includes('/data/chapters/') ? 'mt-jp-books-v1' : CACHE_NAME).then((c) => c.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }))
  );
});
