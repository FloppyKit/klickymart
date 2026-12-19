import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as secp from "@noble/secp256k1";
import {
  classifyArbiterTags,
  parseArbiterProfileEvent,
  parseArbiterRulingEvent,
  parseDisputeEvent,
  verifyArbitrationThread,
  type ArbitrationThreadResult,
} from "../dist/arbitration.js";
import {
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_ARBITER_PROFILE,
  NOSTR_KIND_ARBITER_RULING,
  NOSTR_KIND_DISPUTE,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_NEED,
} from "../dist/kinds.js";
import { nostrEventId, type NostrEvent } from "../dist/verify.js";

type Key = { sk: Uint8Array; pk: string };
const key = (): Key => {
  const sk = secp.utils.randomSecretKey();
  return { sk, pk: bytesToHex(secp.schnorr.getPublicKey(sk)) };
};

function sign(k: Key, kind: number, tags: string[][], content: string, created_at: number): NostrEvent {
  const ev = { pubkey: k.pk, created_at, kind, tags, content };
  const id = nostrEventId(ev);
  return { ...ev, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), k.sk)) };
}

const profileBody = (name = "Ada Arbiter") => JSON.stringify({
  name,
  summary: "Ruling-only notes for local trades.",
  rails: ["ruling-only"],
  fee_policy: "display only, unenforced",
  sla_hours: 24,
});

function profile(k: Key, slug: string, created_at: number, name?: string): NostrEvent {
  return sign(k, NOSTR_KIND_ARBITER_PROFILE, [
    ["d", slug],
    ["L", "klickymart"],
    ["l", "arbiter-profile", "klickymart"],
  ], profileBody(name), created_at);
}

function arbiterTag(k: Key, slug: string, pinned: string): string[] {
  return ["arbiter", k.pk, "ruling-only", slug, pinned];
}

function need(k: Key, created_at: number, pin: string[], extra: string[][] = []): NostrEvent {
  return sign(k, NOSTR_KIND_NEED, [...extra, pin], "need two cables", created_at);
}

function fulfillment(k: Key, n: NostrEvent, created_at: number, pin: string[], requester = n.pubkey): NostrEvent {
  return sign(k, NOSTR_KIND_FULFILLMENT, [
    ["e", n.id, "", "need"],
    ["p", requester],
    pin,
  ], "shipped", created_at);
}

function dispute(k: Key, n: NostrEvent, f: NostrEvent, arb: Key, created_at: number, extra: string[][] = [], content = ""): NostrEvent {
  return sign(k, NOSTR_KIND_DISPUTE, [
    ["e", n.id, "", "need"],
    ["e", f.id, "", "fulfillment"],
    ["p", arb.pk, "", "arbiter"],
    ["stage", "escalated"],
    ["reason", "non_delivery"],
    ["L", "klickymart"],
    ["l", "dispute", "klickymart"],
    ...extra,
  ], content, created_at);
}

function withdrawal(k: Key, n: NostrEvent, f: NostrEvent, arb: Key, prior: NostrEvent, created_at: number): NostrEvent {
  return sign(k, NOSTR_KIND_DISPUTE, [
    ["e", n.id, "", "need"],
    ["e", f.id, "", "fulfillment"],
    ["e", prior.id, "", "dispute"],
    ["p", arb.pk, "", "arbiter"],
    ["stage", "withdrawn"],
    ["reason", "other"],
    ["L", "klickymart"],
    ["l", "dispute", "klickymart"],
  ], "", created_at);
}

function ruling(k: Key, n: NostrEvent, f: NostrEvent, d: NostrEvent, created_at: number, verdict: string, extra: string[][] = []): NostrEvent {
  return sign(k, NOSTR_KIND_ARBITER_RULING, [
    ["e", n.id, "", "need"],
    ["e", f.id, "", "fulfillment"],
    ["e", d.id, "", "dispute"],
    ["p", n.pubkey, "", "requester"],
    ["p", f.pubkey, "", "fulfiller"],
    ["rail", "ruling-only"],
    ["verdict", verdict],
    ["L", "klickymart"],
    ["l", "arbiter-ruling", "klickymart"],
    ...extra,
  ], "Goods were not as agreed.", created_at);
}

function run(events: NostrEvent[], excluded: string[] = [], extra: { targetNeedId?: string; targetFulfillmentId?: string } = {}): ArbitrationThreadResult {
  return verifyArbitrationThread({ events, excludedOperatorPubkeys: excluded, ...extra });
}

function threadTag(n: NostrEvent, f: NostrEvent): string[] {
  const bytes = new TextEncoder().encode(JSON.stringify([n, f]));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const encoded = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return ["thread", encoded];
}

describe("arbitration golden vectors", () => {
  const alice = key();
  const bob = key();
  const ada = key();
  const slug = "ada";

  it("1. directed handshake plus escalation and ruling binds as ruled", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const r = ruling(ada, n, f, d, 500, "requester");
    const out = run([n, f, d, r, card]);
    assert.equal(out.bound, true);
    assert.equal(out.status, "ruled");
    assert.equal(out.error, null);
    assert.equal(out.embedded_thread_used, false);
    assert.equal(out.profile_changed, false);
    assert.equal(out.withdrawn_by_filer, false);
    assert.equal(out.canonical_ruling?.verdict, "requester");
    assert.equal(out.arbiter_pubkey, ada.pk);
    assert.equal(out.pinned_profile_id, card.id);
    assert.equal(JSON.stringify(out).includes("trusted_by_viewer"), false);
  });

  it("2. stranger echo on an open 420 does not bind", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(bob, n, f, ada, 400);
    const out = run([n, f, d]);
    assert.equal(out.bound, false);
    assert.equal(out.error, "no_requester_consent");
    assert.equal(out.handshake_marks.includes("not_directed"), false);
  });

  it("3. requester-filed dispute on an open 420 is consent", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const out = run([n, f, d]);
    assert.equal(out.bound, true);
    assert.equal(out.status, "escalated");
    assert.equal(out.error, null);
  });

  it("4. disagreeing rulings equivocate, including a backdated second ruling", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const later = ruling(ada, n, f, d, 600, "requester");
    const backdated = ruling(ada, n, f, d, 450, "fulfiller");
    const out = run([n, f, d, later, backdated]);
    assert.equal(out.status, "arbiter_equivocated");
    assert.equal(out.canonical_ruling, null);
    assert.equal(out.bound, true);
    assert.deepEqual(out.rulings.map((x) => x.verdict).sort(), ["fulfiller", "requester"]);
    assert.deepEqual(out.rulings.map((x) => x.created_at), [600, 450]);
  });

  it("5. embedded thread recovers missing 420 and 421", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400, [threadTag(n, f)]);
    const r = ruling(ada, n, f, d, 500, "dismissed");
    const out = run([d, r]);
    assert.equal(out.embedded_thread_used, true);
    assert.equal(out.bound, true);
    assert.equal(out.status, "ruled");
    assert.equal(out.canonical_ruling?.verdict, "dismissed");
    assert.equal(out.need_id, n.id);
    assert.equal(out.fulfillment_id, f.id);
  });

  it("6. operator keys cannot arbitrate or fulfill", () => {
    const facilitator = key();
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const badPin = arbiterTag(facilitator, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const asArbiter = run([n, f], [facilitator.pk]);
    assert.equal(asArbiter.bound, true);
    const n2 = need(alice, 200, badPin, [["p", bob.pk]]);
    const f2 = fulfillment(bob, n2, 300, badPin);
    const arbiterIsOperator = run([n2, f2], [facilitator.pk]);
    assert.equal(arbiterIsOperator.bound, false);
    assert.equal(arbiterIsOperator.error, "operator_key");
    const n3 = need(alice, 200, pin, [["p", facilitator.pk]]);
    const f3 = fulfillment(facilitator, n3, 300, pin);
    const fulfillerIsOperator = run([n3, f3], [facilitator.pk]);
    assert.equal(fulfillerIsOperator.bound, false);
    assert.equal(fulfillerIsOperator.error, "operator_key");
  });

  it("7. a party cannot be the arbiter", () => {
    const pinAlice = arbiterTag(alice, slug, profile(alice, slug, 100).id);
    const n = need(alice, 200, pinAlice, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pinAlice);
    const selfNeed = run([n, f]);
    assert.equal(selfNeed.bound, false);
    assert.equal(selfNeed.error, "self_arbitration");
    const pinBob = arbiterTag(bob, slug, profile(bob, slug, 100).id);
    const n2 = need(alice, 200, pinBob, [["p", bob.pk]]);
    const f2 = fulfillment(bob, n2, 300, pinBob);
    const selfFul = run([n2, f2]);
    assert.equal(selfFul.bound, false);
    assert.equal(selfFul.error, "self_arbitration");
  });

  it("8. a replacement 30424 does not replace the pinned id", () => {
    const pinned = profile(ada, slug, 100, "Ada");
    const replaced = profile(ada, slug, 180, "Ada v2");
    const pin = arbiterTag(ada, slug, pinned.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const out = run([n, f, replaced]);
    assert.equal(out.bound, true);
    assert.equal(out.profile_changed, true);
    assert.equal(out.pinned_profile_id, pinned.id);
    assert.notEqual(replaced.id, pinned.id);
    assert.equal(out.status, "none");
  });

  it("9. counterparty withdrawal is unauthorized and does not clear the escalation", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const w = withdrawal(bob, n, f, ada, d, 500);
    const out = run([n, f, d, w]);
    assert.equal(out.bound, true);
    assert.equal(out.status, "escalated");
    assert.equal(out.disputes.some((row) => row.error === "unauthorized_withdrawal" && row.id === w.id), true);
    assert.equal(out.disputes.some((row) => row.id === d.id && row.error === null && row.stage === "escalated"), true);
  });

  it("10. multiple 421s are returned separately and never picked", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const carol = key();
    const n = need(alice, 200, pin, [["p", bob.pk], ["p", carol.pk]]);
    const f1 = fulfillment(bob, n, 300, pin);
    const f2 = fulfillment(carol, n, 310, pin);
    const out = run([n, f1, f2]);
    assert.equal(out.bound, false);
    assert.equal(out.error, "multiple_fulfillments");
    assert.equal(out.bindings.length, 2);
    assert.deepEqual(out.bindings.map((b) => b.fulfillment_id).sort(), [f1.id, f2.id].sort());
    assert.equal(out.bindings.every((b) => b.bound), true);
    assert.equal(out.canonical_ruling, null);
    const picked = run([n, f1, f2], [], { targetFulfillmentId: f2.id });
    assert.equal(picked.bound, true);
    assert.equal(picked.fulfillment_id, f2.id);
    assert.equal(picked.bindings.length, 1);
  });

  it("11. handshake marks prevent binding", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const carol = key();
    const directed = need(alice, 200, pin, [["p", carol.pk]]);
    const stranger = fulfillment(bob, directed, 300, pin);
    const notDirected = run([directed, stranger]);
    assert.equal(notDirected.bound, false);
    assert.equal(notDirected.error, "not_directed");
    assert.equal(notDirected.handshake_marks.includes("not_directed"), true);

    const expired = need(alice, 200, pin, [["p", bob.pk], ["expiration", "250"]]);
    const late = fulfillment(bob, expired, 300, pin);
    const lateOut = run([expired, late]);
    assert.equal(lateOut.bound, false);
    assert.equal(lateOut.error, "late_fulfilment");

    const open = need(alice, 200, pin, [["p", bob.pk]]);
    const mismatched = fulfillment(bob, open, 300, pin, carol.pk);
    const mismatch = run([open, mismatched]);
    assert.equal(mismatch.bound, false);
    assert.equal(mismatch.error, "requester_mismatch");

    const selfPin = arbiterTag(ada, slug, card.id);
    const selfNeed = need(alice, 200, selfPin, [["p", alice.pk]]);
    const selfFul = fulfillment(alice, selfNeed, 300, selfPin);
    const selfOut = run([selfNeed, selfFul]);
    assert.equal(selfOut.bound, false);
    assert.equal(selfOut.error, "self_fulfillment");
  });

  it("12. strict tags and sanitization reject unsafe events without failing a clean handshake shape", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "split")).ok, false);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "requester", [["split_pct_requester", "40"]])).ok, false);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "split", [["split_pct_requester", "40"]])).ok, true);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "split", [["split_pct_requester", "0"]])).ok, false);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "split", [["split_pct_requester", "100"]])).ok, false);
    assert.equal(parseDisputeEvent(dispute(alice, n, f, ada, 400, [["r", "example.com"]])).ok, false);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "requester", [["a", `31420:${ada.pk}:example.com`]])).ok, false);
    assert.equal(parseDisputeEvent(dispute(alice, n, f, ada, 400, [], "leak nsec1not-a-key")).ok, false);
    assert.equal(parseArbiterRulingEvent(ruling(ada, n, f, d, 500, "requester")).ok, true);
    const bidi = ruling(ada, n, f, d, 500, "requester");
    bidi.content = `pay\u202Enow`;
    bidi.id = nostrEventId(bidi);
    bidi.sig = bytesToHex(secp.schnorr.sign(hexToBytes(bidi.id), ada.sk));
    assert.equal(parseArbiterRulingEvent(bidi).ok, false);
    const doubled = need(alice, 200, pin, [["p", bob.pk], pin]);
    const multi = run([doubled, fulfillment(bob, doubled, 300, pin)]);
    assert.equal(multi.bound, false);
    assert.equal(multi.error, "multiple_arbiter_tags");
    assert.equal(multi.handshake_marks.includes("invalid"), false);
    assert.equal(classifyArbiterTags([pin, pin]).status, "multiple_arbiter_tags");
    assert.equal(parseArbiterProfileEvent(sign(ada, NOSTR_KIND_ARBITER_PROFILE, [
      ["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"],
    ], JSON.stringify({ ...JSON.parse(profileBody()), filing_bond_sats: 1 }), 100)).ok, false);
  });

  it("keeps a filer withdrawal from erasing a visible ruling", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const w = withdrawal(alice, n, f, ada, d, 450);
    const r = ruling(ada, n, f, d, 500, "fulfiller");
    const out = run([n, f, d, w, r]);
    assert.equal(out.bound, true);
    assert.equal(out.status, "ruled");
    assert.equal(out.withdrawn_by_filer, true);
    assert.equal(out.canonical_ruling?.verdict, "fulfiller");
  });

  it("accepts requester consent from a 422 when the 420 is open", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin);
    const f = fulfillment(bob, n, 300, pin);
    const a = sign(alice, NOSTR_KIND_ACCEPTANCE, [
      ["e", f.id, "", "fulfillment"],
      ["e", n.id, "", "need"],
      ["p", bob.pk],
    ], "accepted", 400);
    const out = run([n, f, a]);
    assert.equal(out.bound, true);
    assert.equal(out.status, "none");
    assert.equal(out.error, null);
  });

  it("collapses identical rulings without sorting on created_at", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const first = ruling(ada, n, f, d, 700, "split", [["split_pct_requester", "60"]]);
    const earlier = ruling(ada, n, f, d, 500, "split", [["split_pct_requester", "60"]]);
    const out = run([n, f, d, first, earlier]);
    assert.equal(out.status, "ruled");
    assert.equal(out.canonical_ruling?.id, first.id);
    assert.equal(out.canonical_ruling?.split_pct_requester, "60");
    assert.equal(out.rulings.length, 1);
  });

  it("rejects more than 16 top-level events and orphan targets", () => {
    const tooMany = verifyArbitrationThread({ events: Array.from({ length: 17 }, () => ({})), excludedOperatorPubkeys: [] });
    assert.equal(tooMany.error, "too_many_events");
    assert.equal(tooMany.bindings.length, 0);
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const missing = run([f]);
    assert.equal(missing.bound, false);
    assert.equal(missing.error, "orphan");
  });

  it("ships arbitration schemas without joining the top-level 12-file set", () => {
    const top = readdirSync(new URL("../schemas", import.meta.url)).filter((name) => name.endsWith(".schema.json"));
    assert.equal(top.length, 12);
    const dir = new URL("../schemas/arbitration/", import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith(".schema.json")).sort();
    assert.deepEqual(files, [
      "1424-dispute.schema.json",
      "1425-arbiter-ruling.schema.json",
      "30424-arbiter-profile.schema.json",
    ]);
    for (const name of files) {
      const doc = JSON.parse(readFileSync(new URL(name, dir), "utf8")) as { properties: { kind: { const: number } } };
      assert.equal(doc.properties.kind.const, Number(name.slice(0, 4)) === 3042 ? 30424 : Number(name.slice(0, 4)));
    }
  });
});
