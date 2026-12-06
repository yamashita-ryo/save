// アプリ本体（HTML/JS/CSS）をキャッシュして、オフラインでも起動できるようにする。
// セーブやROMはIndexedDBにあり、ここでは扱わない。
// ファイルを更新したら CACHE のバージョンを上げること。

const CACHE = 'gbc-save-v2';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/app.js',
  './js/db.js',
  './js/rom.js',
  './js/rtc.js',
  './js/sav.js',
  './js/backup.js',
  './js/share.js',
  './js/play.js',
  './js/input.js',
  './js/audio.js',
  './js/audio-worklet.js',
  './js/savesync.js',
  './js/core/gameboy.js',
  './js/core/bus.js',
  './js/core/cpu.js',
  './js/core/ppu.js',
  './js/core/apu.js',
  './js/core/cart.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-180.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(
      (hit) =>
        hit ||
        fetch(req).catch(() => (req.mode === 'navigate' ? caches.match('./index.html') : Response.error())),
    ),
  );
});
