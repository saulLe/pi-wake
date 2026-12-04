/* Pi Admin Service Worker：静态资源做离线兜底；HTML / API / SSE 永不缓存 */
/* 缓存版本：改前端后务必升级，旧缓存会在 activate 时自动清掉 */
const CACHE = "pi-admin-shell-v121";
/* 关键：不要把 "/" 或 "/index.html" 放进 SHELL。
   入口 HTML 一旦进缓存，PWA / 独立窗口就可能一直渲染旧页面，
   表现出来就是「改了前端却没生效」「头部控件全都不见了」。 */
const SHELL = [
  "/style.css", "/app.js", "/manifest.webmanifest",
  "/icons/icon-192.png", "/icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 所有 API（含 SSE 长连接）直连，避免缓存导致状态不更新
  if (url.pathname.startsWith("/api/")) return;
  // 导航 / HTML 只走网络，绝不回退缓存：每次打开都拿最新前端
  if (req.mode === "navigate" || url.pathname === "/" || url.pathname.endsWith(".html")) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && SHELL.includes(url.pathname)) {
          const copy = res.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(url.pathname, copy)));
        }
        return res;
      })
      .catch(() => caches.match(url.pathname))
  );
});
