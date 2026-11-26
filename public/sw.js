const CACHE_NAME = "wealth-pwa-shell-b1b59cda63d3";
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
    // Skip writing query-string HTML fetches (e.g. ./index.html?t=...) to avoid Cache Storage pollution
    const hasQuery = Boolean(url.search);
    let resolveCacheDone;
    const cacheDonePromise = new Promise((resolve) => {
      resolveCacheDone = resolve;
    });
    event.waitUntil(cacheDonePromise);

    event.respondWith(
      fetch(new Request(req.url, { cache: "no-store", credentials: "same-origin" }))
        .then((res) => {
          if (res && res.status === 200 && !hasQuery) {
            const clone1 = res.clone();
            const clone2 = res.clone();
            caches
              .open(CACHE_NAME)
              .then((cache) =>
                Promise.all([
                  cache.put(req, clone1),
                  cache.put("./index.html", clone2)
                ])
              )
              .catch(() => undefined)
              .finally(() => resolveCacheDone());
          } else {
            resolveCacheDone();
          }
          return res;
        })
        .catch(() => {
          resolveCacheDone();
          return caches.match(req).then((cached) => cached || caches.match("./index.html"));
        })
    );
    return;
  }

  // Network-first with cache fallback for manifest & icons (skip timestamp cache-busted exports ?t=...)
  const hasTimestampBust = url.searchParams.has("t");
  let resolveAssetCacheDone;
  const assetCacheDonePromise = new Promise((resolve) => {
    resolveAssetCacheDone = resolve;
  });
  event.waitUntil(assetCacheDonePromise);

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && !hasTimestampBust) {
          const clone = res.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(req, clone))
            .catch(() => undefined)
            .finally(() => resolveAssetCacheDone());
        } else {
          resolveAssetCacheDone();
        }
        return res;
      })
      .catch(() => {
        resolveAssetCacheDone();
        return caches.match(req);
      })
  );
});
