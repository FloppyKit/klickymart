import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";

const O = "https://example.com";
const SKILL = "https://github.com/FloppyKit/klickymart/tree/main/examples/skills/shop-with-klickymart";

describe("GO-KM-UTILITY-5A: /llms.txt links the shop-with-klickymart skill", () => {
  it("stays <= 8192 bytes and has one clean skill bullet", async () => {
    const r = await SELF.fetch(`${O}/llms.txt`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const txt = await r.text();
    expect(new TextEncoder().encode(txt).length).toBeLessThanOrEqual(8192);
    expect(txt.split(SKILL).length - 1).toBe(1);
    const line = txt.split("\n").find((l) => l.includes(SKILL));
    expect(line).toBe(`- [Shop skill](${SKILL}): MIT check-shop-report loop`);
    expect(SKILL).not.toContain(" ");
    expect(line!.includes(`](${SKILL})`)).toBe(true);
  });

  it("keeps /index.md on the same compact guide, still <= 8192 bytes", async () => {
    const r = await SELF.fetch(`${O}/index.md`);
    expect(r.status).toBe(200);
    const txt = await r.text();
    expect(new TextEncoder().encode(txt).length).toBeLessThanOrEqual(8192);
    expect(txt).toContain(SKILL);
  });
});
