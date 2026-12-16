import { describe, it, expect, beforeEach } from "vitest";
import { env, SELF } from "cloudflare:test";
import { validateClaimDomain } from "../src/claim";
import { CLAIM_FLOAT_TOKEN, claimLine } from "../src/dns-claim";
import botHtml from "../../bot/index.html?raw";

const O = "https://example.com";
const FLOAT_HASH = "0d696d010b1ef15bd10b1bfa2e49318b1e9e0935e1efac05e69b91c2bdb4b18f";
const NPUB = "npub18tzyhkgafgz5gsp6phlyahzx3s85u8kg5fhjkt6ca9u6hc6dxfpqe6z979";

describe("claim validator", () => {
  it("rejects localhost and IPs", () => {
    expect(validateClaimDomain("localhost").ok).toBe(false);
    expect(validateClaimDomain("127.0.0.1").ok).toBe(false);
    expect(validateClaimDomain("http://evil.com").ok).toBe(false);
  });
});

describe("bot page text preserved", () => {
  it("contains all original sentences", () => {
    const html = botHtml;
    expect(html).toContain("FloppyKitMapBot is the crawler behind KlickyMart");
    expect(html).toContain("Solve or bypass captchas");
    expect(html).toContain("User-agent: FloppyKitMapBot");
  });
});

/** GO-KM-CLAIM-COPY: the human /claim page and the agent copy describe the same one-line proof as /claim/dns and
 * /claim/page, and the form is a stored-claim lookup only (no nostr.json fetch, no claim write). */
describe("/claim page: one canonical proof line, no NIP-05 how-to", () => {
  beforeEach(async () => { try { await env.DB.prepare("DELETE FROM claims").run(); } catch { /* no db */ } });

  const body = async (path: string) => (await SELF.fetch(`${O}${path}`)).text();

  it("shows the canonical line with the locked float hash", async () => {
    const h = await body("/claim");
    expect(h).toContain(CLAIM_FLOAT_TOKEN); // float=sha256:0d69...b18f
    expect(h).toContain("klickymart-claim=&lt;npub&gt;");
    expect(CLAIM_FLOAT_TOKEN).toBe(`float=sha256:${FLOAT_HASH}`);
  });

  it("names the three places that carry the line and both signed claim endpoints", async () => {
    const h = await body("/claim");
    expect(h).toContain("_klickymart.");
    expect(h).toContain("/.well-known/klickymart.txt");
    expect(h).toContain('&lt;meta name="klickymart-claim"');
    expect(h).toContain('href="/claim/dns"');
    expect(h).toContain('href="/claim/page"');
    expect(h).toContain("kind 1423");
    expect(h).toContain("does not move the store up the list");
  });

  it("does not tell people to publish nostr.json / prove with NIP-05", async () => {
    const h = await body("/claim");
    expect(h).not.toContain("nostr.json");
    expect(h).not.toContain("NIP-05");
    expect(h.toLowerCase()).not.toContain("check nostr.json and claim");
    expect(h).toContain("Check stored claim");
  });

  it("GET and POST /claim only look up stored claims (no fetch, no write)", async () => {
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) n FROM claims").first<{ n: number }>())!.n;
    const before = await count();
    const g = await SELF.fetch(`${O}/claim?domain=bestbuy.com`);
    expect(g.status).toBe(200);
    const gHtml = await g.text();
    expect(gHtml).toContain("No stored claim for bestbuy.com yet");
    expect(gHtml).toContain("/claim/dns");
    expect(gHtml).toContain("/claim/page");
    const p = await SELF.fetch(`${O}/claim`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "domain=bestbuy.com" });
    expect(p.status).toBe(200);
    expect(await count()).toBe(before);
  });

  it("shows a stored claims row by key, without claiming NIP-05", async () => {
    await env.DB.prepare("INSERT INTO claims (d, pubkey, nip05, checked_at) VALUES (?,?,?,?)").bind("bestbuy.com", NPUB, "_@bestbuy.com", 1).run();
    const h = await body("/claim?domain=bestbuy.com");
    expect(h).toContain("Stored claim for bestbuy.com");
    expect(h).toContain(NPUB);
    expect(h).not.toContain("NIP-05");
  });

  it("llms.txt store-claim bullet names the same combined line and both endpoints", async () => {
    const t = await body("/llms-full.txt");
    expect(t).toContain("klickymart-claim=<npub>;float=sha256:");
    expect(t).toContain("/claim/dns");
    expect(t).toContain("/claim/page");
    expect(t).toContain("A bare npub, a float on its own, or a wrong hash is no proof");
    // the old npub-only instruction is gone
    expect(t).not.toContain("containing your npub (bare or klickymart-claim=npub1...)");
  });

  it("openapi summaries for /claim/dns, /claim/page and /claim describe the combined line", async () => {
    const oa = await (await SELF.fetch(`${O}/openapi.json`)).json<{ paths: Record<string, { post?: { summary: string } }> }>();
    const dns = oa.paths["/claim/dns"]!.post!.summary;
    const page = oa.paths["/claim/page"]!.post!.summary;
    const form = oa.paths["/claim"]!.post!.summary;
    for (const s of [dns, page]) {
      expect(s).toContain("klickymart-claim=<npub>;float=sha256:<hash>");
      expect(s).toContain("is no proof");
    }
    expect(page).toContain('<meta name="klickymart-claim" content="klickymart-claim=<npub>;float=sha256:<hash>">');
    expect(form).toContain("Stored-claim lookup only");
    expect(form).toContain("never fetches nostr.json");
  });

  it("claimLine is the single source of the proof line", () => {
    expect(claimLine("<npub>")).toBe(`klickymart-claim=<npub>;float=sha256:${FLOAT_HASH}`);
  });
});
