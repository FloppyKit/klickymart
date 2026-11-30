/** GO-KM-CLAIM-EASY: page proofs for store claims (well-known file and homepage meta), beside the DNS TXT path.
 * GO-KM-CLAIM-FLOAT: the proof is one line, key + float=sha256:<hash> together; key-only, float-only and a wrong hash
 * are all no proof, and a re-check that finds the key but not the float token drops the claim.
 * Cases: file hit, meta hit, both missing, robots disallow, 403, wrong npub, key-only/float-only/wrong-hash 422,
 * dry-run, revoke, re-check when the line is gone or the float token is dropped.
 * DNS tests stay green in submissions.test.ts / security-claims.test.ts. */
import { describe, expect, it } from "vitest";
import { env, SELF } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import { NOSTR_KIND_STORE_SUGGESTION } from "../src/nostr-kinds";
import { hexToNpub } from "../src/claim";
import { handlePageClaim, metaClaim, pageProof, WELL_KNOWN_PATH } from "../src/page-claim";

const nowS = () => Math.floor(Date.now() / 1000);
let n = 0;
/** A fresh registrable domain per test: the claim must be on the registrable domain itself (no sub-domain). */
const uniq = () => `page${++n}${Math.random().toString(36).slice(2, 7)}.com`;
function sign1423(tags: string[][], content = "small store", sk = secp.utils.randomSecretKey(), created_at = nowS()) {
  const ev = { pubkey: bytesToHex(secp.schnorr.getPublicKey(sk)), created_at, kind: NOSTR_KIND_STORE_SUGGESTION, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}
const claimEv = (d: string, sk = secp.utils.randomSecretKey()) => sign1423([["r", d], ["claim", "page"]], "small store", sk);
const npubOf = (ev: { pubkey: string }) => hexToNpub(ev.pubkey);
/** GO-KM-CLAIM-FLOAT: SHA-256 of FloppyKit/btc-float-public methodology/EQUATIONS.md (locked 2026-11-13). */
const FLOAT = "float=sha256:0d696d010b1ef15bd10b1bfa2e49318b1e9e0935e1efac05e69b91c2bdb4b18f";
/** The canonical one-line proof: the key and the locked float hash on the same line. */
const proof = (key: string) => `klickymart-claim=${key};${FLOAT}`;

const ROBOTS_OK = "User-agent: *\nAllow: /\n";
const ROBOTS_DENY = "User-agent: *\nDisallow: /\n";
type Route = (path: string) => Response | null;
/** Fake fetch: every call is recorded so a test can prove a disallow stops the fetch. */
function fake(route: Route) {
  const calls: string[] = [];
  const f = async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    return route(u.pathname) ?? new Response("not found", { status: 404 });
  };
  return { f, calls };
}
const page = (d: string, robots: string, wellKnown: string | null, home: string | null) =>
  fake((p) => {
    if (p === "/robots.txt") return new Response(robots, { status: 200 });
    if (p === WELL_KNOWN_PATH) return wellKnown === null ? new Response("nope", { status: 404 }) : new Response(wellKnown, { status: 200 });
    if (p === "/") return home === null ? new Response("nope", { status: 404 }) : new Response(home, { status: 200 });
    return null;
  });
const row = async (d: string, pk: string) =>
  env.DB.prepare("SELECT status, method, txt FROM store_claims WHERE domain = ? AND pubkey = ?").bind(d, pk).first<{ status: string; method: string; txt: string }>();

describe("page proof: well-known file and homepage meta", () => {
  it("accepts the well-known file and stores method=page, status=active immediately", async () => {
    const d = uniq(); const ev = claimEv(d); const npub = npubOf(ev);
    const { f } = page(d, ROBOTS_OK, `${proof(npub)}\n`, null);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ ok: true, domain: d, npub, status: "active", method: "page", stored: true });
    expect(r.body.proof).toMatchObject({ where: "well-known" });
    const s = await row(d, ev.pubkey);
    expect(s).toMatchObject({ status: "active", method: "page" });
    expect(s!.txt).toContain("well-known");
  });

  it("accepts a bare key (npub or 64-hex) when the float token sits on the same line", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = page(d, ROBOTS_OK, `${npubOf(ev)} ${FLOAT}\n`, null);
    expect((await handlePageClaim(env.DB, { event: ev }, { fetch: f })).status).toBe(201);
    const d2 = uniq(); const ev2 = claimEv(d2);
    const bare = page(d2, ROBOTS_OK, `${ev2.pubkey.toUpperCase()}, ${FLOAT}\n`, null);
    expect((await handlePageClaim(env.DB, { event: ev2 }, { fetch: bare.f })).status).toBe(201);
  });

  it("a key-only line (npub, no float token) is no proof: 422 and nothing stored", async () => {
    const d = uniq(); const ev = claimEv(d);
    for (const line of [`klickymart-claim=${npubOf(ev)}\n`, `${npubOf(ev)}\n`, `${ev.pubkey}\n`]) {
      const { f } = page(d, ROBOTS_OK, line, `<meta name="klickymart-claim" content="${npubOf(ev)}">`);
      const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(String((r.body.error as { message: string }).message)).toContain("float=sha256:");
    }
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("a float-only line (no key) is no proof: 422 and nothing stored", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = page(d, ROBOTS_OK, `${FLOAT}\n`, `<meta name="klickymart-claim" content="${FLOAT}">`);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("a wrong float hash is no proof: 422 and nothing stored", async () => {
    const d = uniq(); const ev = claimEv(d);
    const wrong = "float=sha256:" + "0".repeat(64);
    const { f } = page(d, ROBOTS_OK, `klickymart-claim=${npubOf(ev)};${wrong}\n`, `<meta name="klickymart-claim" content="klickymart-claim=${npubOf(ev)};${wrong}">`);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("accepts the homepage meta when the well-known file is missing", async () => {
    const d = uniq(); const ev = claimEv(d); const npub = npubOf(ev);
    const { f } = page(d, ROBOTS_OK, null, `<html><head><meta name="klickymart-claim" content="${proof(npub)}"></head></html>`);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(201);
    expect(r.body.proof).toMatchObject({ where: "meta" });
    expect((await row(d, ev.pubkey))!.txt).toContain("meta");
  });

  it("accepts a meta tag with the attribute order and quoting reversed", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = page(d, ROBOTS_OK, null, `<meta content='${proof(npubOf(ev))}' name='klickymart-claim' />`);
    expect((await handlePageClaim(env.DB, { event: ev }, { fetch: f })).status).toBe(201);
  });

  it("both missing: 422 and nothing stored", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = page(d, ROBOTS_OK, null, "<html><head><title>shop</title></head></html>");
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("wrong npub: 422 and nothing stored", async () => {
    const d = uniq(); const ev = claimEv(d); const other = npubOf(claimEv(d));
    const { f } = page(d, ROBOTS_OK, `${proof(other)}\n`, `<meta name="klickymart-claim" content="${proof(other)}">`);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("robots disallow: no proof, and the page is never fetched", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f, calls } = page(d, ROBOTS_DENY, `${proof(npubOf(ev))}\n`, `<meta name="klickymart-claim" content="${proof(npubOf(ev))}">`);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ ok: false, error: { code: "robots_disallowed" } });
    expect(calls).toEqual([`https://${d}/robots.txt`]); // no retry past the disallow
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("robots.txt 403 counts as disallowed", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f, calls } = fake((p) => (p === "/robots.txt" ? new Response("no", { status: 403 }) : null));
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ error: { code: "robots_disallowed" } });
    expect(calls).toHaveLength(1);
  });

  it("robots.txt 404 means no robots file, so the proof is read", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = fake((p) => (p === WELL_KNOWN_PATH ? new Response(`${proof(npubOf(ev))}\n`, { status: 200 }) : null));
    expect((await handlePageClaim(env.DB, { event: ev }, { fetch: f })).status).toBe(201);
  });

  it("403 on the well-known file is no proof from that surface; a matching homepage meta still accepts", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = fake((p) => (p === "/robots.txt" ? new Response(ROBOTS_OK, { status: 200 }) : p === WELL_KNOWN_PATH ? new Response("forbidden", { status: 403 }) : p === "/" ? new Response(`<meta name="klickymart-claim" content="${proof(npubOf(ev))}">`, { status: 200 }) : null));
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(201);
    expect(r.body.proof).toMatchObject({ where: "meta" });
  });

  it("403 on the well-known file with no meta: 422, well_known_status 403", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = fake((p) => (p === "/robots.txt" ? new Response(ROBOTS_OK, { status: 200 }) : p === WELL_KNOWN_PATH ? new Response("forbidden", { status: 403 }) : null));
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ error: { code: "not_found" }, proof: { well_known_status: 403 } });
  });

  it("dry-run validates and stores nothing", async () => {
    const d = uniq(); const ev = claimEv(d);
    const { f } = page(d, ROBOTS_OK, `${proof(npubOf(ev))}\n`, null);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f, dryRun: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "active", method: "page", dry_run: true, stored: false });
    expect(await row(d, ev.pubkey)).toBeNull();
  });

  it("a claim needs the [claim,page] tag", async () => {
    const d = uniq(); const ev = sign1423([["r", d], ["claim", "dns"]]);
    const { f } = page(d, ROBOTS_OK, `${proof(npubOf(ev))}\n`, null);
    const r = await handlePageClaim(env.DB, { event: ev }, { fetch: f });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: { code: "bad_claim" } });
  });

  it("revokes with a [claim,revoke] event signed by the same key", async () => {
    const d = uniq(); const sk = secp.utils.randomSecretKey();
    const ev = claimEv(d, sk);
    const { f } = page(d, ROBOTS_OK, `${proof(npubOf(ev))}\n`, null);
    expect((await handlePageClaim(env.DB, { event: ev }, { fetch: f })).status).toBe(201);
    const rev = sign1423([["r", d], ["claim", "revoke"]], "small store", sk);
    const r = await handlePageClaim(env.DB, { event: rev }, { fetch: f });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "revoked", previous: "active" });
    expect((await row(d, ev.pubkey))!.status).toBe("revoked");
  });

  it("re-check drops the claim when the line is gone, and keeps it when the line is there", async () => {
    const d1 = uniq(); const d2 = uniq();
    const ev1 = claimEv(d1); const ev2 = claimEv(d2);
    const there = page(d1, ROBOTS_OK, `${proof(npubOf(ev1))}\n`, null);
    const gone = page(d2, ROBOTS_OK, `${proof(npubOf(ev2))}\n`, null);
    expect((await handlePageClaim(env.DB, { event: ev1 }, { fetch: there.f })).status).toBe(201);
    expect((await handlePageClaim(env.DB, { event: ev2 }, { fetch: gone.f })).status).toBe(201);
    const still = await handlePageClaim(env.DB, { domain: d1 }, { fetch: page(d1, ROBOTS_OK, `${proof(npubOf(ev1))}\n`, null).f });
    expect(still.body).toMatchObject({ rechecked: [{ npub: npubOf(ev1), status: "active" }] });
    const dropped = await handlePageClaim(env.DB, { domain: d2 }, { fetch: page(d2, ROBOTS_OK, null, null).f });
    expect(dropped.body).toMatchObject({ rechecked: [{ npub: npubOf(ev2), status: "page-removed" }] });
    expect((await row(d2, ev2.pubkey))!.status).toBe("page-removed");
  });

  it("re-check with the key still published but the float token dropped: page-removed", async () => {
    const d = uniq(); const ev = claimEv(d);
    expect((await handlePageClaim(env.DB, { event: ev }, { fetch: page(d, ROBOTS_OK, `${proof(npubOf(ev))}\n`, null).f })).status).toBe(201);
    const dropped = await handlePageClaim(env.DB, { domain: d }, { fetch: page(d, ROBOTS_OK, `klickymart-claim=${npubOf(ev)}\n`, null).f });
    expect(dropped.body).toMatchObject({ rechecked: [{ npub: npubOf(ev), status: "page-removed" }] });
    expect((await row(d, ev.pubkey))!.status).toBe("page-removed");
  });

  it("re-check with no active page claim does no fetch", async () => {
    const d = uniq();
    const { f, calls } = page(d, ROBOTS_OK, null, null);
    const r = await handlePageClaim(env.DB, { domain: d }, { fetch: f });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rechecked: [] });
    expect(calls).toEqual([]);
  });
});

describe("page claim route", () => {
  it("GET /claim/page without a domain explains the two page proofs (no fetch)", async () => {
    const r = await SELF.fetch("https://km.test/claim/page");
    expect(r.status).toBe(200);
    const b = await r.json<{ how: string }>();
    expect(b.how).toContain("/.well-known/klickymart.txt");
    expect(b.how).toContain("klickymart-claim");
    expect(b.how).toContain("POST /claim/page");
  });
});

describe("page proof helpers", () => {
  it("metaClaim only reads the named meta tag and its content", () => {
    const npub = "npub1" + "q".repeat(58);
    expect(metaClaim(`<meta name="klickymart-claim" content="${proof(npub)}">`, npub)).toContain("klickymart-claim");
    expect(metaClaim(`<meta name="other" content="${proof(npub)}">`, npub)).toBeNull();
    expect(metaClaim(`<meta name="klickymart-claim" content="${npub}">`, npub)).toBeNull(); // npub-only is not a proof
    expect(metaClaim(`<meta name="klickymart-claim" content="float=sha256:0d696d010b1ef15bd10b1bfa2e49318b1e9e0935e1efac05e69b91c2bdb4b18f">`, npub)).toBeNull(); // float-only is not a proof
    expect(metaClaim(`<meta name="klickymart-claim" content="npub1zzz">`, npub)).toBeNull();
  });

  it("pageProof reports the surfaces it tried", async () => {
    const { f } = page("shop.example.com", ROBOTS_OK, null, null);
    const r = await pageProof("shop.example.com", "npub1" + "q".repeat(58), "a".repeat(64), { fetch: f });
    expect(r).toMatchObject({ ok: false, code: "not_found", well_known_status: 404, home_status: 404 });
  });
});
