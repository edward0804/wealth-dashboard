const CACHE_NAME = "wealth-pwa-shell-cbd48629f109";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icons/apple-touch-icon.png?v=3",
  "./icons/icon-192.png?v=3",
  "./icons/icon-512.png?v=3"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((asset) =>
            fetch(new Request(asset, { cache: "reload" }))
              .then((res) => (res && res.ok ? cache.put(asset, res) : undefined))
              .catch(() => undefined)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Never intercept API endpoints, version check manifest, or cross-origin requests
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname.endsWith("/version.json") ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  const isHtmlNav =
    req.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname.endsWith("/index.html");

  if (isHtmlNav) {
    // Always bypass HTTP disk cache for HTML shell on iOS PWA; fall back to Cache Storage only when offline
    event.respondWith(
      fetch(new Request(req.url, { cache: "no-store", credentials: "same-origin" }))
        .then((res) => {
          if (res && res.status === 200) {
            const clone1 = res.clone();
            const clone2 = res.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(req, clone1);
              cache.put("./index.html", clone2);
            });
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((cached) => cached || caches.match("./index.html"))
        )
    );
    return;
  }

  // Network-first with cache fallback for manifest & icons
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
