import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { WebSocketServer, type WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";

const dist = join(fileURLToPath(new URL(".", import.meta.url)), "..", "dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

interface Relay {
  url: string;
  events: Map<string, Record<string, unknown>>;
  frames: string[];
  close: () => Promise<void>;
}

function matchFilter(filter: Record<string, unknown>, ev: Record<string, unknown>): boolean {
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(ev.kind)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(ev.pubkey)) return false;
  if (typeof filter.since === "number" && (ev.created_at as number) < filter.since) return false;
  const tags = ev.tags as string[][];
  for (const [key, value] of Object.entries(filter)) {
    if (!key.startsWith("#") || !Array.isArray(value)) continue;
    const name = key.slice(1);
    const have = tags.filter((t) => t[0] === name).map((t) => t[1]);
    if (!value.some((v) => have.includes(String(v)))) return false;
  }
  return true;
}

async function startRelay(): Promise<Relay> {
  const events = new Map<string, Record<string, unknown>>();
  const frames: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.on("listening", () => resolve()));
  wss.on("connection", (socket: WebSocket) => {
    socket.on("message", (data: Buffer) => {
      const text = String(data);
      frames.push(text);
      let msg: unknown[];
      try { msg = JSON.parse(text) as unknown[]; } catch { return; }
      if (msg[0] === "EVENT" && msg[1] && typeof msg[1] === "object") {
        const ev = msg[1] as Record<string, unknown>;
        events.set(String(ev.id), ev);
        socket.send(JSON.stringify(["OK", ev.id, true, ""]));
      } else if (msg[0] === "REQ") {
        const sub = String(msg[1]);
        const filters = msg.slice(2);
        if (filters.some((f) => !f || typeof f !== "object" || Array.isArray(f))) {
          socket.send(JSON.stringify(["CLOSED", sub, "ERROR: bad req: provided filter is not an object"]));
          return;
        }
        const hits = [...events.values()].filter((ev) => filters.some((f) => matchFilter(f as Record<string, unknown>, ev)));
        for (const ev of hits) socket.send(JSON.stringify(["EVENT", sub, ev]));
        socket.send(JSON.stringify(["EOSE", sub]));
      } else if (msg[0] === "CLOSE") {
        socket.close();
      }
    });
  });
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("relay port");
  return {
    url: `ws://127.0.0.1:${addr.port}`,
    events,
    frames,
    close: () => new Promise((resolve) => wss.close(() => resolve())),
  };
}

function staticServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] || "/";
    const file = path === "/" ? join(dist, "index.html") : join(dist, path.replace(/^\/+/, ""));
    try {
      const body = readFileSync(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("http port");
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function crawl(pubkey: string, secret: Uint8Array, domain: string, labels: string[], status: string, name: string) {
  const tags = [["d", domain], ["L", "klickymart"], ["l", `status:${status}`, "klickymart"], ...labels.map((l) => ["l", l, "klickymart"]), ["name", name]];
  return finalizeEvent({
    kind: 31420,
    created_at: Math.floor(Date.now() / 1000) - 20,
    tags,
    content: JSON.stringify({ d: domain, status, name }),
  }, secret);
}

test("zero-server litmus: three views, task loop, private isolation", async ({ page }) => {
  const leaked: string[] = [];
  const pub = await startRelay();
  const priv = await startRelay();
  const http = await staticServer();
  const ownerSk = generateSecretKey();
  const workerSk = generateSecretKey();
  const crawlerSk = generateSecretKey();
  const owner = getPublicKey(ownerSk);
  const worker = getPublicKey(workerSk);
  const crawler = getPublicKey(crawlerSk);
  let who: "owner" | "worker" = "owner";

  pub.events.set("store-a", crawl(crawler, crawlerSk, "roast.example", ["pay:lightning", "guest:yes", "tos:ok", "btcpriv:noacct"], "crawled", "Roast Shop"));
  pub.events.set("store-b", crawl(crawler, crawlerSk, "card.example", ["pay:card"], "error", "Card Shop"));
  const review = finalizeEvent({
    kind: 422,
    created_at: Math.floor(Date.now() / 1000) - 10,
    tags: [["a", `31420:${crawler}:roast.example`], ["r", "roast.example"]],
    content: "Reached checkout.",
  }, ownerSk);
  pub.events.set(review.id, review);
  const follows = finalizeEvent({
    kind: 3,
    created_at: Math.floor(Date.now() / 1000) - 5,
    tags: [["p", worker]],
    content: "",
  }, ownerSk);
  pub.events.set(follows.id, follows);
  priv.events.set(follows.id, follows);

  await page.exposeFunction("__kmSignerOp", async (msg: { op: string; ev?: { kind: number; created_at: number; tags: string[][]; content: string } }) => {
    const secret = who === "owner" ? ownerSk : workerSk;
    if (msg.op === "pk") return getPublicKey(secret);
    if (!msg.ev) throw new Error("missing event");
    return finalizeEvent(msg.ev, secret);
  });
  await page.addInitScript((profile) => {
    localStorage.setItem("km-client-relay-profile", JSON.stringify(profile.profile));
    localStorage.setItem("km-client-trusted-crawlers", JSON.stringify(profile.trusted));
    const w = window as unknown as { nostr?: unknown; __kmSignerOp: (msg: unknown) => Promise<unknown> };
    w.nostr = {
      getPublicKey: () => w.__kmSignerOp({ op: "pk" }),
      signEvent: (ev: unknown) => w.__kmSignerOp({ op: "sign", ev }),
    };
  }, { profile: { mode: "public", publicRelays: [pub.url], privateRelay: priv.url }, trusted: [crawler] });

  await page.route(/klickymart\.com/i, (route) => {
    leaked.push(route.request().url());
    return route.abort();
  });
  await page.route(/https?:\/\/(?!127\.0\.0\.1|localhost)/i, (route) => {
    leaked.push(route.request().url());
    return route.abort();
  });

  await page.goto(http.url);
  await expect(page.getByTestId("no-nsec-note")).toContainText("No nsec pasting");
  await expect(page.locator("input[name='nsec'], input[placeholder*='nsec1']")).toHaveCount(0);
  await expect(page.getByTestId("privacy-banner")).toBeVisible();

  await page.getByTestId("nip07-signin").click();
  await expect(page.getByTestId("session-kind")).toContainText("nip07");
  await page.getByTestId("view-stores").click();
  await expect(page.getByTestId("store-card").filter({ hasText: "roast.example" })).toBeVisible();
  await page.locator("#store-filter input[name='query']").fill("roast");
  await page.locator("#store-filter select[name='pay']").selectOption("lightning");
  await page.locator("#store-filter input[name='guest']").check();
  await page.locator("#store-filter input[name='tos']").check();
  await page.locator("#store-filter input[name='reachable']").check();
  await page.getByTestId("apply-store-filters").click();
  await expect(page.getByText("card.example")).toHaveCount(0);
  await expect(page.getByTestId("store-review")).toContainText("Reached checkout.");

  await page.getByTestId("view-stalls").click();
  const stall = page.getByTestId("stall-form");
  await stall.locator("input[name='d']").fill("home-tasks");
  await stall.locator("input[name='name']").fill("Home Task Board");
  await stall.locator("input[name='offer']").fill("Family tasks");
  await stall.locator("input[name='place']").fill("Kitchen");
  await stall.locator("input[name='when']").fill("Evenings");
  await stall.locator("input[name='pay']").fill("Allowance");
  await stall.locator("select[name='country']").selectOption("us");
  await stall.locator("button[type='submit']").click();
  await expect(page.getByTestId("stall-card").filter({ hasText: "Home Task Board" })).toBeVisible();
  const offer = page.getByTestId("offer-form");
  await offer.locator("input[name='d']").fill("bread");
  await offer.locator("input[name='name']").fill("Sourdough");
  await offer.locator("input[name='price']").fill("$6");
  await offer.locator("select[name='category']").selectOption("books");
  await offer.locator("button[type='submit']").click();
  await expect(page.getByTestId("offer-card").filter({ hasText: "Sourdough" })).toBeVisible();
  await page.getByTestId("pick-board").click();
  await page.getByTestId("load-board").click();
  const task = page.getByTestId("task-form");
  await task.locator("input[name='title']").fill("Wash dishes");
  await task.locator("textarea[name='description']").fill("Wash the dishes tonight");
  await task.locator("input[name='reward']").fill("10,000 sats");
  await task.locator("button[type='submit']").click();
  await expect(page.getByTestId("task-open").getByText("Wash dishes")).toBeVisible();

  who = "worker";
  await page.getByTestId("nip07-signin").click();
  await expect(page.getByTestId("session-kind")).toContainText(worker.slice(0, 8));
  await page.getByTestId("claim-note-input").fill("Dishes are done");
  await page.getByTestId("claim-task").click();
  await expect(page.getByTestId("task-submitted")).toContainText("Dishes are done");

  who = "owner";
  await page.getByTestId("nip07-signin").click();
  await expect(page.getByTestId("session-kind")).toContainText(owner.slice(0, 8));
  await page.getByTestId("approve-paid").locator("select[name='rail']").selectOption("lightning");
  await page.getByTestId("approve-paid").locator("input[name='proof']").fill("lightning:lnbc1klickymarttest");
  await expect(page.getByTestId("lightning-qr").first()).toBeVisible();
  await page.getByTestId("approve-paid").locator("button[type='submit']").click();
  await expect(page.getByTestId("task-completed").getByTestId("lightning-qr")).toBeVisible();
  const publicFramesBeforeRepost = pub.frames.length;
  await page.getByTestId("repost-task").click();
  await expect(page.getByTestId("task-open").getByText("Wash dishes")).toBeVisible();
  expect(pub.frames.length).toBeGreaterThan(publicFramesBeforeRepost);

  const publicCount = pub.frames.length;
  await page.locator("#mode-private").check();
  await page.locator("#private-relay").fill(priv.url);
  await page.getByTestId("apply-relays").click();
  await expect(page.getByTestId("status")).toContainText("Private / Family Mode");
  await expect(page.getByTestId("privacy-banner")).toBeHidden();
  await expect(page.getByTestId("insecure-relay-badge")).toBeVisible();
  await page.getByTestId("task-form").locator("input[name='title']").fill("Private only task");
  await page.getByTestId("task-form").locator("textarea[name='description']").fill("This must stay on the family relay");
  await page.getByTestId("task-form").locator("button[type='submit']").click();
  await expect(page.getByTestId("publish-status")).toContainText(priv.url);
  expect(pub.frames.length).toBe(publicCount);
  expect([...priv.events.values()].some((ev) => String(ev.content).includes("family relay"))).toBe(true);
  expect([...pub.events.values()].some((ev) => String(ev.content).includes("family relay"))).toBe(false);
  expect(leaked).toEqual([]);

  await page.setViewportSize({ width: 390, height: 844 });
  for (const view of ["view-stalls", "view-tasks", "view-stores"]) {
    await page.getByTestId(view).click();
    const widths = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(widths.scrollWidth).toBeLessThanOrEqual(widths.clientWidth);
  }

  await http.close();
  await pub.close();
  await priv.close();
});
