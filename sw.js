// Caches the app shell so the scorecard opens with no connection.
// Cached files are served first and refreshed in the background, so an
// updated deploy shows up the next time the app is opened.
const CACHE = 'badminton-scorecard-v1';
const SHELL_URL = new URL('./', self.location).href;
const SHELL = [
  './',
  'styles.css',
  'app.js',
  'manifest.json',
  'fonts/barlow-latin-400-normal.woff2',
  'fonts/barlow-latin-500-normal.woff2',
  'fonts/barlow-latin-600-normal.woff2',
  'fonts/barlow-latin-700-normal.woff2',
  'fonts/barlow-condensed-latin-500-normal.woff2',
  'fonts/barlow-condensed-latin-600-normal.woff2',
  'fonts/barlow-condensed-latin-700-normal.woff2',
  'icons/icon.svg',
  'icons/favicon-32.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-192.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

// A cached response that came from a redirect can't answer a page load,
// so store a plain copy instead.
async function storable(response) {
  if (!response.redirected) return response;
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.all(
        SHELL.map(async url => {
          const response = await fetch(url, { cache: 'reload' });
          if (!response.ok) throw new Error(`Could not cache ${url}: ${response.status}`);
          await cache.put(url, await storable(response));
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter(name => name !== CACHE).map(name => caches.delete(name)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Any way of opening the app (./, index.html, ?source=pwa) maps to the cached shell.
  const isShell = request.mode === 'navigate' && (url.pathname.endsWith('/') || url.pathname.endsWith('/index.html'));
  const key = isShell ? SHELL_URL : request;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(key, { ignoreSearch: true });
      const refresh = fetch(request).then(async response => {
        if (response.status === 200) await cache.put(key, await storable(response.clone()));
        return response;
      });
      if (cached) {
        event.waitUntil(refresh.catch(() => {}));
        return cached;
      }
      return refresh;
    })()
  );
});
