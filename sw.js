// Bump CACHE when you change any app file, so phones pick up the new version.
// Also update APP_VERSION in app.js.
const CACHE = 'scanner-v4';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'cvops.js', 'backup.js', 'smart.js', 'debug.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'lib/jspdf.umd.min.js', 'lib/fflate.min.js'];

// Big vendored engines live in their own cache that survives app updates, so a release doesn't re-download
// ~30 MB. Bump LIBS only when one of these files changes (e.g. a new OpenCV or Tesseract version).
const LIBS = 'scanner-libs-1'; // opencv 5.0.0, tesseract.js 7.0.0 + core 7.0.0, tessdata best_int 4.0.0
const BIG = ['lib/opencv.js', 'lib/ocr/tesseract.min.js', 'lib/ocr/worker.min.js',
  'lib/ocr/eng.traineddata.gz', 'lib/ocr/ind.traineddata.gz',
  'lib/ocr/tesseract-core-simd-lstm.wasm.js', 'lib/ocr/tesseract-core-lstm.wasm.js', 'lib/ocr/tesseract-core-relaxedsimd-lstm.wasm.js'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SHELL);
    // Engines are cached best-effort so a flaky connection doesn't block the update; anything missing is
    // fetched and cached on first use.
    const libs = await caches.open(LIBS);
    await Promise.all(BIG.map(async u => { if (!await libs.match(u)) await libs.add(u).catch(() => {}); }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE && k !== LIBS) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res && res.ok) {
        const isLib = BIG.some(u => new URL(u, self.registration.scope).href === new URL(req.url).href.split('?')[0]);
        (await caches.open(isLib ? LIBS : CACHE)).put(req, res.clone());
      }
      return res;
    } catch (err) {
      if (req.mode === 'navigate') return caches.match('index.html');
      throw err;
    }
  })());
});
