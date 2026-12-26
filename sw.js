// アプリ本体（HTML/JS/CSS）をキャッシュして、オフラインでも起動できるようにする。
// セーブやROMはIndexedDBにあり、ここでは扱わない。
// オフライン用の保存先。ファイルを足したら ASSETS に追加し、CACHE のバージョンを上げること。

const CACHE = 'gbc-save-v5';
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
  './js/netlink.js',
  './js/linkui.js',
  './js/qr.js',
  './js/scan.js',
  './js/vendor/jsQR.js',
  './js/vendor/jsQR-LICENSE.txt',
  './js/core/gameboy.js',
  './js/core/bus.js',
  './js/core/cpu.js',
  './js/core/ppu.js',
  './js/core/apu.js',
  './js/core/cart.js',
  './js/core/link.js',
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

// ネットワーク優先: つながっているときは常に最新のファイルを取り、キャッシュも更新する。
// つながらないとき（オフライン）だけキャッシュから返す。
// （以前の「キャッシュ優先」だと、更新を公開しても古い画面が出続けてしまうため）
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: true }).then(
          (hit) => hit || (req.mode === 'navigate' ? caches.match('./index.html') : Response.error()),
        ),
      ),
  );
});
