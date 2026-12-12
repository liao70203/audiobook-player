// 快取 App 本體以便離線開啟；音檔離線由 IndexedDB 處理，這裡不攔截。
const VERSION = 'tingshu-v17';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
const NET_WAIT = 2500; // 網路超過這麼久沒回應（訊號很弱）就先用快取打開，新版在背景下載，下次開啟生效

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (!e.request.url.startsWith(self.registration.scope)) return; // 播放器以外（books/ 音檔、library.json）直接走網路
  // App 本體：先用網路（拿到最新版）；網路失敗或太慢才用快取
  // cache: 'no-cache' → 每次向伺服器確認（避開 GitHub Pages 10 分鐘的 HTTP 快取）
  const net = fetch(new Request(e.request.url, { cache: 'no-cache', credentials: 'same-origin' })).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); } // 錯誤頁不存
    return r;
  });
  const cached = () => caches.match(e.request, { ignoreSearch: true })
    .then((r) => r || (e.request.mode === 'navigate' ? caches.match('index.html') : undefined));
  e.respondWith(new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done && r) { done = true; resolve(r); } };
    net.then(finish, () => cached().then((r) => { if (!done) { done = true; resolve(r || Response.error()); } }));
    setTimeout(() => cached().then(finish), NET_WAIT);
  }));
  e.waitUntil(net.catch(() => {})); // 讓背景下載的新版存進快取
});
