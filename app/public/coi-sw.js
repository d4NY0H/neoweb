/*
 * Cross-origin isolation for static hosts that cannot send headers (GitHub
 * Pages). The worker engine needs SharedArrayBuffer, so this service worker
 * adds the COOP/COEP headers to every same-origin response. It caches nothing.
 * A page that cannot be fetched is answered with a short notice; it never
 * reloads by itself.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  // Chromium's DevTools sends these; fetch() throws on them.
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
  if (new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(request).then((response) => {
      if (response.status === 0) return response;
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      const empty = [204, 205, 304].includes(response.status);
      return new Response(empty ? null : response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }).catch(() => fetchFailed(request)),
  );
});

/** Pages get a readable notice; everything else stays an ordinary network error. */
function fetchFailed(request) {
  if (request.mode !== 'navigate') return Response.error();
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>neoweb</title>' +
      '<body style="background:#050506;color:#f2f2f4;font-family:system-ui,sans-serif;padding:24px">' +
      '<p>neoweb could not be loaded. Check your connection.</p>' +
      '<p><a href="" style="color:inherit">Try again</a></p>',
    {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
    },
  );
}
