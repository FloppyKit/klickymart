import { describe, expect, it } from "vitest";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import {
  NOSTR_KIND_NIP99_LISTING,
  buildNip99ListingsFilter,
  nip99ToOfferView,
  offerToNip99Template,
  parseNip99ListingEvent,
  parsePriceForNip99,
  parseStallEvent,
  parseTaskAcceptanceEvent,
  parseTaskFulfillmentEvent,
  parseTaskNeedEvent,
} from "@klickymart/protocol";
import {
  buildNip99ExportEvent,
  buildRepostTaskEvent,
  buildStallEvent,
  buildTaskAcceptanceEvent,
  buildTaskClaimEvent,
  buildTaskNeedEvent,
  parseWorkerInput,
} from "../src/events.js";
import { orderFollowsFirst } from "../src/order.js";
import { bucketTasks, extractRecurringBlueprints } from "../src/tasks.js";
import { ingestEvents } from "../src/verify-ingest.js";

function makeKey(seedByte: number): { sk: Uint8Array; pk: string; npub: string } {
  const sk = new Uint8Array(32).fill(seedByte);
  const pk = getPublicKey(sk);
  return { sk, pk, npub: npubEncode(pk) };
}

describe("Phase 5 — Stall Tasks v1.1 (worker allowlist & recurring blueprints)", () => {
  const NOW = 1797400000;
  const parent = makeKey(0x21);
  const kid = makeKey(0x22);

  it("encodes 4-element worker p tags from hex + npub and rejects malformed keys", () => {
    const workers = parseWorkerInput(`${kid.npub}\n${kid.pk}`);
    expect(workers).toEqual([kid.pk]);
    expect(() => parseWorkerInput("not-a-valid-key")).toThrow(/Invalid worker key/);

    const tpl = buildStallEvent({
      d: "family-chores",
      name: "Family Chores",
      offer: "Weekly allowance chores",
      place: "Home",
      when: "Weekly",
      pay: "lightning or cash",
      link: "",
      country: "us",
      metro: "kansas-city",
      workers: [kid.npub, kid.pk],
      created_at: NOW,
    });
    const workerTags = tpl.tags.filter((t) => t[0] === "p" && t[3] === "worker");
    expect(workerTags).toEqual([["p", kid.pk, "", "worker"]]);

    const signed = finalizeEvent(tpl, parent.sk);
    const parsed = parseStallEvent(signed);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.workers).toEqual([kid.pk]);
  });

  it("blocks 10-key Sybil 421 claims when 30420 declares a worker allowlist", () => {
    const stallEv = finalizeEvent(
      buildStallEvent({
        d: "family-chores",
        name: "Family Chores",
        offer: "Chores",
        place: "Home",
        when: "Weekly",
        pay: "cash",
        link: "",
        country: "us",
        metro: "kansas-city",
        workers: [kid.pk],
        created_at: NOW,
      }),
      parent.sk,
    );
    const needEv = finalizeEvent(
      buildTaskNeedEvent({
        stallD: "family-chores",
        ownerPubkey: parent.pk,
        title: "Mow front lawn",
        description: "Mow and sweep clippings.",
        reward: "$10 cash",
        due: "Saturday",
        recur: "weekly",
        created_at: NOW + 1,
      }),
      parent.sk,
    );

    // 10 distinct Sybil keys publish valid 421 claims
    const sybilClaims = Array.from({ length: 10 }, (_, i) => {
      const attacker = makeKey(0x40 + i);
      const ev = finalizeEvent(buildTaskClaimEvent(needEv.id, parent.pk, `Sybil claim #${i}`, NOW + 10 + i), attacker.sk);
      const parsed = parseTaskFulfillmentEvent(ev);
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.value;
    });

    const parsedStall = parseStallEvent(stallEv);
    const parsedNeed = parseTaskNeedEvent(needEv);
    expect(parsedStall.ok && parsedNeed.ok).toBe(true);
    if (!parsedStall.ok || !parsedNeed.ok) return;

    const allowlist = new Set(parsedStall.value.workers);
    const blocked = bucketTasks([parsedNeed.value], sybilClaims, [], new Set(), true, allowlist);
    expect(blocked.open).toHaveLength(1);
    expect(blocked.submitted).toHaveLength(0);
    expect(blocked.open[0]!.derived.valid_fulfillments).toHaveLength(0);

    // Allowlisted kid claim moves task to submitted; parent 422 completes it
    const kidClaimEv = finalizeEvent(buildTaskClaimEvent(needEv.id, parent.pk, "Done and swept!", NOW + 30), kid.sk);
    const kidClaim = parseTaskFulfillmentEvent(kidClaimEv);
    expect(kidClaim.ok).toBe(true);
    if (!kidClaim.ok) return;

    const withKid = bucketTasks([parsedNeed.value], [...sybilClaims, kidClaim.value], [], new Set(), true, allowlist);
    expect(withKid.submitted).toHaveLength(1);
    expect(withKid.submitted[0]!.derived.valid_fulfillments.map((f) => f.pubkey)).toEqual([kid.pk]);
    expect(withKid.submitted[0]!.collapsedClaims).toHaveLength(0);

    const accEv = finalizeEvent(
      buildTaskAcceptanceEvent({
        needId: needEv.id,
        fulfillmentId: kidClaimEv.id,
        workerPubkey: kid.pk,
        rail: "cash",
        proof: "paid $10",
        note: "Great job",
        created_at: NOW + 40,
      }),
      parent.sk,
    );
    const acc = parseTaskAcceptanceEvent(accEv);
    expect(acc.ok).toBe(true);
    if (!acc.ok) return;

    const completed = bucketTasks([parsedNeed.value], [...sybilClaims, kidClaim.value], [acc.value], new Set(), true, allowlist);
    expect(completed.completed).toHaveLength(1);
    expect(completed.completed[0]!.derived.acceptance?.fulfillment_id).toBe(kidClaimEv.id);
  });

  it("extracts deduplicated recurring blueprints and prevents duplicate minting while open", () => {
    const week1 = finalizeEvent(
      buildTaskNeedEvent({
        stallD: "family-chores",
        ownerPubkey: parent.pk,
        title: "Take out trash",
        description: "Roll bin to curb",
        reward: "5000 sats",
        due: "Tuesday night",
        recur: "weekly",
        created_at: NOW,
      }),
      parent.sk,
    );
    const pWeek1 = parseTaskNeedEvent(week1);
    expect(pWeek1.ok).toBe(true);
    if (!pWeek1.ok) return;
    expect(pWeek1.value.recur).toBe("weekly");

    // While week1 is open, blueprint is active and NOT dueToMint
    const bpOpen = extractRecurringBlueprints([pWeek1.value], [], []);
    expect(bpOpen).toHaveLength(1);
    expect(bpOpen[0]!.hasActiveInstance).toBe(true);
    expect(bpOpen[0]!.dueToMint).toBe(false);

    // Complete week1 -> blueprint becomes dueToMint
    const claim1 = finalizeEvent(buildTaskClaimEvent(week1.id, parent.pk, "Bins out", NOW + 10), kid.sk);
    const acc1 = finalizeEvent(
      buildTaskAcceptanceEvent({
        needId: week1.id,
        fulfillmentId: claim1.id,
        workerPubkey: kid.pk,
        rail: "allowance",
        proof: "logged",
        note: "Paid",
        created_at: NOW + 20,
      }),
      parent.sk,
    );
    const pClaim1 = parseTaskFulfillmentEvent(claim1);
    const pAcc1 = parseTaskAcceptanceEvent(acc1);
    if (!pClaim1.ok || !pAcc1.ok) throw new Error("unexpected parse fail");

    const bpDue = extractRecurringBlueprints([pWeek1.value], [pClaim1.value], [pAcc1.value]);
    expect(bpDue).toHaveLength(1);
    expect(bpDue[0]!.hasActiveInstance).toBe(false);
    expect(bpDue[0]!.dueToMint).toBe(true);

    // 1-click mint preserves recur and marks blueprint active again
    const week2Tpl = buildRepostTaskEvent(bpDue[0]!.template, NOW + 100);
    const week2 = finalizeEvent(week2Tpl, parent.sk);
    const pWeek2 = parseTaskNeedEvent(week2);
    expect(pWeek2.ok).toBe(true);
    if (!pWeek2.ok) return;
    expect(pWeek2.value.recur).toBe("weekly");
    expect(pWeek2.value.created_at).toBeGreaterThan(pWeek1.value.created_at);

    const bpAfterMint = extractRecurringBlueprints([pWeek1.value, pWeek2.value], [pClaim1.value], [pAcc1.value]);
    expect(bpAfterMint).toHaveLength(1);
    expect(bpAfterMint[0]!.instanceCount).toBe(2);
    expect(bpAfterMint[0]!.template.id).toBe(week2.id);
    expect(bpAfterMint[0]!.hasActiveInstance).toBe(true);
    expect(bpAfterMint[0]!.dueToMint).toBe(false);
  });
});

describe("Phase 5 — Optional NIP-99 (kind 30402) Interop Bridge", () => {
  const NOW = 1797400000;
  const seller = makeKey(0x31);
  const stranger = makeKey(0x32);

  it("parses prices safely and never emits malformed price or image tags on export", () => {
    expect(parsePriceForNip99("$25")).toEqual(["25", "USD"]);
    expect(parsePriceForNip99("50,000 sats")).toEqual(["50000", "SATS"]);
    expect(parsePriceForNip99("0.001 BTC")).toEqual(["0.001", "BTC"]);
    expect(parsePriceForNip99("make an offer")).toBeNull();

    const tpl = buildNip99ExportEvent(
      {
        d: "fresh-eggs",
        name: "Farm Fresh Eggs (Dozen)",
        price: "$6.50",
        note: "Laid this morning",
        link: "javascript:alert(1)",
        category: "farm-garden",
        tags: ["eggs", "local"],
        location: "Olathe, KS",
        created_at: NOW,
      },
      NOW,
    );
    expect(tpl.kind).toBe(NOSTR_KIND_NIP99_LISTING);
    expect(tpl.tags.some((t) => t[0] === "image")).toBe(false);
    expect(tpl.tags).toContainEqual(["price", "6.50", "USD"]);
    expect(tpl.tags).toContainEqual(["location", "Olathe, KS"]);
    expect(tpl.content).not.toContain("javascript:");

    const signed = finalizeEvent(tpl, seller.sk);
    const parsed = parseNip99ListingEvent(signed);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.price_display).toBe("6.50 USD");
    expect(parsed.value.status).toBe("active");

    const view = nip99ToOfferView(parsed.value, new Set(["farm-garden", "other"]));
    expect(view.source).toBe("nip99");
    expect(view.category).toBe("farm-garden");
    expect(view.price).toBe("6.50 USD");

    // Free-form price omits price tag and puts price in content
    const freeForm = offerToNip99Template({
      d: "piano-free",
      name: "Upright Piano",
      price: "trade or offer",
      category: "musical-instruments",
      created_at: NOW,
    });
    expect(freeForm.tags.some((t) => t[0] === "price")).toBe(false);
    expect(freeForm.content).toContain("Price: trade or offer");
  });

  it("rejects tampered, bad-status, and future-skewed 30402 events and preserves follows-first ordering", () => {
    const validFollowed = finalizeEvent(
      {
        kind: NOSTR_KIND_NIP99_LISTING,
        created_at: NOW,
        tags: [
          ["d", "roast-1"],
          ["title", "House Blend Coffee"],
          ["price", "18", "USD"],
          ["status", "active"],
          ["image", "https://evil.example/track.png"],
          ["t", "coffee"],
        ],
        content: "Medium roast whole bean",
      },
      seller.sk,
    );
    const newerStranger = finalizeEvent(
      {
        kind: NOSTR_KIND_NIP99_LISTING,
        created_at: NOW + 100,
        tags: [
          ["d", "roast-2"],
          ["title", "Stranger Coffee"],
          ["price", "15", "USD"],
          ["t", "coffee"],
        ],
        content: "Newer but unfollowed",
      },
      stranger.sk,
    );
    const badStatus = finalizeEvent(
      {
        kind: NOSTR_KIND_NIP99_LISTING,
        created_at: NOW,
        tags: [["d", "bad-1"], ["title", "Bad Status"], ["status", "promoted"]],
        content: "nope",
      },
      stranger.sk,
    );
    const skewed = finalizeEvent(
      {
        kind: NOSTR_KIND_NIP99_LISTING,
        created_at: NOW + 601,
        tags: [["d", "future-1"], ["title", "Future Listing"]],
        content: "skewed",
      },
      stranger.sk,
    );
    const tampered = { ...validFollowed, content: "Tampered body" };

    expect(parseNip99ListingEvent(badStatus).ok).toBe(false);
    expect(parseNip99ListingEvent(tampered).ok).toBe(false);

    const ingested = ingestEvents([validFollowed, newerStranger, badStatus, skewed, tampered], NOW);
    expect(ingested.nip99Listings).toHaveLength(2);

    const views = orderFollowsFirst(
      ingested.nip99Listings.map((l) => nip99ToOfferView(l)),
      new Set([seller.pk]),
    );
    expect(views[0]!.pubkey).toBe(seller.pk);
    expect(views[1]!.pubkey).toBe(stranger.pk);
    expect(buildNip99ListingsFilter({ limit: 50 })).toEqual({ kinds: [30402], limit: 50 });
  });
});
