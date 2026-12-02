// v2：改成「網路優先」——每次都先試著抓最新版本，只有離線的時候才退回
// 快取版本。這樣以後更新 app.js / index.html，手機上會直接吃到新版，
// 不用再手動清瀏覽器資料。
const CACHE = "meeting-recorder-v15";
const ASSETS = ["./", "index.html", "style.css", "app.js", "manifest.json", "mp3-worker.js", "lame.min.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // 呼叫 Cloudflare Worker（/upload、/generate、/cleanup，跟這個網站不同網域）
  // 一律直接走網路，不要進下面的快取邏輯：
  // 1) 這些是每次都不一樣的即時請求（上傳錄音、串流產生會議記錄），
  //    快取起來沒有意義；
  // 2) 這裡原本只排除了舊版的 /process，但 Worker 早就改成 /upload、
  //    /generate、/cleanup 三個端點，沒有一個還叫 /process——結果就是
  //    每錄一次會議，這三個請求都被 cache.put 存進 Cache Storage，
  //    而且從來不會被清掉，手機容量會被越存越多垃圾佔滿。
  //    改成「不是同網域就跳過」，之後不管 Worker 加減端點都不用再改這裡。
  // 順便把非 GET 的請求也排除（上面這三個本來就都是 POST），
  // 快取邏輯本來就只該用在這個網站自己的靜態檔案上。
  if (url.origin !== self.location.origin || e.request.method !== "GET") return;

  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request)) // 離線時才退回快取
  );
});
