// Keeps the page on the phone, so it opens without a connection.
const VERSION = 'fighter-dc3861d6cc';
const FILES = ['./', 'index.html', 'HyperHLE-51e94f9e12.js', 'engine1-a4fcfaf24b.bin', 'engine2-d3061b013d.bin', 'engine3-f27a5e29f2.bin', 'pack1-0396bd200d.bin', 'pack2-4c09c70f96.bin', 'app-b2270f851d.js', 'style-be8484dd2e.css', 'manifest.webmanifest', 'apple-touch-icon.png', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'licenses.html'];
addEventListener('install', (e) => e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, {cache: 'reload'})))).then(() => skipWaiting())));
addEventListener('activate', (e) => e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((n) => n === '843e82282836' || (n.startsWith('fighter-') && n !== VERSION)).map((n) => caches.delete(n)))).then(() => clients.claim())));
addEventListener('fetch', (e) => {
  if (e.request.method != 'GET' || new URL(e.request.url).origin != location.origin) return;
  e.respondWith(caches.open(VERSION).then((c) => c.match(e.request, {ignoreSearch: true})).then((r) => r || fetch(e.request)));
});
