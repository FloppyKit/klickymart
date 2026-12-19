import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const dist = join(fileURLToPath(new URL(".", import.meta.url)), "..", "dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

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

test("arbitration surface keeps CSP, ignores URL trust, and leaves family tasks alone", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  const http = await staticServer();
  const crawler = "aa".repeat(32);
  await page.addInitScript((coord) => {
    localStorage.setItem("km-client-trusted-crawler-list", coord);
    localStorage.setItem("km-client-relay-profile", JSON.stringify({ mode: "public", publicRelays: ["wss://relay.example"], privateRelay: "" }));
  }, `30000:${crawler}:klickymart-crawlers`);

  await page.goto(`${http.url}?arbiters=${"ab".repeat(32)}&trust=${crawler}`);
  const csp = await page.locator("meta[http-equiv='Content-Security-Policy']").getAttribute("content");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src wss: ws:");
  expect(csp).not.toContain("https:");
  const scripts = await page.locator("script[src]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("src")));
  expect(scripts).toEqual(["app.js"]);

  await page.getByTestId("view-tasks").click();
  await expect(page.getByTestId("task-form")).toBeVisible();
  await expect(page.getByTestId("task-form")).not.toContainText(/arbiter/i);
  await expect(page.getByTestId("arb-arbiter-picker")).toHaveCount(0);

  await page.getByTestId("view-arbitration").click();
  await expect(page.getByTestId("arb-list-coord")).toHaveValue("");
  await expect(page.getByTestId("arb-list-count")).toContainText("Verified pubkeys: 0");
  await expect(page.getByTestId("arb-disclaimer")).toContainText("KlickyMart never holds funds");
  await expect(page.getByTestId("arb-arbiter-toggle")).not.toHaveAttribute("open", "");
  await page.getByTestId("arb-list-d").fill("klickymart-crawlers");
  await page.getByTestId("arb-save-settings").click();
  await expect(page.getByTestId("arb-crawler-d-warning")).toContainText("not automatically a key you trust to rule on disputes");
  await expect(page.getByTestId("arb-list-coord")).toHaveValue("");
  expect(errors).toEqual([]);
  await http.close();
});
