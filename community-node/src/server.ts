import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import {
  checkDomainCore,
  computeStats,
  findAlternatives,
  normalizeDomainInput,
  parseRaw,
  querySnapshot,
  rowToCompact,
  validateQueryParams,
} from "@klickymart/core";
import type { CommunityStore } from "./store.js";
import { handleMcpRequest } from "./mcp.js";

const MAX_MCP_BODY_BYTES = 64 * 1024; // 64 KiB cap

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
};

const CLIENT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; object-src 'none'; connect-src wss: ws:; frame-ancestors 'none'";

export interface CommunityServerOptions {
  store: CommunityStore;
  host?: string;
  port?: number;
  relays?: readonly string[];
  clientDir?: string | null;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const txt = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(txt);
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  const cl = req.headers["content-length"];
  if (cl !== undefined) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return Promise.resolve({ ok: false, status: 413, error: "request body too large" });
    }
  }
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;

    const finish = (res: { ok: true; text: string } | { ok: false; status: number; error: string }) => {
      if (done) return;
      done = true;
      resolvePromise(res);
    };

    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish({ ok: false, status: 413, error: "request body too large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, status: 400, error: "request stream error" }));
  });
}

function serveStaticClient(res: ServerResponse, clientRootReal: string, subPath: string): void {
  if (subPath.includes("\0") || subPath.includes("\\") || subPath.includes("..")) {
    sendJson(res, 400, { error: "invalid_path" });
    return;
  }
  const rel = subPath === "" || subPath === "/" ? "index.html" : subPath.replace(/^\/+/, "");
  const candidate = resolve(clientRootReal, rel);
  if (candidate !== clientRootReal && !candidate.startsWith(clientRootReal + sep)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  if (!existsSync(candidate)) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  if (realFile !== clientRootReal && !realFile.startsWith(clientRootReal + sep)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  const st = statSync(realFile);
  if (!st.isFile()) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  const ext = extname(realFile).toLowerCase();
  const mime = MIME_TYPES[ext] ?? "application/octet-stream";
  const body = readFileSync(realFile);
  res.writeHead(200, {
    "Content-Type": mime,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": CLIENT_CSP,
    "Cache-Control": "no-cache",
  });
  res.end(body);
}

export function createCommunityServer(opts: CommunityServerOptions): Server {
  const { store } = opts;
  const relays = [...(opts.relays ?? [])];
  const clientRootReal = opts.clientDir && existsSync(opts.clientDir) ? realpathSync(opts.clientDir) : null;

  return createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host || `${opts.host ?? "127.0.0.1"}:${opts.port ?? 8787}`;
      const origin = `http://${hostHeader}`;
      const url = new URL(req.url || "/", origin);
      const path = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (path === "/mcp" && method === "POST") {
        const bodyRes = await readBoundedBody(req, MAX_MCP_BODY_BYTES);
        if (!bodyRes.ok) {
          res.setHeader("Connection", "close");
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyRes.text);
        } catch {
          sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          return;
        }
        const out = handleMcpRequest(parsed, store, origin);
        if (out.status === 202 && !out.body) {
          res.writeHead(202, { "X-Content-Type-Options": "nosniff" });
          res.end();
          return;
        }
        sendJson(res, out.status, out.body);
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }

      if (path === "/health") {
        const snap = store.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          count: snap.rows.length,
          version: snap.version,
          relays,
          trusted_crawlers: store.trustedCrawlers,
          trusted_crawlers_list: store.trustedCrawlersList?.raw ?? null,
          last_sync_at: store.getMeta("last_sync_at"),
        });
        return;
      }

      if (path === "/stats") {
        const snap = store.getSnapshot();
        sendJson(res, 200, {
          version: snap.version,
          relays,
          trusted_crawlers: store.trustedCrawlers,
          trusted_crawlers_list: store.trustedCrawlersList?.raw ?? null,
          last_sync_at: store.getMeta("last_sync_at"),
          events_by_kind: store.eventCountsByKind(),
          catalog: computeStats(snap.rows),
        });
        return;
      }

      if (path === "/q") {
        const snap = store.getSnapshot();
        const v = validateQueryParams(url.searchParams);
        if (!v.ok) {
          sendJson(res, 400, { error: "bad_param", param: v.param, message: v.message });
          return;
        }
        const qr = querySnapshot(snap, v.params);
        sendJson(res, 200, {
          version: snap.version,
          total: qr.total,
          count: qr.count,
          filter_ms: qr.filter_ms,
          next: qr.next,
          items: qr.items.map((r) => rowToCompact(r, origin)),
        });
        return;
      }

      if (path === "/check") {
        const domain = url.searchParams.get("domain") ?? "";
        if (!domain.trim()) {
          sendJson(res, 400, { error: "bad_param", param: "domain", message: "domain query parameter is required" });
          return;
        }
        const snap = store.getSnapshot();
        const r = checkDomainCore(snap, domain, origin);
        if (!r.ok) {
          sendJson(res, 400, { error: "bad_param", param: "domain", message: r.message });
          return;
        }
        sendJson(res, 200, r.body);
        return;
      }

      if (path === "/alternatives") {
        const snap = store.getSnapshot();
        const guestParam = url.searchParams.get("guest");
        const limitRaw = url.searchParams.get("limit");
        const r = findAlternatives(snap, origin, {
          domain: url.searchParams.get("domain") ?? undefined,
          category: url.searchParams.get("category") ?? url.searchParams.get("q") ?? undefined,
          sub: url.searchParams.get("sub") ?? undefined,
          pay: url.searchParams.get("pay") ?? undefined,
          guest: guestParam === "1" || guestParam === "true" || guestParam === "confirmed",
          guest_strict: guestParam === "confirmed",
          include_indirect: url.searchParams.get("include_indirect") === "1",
          include_blocked: url.searchParams.get("include_blocked") === "1",
          limit: limitRaw ? Number(limitRaw) : undefined,
        });
        if (!r.ok) {
          sendJson(res, 400, { error: "bad_param", message: r.message });
          return;
        }
        sendJson(res, 200, r.body);
        return;
      }

      if (path.startsWith("/records/")) {
        let rawDomain: string;
        try { rawDomain = decodeURIComponent(path.slice("/records/".length)); } catch { sendJson(res, 400, { error: "bad_domain" }); return; }
        const d = normalizeDomainInput(rawDomain);
        if (!d) {
          sendJson(res, 400, { error: "bad_domain" });
          return;
        }
        const snap = store.getSnapshot();
        const row = snap.rows.find((r) => r.d === d || r.d === `www.${d}`);
        if (!row) {
          sendJson(res, 404, { error: "not_found", domain: d });
          return;
        }
        sendJson(res, 200, { domain: row.d, record: parseRaw(row.raw_json), compact: rowToCompact(row, origin) });
        return;
      }

      if (path === "/export.ndjson") {
        const ndjson = store.exportCrawlEventsNdjson();
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        res.end(ndjson);
        return;
      }

      if (path === "/local") {
        const stalls = store.listStalls({
          country: url.searchParams.get("country") ?? undefined,
          metro: url.searchParams.get("metro") ?? undefined,
          limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 50,
        });
        sendJson(res, 200, { count: stalls.length, stalls });
        return;
      }

      if (path === "/local/items") {
        const offers = store.listOffers({
          category: url.searchParams.get("category") ?? undefined,
          tag: url.searchParams.get("tag") ?? undefined,
          limit: url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : 50,
        });
        sendJson(res, 200, { count: offers.length, offers });
        return;
      }

      if (clientRootReal && (path === "/client" || path.startsWith("/client/"))) {
        if (path === "/client") {
          res.writeHead(302, { Location: "/client/" });
          res.end();
          return;
        }
        let decoded: string;
        try {
          decoded = decodeURIComponent(path.slice("/client/".length));
        } catch {
          sendJson(res, 400, { error: "invalid_path" });
          return;
        }
        serveStaticClient(res, clientRootReal, decoded);
        return;
      }

      if (path === "/") {
        sendJson(res, 200, {
          name: "KlickyMart Community Node",
          endpoints: ["/health", "/stats", "/q", "/check", "/alternatives", "/records/:domain", "/export.ndjson", "/local", "/local/items", "/mcp", ...(clientRootReal ? ["/client/"] : [])],
        });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, 500, { error: "internal_error", message: err instanceof Error ? err.message : "unknown" });
    }
  });
}

export function resolveDefaultClientDir(cwd: string): string | null {
  for (const rel of ["site/public/client", "../site/public/client", "client/dist", "../client/dist"]) {
    const p = join(cwd, rel);
    if (existsSync(join(p, "index.html"))) return p;
  }
  return null;
}
