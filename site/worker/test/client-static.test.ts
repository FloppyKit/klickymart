import { describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; object-src 'none'; connect-src wss: ws:";

describe("static client mirror", () => {
  it("redirects /client to /client/ and serves the shell with strict headers", async () => {
    const redir = await SELF.fetch("https://klickymart.com/client", { redirect: "manual" });
    expect(redir.status).toBe(308);
    expect(redir.headers.get("Location")).toBe("/client/");
    expect(redir.headers.get("Content-Security-Policy")).toBe(CSP);
    expect(redir.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(redir.headers.get("Referrer-Policy")).toBe("no-referrer");

    const page = await SELF.fetch("https://klickymart.com/client/");
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toBe(CSP);
    expect(page.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html).toContain('src="app.js"');
    expect(html).not.toContain("unsafe-inline");
    expect(html).not.toContain("frame-ancestors");

    const js = await SELF.fetch("https://klickymart.com/client/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(js.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(js.headers.get("Content-Security-Policy")).toBe(CSP);
  });

  it("sends nosniff on /local even though that page sets its own CSP", async () => {
    const page = await SELF.fetch("https://klickymart.com/local", { headers: { accept: "text/html" } });
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    expect(page.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("links the client from /about and /local", async () => {
    const phrase = "Zero-Server Static Client & Family Task Board — runs straight on relays";
    for (const path of ["/about", "/local"]) {
      const html = await (await SELF.fetch(`https://klickymart.com${path}`, { headers: { accept: "text/html" } })).text();
      expect(html).toContain(`href="/client/"`);
      expect(html).toContain(phrase);
    }
  });
});
