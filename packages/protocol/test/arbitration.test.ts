import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import * as secp from "@noble/secp256k1";
import {
  KLICKYMART_OPERATOR_PUBKEYS,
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
import { KLICKYMART_OPERATOR_PUBKEYS as operatorKeysFromIndex } from "../dist/index.js";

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

function ruling(k: Key, n: NostrEvent, f: NostrEvent, d: NostrEvent, created_at: number, verdict: string, extra: string[][] = [], content = "Goods were not as agreed."): NostrEvent {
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
  ], content, created_at);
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
    assert.deepEqual(out.rulings.map((x) => x.id), [later.id, backdated.id].sort());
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

  it("picks the lowest ruling id when agreeing rulings arrive in caller order", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const first = ruling(ada, n, f, d, 700, "split", [["split_pct_requester", "60"]]);
    const earlier = ruling(ada, n, f, d, 500, "split", [["split_pct_requester", "60"]]);
    const ids = [first.id, earlier.id].sort();
    const out = run([n, f, d, first, earlier]);
    assert.equal(out.status, "ruled");
    assert.equal(out.canonical_ruling?.id, ids[0]);
    assert.equal(out.canonical_ruling?.split_pct_requester, "60");
    assert.deepEqual(out.rulings.map((row) => row.id), ids);
    assert.equal(out.rationale_differs, false);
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
      const doc = JSON.parse(readFileSync(new URL(name, dir), "utf8")) as { properties: { kind: { const: number } }; description?: string };
      assert.equal(doc.properties.kind.const, Number(name.slice(0, 4)) === 3042 ? 30424 : Number(name.slice(0, 4)));
      if (name.startsWith("1425")) assert.equal(JSON.stringify(doc).includes("dispute_embed"), true);
      if (name.startsWith("30424")) assert.equal(JSON.stringify(doc).includes("rail_keys"), true);
    }
  });

  function b64url(value: unknown): string {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  it("H1. four agreeing rulings plus a later conflicting ruling equivocate", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const agreeing = [410, 420, 430, 440].map((t) => ruling(ada, n, f, d, t, "requester"));
    const conflict = ruling(ada, n, f, d, 450, "fulfiller");
    const out = run([n, f, d, ...agreeing, conflict]);
    assert.equal(out.status, "arbiter_equivocated");
    assert.equal(out.canonical_ruling, null);
    assert.notEqual(out.status, "ruled");
    assert.equal(out.rulings.length, 5);
    assert.deepEqual(out.rulings.map((row) => row.id), [...agreeing, conflict].map((row) => row.id).sort());
  });

  it("H2. five agreeing rulings fail closed", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const rows = [410, 420, 430, 440, 450].map((t) => ruling(ada, n, f, d, t, "requester"));
    const out = run([n, f, d, ...rows]);
    assert.equal(out.error, "too_many_rulings");
    assert.equal(out.truncated, true);
    assert.equal(out.canonical_ruling, null);
    assert.equal(out.status, "none");
    assert.notEqual(out.status, "ruled");
  });

  it("H3. seven disputes fail closed even when the last is a filer withdrawal", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const escalations = [410, 420, 430, 440, 450, 460].map((t) => dispute(alice, n, f, ada, t, [], `case ${t}`));
    const w = withdrawal(alice, n, f, ada, escalations[0]!, 470);
    const out = run([n, f, ...escalations, w]);
    assert.equal(out.error, "too_many_disputes");
    assert.equal(out.truncated, true);
    assert.equal(out.canonical_ruling, null);
    assert.equal(out.status, "none");
    assert.notEqual(out.status, "withdrawn");
    assert.equal(out.disputes.some((row) => row.id === w.id), true);
  });

  it("H4. a rejected 422 is not requester consent", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin);
    const f = fulfillment(bob, n, 300, pin);
    const rejected = sign(alice, NOSTR_KIND_ACCEPTANCE, [
      ["e", f.id, "", "fulfillment"],
      ["e", n.id, "", "need"],
      ["p", bob.pk],
      ["status", "rejected"],
    ], "no", 400);
    const out = run([n, f, rejected]);
    assert.equal(out.bound, false);
    assert.equal(out.error, "no_requester_consent");
    assert.equal(out.status, "none");
  });

  it("H5. agreeing rulings with different rationales canonicalize to the lowest id", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400);
    const a = ruling(ada, n, f, d, 500, "requester", [], "first rationale");
    const b = ruling(ada, n, f, d, 600, "requester", [["evidence_hash", "ab".repeat(32)]], "second rationale");
    const ids = [a.id, b.id].sort();
    for (const events of [[n, f, d, a, b], [n, f, d, b, a]]) {
      const out = run(events);
      assert.equal(out.status, "ruled");
      assert.equal(out.canonical_ruling?.id, ids[0]);
      assert.deepEqual(out.rulings.map((row) => row.id), ids);
      assert.equal(out.rationale_differs, true);
    }
  });

  it("H6. a surviving ruling recovers its embedded dispute and thread", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400, [threadTag(n, f)]);
    const r = ruling(ada, n, f, d, 500, "requester", [["dispute_embed", b64url(d)]]);
    const calls = new Map<string, number>();
    const out = verifyArbitrationThread({
      events: [r],
      verifySignature: (ev) => {
        calls.set(ev.id, (calls.get(ev.id) ?? 0) + 1);
        return secp.schnorr.verify(hexToBytes(ev.sig), hexToBytes(ev.id), hexToBytes(ev.pubkey));
      },
    });
    assert.equal(out.status, "ruled");
    assert.equal(out.bound, true);
    assert.equal(out.embedded_dispute_used, true);
    assert.equal(out.embedded_thread_used, true);
    assert.equal(out.canonical_ruling?.verdict, "requester");
    assert.equal(out.need_id, n.id);
    assert.equal(out.fulfillment_id, f.id);
    assert.equal([...calls.values()].every((nCalls) => nCalls === 1), true);
    assert.equal(calls.size >= 4, true);
  });

  it("H7. NIP-40 expiration is rejected on disputes and rulings", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, ada, 400, [["expiration", "9999999999"]]);
    const clean = dispute(alice, n, f, ada, 400);
    const r = ruling(ada, n, f, clean, 500, "requester", [["expiration", "9999999999"]]);
    assert.equal(parseDisputeEvent(d).ok, false);
    assert.equal(parseArbiterRulingEvent(r).ok, false);
  });

  it("H8. a forward-dated 421 does not bind", () => {
    const nowS = 1_700_000_000;
    const card = profile(ada, slug, nowS - 500);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, nowS - 100, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, nowS + 3600, pin);
    const out = verifyArbitrationThread({ events: [n, f], nowS });
    assert.equal(out.bound, false);
    assert.equal(out.error, "future_dated");
    const live = fulfillment(bob, n, nowS, pin);
    const d = dispute(alice, n, live, ada, nowS + 3600);
    const futureDispute = verifyArbitrationThread({ events: [n, live, d], nowS });
    assert.equal(futureDispute.bound, true);
    assert.equal(futureDispute.disputes.some((row) => row.id === d.id && row.error === "future_dated"), true);
    assert.equal(futureDispute.status, "none");
  });

  it("H9. nsec1 inside a thread tag base64 payload still verifies", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const magic = " #lx-@";
    let f: NostrEvent | null = null;
    for (let pad = 0; pad < 6; pad++) {
      const candidate = sign(bob, NOSTR_KIND_FULFILLMENT, [
        ["e", n.id, "", "need"],
        ["p", alice.pk],
        pin,
      ], "x".repeat(pad) + magic, 300);
      const at = JSON.stringify([n, candidate]).indexOf(magic);
      if (at >= 0 && at % 3 === 0) {
        f = candidate;
        break;
      }
    }
    assert.ok(f);
    const tag = threadTag(n, f!);
    assert.match(tag[1] ?? "", /nsec1/i);
    const d = dispute(alice, n, f!, ada, 400, [tag]);
    assert.equal(parseDisputeEvent(d).ok, true);
    const out = run([n, f!, d]);
    assert.equal(out.bound, true);
    assert.equal(out.status, "escalated");
    assert.equal(out.error, null);
  });

  it("H10. JSON-escaped bidi and fee_policy URLs are rejected", () => {
    const escaped = profileBody().replace('"Ada Arbiter"', '"Ada\\u202e"');
    assert.equal(escaped.includes("\\u202e"), true);
    assert.equal(/[\u202A-\u202E]/.test(escaped), false);
    const bidi = sign(ada, NOSTR_KIND_ARBITER_PROFILE, [
      ["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"],
    ], escaped, 100);
    assert.equal(parseArbiterProfileEvent(bidi).ok, false);
    const priced = JSON.parse(profileBody()) as { fee_policy: string };
    priced.fee_policy = "see https://example.com/fee";
    const url = sign(ada, NOSTR_KIND_ARBITER_PROFILE, [
      ["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"],
    ], JSON.stringify(priced), 110);
    assert.equal(parseArbiterProfileEvent(url).ok, false);
  });

  it("H11. built-in operator pubkeys are excluded without a caller list", () => {
    const facilitator = KLICKYMART_OPERATOR_PUBKEYS[0]!;
    assert.equal(operatorKeysFromIndex, KLICKYMART_OPERATOR_PUBKEYS);
    assert.equal(facilitator, "138fdf32b9275166bf20083f97e1fa31a6c271dd0c15725a26258084c3b52dcb"); // facilitator pubkey
    assert.equal(KLICKYMART_OPERATOR_PUBKEYS[1], "3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242"); // crawler pubkey
    assert.equal(KLICKYMART_OPERATOR_PUBKEYS[2], "8a9cdf5624acbed82094d5954137d7febc8f1c41f9cad1ce665bdf40236fd8e4"); // site zap pubkey
    const card = profile(ada, slug, 100);
    const pin = ["arbiter", facilitator, "ruling-only", slug, card.id];
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const out = verifyArbitrationThread({ events: [n, f] });
    assert.equal(out.bound, false);
    assert.equal(out.error, "operator_key");
    const spoof = profile(ada, slug, 120);
    const moved = { ...spoof, pubkey: facilitator };
    moved.id = nostrEventId(moved);
    const parsed = parseArbiterProfileEvent(moved, { verifySignature: () => true });
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.equal(parsed.code, "operator_key");
  });

  it("H12. a dispute naming a different arbiter does not consent", () => {
    const zoe = key();
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(alice, n, f, zoe, 400);
    const out = run([n, f, d]);
    assert.equal(out.bound, false);
    assert.equal(out.error, "no_requester_consent");
    assert.equal(out.status, "none");
    assert.equal(out.disputes.some((row) => row.id === d.id && row.error === "arbiter_mismatch"), true);
  });

  it("H13. an unbound thread with a dispute reports status none", () => {
    const card = profile(ada, slug, 100);
    const pin = arbiterTag(ada, slug, card.id);
    const n = need(alice, 200, pin);
    const f = fulfillment(bob, n, 300, pin);
    const d = dispute(bob, n, f, ada, 400);
    const out = run([n, f, d]);
    assert.equal(out.bound, false);
    assert.equal(out.status, "none");
    assert.notEqual(out.status, "escalated");
    assert.equal(out.disputes.some((row) => row.id === d.id && row.error === null), true);
  });

  it("H14. v2 profile keys parse in v1 and still mark profile_changed", () => {
    const pinned = profile(ada, slug, 100, "Ada");
    const v2 = sign(ada, NOSTR_KIND_ARBITER_PROFILE, [
      ["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"],
    ], JSON.stringify({
      name: "Ada v2",
      summary: "Ruling-only notes for local trades.",
      rails: ["ruling-only", "btc-2of3"],
      fee_policy: "display only, unenforced",
      sla_hours: 24,
      rail_keys: { "btc-2of3": "02" + "ab".repeat(32) },
      self_resolve_hours: 48,
    }), 180);
    const parsed = parseArbiterProfileEvent(v2);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.deepEqual(parsed.value.rails, ["ruling-only", "btc-2of3"]);
    const pin = arbiterTag(ada, slug, pinned.id);
    const n = need(alice, 200, pin, [["p", bob.pk]]);
    const f = fulfillment(bob, n, 300, pin);
    const changed = run([n, f, v2]);
    assert.equal(changed.profile_changed, true);
    assert.notEqual(v2.id, pinned.id);
    assert.equal(changed.pinned_profile_id, pinned.id);
    const malformed = sign(ada, NOSTR_KIND_ARBITER_PROFILE, [
      ["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"],
    ], JSON.stringify({ ...JSON.parse(profileBody()), surprise: true }), 190);
    assert.equal(parseArbiterProfileEvent(malformed).ok, false);
    const hidden = run([n, f, malformed]);
    assert.equal(hidden.profile_changed, true);
    const noRulingOnly = sign(ada, NOSTR_KIND_ARBITER_PROFILE, [
      ["d", slug], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"],
    ], JSON.stringify({ ...JSON.parse(profileBody()), rails: ["btc-2of3"] }), 200);
    assert.equal(parseArbiterProfileEvent(noRulingOnly).ok, false);
  });
});
