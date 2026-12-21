/* 데이터가 약한 골프장에서도 앱이 열리도록 화면 파일을 폰에 보관해 두는 장치 */
const CACHE = 'golf-dist-v2';
const CORE = ['./', './index.html', './style.css', './app.js', './manifest.json',
  './favicon.svg', './favicon-32.png', './apple-touch-icon.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const host = new URL(e.request.url).hostname;
  // 날씨·고도·위성사진은 늘 새로 받는다
  if (host.includes('open-meteo') || host.includes('arcgisonline')) return;
  // 먼저 인터넷에서 받고, 안 되면 보관해 둔 것을 쓴다
  e.respondWith(
    fetch(e.request).then(r => {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
      return r;
    }).catch(() => caches.match(e.request))
  );
});
