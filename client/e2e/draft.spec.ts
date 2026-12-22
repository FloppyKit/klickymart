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

function b64url(s: string): string {
  return Buffer.from(s, "utf8").toString("base64url");
}

async function startRelay(): Promise<{ url: string; frames: string[]; close: () => Promise<void> }> {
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
        const filters = msg.slice(2) as Array<Record<string, unknown>>;
        const hits = [...events.values()].filter((ev) => filters.some((f) => {
          if (Array.isArray(f.kinds) && !f.kinds.includes(ev.kind)) return false;
          if (Array.isArray(f.authors) && !f.authors.includes(ev.pubkey)) return false;
          return true;
        }));
        for (const ev of hits) socket.send(JSON.stringify(["EVENT", sub, ev]));
        socket.send(JSON.stringify(["EOSE", sub]));
      }
    });
  });
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("relay port");
  return {
    url: `ws://127.0.0.1:${addr.port}`,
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

test("draft pre-fill does not auto-submit, survives NIP-07, then edit and stall picker work", async ({ page }) => {
  const relay = await startRelay();
  const http = await staticServer();
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const draft = {
    v: 1,
    type: "stall",
    d: "sunrise-sourdough",
    name: "Sunrise Sourdough",
    offer: "Country loaves",
    place: "Brooklyn Farmers Market, Stand 4",
    when: "Sat 8am-1pm",
    pay: "Cash",
    country: "us",
    metro: "kansas-city",
  };
  await page.exposeFunction("__kmSignerOp", async (msg: { op: string; ev?: { kind: number; created_at: number; tags: string[][]; content: string } }) => {
    if (msg.op === "pk") return pk;
    if (!msg.ev) throw new Error("missing event");
    return finalizeEvent(msg.ev, sk);
  });
  await page.addInitScript((profile) => {
    localStorage.setItem("km-client-relay-profile", JSON.stringify(profile));
    const w = window as unknown as { nostr?: unknown; __kmSignerOp: (msg: unknown) => Promise<unknown> };
    w.nostr = {
      getPublicKey: () => w.__kmSignerOp({ op: "pk" }),
      signEvent: (ev: unknown) => w.__kmSignerOp({ op: "sign", ev }),
    };
  }, { mode: "public", publicRelays: [relay.url], privateRelay: "" });

  const hash = `#draft=${b64url(JSON.stringify(draft))}`;
  await page.goto(`${http.url}${hash}`);
  await expect(page.getByTestId("draft-loaded-banner")).toHaveText("Draft loaded — sign in (if needed), review every field, then click Publish.");
  await expect(page.getByRole("heading", { name: "Post a Local Stall (30420)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Publish offer (30421)" })).toBeVisible();
  const stall = page.locator("#stall-form");
  await expect(stall.locator("input[name='name']")).toHaveValue("Sunrise Sourdough");
  await expect(stall.locator("input[name='d']")).toHaveValue("sunrise-sourdough");
  await expect(stall.locator("select[name='metro']")).toBeEnabled();
  await expect(stall.locator("select[name='metro']")).toHaveValue("kansas-city");
  await page.waitForTimeout(400);
  expect(relay.frames.filter((f) => f.includes('"EVENT"'))).toEqual([]);
  await expect(page.getByTestId("stall-card")).toHaveCount(0);

  await page.getByTestId("nip07-signin").click();
  await expect(page.getByTestId("session-kind")).toContainText("nip07");
  await expect(stall.locator("input[name='name']")).toHaveValue("Sunrise Sourdough");
  await expect(stall.locator("input[name='place']")).toHaveValue("Brooklyn Farmers Market, Stand 4");
  await expect(page.getByTestId("draft-loaded-banner")).toBeVisible();
  expect(relay.frames.filter((f) => f.includes('"EVENT"'))).toEqual([]);

  await stall.locator("button[type='submit']").click();
  await expect(page.getByTestId("stall-card").filter({ hasText: "Sunrise Sourdough" })).toBeVisible();
  expect(relay.frames.some((f) => f.includes('"EVENT"'))).toBe(true);

  await page.getByTestId("edit-stall").click();
  await expect(stall.locator("input[name='d']")).toHaveValue("sunrise-sourdough");
  await expect(stall.locator("input[name='d']")).toHaveAttribute("data-manual", "1");
  await expect(page.getByTestId("stall-editing-note")).toContainText("Publishing replaces the previous version.");

  const picker = page.getByTestId("offer-stall-picker");
  await expect(picker.locator("option[value='sunrise-sourdough']")).toHaveCount(1);
  await picker.selectOption("sunrise-sourdough");
  await expect(page.locator("#offer-form input[name='stall']")).toHaveValue("sunrise-sourdough");

  await http.close();
  await relay.close();
});
