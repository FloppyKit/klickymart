/* App-shell cache only. Never caches query strings, WebSocket payloads, or secrets. */
const CACHE = "km-client-shell-v1";
const SHELL = [
  "./",
  "./index.html",
  "./app.js",
  "./styles.css",
  "./manifest.webmanifest",
  "./favicon.svg",
  "./icon-192.png",
  "./logo-512.png",
  "./apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.search) return;
  const path = url.pathname;
  const shellHit = SHELL.some((item) => {
    const name = item.replace("./", "");
    return name === "" ? path.endsWith("/") : path.endsWith("/" + name) || path.endsWith(name);
  });
  if (!shellHit) return;
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
