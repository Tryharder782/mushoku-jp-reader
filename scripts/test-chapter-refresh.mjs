#!/usr/bin/env node
// Standalone regression tests for app/sw.js chapter refresh, offline safety,
// GitHub Pages subpath scoping, legacy SW migration, install safety, and retry behavior.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { simResponse, takeResponse, storedResponse } from './sim-response.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const swIdx = argv.indexOf('--sw');
const SW_PATH = swIdx >= 0 && argv[swIdx + 1]
  ? path.resolve(argv[swIdx + 1])
  : path.join(ROOT, 'app/sw.js');
const SW_CODE = fs.readFileSync(SW_PATH, 'utf8');

const VALID_GZ_BYTES = zlib.gzipSync(Buffer.from('{"ok":true}', 'utf8'));
const VALID_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function makeChapter(id, tag) {
  return JSON.stringify({
    id,
    ep: Number(id.replace('mt-', '')),
    title: `${id} (${tag})`,
    paragraphs: [{ p: 0, t: [{ s: tag, r: tag }] }]
  });
}

function jsonResponse(body, headers = { 'Content-Type': 'application/json; charset=utf-8' }) {
  return simResponse(body, { status: 200, headers });
}

function makeShellResponse(rel, tag = 'v21.13') {
  if (rel.endsWith('.json.gz')) {
    return simResponse(VALID_GZ_BYTES, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  }
  if (rel.endsWith('.json') || rel.endsWith('.webmanifest')) {
    return jsonResponse(JSON.stringify({ ok: true, rel, tag }));
  }
  if (rel.endsWith('.js')) {
    return simResponse(`// ok:${rel}:${tag}\n`, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
  }
  if (rel.endsWith('.css')) {
    return simResponse(`/* ok:${rel}:${tag} */\n`, { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } });
  }
  if (rel.endsWith('.png')) {
    return simResponse(VALID_PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
  }
  return simResponse(`<!doctype html><html><body><div id="boot-overlay"></div>ok:${rel}:${tag}</body></html>`, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

function createCacheStorage() {
  const stores = new Map();
  const normKey = (req) => (typeof req === 'string' ? req : req.url);
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      async keys() {
        return [...map.keys()].map((u) => new Request(u));
      },
      async match(req, opts = {}) {
        const target = normKey(req);
        if (map.has(target)) return storedResponse(map.get(target));
        if (opts && opts.ignoreSearch) {
          const base = target.split('?')[0];
          for (const [k, v] of map.entries()) {
            if (k.split('?')[0] === base) return storedResponse(v);
          }
        }
        return undefined;
      },
      async put(req, res) {
        map.set(normKey(req), await takeResponse(res));
      },
      async delete(req) {
        return map.delete(normKey(req));
      }
    };
  };
  return {
    stores,
    caches: {
      async keys() { return [...stores.keys()]; },
      async delete(name) { return stores.delete(name); },
      open,
      async match(req, opts) {
        for (const name of stores.keys()) {
          const hit = await (await open(name)).match(req, opts);
          if (hit) return hit;
        }
        return undefined;
      }
    }
  };
}

function bootSW({ origin, scopePath = '/', storage, fetcher, minimal = false, setTimeoutImpl, clearTimeoutImpl }) {
  const baseUrl = new URL(scopePath, origin).href;
  const swUrl = new URL('sw.js', baseUrl).href;
  const handlers = {};
  let claimed = false;
  let skippedWaiting = false;

  const resolveInput = (input) => {
    if (input instanceof Request) return input.url;
    return new URL(String(input), swUrl).href;
  };

  class ScopedRequest extends Request {
    constructor(input, init) {
      const requestedCache = init && init.cache;
      if (input instanceof Request) {
        const nextInit = { ...init };
        if (nextInit.cache === 'reload' || nextInit.cache === 'no-cache') delete nextInit.cache;
        super(input, nextInit);
      } else {
        const nextInit = { ...init };
        if (nextInit.cache === 'reload' || nextInit.cache === 'no-cache') delete nextInit.cache;
        super(resolveInput(input), nextInit);
      }
      if (requestedCache) this._cacheMode = requestedCache;
    }
  }

  const wrappedCaches = {
    keys: () => storage.caches.keys(),
    delete: (k) => storage.caches.delete(k),
    match: (req, opts) => storage.caches.match(resolveInput(req), opts),
    open: async (name) => {
      const c = await storage.caches.open(name);
      const api = {
        keys: () => c.keys(),
        match: (req, opts) => c.match(resolveInput(req), opts),
        put: (req, res) => c.put(resolveInput(req), res)
      };
      if (!minimal) api.delete = (req) => c.delete(resolveInput(req));
      return api;
    }
  };

  const selfObj = minimal
    ? {
        location: { origin },
        clients: { claim() { claimed = true; } },
        skipWaiting() { skippedWaiting = true; },
        addEventListener(type, fn) { handlers[type] = fn; }
      }
    : {
        location: { origin, href: swUrl },
        registration: { scope: baseUrl },
        clients: { async claim() { claimed = true; } },
        skipWaiting() { skippedWaiting = true; },
        addEventListener(type, fn) { handlers[type] = fn; }
      };

  const fetchLog = [];
  const wrappedFetch = async (input, init) => {
    const fullUrl = resolveInput(input);
    const cacheMode = (init && init.cache) || (input instanceof Request ? (input._cacheMode || input.cache) : 'default');
    fetchLog.push({ url: fullUrl, cache: cacheMode, hasSignal: Boolean(init && init.signal) });
    return fetcher(fullUrl, init || {});
  };

  const sandbox = {
    self: selfObj,
    caches: wrappedCaches,
    fetch: wrappedFetch,
    URL,
    Request: ScopedRequest
  };
  if (!minimal) {
    Object.assign(sandbox, {
      Response,
      Headers,
      AbortController,
      setTimeout: setTimeoutImpl || setTimeout,
      clearTimeout: clearTimeoutImpl || clearTimeout
    });
  }

  vm.runInNewContext(SW_CODE, sandbox);

  async function runLifecycle(step) {
    const waits = [];
    handlers[step]({ waitUntil: (p) => waits.push(Promise.resolve(p)) });
    await Promise.all(waits);
  }

  async function dispatchFetch(relOrAbs, { mode = 'cors', throwWaitUntil = false } = {}) {
    const fullUrl = resolveInput(relOrAbs);
    const req = new Request(fullUrl);
    Object.defineProperty(req, 'mode', { value: mode });
    let respPromise = null;
    const waits = [];
    const ev = {
      request: req,
      respondWith(p) { respPromise = Promise.resolve(p); }
    };
    if (!minimal) {
      ev.waitUntil = (p) => {
        if (throwWaitUntil) {
          const err = new Error('The event handler is already finished.');
          err.name = 'InvalidStateError';
          throw err;
        }
        waits.push(Promise.resolve(p));
      };
    }
    handlers.fetch(ev);
    const res = respPromise ? await respPromise : null;
    await Promise.all(waits);
    return res;
  }

  return {
    baseUrl,
    fetchLog,
    runLifecycle,
    dispatchFetch,
    isClaimed: () => claimed,
    isSkippedWaiting: () => skippedWaiting
  };
}

function makeServer({ baseUrl, chapters, online = () => true, overrides = {}, shellTag = 'v21.13' }) {
  return async (fullUrl, init = {}) => {
    if (!online(fullUrl, init)) throw new TypeError('Failed to fetch (offline)');
    const pathname = new URL(fullUrl).pathname;
    if (overrides[pathname]) return overrides[pathname](fullUrl, init);
    const basePath = new URL(baseUrl).pathname;
    const rel = pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname.replace(/^\//, '');
    if (rel.startsWith('data/chapters/') && rel.endsWith('.json')) {
      const id = rel.slice('data/chapters/'.length, -5);
      if (chapters[id]) return jsonResponse(chapters[id]);
      return simResponse('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
    }
    return makeShellResponse(rel, shellTag);
  };
}

// 1. Upgrade v21.12 -> v21.13 with downloaded volume: refreshes mt-218 & mt-219, ignores mt-220 and other caches
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const oldShell = await storage.caches.open('mt-jp-reader-v21.12');
  await oldShell.put(`${origin}/index.html`, new Response('old shell'));
  const otherCache = await storage.caches.open('other-app-v1');
  await otherCache.put(`${origin}/other`, new Response('keep me'));
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));
  await books.put(`${origin}/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.12')));
  await books.put(`${origin}/data/chapters/mt-220.json`, jsonResponse(makeChapter('mt-220', 'v21.12')));

  let isOnline = true;
  const sw = bootSW({
    origin,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      online: () => isOnline,
      chapters: {
        'mt-218': makeChapter('mt-218', 'v21.13'),
        'mt-219': makeChapter('mt-219', 'v21.13'),
        'mt-220': makeChapter('mt-220', 'v21.13-should-not-fetch')
      }
    })
  });

  await sw.runLifecycle('install');
  await sw.runLifecycle('activate');
  assert(sw.isSkippedWaiting() && sw.isClaimed(), 'SW should skipWaiting and claim clients');
  assert(!storage.stores.has('mt-jp-reader-v21.12'), 'Old app cache must be deleted');
  assert(storage.stores.has('mt-jp-reader-v21.13'), 'New app cache must exist');
  assert.equal(await (await (await storage.caches.open('other-app-v1')).match(`${origin}/other`)).text(), 'keep me');

  const fetchedChapters = sw.fetchLog.map((x) => x.url).filter((u) => u.includes('/data/chapters/'));
  assert(fetchedChapters.includes(`${origin}/data/chapters/mt-218.json`), 'mt-218 must be refreshed');
  assert(fetchedChapters.includes(`${origin}/data/chapters/mt-219.json`), 'mt-219 must be refreshed');
  assert(!fetchedChapters.some((u) => u.includes('mt-220.json')), 'Untouched mt-220 must NOT be downloaded');

  // Disconnect immediately without ever visiting mt-219 online!
  isOnline = false;
  const ch218 = await (await sw.dispatchFetch('data/chapters/mt-218.json')).json();
  const ch219 = await (await sw.dispatchFetch('data/chapters/mt-219.json')).json();
  const ch220 = await (await sw.dispatchFetch('data/chapters/mt-220.json')).json();
  assert.equal(ch218.title, 'mt-218 (v21.13)');
  assert.equal(ch219.title, 'mt-219 (v21.13)');
  assert.equal(ch220.title, 'mt-220 (v21.12)');

  // Cold SW restart back online: must NOT refetch mt-219 on subsequent navigations.
  isOnline = true;
  const sw2 = bootSW({
    origin,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      online: () => isOnline,
      chapters: {
        'mt-218': makeChapter('mt-218', 'v21.13'),
        'mt-219': makeChapter('mt-219', 'v21.13')
      }
    })
  });
  await sw2.dispatchFetch('./', { mode: 'navigate' });
  await sw2.dispatchFetch('data/chapters/mt-218.json');
  assert(!sw2.fetchLog.some((x) => x.url.includes('mt-219.json')), 'Already-synced mt-219 must not be refetched after SW restart');
  console.log('✓ 1. Volume upgrade v21.12 -> v21.13 refreshes mt-218 & mt-219 only, preserves mt-220 and other caches');
}

// 2. Only mt-218 cached before upgrade: mt-219 must NOT be downloaded proactively
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));

  const sw = bootSW({
    origin,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      chapters: {
        'mt-218': makeChapter('mt-218', 'v21.13'),
        'mt-219': makeChapter('mt-219', 'v21.13')
      }
    })
  });
  await sw.runLifecycle('install');
  await sw.runLifecycle('activate');

  assert(!sw.fetchLog.some((x) => x.url.includes('mt-219.json')), 'Uncached mt-219 must NOT be downloaded');
  assert.equal(await books.match(`${origin}/data/chapters/mt-219.json`), undefined, 'mt-219 must remain uncached');
  const ch218 = await (await books.match(`${origin}/data/chapters/mt-218.json`)).json();
  assert.equal(ch218.title, 'mt-218 (v21.13)');
  console.log('✓ 2. Uncached affected chapters are NOT proactively downloaded');
}

// 3. GitHub Pages subpath (/mushoku-jp-reader/) + shared-origin isolation
{
  const origin = 'https://tryharder782.github.io';
  const scopePath = '/mushoku-jp-reader/';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/mushoku-jp-reader/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));
  await books.put(`${origin}/mushoku-jp-reader/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.12')));
  await books.put(`${origin}/mushoku-jp-reader/data/chapters/mt-220.json`, jsonResponse(makeChapter('mt-220', 'v21.12')));
  await books.put(`${origin}/other-reader/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'other-app')));
  const otherAppCache = await storage.caches.open('novel-reader-v9');
  await otherAppCache.put(`${origin}/other-reader/index.html`, new Response('other app'));

  let isOnline = true;
  const sw = bootSW({
    origin,
    scopePath,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}${scopePath}`,
      online: () => isOnline,
      chapters: {
        'mt-218': makeChapter('mt-218', 'v21.13-ghp'),
        'mt-219': makeChapter('mt-219', 'v21.13-ghp')
      }
    })
  });
  await sw.runLifecycle('install');
  await sw.runLifecycle('activate');

  assert(!sw.fetchLog.some((x) => x.url.includes('/other-reader/')), 'Must never fetch other app path');
  const otherEntry = await (await books.match(`${origin}/other-reader/data/chapters/mt-219.json`)).json();
  assert.equal(otherEntry.title, 'mt-219 (other-app)', 'Other app chapter on same origin must stay untouched');
  assert(storage.stores.has('novel-reader-v9'), 'Other app cache on same origin must stay untouched');

  isOnline = false;
  const ch219 = await (await sw.dispatchFetch('data/chapters/mt-219.json')).json();
  const ch220 = await (await sw.dispatchFetch('data/chapters/mt-220.json')).json();
  assert.equal(ch219.title, 'mt-219 (v21.13-ghp)');
  assert.equal(ch220.title, 'mt-220 (v21.12)');
  console.log('✓ 3. GitHub Pages subpath (/mushoku-jp-reader/) and shared-origin isolation verified');
}

// 4. Legacy SW migration (mt-jp-reader-v21.6): online refreshes affected, offline during activate preserves all migrated
{
  const origin = 'https://tryharder782.github.io';
  const scopePath = '/mushoku-jp-reader/';

  // 4a. Online upgrade from legacy SW
  {
    const storage = createCacheStorage();
    const old = await storage.caches.open('mt-jp-reader-v21.6');
    await old.put(`${origin}${scopePath}data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.6')));
    await old.put(`${origin}${scopePath}data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.6')));
    await old.put(`${origin}${scopePath}data/chapters/mt-220.json`, jsonResponse(makeChapter('mt-220', 'v21.6')));

    const sw = bootSW({
      origin,
      scopePath,
      storage,
      fetcher: makeServer({
        baseUrl: `${origin}${scopePath}`,
        chapters: {
          'mt-218': makeChapter('mt-218', 'v21.13'),
          'mt-219': makeChapter('mt-219', 'v21.13')
        }
      })
    });
    await sw.runLifecycle('install');
    await sw.runLifecycle('activate');

    assert(!storage.stores.has('mt-jp-reader-v21.6'), 'Legacy cache must be cleaned up');
    const books = await storage.caches.open('mt-jp-books-v1');
    assert.equal((await (await books.match(`${origin}${scopePath}data/chapters/mt-218.json`)).json()).title, 'mt-218 (v21.13)');
    assert.equal((await (await books.match(`${origin}${scopePath}data/chapters/mt-219.json`)).json()).title, 'mt-219 (v21.13)');
    assert.equal((await (await books.match(`${origin}${scopePath}data/chapters/mt-220.json`)).json()).title, 'mt-220 (v21.6)');
  }

  // 4b. Offline during activate from legacy SW: must preserve migrated text, never delete
  {
    const storage = createCacheStorage();
    const old = await storage.caches.open('mt-jp-reader-v21.6');
    await old.put(`${origin}${scopePath}data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.6')));

    let isOnline = true;
    const sw = bootSW({
      origin,
      scopePath,
      storage,
      fetcher: makeServer({
        baseUrl: `${origin}${scopePath}`,
        online: () => isOnline,
        chapters: {}
      })
    });
    await sw.runLifecycle('install');
    isOnline = false;
    await sw.runLifecycle('activate');

    const ch219 = await (await sw.dispatchFetch('data/chapters/mt-219.json')).json();
    assert.equal(ch219.title, 'mt-219 (v21.6)', 'Offline legacy migration must keep readable chapter');
  }
  console.log('✓ 4. Legacy SW migration works both online (refreshed) and offline (preserved)');
}

// 5. Broken responses (HTML captive portal, 503, truncated JSON, wrong id, empty paragraphs) never overwrite offline chapter
{
  const origin = 'https://reader.local';
  const badCases = [
    ['captive HTML 200', () => new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ['HTML disguised as JSON', () => new Response('<html>oops</html>', { status: 200, headers: { 'Content-Type': 'application/json' } })],
    ['HTTP 503', () => new Response('Service Unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } })],
    ['truncated JSON', () => jsonResponse('{"id":"mt-219","paragraphs":[')],
    ['wrong chapter id', () => jsonResponse(makeChapter('mt-218', 'wrong-id'))],
    ['empty paragraphs', () => jsonResponse(JSON.stringify({ id: 'mt-219', paragraphs: [] }))]
  ];

  for (const [label, responder] of badCases) {
    const storage = createCacheStorage();
    const books = await storage.caches.open('mt-jp-books-v1');
    await books.put(`${origin}/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.12-safe')));

    const sw = bootSW({
      origin,
      storage,
      fetcher: makeServer({
        baseUrl: `${origin}/`,
        chapters: { 'mt-218': makeChapter('mt-218', 'v21.13') },
        overrides: { '/data/chapters/mt-219.json': responder }
      })
    });
    await sw.runLifecycle('install');
    await sw.runLifecycle('activate');

    const storedAfterActivate = await (await books.match(`${origin}/data/chapters/mt-219.json`)).json();
    assert.equal(storedAfterActivate.title, 'mt-219 (v21.12-safe)', `${label}: activate overwrote safe offline copy`);

    // Direct fetch while server still returns bad response must ALSO fall back to working cached copy!
    const served = await (await sw.dispatchFetch('data/chapters/mt-219.json')).json();
    assert.equal(served.title, 'mt-219 (v21.12-safe)', `${label}: fetch did not fall back to safe cached copy`);
  }
  console.log('✓ 5. All 6 broken/HTML response types rejected without clobbering working offline text');
}

// 6. Failure during activate -> readable offline -> zero traffic offline -> SW restart -> retry on next online visit (mt-218 only) -> updated!
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));
  await books.put(`${origin}/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.12')));

  let mode = 'fail-219';
  const server = makeServer({
    baseUrl: `${origin}/`,
    online: (u) => {
      if (mode === 'offline') return false;
      if (mode === 'fail-219' && u.includes('mt-219.json')) return false;
      return true;
    },
    chapters: {
      'mt-218': makeChapter('mt-218', 'v21.13'),
      'mt-219': makeChapter('mt-219', 'v21.13')
    }
  });

  const sw1 = bootSW({ origin, storage, fetcher: server });
  await sw1.runLifecycle('install');
  await sw1.runLifecycle('activate');

  // mt-218 succeeded, mt-219 failed -> mt-219 must still be readable v21.12 offline
  mode = 'offline';
  sw1.fetchLog.length = 0;
  assert.equal((await (await sw1.dispatchFetch('data/chapters/mt-218.json')).json()).title, 'mt-218 (v21.13)');
  assert.equal((await (await sw1.dispatchFetch('data/chapters/mt-219.json')).json()).title, 'mt-219 (v21.12)');
  assert((await (await sw1.dispatchFetch('./', { mode: 'navigate' })).text()).includes('id="boot-overlay"'));
  // Only the 3 direct requests were attempted, zero extra retry requests while offline!
  assert.equal(sw1.fetchLog.filter((x) => x.url.includes('mt-219.json')).length, 1, 'No background retries while offline');

  // Simulate SW cold restart, then user comes back online and opens ONLY index.html + mt-218 (NOT mt-219!)
  mode = 'online';
  const sw2 = bootSW({ origin, storage, fetcher: server });
  await sw2.dispatchFetch('./', { mode: 'navigate' });
  await sw2.dispatchFetch('data/chapters/mt-218.json');

  const retry219 = sw2.fetchLog.filter((x) => x.url.includes('mt-219.json'));
  assert.equal(retry219.length, 1, 'mt-219 must be retried exactly once on next online visit');
  assert.equal(sw2.fetchLog.filter((x) => x.url.includes('mt-218.json')).length, 1, 'Already-synced mt-218 must NOT be extra-refetched');

  // Go offline again -> mt-219 is now v21.13!
  mode = 'offline';
  assert.equal((await (await sw2.dispatchFetch('data/chapters/mt-219.json')).json()).title, 'mt-219 (v21.13)');

  // Another cold restart online -> ZERO retries for mt-219 forever!
  mode = 'online';
  const sw3 = bootSW({ origin, storage, fetcher: server });
  await sw3.dispatchFetch('./', { mode: 'navigate' });
  await sw3.dispatchFetch('data/chapters/mt-218.json');
  assert.equal(sw3.fetchLog.filter((x) => x.url.includes('mt-219.json')).length, 0, 'No further traffic once synced');
  console.log('✓ 6. Offline fallback + cold-restart retry on next online visit + zero repeat traffic verified');
}

// 7. Query-string variant in mt-jp-books-v1 is replaced cleanly so ignoreSearch never returns stale copy
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-219.json?old=1`, jsonResponse(makeChapter('mt-219', 'v21.12-query')));

  let isOnline = true;
  const sw = bootSW({
    origin,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      online: () => isOnline,
      chapters: { 'mt-219': makeChapter('mt-219', 'v21.13') }
    })
  });
  await sw.runLifecycle('install');
  await sw.runLifecycle('activate');

  isOnline = false;
  const ch219 = await (await sw.dispatchFetch('data/chapters/mt-219.json')).json();
  assert.equal(ch219.title, 'mt-219 (v21.13)');
  const keys = (await books.keys()).map((r) => r.url);
  assert.deepEqual(keys, [`${origin}/data/chapters/mt-219.json`], 'Stale query variant must be cleaned up');
  console.log('✓ 7. Query-string cached variant replaced atomically with canonical fresh chapter');
}

// 8. Minimal VM harness compatibility (no Response, AbortController, setTimeout, registration, cache.delete, fetch waitUntil)
{
  const origin = 'https://reader.test';
  const storage = createCacheStorage();
  const old = await storage.caches.open('mt-jp-reader-v21.7');
  await old.put(`${origin}/data/chapters/mt-218.json`, new Response('saved chapter'));
  await old.put(`${origin}/data/chapters/mt-220.json`, new Response('untouched chapter'));

  let isOnline = true;
  const sw = bootSW({
    origin,
    storage,
    minimal: true,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      online: () => isOnline,
      chapters: {
        'mt-218': makeChapter('mt-218', 'v21.13'),
        'mt-219': makeChapter('mt-219', 'v21.13')
      }
    })
  });
  await sw.runLifecycle('install');
  await sw.runLifecycle('activate');
  await sw.dispatchFetch('data/chapters/mt-219.json');

  isOnline = false;
  assert.equal((await (await sw.dispatchFetch('data/chapters/mt-218.json')).json()).title, 'mt-218 (v21.13)');
  assert.equal((await (await sw.dispatchFetch('data/chapters/mt-219.json')).json()).title, 'mt-219 (v21.13)');
  assert.equal(await (await sw.dispatchFetch('data/chapters/mt-220.json')).text(), 'untouched chapter');
  console.log('✓ 8. Minimal VM harness compatibility verified');
}

// 9. SPA recovery without reload (opening another chapter online) + anti-spam cooldown on repeated failures
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));
  await books.put(`${origin}/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.12')));
  await books.put(`${origin}/data/chapters/mt-220.json`, jsonResponse(makeChapter('mt-220', 'v21.12')));

  let mode = 'online';
  const server = makeServer({
    baseUrl: `${origin}/`,
    online: () => mode !== 'offline',
    chapters: {
      'mt-218': makeChapter('mt-218', 'v21.13'),
      'mt-219': makeChapter('mt-219', 'v21.13'),
      'mt-220': makeChapter('mt-220', 'v21.12'),
      'mt-221': makeChapter('mt-221', 'v21.12'),
      'mt-222': makeChapter('mt-222', 'v21.12')
    },
    overrides: {
      '/data/chapters/mt-219.json': () => {
        if (mode === 'fail-219') return new Response('err', { status: 503 });
        return jsonResponse(makeChapter('mt-219', 'v21.13'));
      }
    }
  });

  // 9a. Install online, then activate offline -> later open mt-220 online (no page reload!) -> retries & updates mt-218 + mt-219
  const sw = bootSW({ origin, storage, fetcher: server });
  await sw.runLifecycle('install');
  mode = 'offline';
  await sw.runLifecycle('activate');

  mode = 'fail-219';
  sw.fetchLog.length = 0;
  // Open 3 chapters rapidly while mt-219 returns 503: cooldown must cap mt-219 retries to 1 (no spam!)
  await sw.dispatchFetch('data/chapters/mt-220.json');
  await sw.dispatchFetch('data/chapters/mt-221.json');
  await sw.dispatchFetch('data/chapters/mt-222.json');
  assert.equal(sw.fetchLog.filter((x) => x.url.includes('mt-219.json')).length, 1, 'Cooldown must prevent retry spam across rapid chapter opens');
  assert.equal(sw.fetchLog.filter((x) => x.url.includes('mt-218.json')).length, 1, 'mt-218 must have succeeded on first retry');

  // Old mt-219 still intact offline; next online navigation updates mt-219 once and finishes
  mode = 'offline';
  assert.equal((await (await sw.dispatchFetch('data/chapters/mt-218.json')).json()).title, 'mt-218 (v21.13)');
  assert.equal((await (await sw.dispatchFetch('data/chapters/mt-219.json')).json()).title, 'mt-219 (v21.12)');

  mode = 'online';
  sw.fetchLog.length = 0;
  await sw.dispatchFetch('./', { mode: 'navigate' });
  assert.equal(sw.fetchLog.filter((x) => x.url.includes('mt-219.json')).length, 1, 'mt-219 must succeed on next real online navigation');
  assert.equal(sw.fetchLog.filter((x) => x.url.includes('mt-218.json')).length, 0, 'Already-synced mt-218 must not be re-fetched');

  mode = 'offline';
  assert.equal((await (await sw.dispatchFetch('data/chapters/mt-219.json')).json()).title, 'mt-219 (v21.13)');
  console.log('✓ 9. SPA recovery without reload + anti-spam cooldown verified');
}

// 10. Failed / partial / captive-portal install during v21.12 -> v21.13 aborts cleanly and preserves v21.12
{
  const origin = 'https://reader.local';
  const failCases = [
    ['network drop mid-install', { '/data/dict-core.json.gz': () => { throw new TypeError('network lost'); } }],
    ['HTTP 503 on novel-history-2', { '/data/novel-history-2.json.gz': () => new Response('Unavailable', { status: 503 }) }],
    ['captive HTML on dict-core.json.gz', { '/data/dict-core.json.gz': () => new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) }],
    ['captive HTML disguised as octet-stream on .json.gz', { '/data/kanji-db.json.gz': () => new Response('<html>Login</html>', { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }) }],
    ['captive HTML on index.html', { '/': () => new Response('<!doctype html><html><body>WiFi Login</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) }],
    ['captive HTML on js/app.js', { '/js/app.js': () => new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'Content-Type': 'text/javascript' } }) }]
  ];

  for (const [label, overrides] of failCases) {
    const storage = createCacheStorage();
    const oldShell = await storage.caches.open('mt-jp-reader-v21.12');
    await oldShell.put(`${origin}/index.html`, makeShellResponse('index.html', 'v21.12'));
    const books = await storage.caches.open('mt-jp-books-v1');
    await books.put(`${origin}/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));

    const sw = bootSW({
      origin,
      storage,
      fetcher: makeServer({
        baseUrl: `${origin}/`,
        chapters: {},
        overrides
      })
    });

    await assert.rejects(() => sw.runLifecycle('install'), `${label}: install must reject instead of activating a broken cache`);
    assert.equal(sw.isSkippedWaiting(), false, `${label}: skipWaiting must not be called on failed install`);
    assert(!storage.stores.has('mt-jp-reader-v21.13'), `${label}: failed install must not create partial v21.13 cache`);
    assert(storage.stores.has('mt-jp-reader-v21.12'), `${label}: working v21.12 cache must remain intact`);
    assert.equal((await (await books.match(`${origin}/data/chapters/mt-218.json`)).json()).title, 'mt-218 (v21.12)');
  }
  console.log('✓ 10. Failed/partial/captive-portal install rejects cleanly without skipping waiting or wiping v21.12');
}

// 11. Stalled socket during install aborts via timeout instead of hanging indefinitely
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const oldShell = await storage.caches.open('mt-jp-reader-v21.12');
  await oldShell.put(`${origin}/index.html`, makeShellResponse('index.html', 'v21.12'));

  // Accelerate SW timers so the 45s install timeout fires in 15ms inside this test.
  const fastSetTimeout = (fn) => setTimeout(fn, 15);
  let sawAbortSignal = false;
  const sw = bootSW({
    origin,
    storage,
    setTimeoutImpl: fastSetTimeout,
    clearTimeoutImpl: clearTimeout,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      chapters: {},
      overrides: {
        '/data/dict-core.json.gz': (_url, init) => new Promise((_resolve, reject) => {
          sawAbortSignal = Boolean(init && init.signal);
          if (init && init.signal) {
            init.signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        })
      }
    })
  });

  await assert.rejects(() => sw.runLifecycle('install'), /aborted/i, 'Stalled install must abort on timeout');
  assert(sawAbortSignal, 'Install fetch must pass an AbortController signal');
  assert.equal(sw.isSkippedWaiting(), false, 'Timed-out install must not skipWaiting');
  assert(!storage.stores.has('mt-jp-reader-v21.13'), 'Timed-out install must not create partial v21.13 cache');
  assert(storage.stores.has('mt-jp-reader-v21.12'), 'v21.12 cache must stay intact after install timeout');
  console.log('✓ 11. Stalled install socket aborts cleanly via timeout without hanging');
}

// 12. Runtime fetch validation: captive portal HTML & HTTP 503 never poison cache-first .json.gz or shell assets,
// fall back to working cached shell, suppress spurious retries on captive portal, and never cache sw.js
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-219.json`, jsonResponse(makeChapter('mt-219', 'v21.12')));

  let mode = 'online';
  const sw = bootSW({
    origin,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      online: (u) => !(mode === 'fail-219-only' && u.includes('mt-219.json')),
      chapters: { 'mt-219': makeChapter('mt-219', 'v21.13') },
      overrides: {
        '/data/extra-miss.json.gz': () => {
          if (mode === 'captive') {
            return new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          return makeShellResponse('data/extra-miss.json.gz', 'v21.13');
        },
        '/': () => {
          if (mode === 'captive') {
            return new Response('<!doctype html><html><body>WiFi Login</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          if (mode === '503') return new Response('Down', { status: 503 });
          return makeShellResponse('', 'v21.13');
        },
        '/js/app.js': () => {
          if (mode === 'captive') {
            return new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          if (mode === '503') return new Response('Down', { status: 503 });
          return makeShellResponse('js/app.js', 'v21.13');
        },
        '/data/mushoku-glossary.json': () => {
          if (mode === 'captive') {
            return new Response('<!doctype html><html>Login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          if (mode === '503') return new Response('Down', { status: 503 });
          return makeShellResponse('data/mushoku-glossary.json', 'v21.13');
        }
      }
    })
  });

  await sw.runLifecycle('install');
  // Leave mt-219 pending after activate so we can check captive portal does NOT trigger spurious retries
  mode = 'fail-219-only';
  await sw.runLifecycle('activate');

  // Switch to captive portal mode
  mode = 'captive';
  sw.fetchLog.length = 0;

  // 12a. Cache-miss .json.gz behind captive portal must NOT be cached into mt-jp-reader-v21.13!
  await sw.dispatchFetch('data/extra-miss.json.gz');
  const shellCache = await storage.caches.open('mt-jp-reader-v21.13');
  assert.equal(await shellCache.match(`${origin}/data/extra-miss.json.gz`), undefined, 'Captive HTML must NEVER poison cache-first .json.gz');

  // 12b. Shell navigation, JS, and metadata JSON behind captive portal fall back to cached working shell & do NOT overwrite cache
  const navRes = await sw.dispatchFetch('./', { mode: 'navigate' });
  assert((await navRes.text()).includes('id="boot-overlay"'), 'Captive portal nav must fall back to cached index.html');
  assert.equal(sw.fetchLog.filter((x) => x.url.includes('mt-219.json')).length, 0, 'Captive portal HTML must NOT trigger pending chapter retries');

  const jsRes = await sw.dispatchFetch('js/app.js');
  assert((await jsRes.text()).includes('ok:js/app.js'), 'Captive portal JS must fall back to cached app.js');

  const glossRes = await sw.dispatchFetch('data/mushoku-glossary.json');
  assert.equal((await glossRes.json()).rel, 'data/mushoku-glossary.json', 'Captive portal JSON must fall back to cached glossary');

  // 12c. HTTP 503 on shell/JS/JSON also falls back cleanly to cached working shell
  mode = '503';
  assert((await (await sw.dispatchFetch('./', { mode: 'navigate' })).text()).includes('id="boot-overlay"'), 'HTTP 503 nav must fall back to cached shell');
  assert((await (await sw.dispatchFetch('js/app.js')).text()).includes('ok:js/app.js'), 'HTTP 503 JS must fall back to cached app.js');
  assert.equal((await (await sw.dispatchFetch('data/mushoku-glossary.json')).json()).rel, 'data/mushoku-glossary.json', 'HTTP 503 JSON must fall back to cached glossary');

  // 12d. sw.js itself is bypassed (not intercepted / not cached in mt-jp-reader-v21.13)
  const swSelfRes = await sw.dispatchFetch('sw.js');
  assert.equal(swSelfRes, null, 'sw.js must not be intercepted by fetch handler');
  assert.equal(await shellCache.match(`${origin}/sw.js`), undefined, 'sw.js must never be cached inside CACHE_NAME');

  // 12e. Once back online, metadata JSON uses no-cache and extra-miss.json.gz caches cleanly
  mode = 'online';
  sw.fetchLog.length = 0;
  await sw.dispatchFetch('data/mushoku-glossary.json');
  assert.equal(sw.fetchLog.find((x) => x.url.endsWith('mushoku-glossary.json'))?.cache, 'no-cache', 'Metadata JSON must bypass stale HTTP cache');
  await sw.dispatchFetch('data/extra-miss.json.gz');
  assert(await shellCache.match(`${origin}/data/extra-miss.json.gz`), 'Valid .json.gz should cache once network recovers');
  console.log('✓ 12. Captive portal HTML & HTTP 503 never poison .json.gz/shell, fall back safely, and skip sw.js');
}

// 13. InvalidStateError from event.waitUntil does not discard fresh online chapter or shell responses
{
  const origin = 'https://reader.local';
  const storage = createCacheStorage();
  const books = await storage.caches.open('mt-jp-books-v1');
  await books.put(`${origin}/data/chapters/mt-218.json`, jsonResponse(makeChapter('mt-218', 'v21.12')));

  let mode = 'online';
  const sw = bootSW({
    origin,
    storage,
    fetcher: makeServer({
      baseUrl: `${origin}/`,
      online: () => mode !== 'offline',
      chapters: { 'mt-218': makeChapter('mt-218', 'v21.13') }
    })
  });
  await sw.runLifecycle('install');
  mode = 'offline';
  await sw.runLifecycle('activate');

  mode = 'online';
  const ch218 = await (await sw.dispatchFetch('data/chapters/mt-218.json', { throwWaitUntil: true })).json();
  assert.equal(ch218.title, 'mt-218 (v21.13)', 'Fresh chapter response must not be discarded if waitUntil throws');
  const nav = await (await sw.dispatchFetch('./', { mode: 'navigate', throwWaitUntil: true })).text();
  assert(nav.includes('id="boot-overlay"'), 'Fresh shell response must not be discarded if waitUntil throws');
  console.log('✓ 13. Resilient keepAlive prevents waitUntil InvalidStateError from breaking fresh responses');
}

console.log('\nALL CHAPTER REFRESH TESTS PASSED!');
