/* App-shell cache only. Never caches query strings, WebSocket payloads, or secrets. */
const CACHE = "km-client-shell-__KM_SHELL_HASH__";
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

const APP_SHELL = ["./index.html", "./app.js", "./styles.css", "./manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  self.skipWaiting();
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((k) => k.startsWith("km-client-shell-") && k !== CACHE).map((k) => caches.delete(k)),
  )).then(() => self.clients.claim()));
});

function isAppShell(path) {
  if (path.endsWith("/")) return true;
  return APP_SHELL.some((item) => {
    const name = item.replace("./", "");
    return path.endsWith("/" + name) || path.endsWith(name);
  });
}

function isShell(path) {
  return SHELL.some((item) => {
    const name = item.replace("./", "");
    return name === "" ? path.endsWith("/") : path.endsWith("/" + name) || path.endsWith(name);
  });
}

/** network-first for app shell documents and scripts; cache is only the offline fallback. */
async function networkFirst(req) {
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.status === 200) {
      const cache = await caches.open(CACHE);
      await cache.put(req, fresh.clone());
    }
    return fresh;
  } catch {
    const hit = await caches.match(req);
    if (hit) return hit;
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.search) return;
  if (url.protocol === "ws:" || url.protocol === "wss:") return;
  const path = url.pathname;
  if (isAppShell(path)) {
    event.respondWith(networkFirst(req));
    return;
  }
  if (!isShell(path)) return;
  event.respondWith(caches.match(req).then((hit) => hit || fetch(req)));
});
