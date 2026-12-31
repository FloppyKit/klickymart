import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { schnorr } from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  NIP_CRAWL_NAMESPACE,
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_STALL,
  nostrEventId,
  type NostrEvent,
} from "@klickymart/protocol";
import {
  CommunityStore,
  FOLLOW_SET_MEMBER_CAP,
  createCommunityServer,
  parseAllowInsecureHosts,
  syncFromRelay,
  validateRelayUrl,
} from "../src/index.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "km-cnode-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

// Deterministic test keys (never used in production; generated from fixed hex bytes)
const PRIV_A = "11".repeat(32);
const PUB_A = bytesToHex(schnorr.getPublicKey(hexToBytes(PRIV_A)));
const PRIV_B = "22".repeat(32);
const PUB_B = bytesToHex(schnorr.getPublicKey(hexToBytes(PRIV_B)));
const PRIV_SYBIL = "33".repeat(32);

function signEvent(privHex: string, kind: number, tags: string[][], content: string, created_at: number): NostrEvent {
  const priv = hexToBytes(privHex);
  const pubkey = bytesToHex(schnorr.getPublicKey(priv));
  const base = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(base);
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), priv));
  return { ...base, id, sig };
}

function makeCrawlEvent(
  privHex: string,
  domain: string,
  created_at: number,
  extra: Record<string, unknown> = {},
): NostrEvent {
  const rec = {
    v: "0.5-draft",
    d: domain,
    name: extra.name ?? `Shop ${domain}`,
    status: extra.status ?? "crawled",
    ts: created_at,
    ag: 3,
    co: 3,
    guest: true,
    tos: "ok",
    btc: extra.btc ?? 3,
    pay: extra.pay ?? extra.pay_online ?? ["ln", "btc", "card"],
    pay_online: extra.pay_online ?? ["ln", "btc", "card"],
    cat: extra.cat ?? ["electronics"],
    category: extra.category ?? extra.cat ?? ["electronics"],
    sub: extra.sub ?? ["audio"],
    ...extra,
  };
  const status = String(rec.status);
  const tags: string[][] = [
    ["d", domain],
    ["L", NIP_CRAWL_NAMESPACE],
    ["l", `status:${status}`, NIP_CRAWL_NAMESPACE],
    ["l", "pay:lightning", NIP_CRAWL_NAMESPACE],
    ["l", "guest:yes", NIP_CRAWL_NAMESPACE],
  ];
  return signEvent(privHex, NOSTR_KIND_CRAWL_RECORD, tags, JSON.stringify(rec), created_at);
}

describe("relay URL validation", () => {
  it("allows wss:// and loopback ws://, rejects credentials and remote plaintext ws://", () => {
    expect(validateRelayUrl("wss://relay.klickymart.com")).toBe("wss://relay.klickymart.com/");
    expect(validateRelayUrl("ws://127.0.0.1:7777")).toBe("ws://127.0.0.1:7777/");
    expect(validateRelayUrl("ws://localhost:7777")).toBe("ws://localhost:7777/");
    expect(() => validateRelayUrl("ws://evil.example:7777")).toThrow();
    expect(() => validateRelayUrl("wss://user:pass@relay.klickymart.com")).toThrow();
    expect(() => validateRelayUrl("http://127.0.0.1:7777")).toThrow();
    expect(() => validateRelayUrl("wss://relay.example/ bad")).toThrow();

    const allowed = parseAllowInsecureHosts("strfry");
    expect(validateRelayUrl("ws://strfry:7777", allowed)).toBe("ws://strfry:7777/");
  });
});

describe("CommunityStore security, Sybil defense, and SQLite persistence", () => {
  it("rejects untrusted crawlers and tampered signatures, enforces NIP-01 tie-break and operator priority", () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, "node.sqlite");
    const store = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A, PUB_B] });

    // Untrusted Sybil crawler rejected
    const sybilEv = makeCrawlEvent(PRIV_SYBIL, "sybilshop.example", 1796900000);
    expect(store.ingestEvent(sybilEv, "test")).toEqual({ accepted: false, reason: "untrusted_crawler" });

    // Tampered signature rejected
    const validA = makeCrawlEvent(PRIV_A, "audiogear.example", 1796900000, { name: "Audio Gear A", btc: 4 });
    const tampered = { ...validA, content: validA.content.replace("Audio Gear A", "Hacked") };
    expect(store.ingestEvent(tampered, "test").accepted).toBe(false);

    // Valid event accepted
    expect(store.ingestEvent(validA, "test")).toEqual({ accepted: true });

    // Older event from same crawler rejected
    const olderA = makeCrawlEvent(PRIV_A, "audiogear.example", 1796800000, { name: "Older A" });
    expect(store.ingestEvent(olderA, "test")).toEqual({ accepted: false, reason: "superseded" });

    // Secondary trusted crawler B accepted into DB, but PUB_A wins by operator trust-list priority
    const newerB = makeCrawlEvent(PRIV_B, "audiogear.example", 1796999999, { name: "Audio Gear B", btc: 1 });
    expect(store.ingestEvent(newerB, "test")).toEqual({ accepted: true });

    // Domain only crawled by B is included in snapshot
    const onlyB = makeCrawlEvent(PRIV_B, "booksb.example", 1796900100, { name: "Books B", cat: ["books"], sub: [], btc: 2 });
    expect(store.ingestEvent(onlyB, "test")).toEqual({ accepted: true });

    const snap = store.getSnapshot();
    expect(snap.rows.map((r) => r.d)).toEqual(["audiogear.example", "booksb.example"]);
    expect(snap.rows.find((r) => r.d === "audiogear.example")?.name).toBe("Audio Gear A");
    store.close();

    // Persistence across reopen
    const reopened = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A, PUB_B] });
    expect(reopened.getSnapshot().rows.length).toBe(2);
    reopened.close();
  });
});

describe("live WebSocket sync, HTTP API, MCP JSON-RPC, and static /client/ serving", () => {
  it("syncs from a mock relay, serves /q /check /alternatives /records /export.ndjson /local /mcp and /client/", async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, "sync.sqlite");
    const clientDir = join(dir, "client-static");
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(join(clientDir, "index.html"), "<!doctype html><html><body>KlickyClient</body></html>");
    writeFileSync(join(dir, "secret.txt"), "do-not-leak");

    const evAudio = makeCrawlEvent(PRIV_A, "headphoneshop.example", 1796900000, {
      name: "Headphone Shop",
      cat: ["electronics"],
      sub: ["audio"],
      btc: 4,
      pay_online: ["ln", "btc"],
    });
    const evSybil = makeCrawlEvent(PRIV_SYBIL, "evil.example", 1796900500, { name: "Evil" });
    const evStall = signEvent(
      PRIV_A,
      NOSTR_KIND_STALL,
      [
        ["d", "kc-coffee"],
        ["title", "KC Coffee Cart"],
        ["area", "US"],
        ["metro", "kansas-city"],
      ],
      JSON.stringify({ name: "KC Coffee Cart", offer: "Fresh pour-over", place: "Downtown", when: "Sat 8am", pay: "coffee@example.com", country: "US", metro: "kansas-city" }),
      1796900200,
    );
    const evOffer = signEvent(
      PRIV_A,
      NOSTR_KIND_OFFER,
      [
        ["d", "pour-over-1"],
        ["a", `${NOSTR_KIND_STALL}:${PUB_A}:kc-coffee`],
        ["category", "food-drink"],
        ["t", "coffee"],
      ],
      JSON.stringify({ name: "Single origin pour-over", price: "$5", category: "food-drink", tags: ["coffee"] }),
      1796900250,
    );

    // Start local mock Nostr relay
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const relayPort = (wss.address() as AddressInfo).port;
    const relayUrl = `ws://127.0.0.1:${relayPort}`;

    wss.on("connection", (ws) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString("utf8"));
        if (msg[0] === "REQ") {
          const subId = msg[1];
          const filter = msg[2] as { kinds?: number[] };
          const kinds = new Set(filter.kinds ?? []);
          for (const ev of [evAudio, evSybil, evStall, evOffer]) {
            if (kinds.has(ev.kind)) {
              ws.send(JSON.stringify(["EVENT", subId, ev]));
            }
          }
          ws.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });

    const store = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A] });
    const report = await syncFromRelay(store, relayUrl, { timeoutMs: 5000 });
    expect(report.error).toBeUndefined();
    expect(report.accepted).toBe(3); // evAudio, evStall, evOffer (evSybil rejected!)
    expect(report.rejected).toBe(1);

    const server = createCommunityServer({ store, host: "127.0.0.1", port: 0, relays: [relayUrl], clientDir });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const httpPort = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${httpPort}`;

    try {
      // /health
      const health = await (await fetch(`${base}/health`)).json() as { ok: boolean; count: number };
      expect(health.ok).toBe(true);
      expect(health.count).toBe(1);

      // /q
      const qRes = await (await fetch(`${base}/q?pay_group=lightning&reachable=1`)).json() as { total: number; items: { d: string }[] };
      expect(qRes.total).toBe(1);
      expect(qRes.items[0]?.d).toBe("headphoneshop.example");

      // /check
      const chk = await (await fetch(`${base}/check?domain=headphoneshop.example`)).json() as { verdict: string; domain: string };
      expect(chk.domain).toBe("headphoneshop.example");
      expect(chk.verdict).toBe("reachable");

      // /alternatives
      const alt = await (await fetch(`${base}/alternatives?category=headphones&pay=lightning`)).json() as { count: number; items: { d: string }[] };
      expect(alt.count).toBe(1);
      expect(alt.items[0]?.d).toBe("headphoneshop.example");

      // /records/:domain
      const rec = await (await fetch(`${base}/records/headphoneshop.example`)).json() as { domain: string; record: { name: string } };
      expect(rec.domain).toBe("headphoneshop.example");
      expect(rec.record.name).toBe("Headphone Shop");

      // /export.ndjson
      const ndjson = await (await fetch(`${base}/export.ndjson`)).text();
      const lines = ndjson.trim().split("\n");
      expect(lines.length).toBe(1);
      expect(JSON.parse(lines[0]!).id).toBe(evAudio.id);

      // /local & /local/items
      const loc = await (await fetch(`${base}/local?country=US&metro=kansas-city`)).json() as { count: number; stalls: { d: string }[] };
      expect(loc.count).toBe(1);
      expect(loc.stalls[0]?.d).toBe("kc-coffee");
      const items = await (await fetch(`${base}/local/items?category=food-drink&tag=coffee`)).json() as { count: number; offers: { d: string }[] };
      expect(items.count).toBe(1);
      expect(items.offers[0]?.d).toBe("pour-over-1");

      // POST /mcp initialize + tools/list + tools/call
      const mcpInit = await (await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })).json() as { result: { serverInfo: { name: string } } };
      expect(mcpInit.result.serverInfo.name).toBe("klickymart-community-node");

      const mcpCall = await (await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "check_domain", arguments: { domain: "headphoneshop.example" } },
        }),
      })).json() as { result: { content: { text: string }[] } };
      expect(JSON.parse(mcpCall.result.content[0]!.text).verdict).toBe("reachable");

      // Oversized POST /mcp body rejected (413)
      const huge = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(70 * 1024),
      });
      expect(huge.status).toBe(413);

      // Static /client/ works with frame-ancestors CSP and blocks path traversal
      const cliRes = await fetch(`${base}/client/`);
      expect(cliRes.status).toBe(200);
      expect(cliRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(await cliRes.text()).toContain("KlickyClient");

      const trav = await fetch(`${base}/client/%2e%2e/secret.txt`);
      expect([400, 403, 404]).toContain(trav.status);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => wss.close(() => r()));
      store.close();
    }
  });
});

describe("real signed catalog seed loading", () => {
  it("loads and queries real FloppyKitMapBot-signed kind-31420 records from data/events.ndjson", () => {
    const dir = makeTmpDir();
    const seedPath = join(dir, "sample-events.ndjson");
    const realEvents = join(__dirname, "../../data/events.ndjson");
    const sampleLines = require("node:fs").readFileSync(realEvents, "utf8").trim().split(/\r?\n/).slice(0, 15).join("\n") + "\n";
    writeFileSync(seedPath, sampleLines);

    const store = new CommunityStore({ dbPath: join(dir, "real.sqlite") });
    try {
      const res = store.loadNdjsonFile(seedPath);
      expect(res.total).toBe(15);
      expect(res.accepted).toBe(15);
      expect(res.rejected).toBe(0);
      expect(store.getSnapshot().rows.length).toBe(15);
    } finally {
      store.close();
    }
  });
});

describe("same-timestamp batch catalog sync (regression for >500 events)", () => {
  it("pulls >500 signed events sharing one created_at and flags 500-capped relays", async () => {
    const dir = makeTmpDir();
    const sharedTs = 1_796_828_274;
    const events520 = Array.from({ length: 520 }, (_, i) =>
      makeCrawlEvent(PRIV_A, `batch-store-${i}.example`, sharedTs),
    );

    // 1. Relay allowing full pageLimit pulls all 520 same-ts events cleanly
    const wssFull = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wssFull.on("connection", (ws) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString());
        if (msg[0] === "REQ") {
          const [, subId, filter] = msg;
          if (Array.isArray(filter.kinds) && filter.kinds.includes(31420)) {
            const lim = typeof filter.limit === "number" ? filter.limit : 500;
            const until = typeof filter.until === "number" ? filter.until : Infinity;
            for (const ev of events520.filter((e) => e.created_at <= until).slice(0, lim)) {
              ws.send(JSON.stringify(["EVENT", subId, ev]));
            }
          }
          ws.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });

    // 2. Relay capping REQ limit at 500 triggers truncatedSameTs warning
    const wssCap500 = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wssCap500.on("connection", (ws) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString());
        if (msg[0] === "REQ") {
          const [, subId, filter] = msg;
          if (Array.isArray(filter.kinds) && filter.kinds.includes(31420)) {
            const lim = Math.min(500, typeof filter.limit === "number" ? filter.limit : 500);
            const until = typeof filter.until === "number" ? filter.until : Infinity;
            for (const ev of events520.filter((e) => e.created_at <= until).slice(0, lim)) {
              ws.send(JSON.stringify(["EVENT", subId, ev]));
            }
          }
          ws.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });

    await Promise.all([
      new Promise<void>((r) => wssFull.once("listening", r)),
      new Promise<void>((r) => wssCap500.once("listening", r)),
    ]);
    const portFull = (wssFull.address() as AddressInfo).port;
    const portCap = (wssCap500.address() as AddressInfo).port;
    const storeFull = new CommunityStore({ dbPath: join(dir, "full.sqlite"), trustedCrawlers: [PUB_A] });
    const storeCap = new CommunityStore({ dbPath: join(dir, "cap.sqlite"), trustedCrawlers: [PUB_A] });
    try {
      const rFull = await syncFromRelay(storeFull, `ws://127.0.0.1:${portFull}`);
      expect(rFull.received).toBe(520);
      expect(rFull.accepted).toBe(520);
      expect(rFull.truncatedSameTs).toBeUndefined();
      expect(storeFull.getSnapshot().rows.length).toBe(520);

      const rCap = await syncFromRelay(storeCap, `ws://127.0.0.1:${portCap}`);
      expect(rCap.received).toBe(500);
      expect(rCap.truncatedSameTs).toBe(true);
    } finally {
      await new Promise<void>((r) => wssFull.close(() => r()));
      await new Promise<void>((r) => wssCap500.close(() => r()));
      storeFull.close();
      storeCap.close();
    }
  });
});

describe("NIP-51 trusted crawler lists & klicky-crawl Python<->Node interop", () => {
  it("loads curator NIP-51 kind-30000 list, ignores Sybil forgery, and verifies Python-signed events", async () => {
    const dir = makeTmpDir();
    const cli = join(__dirname, "../../crawler/klicky_crawl.py");
    const opKey = join(dir, "op.nsec");
    const kgRaw = execFileSync("python3", [cli, "keygen", "--key-file", opKey], { encoding: "utf8" });
    const opMeta = JSON.parse(kgRaw) as { pubkey: string; npub: string };

    const recPath = join(dir, "rec.ndjson");
    const evPath = join(dir, "ev.ndjson");
    const listPath = join(dir, "list.json");
    writeFileSync(recPath, JSON.stringify({
      d: "py-federated.example",
      name: "Py Federated Shop",
      url: "https://py-federated.example/",
      v: "0.5-draft",
      status: "crawled",
      ts: 1_796_828_274,
      tos: "ok",
      ag: 2,
      pay: ["ln", "btc"],
      guest: true,
      cat: ["electronics"],
      ar: [],
    }) + "\n");

    execFileSync("python3", [cli, "sign", recPath, "--out", evPath, "--key-file", opKey], { encoding: "utf8" });
    const listMeta = JSON.parse(execFileSync("python3", [
      cli, "list-event",
      "--pubkeys", `${opMeta.npub},${PUB_B}`,
      "--d", "klickymart-crawlers",
      "--key-file", opKey,
      "--out", listPath,
    ], { encoding: "utf8" })) as { coordinate: string };

    const pyCrawlEv = JSON.parse(readFileSync(evPath, "utf8").trim()) as NostrEvent;
    const pyListEv = JSON.parse(readFileSync(listPath, "utf8").trim()) as NostrEvent;

    // Sybil attacker forges a newer kind-30000 with the same d-tag pointing to PRIV_SYBIL
    const sybilPub = bytesToHex(schnorr.getPublicKey(hexToBytes(PRIV_SYBIL)));
    const forgedList = signEvent(PRIV_SYBIL, 30000, [["d", "klickymart-crawlers"], ["p", sybilPub]], "", pyListEv.created_at + 100);
    const sybilCrawl = makeCrawlEvent(PRIV_SYBIL, "sybil-fed.example", pyCrawlEv.created_at + 50);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    wss.on("connection", (ws) => {
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString());
        if (msg[0] === "REQ") {
          const [, subId, filter] = msg;
          if (Array.isArray(filter.kinds) && filter.kinds.includes(30000)) {
            ws.send(JSON.stringify(["EVENT", subId, forgedList]));
            ws.send(JSON.stringify(["EVENT", subId, pyListEv]));
          } else if (Array.isArray(filter.kinds) && filter.kinds.includes(31420)) {
            ws.send(JSON.stringify(["EVENT", subId, sybilCrawl]));
            ws.send(JSON.stringify(["EVENT", subId, pyCrawlEv]));
          }
          ws.send(JSON.stringify(["EOSE", subId]));
        }
      });
    });

    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as AddressInfo).port;
    const store = new CommunityStore({
      dbPath: join(dir, "fed.sqlite"),
      trustedCrawlersList: listMeta.coordinate,
    });
    const server = createCommunityServer({ store, host: "127.0.0.1", port: 0, relays: [`ws://127.0.0.1:${port}`], clientDir: null });
    try {
      const report = await syncFromRelay(store, `ws://127.0.0.1:${port}`);
      expect(report.trustListApplied).toBe(true);
      expect(store.trustedCrawlers).toEqual([opMeta.pubkey, PUB_B]);
      const snap = store.getSnapshot();
      expect(snap.rows.map((r) => r.d)).toEqual(["py-federated.example"]);

      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      const httpPort = (server.address() as AddressInfo).port;
      const health = await (await fetch(`http://127.0.0.1:${httpPort}/health`)).json() as {
        trusted_crawlers_list: string | null;
        trusted_crawlers: string[];
      };
      expect(health.trusted_crawlers_list).toBe(listMeta.coordinate);
      expect(health.trusted_crawlers).toEqual([opMeta.pubkey, PUB_B]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => wss.close(() => r()));
      store.close();
    }
  });

  it("reloads a persisted trust list and scout 31420 after restart with no relay sync", () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, "persist.sqlite");
    const now = Math.floor(Date.now() / 1000) - 30;
    const coord = `30000:${PUB_A}:klickymart-crawlers`;
    const list = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"], ["p", PUB_B]], "", now);
    const store = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
    expect(store.applyTrustedCrawlerList([list], now + 10)).toMatchObject({ applied: true, eventId: list.id });
    expect(store.ingestEvent(makeCrawlEvent(PRIV_B, "scout-shop.example", now), "test")).toEqual({ accepted: true });
    expect(store.getSnapshot().rows.map((r) => r.d)).toContain("scout-shop.example");
    store.close();

    const reopened = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
    expect(reopened.trustedCrawlers).toEqual([PUB_A, PUB_B]);
    expect(reopened.getSnapshot().rows.map((r) => r.d)).toContain("scout-shop.example");
    expect(reopened.getMeta("trusted_crawlers_list_id")).toBe(list.id);
    reopened.close();
  });

  it("refuses to roll back a newer persisted trust list and leaves sync_meta untouched", () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, "rollback.sqlite");
    const now = Math.floor(Date.now() / 1000) - 100;
    const coord = `30000:${PUB_A}:klickymart-crawlers`;
    const newer = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"], ["p", PUB_B]], "", now);
    const older = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"], ["p", PUB_A]], "", now - 80);
    const store = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
    expect(store.applyTrustedCrawlerList([newer], now + 10).applied).toBe(true);
    expect(store.ingestEvent(makeCrawlEvent(PRIV_B, "newer-shop.example", now), "test").accepted).toBe(true);
    const before = {
      event: store.getMeta("trusted_crawlers_list_event"),
      coord: store.getMeta("trusted_crawlers_list_coord"),
      id: store.getMeta("trusted_crawlers_list_id"),
    };
    const rolled = store.applyTrustedCrawlerList([older], now + 10);
    expect(rolled).toEqual({ applied: false, count: store.trustedCrawlers.length, eventId: newer.id });
    expect(store.trustedCrawlers).toEqual([PUB_A, PUB_B]);
    expect(store.getMeta("trusted_crawlers_list_event")).toBe(before.event);
    expect(store.getMeta("trusted_crawlers_list_coord")).toBe(before.coord);
    expect(store.getMeta("trusted_crawlers_list_id")).toBe(before.id);
    expect(store.getSnapshot().rows.map((r) => r.d)).toContain("newer-shop.example");
    store.close();
  });

  it("enforces FOLLOW_SET_MEMBER_CAP of 90 across base and list merge", () => {
    expect(FOLLOW_SET_MEMBER_CAP).toBe(90);
    const fakePk = (i: number) => i.toString(16).padStart(64, "a");
    const dir = makeTmpDir();
    const many = Array.from({ length: 100 }, (_, i) => fakePk(i + 1));
    const cappedBase = new CommunityStore({ dbPath: join(dir, "base.sqlite"), trustedCrawlers: many });
    expect(cappedBase.baseTrustedCrawlers).toEqual(many.slice(0, FOLLOW_SET_MEMBER_CAP));
    expect(cappedBase.trustedCrawlers).toHaveLength(FOLLOW_SET_MEMBER_CAP);
    cappedBase.close();

    const base = [fakePk(1), fakePk(2)];
    const listPks = Array.from({ length: 100 }, (_, i) => fakePk(i + 1));
    const now = Math.floor(Date.now() / 1000) - 20;
    const coord = `30000:${PUB_A}:klickymart-crawlers`;
    const list = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"], ...listPks.map((pk) => ["p", pk])], "", now);
    const store = new CommunityStore({ dbPath: join(dir, "merge.sqlite"), trustedCrawlers: base, trustedCrawlersList: coord });
    const applied = store.applyTrustedCrawlerList([list], now + 5);
    expect(applied.applied).toBe(true);
    expect(applied.count).toBe(FOLLOW_SET_MEMBER_CAP);
    expect(store.trustedCrawlers).toHaveLength(90);
    expect(store.trustedCrawlers.slice(0, 2)).toEqual(base);
    expect(store.trustedCrawlers).not.toContain(fakePk(91));
    expect(store.trustedCrawlers.at(-1)).toBe(fakePk(90));
    store.close();
  });

  it("fails closed on tampered, oversized, future-skewed, badly signed, empty, or wrong-coordinate sync_meta", () => {
    const now = Math.floor(Date.now() / 1000) - 40;
    const coord = `30000:${PUB_A}:klickymart-crawlers`;
    const list = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"], ["p", PUB_B]], "", now);

    const seed = () => {
      const dir = makeTmpDir();
      const dbPath = join(dir, "fail.sqlite");
      const store = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
      expect(store.applyTrustedCrawlerList([list], now + 10).applied).toBe(true);
      expect(store.ingestEvent(makeCrawlEvent(PRIV_B, "hidden-scout.example", now), "test").accepted).toBe(true);
      store.close();
      return dbPath;
    };

    const expectBaseOnly = (dbPath: string, listCoord = coord) => {
      const reopened = new CommunityStore({ dbPath, trustedCrawlers: [PUB_A], trustedCrawlersList: listCoord });
      expect(reopened.trustedCrawlers).toEqual([PUB_A]);
      expect(reopened.getSnapshot().rows.map((r) => r.d)).not.toContain("hidden-scout.example");
      reopened.close();
    };

    const corrupt = seed();
    {
      const store = new CommunityStore({ dbPath: corrupt, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
      store.setMeta("trusted_crawlers_list_event", "{not-json");
      store.close();
      expectBaseOnly(corrupt);
    }

    const oversized = seed();
    {
      const store = new CommunityStore({ dbPath: oversized, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
      store.setMeta("trusted_crawlers_list_event", "x".repeat(65537));
      store.close();
      expectBaseOnly(oversized);
    }

    const future = seed();
    {
      const skewed = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"], ["p", PUB_B]], "", Math.floor(Date.now() / 1000) + 900);
      const store = new CommunityStore({ dbPath: future, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
      store.setMeta("trusted_crawlers_list_event", JSON.stringify(skewed));
      store.close();
      expectBaseOnly(future);
    }

    const badSig = seed();
    {
      const store = new CommunityStore({ dbPath: badSig, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
      const parsed = JSON.parse(store.getMeta("trusted_crawlers_list_event") ?? "{}") as NostrEvent;
      parsed.sig = "0".repeat(128);
      store.setMeta("trusted_crawlers_list_event", JSON.stringify(parsed));
      store.close();
      expectBaseOnly(badSig);
    }

    const empty = seed();
    {
      const bare = signEvent(PRIV_A, 30000, [["d", "klickymart-crawlers"]], "", now);
      const store = new CommunityStore({ dbPath: empty, trustedCrawlers: [PUB_A], trustedCrawlersList: coord });
      store.setMeta("trusted_crawlers_list_event", JSON.stringify(bare));
      store.close();
      expectBaseOnly(empty);
    }

    expectBaseOnly(seed(), `30000:${PUB_A}:other-list`);
  });

  it("keeps strfry-sync --dir down only and scopes kind 30000 to #L klickymart", () => {
    const yml = readFileSync(join(__dirname, "../docker-compose.yml"), "utf8");
    expect(yml).toContain('profiles: ["sync"]');
    expect(yml).toContain('{"kinds":[30000],"#L":["klickymart"]}');
    expect(yml).not.toMatch(/--dir up\b/);
    expect(yml).not.toMatch(/--dir both\b/);
    const syncCmds = yml.split("\n").filter((line) => line.includes("/app/strfry") && line.includes(" sync ") && line.includes("wss://relay.klickymart.com"));
    expect(syncCmds.length).toBe(2);
    for (const line of syncCmds) expect(line).toContain("--dir down");
    expect(syncCmds[1]).toContain('"#L":["klickymart"]');
  });
});
