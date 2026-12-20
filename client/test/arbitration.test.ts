import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { KLICKYMART_OPERATOR_PUBKEYS, parseArbiterProfileEvent } from "@klickymart/protocol";

import {
  ARBITRATION_DISCLAIMER,
  CRAWLER_D_REUSE_WARNING,
  DEFAULT_ARBITER_D,
  EQUIVOCATION_COPY,
  FUTURE_DATED_WARNING,
  IN_LIST_COPY,
  NOT_IN_LIST_COPY,
  NOT_IN_LIST_NOTE,
  PRIVATE_SEND_BLOCKED,
  PROFILE_CHANGED_COPY,
  THREAD_REPUBLISH_WARNING,
  UNMATCHED_PAYMENT_WARNING,
  UNTRUSTED_ECHO_WARNING,
  arbState,
  buildDisputeEvent,
  buildPrivateEvidenceWrap,
  buildTradeFulfillmentEvent,
  buildTradeNeedEvent,
  dedupeRulingsForDisplay,
  dTagReuseWarning,
  fulfillerEchoDecision,
  futureDatedWarning,
  listOwnerBadge,
  fetchArbitrationThread,
  onArbitrationAction,
  prepareArbitrationBundle,
  readArbiterSettings,
  renderArbitrationPanel,
  resetArbiterUi,
  rulingOnlyChoices,
  unmatchedPaymentWarning,
  verifyLoadedThread,
  type PrivateEvidenceSigner,
} from "../src/arbitration";
import { buildTaskNeedEvent } from "../src/events";
import { DEFAULT_CRAWLER_PUBKEY } from "../src/stores";

function key(fill: number) {
  const sk = new Uint8Array(32).fill(fill);
  return { sk, pk: getPublicKey(sk) };
}

function sign(k: { sk: Uint8Array; pk: string }, kind: number, tags: string[][], content: string, created_at: number) {
  return finalizeEvent({ kind, created_at, tags, content }, k.sk);
}

function profileBody(name = "Ada Arbiter") {
  return JSON.stringify({
    name,
    summary: "Ruling-only notes for local trades.",
    rails: ["ruling-only"],
    fee_policy: "display only, unenforced",
    sla_hours: 24,
  });
}

function ruledThread(now = 1_700_000_000) {
  const alice = key(0x11);
  const bob = key(0x22);
  const ada = key(0x33);
  const card = sign(ada, 30424, [["d", "ada"], ["L", "klickymart"], ["l", "arbiter-profile", "klickymart"]], profileBody(), now - 100);
  const pin = ["arbiter", ada.pk, "ruling-only", "ada", card.id];
  const need = sign(alice, 420, [["p", bob.pk], pin], "need two cables", now - 80);
  const ful = sign(bob, 421, [["e", need.id, "", "need"], ["p", alice.pk], pin], "shipped", now - 70);
  const dispute = sign(alice, 1424, [
    ["e", need.id, "", "need"],
    ["e", ful.id, "", "fulfillment"],
    ["p", ada.pk, "", "arbiter"],
    ["stage", "escalated"],
    ["reason", "non_delivery"],
    ["L", "klickymart"],
    ["l", "dispute", "klickymart"],
  ], "", now - 60);
  const ruling = (verdict: string, at: number, rationale: string) => sign(ada, 1425, [
    ["e", need.id, "", "need"],
    ["e", ful.id, "", "fulfillment"],
    ["e", dispute.id, "", "dispute"],
    ["p", alice.pk, "", "requester"],
    ["p", bob.pk, "", "fulfiller"],
    ["rail", "ruling-only"],
    ["verdict", verdict],
    ["L", "klickymart"],
    ["l", "arbiter-ruling", "klickymart"],
  ], rationale, at);
  const accepted = sign(alice, 422, [
    ["e", need.id, "", "need"],
    ["e", ful.id, "", "fulfillment"],
    ["p", bob.pk],
    ["status", "accepted"],
  ], "ok", now - 50);
  return { alice, bob, ada, card, need, ful, dispute, ruling, accepted, pin };
}

describe("trusted arbiter settings", () => {
  it("defaults empty, ignores URL and trade text, and flags crawler d-tag reuse", () => {
    const storage = { getItem: () => null };
    const url = `?arbiters=${"ab".repeat(32)}&trust=${DEFAULT_CRAWLER_PUBKEY}&d=klickymart-crawlers`;
    const settings = readArbiterSettings(storage, url);
    expect(settings.coordinate).toBe("");
    expect(settings.pubkeys).toEqual([]);
    expect(settings.dTag).toBe(DEFAULT_ARBITER_D);
    expect(settings.pubkeys).not.toContain(DEFAULT_CRAWLER_PUBKEY);
    expect(JSON.stringify(settings)).not.toContain("ab".repeat(32));
    expect(dTagReuseWarning("klickymart-crawlers", `30000:${"aa".repeat(32)}:klickymart-crawlers`)).toBe(CRAWLER_D_REUSE_WARNING);
    expect(dTagReuseWarning(DEFAULT_ARBITER_D, `30000:${"aa".repeat(32)}:klickymart-crawlers`)).toBeNull();
    const owner = "cd".repeat(32);
    const viewer = "ef".repeat(32);
    expect(listOwnerBadge(owner, viewer)).toMatch(/^Community list owned by npub1/);
    expect(listOwnerBadge(viewer, viewer)).toMatch(/^List owner npub1/);
  });
});

describe("trade builders stay off the family task path", () => {
  it("does not attach an arbiter tag to a stall task and refuses untrusted echo", () => {
    const owner = "aa".repeat(32);
    const task = buildTaskNeedEvent({ stallD: "home-tasks", ownerPubkey: owner, title: "Dishes", description: "Wash the dishes", reward: "", due: "" }, 1_700_000_000);
    expect(task.tags.some((t) => t[0] === "a" && t[1]?.startsWith("30420:"))).toBe(true);
    expect(task.tags.some((t) => t[0] === "arbiter")).toBe(false);
    const trade = buildTradeNeedEvent({ description: "Two cables" }, 1_700_000_000);
    expect(trade.tags.some((t) => t[0] === "a")).toBe(false);
    expect(trade.tags.some((t) => t[0] === "arbiter")).toBe(false);
    const ada = "11".repeat(32);
    expect(() => fulfillerEchoDecision(ada, [])).toThrow(UNTRUSTED_ECHO_WARNING);
    expect(fulfillerEchoDecision(ada, [ada]).copy).toBe(true);
    expect(() => fulfillerEchoDecision(KLICKYMART_OPERATOR_PUBKEYS[0]!, [KLICKYMART_OPERATOR_PUBKEYS[0]!])).toThrow(/operator/);
    expect(() => buildTradeFulfillmentEvent({
      needId: "ab".repeat(32),
      requesterPubkey: owner,
      note: "shipped",
      arbiter: { pubkey: ada, rail: "ruling-only", slug: "ada", pinned_id: "cd".repeat(32) },
      trusted: [],
    })).toThrow(UNTRUSTED_ECHO_WARNING);
    const echoed = buildTradeFulfillmentEvent({
      needId: "ab".repeat(32),
      requesterPubkey: owner,
      note: "shipped",
      arbiter: { pubkey: ada, rail: "ruling-only", slug: "ada", pinned_id: "cd".repeat(32) },
      trusted: [],
      typedConfirmation: ada,
    });
    expect(echoed.warning).toBe(UNTRUSTED_ECHO_WARNING);
    expect(echoed.event.tags).toContainEqual(["arbiter", ada, "ruling-only", "ada", "cd".repeat(32)]);
    expect(() => buildDisputeEvent({
      needId: "ab".repeat(32),
      fulfillmentId: "cd".repeat(32),
      arbiterPubkey: ada,
      stage: "escalated",
      reason: "other",
      threadEvents: [task as never, echoed.event as never],
      republishConfirmed: false,
    })).toThrow(THREAD_REPUBLISH_WARNING);
  });
});

describe("local thread verification", () => {
  it("renders ruled, not-in-list, accepted 422, future-dated, and uncovered payment states", () => {
    const now = 1_700_000_000;
    const thread = ruledThread(now);
    const events = [thread.need, thread.ful, thread.dispute, thread.ruling("requester", now - 40, "Goods were not as agreed."), thread.card, thread.accepted];
    const result = verifyLoadedThread(events, now);
    expect(result.status).toBe("ruled");
    expect(result.arbiter_pubkey).toBe(thread.ada.pk);
    resetArbiterUi();
    arbState.verification = result;
    arbState.threadEvents = events;
    arbState.verifiedAt = now;
    arbState.profiles = [{
      id: thread.card.id,
      pubkey: thread.ada.pk,
      created_at: thread.card.created_at,
      slug: "ada",
      name: "Ada Arbiter",
      summary: "Ruling-only notes for local trades.",
      rails: ["ruling-only"],
      fee_policy: "display only, unenforced",
      sla_hours: 24,
    }];
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: thread.bob.pk, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-bound-pubkey']")?.textContent).toBe(thread.ada.pk);
    expect(document.querySelector("[data-testid='arb-not-in-list']")?.textContent).toBe(NOT_IN_LIST_COPY);
    expect(document.body.textContent).toContain(NOT_IN_LIST_NOTE);
    expect(document.body.textContent).toContain("Accepted fulfillment (422) is also present.");
    expect(document.body.textContent).toContain(ARBITRATION_DISCLAIMER);
    expect(document.querySelector("[data-testid='arb-withdraw']")).toBeNull();
    expect(document.querySelector("[data-testid='arb-private-blocked']")?.textContent).toBe(PRIVATE_SEND_BLOCKED);
    expect(document.querySelector("textarea[name='evidence']")).toBeNull();
    expect(document.querySelector("[data-testid='arb-evidence-hash']")).toBeTruthy();

    arbState.pubkeys = [thread.ada.pk];
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: thread.alice.pk, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).toContain(IN_LIST_COPY);
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).toContain("Ada Arbiter");
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).toContain("display only, unenforced");
    expect(document.querySelector("[data-testid='arb-withdraw']")).toBeTruthy();

    const newer = sign(thread.ada, 30424, thread.card.tags, profileBody("Ada v2"), now - 10);
    const changedEvents = [...events, newer];
    const changed = verifyLoadedThread(changedEvents, now);
    expect(changed.profile_changed).toBe(true);
    expect(changed.pinned_profile_id).toBe(thread.card.id);
    expect(changed.status).toBe("ruled");
    const pinnedParsed = parseArbiterProfileEvent(thread.card);
    const newerParsed = parseArbiterProfileEvent(newer);
    expect(pinnedParsed.ok && newerParsed.ok).toBe(true);
    if (pinnedParsed.ok && newerParsed.ok) arbState.profiles = [newerParsed.value, pinnedParsed.value];
    arbState.verification = changed;
    arbState.threadEvents = changedEvents;
    arbState.pubkeys = [thread.ada.pk];
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: null, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-profile-changed']")?.textContent).toBe(PROFILE_CHANGED_COPY);
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).toContain("Ada Arbiter");
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).not.toContain("Ada v2");

    const futureFul = sign(thread.bob, 421, thread.ful.tags, "later", now + 10_000);
    const future = verifyLoadedThread([thread.need, futureFul], now);
    expect(future.error).toBe("future_dated");
    expect(futureDatedWarning([thread.need, futureFul], now, future.error)).toBe(FUTURE_DATED_WARNING);

    const invoice = sign(thread.bob, 421, [["e", thread.need.id, "", "need"], ["p", thread.alice.pk], ["bolt11", "lnbc10n1ptest"]], "pay me", now - 10);
    expect(unmatchedPaymentWarning([thread.need, thread.ful, invoice], thread.ful.id)).toBe(UNMATCHED_PAYMENT_WARNING);
  });

  it("dedupes identical ruling tuples and still shows conflicting rulings", () => {
    const now = 1_700_000_000;
    const thread = ruledThread(now);
    const same = thread.ruling("requester", now - 40, "Goods were not as agreed.");
    const copy = thread.ruling("requester", now - 39, "Goods were not as agreed.");
    const other = thread.ruling("fulfiller", now - 38, "Shipment matches the note.");
    const events = [thread.need, thread.ful, thread.dispute, thread.card, same, copy, other];
    const result = verifyLoadedThread(events, now);
    expect(result.status).toBe("arbiter_equivocated");
    const deduped = dedupeRulingsForDisplay(result.rulings);
    expect(deduped.groups.length).toBeGreaterThanOrEqual(2);
    expect(deduped.groups.some((g) => g.ids.length > 1 || g.verdict === "requester")).toBe(true);
    expect(deduped.groups.map((g) => g.verdict).sort()).toEqual(["fulfiller", "requester"]);
    resetArbiterUi();
    arbState.verification = result;
    arbState.threadEvents = events;
    arbState.verifiedAt = now;
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: null, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-equivocation']")?.textContent).toBe(EQUIVOCATION_COPY);
    expect(document.querySelector("[data-testid='arb-bound-pubkey']")?.textContent).toBe(thread.ada.pk);
    expect(document.querySelectorAll("[data-testid='arb-ruling-card']").length).toBe(deduped.groups.length);
    const packed = prepareArbitrationBundle([...events, copy, copy, other]);
    expect(packed.filter((ev) => (ev as { kind?: number }).kind === 1425).length).toBeLessThan(4);
    expect(rulingOnlyChoices([thread.ada.pk], arbState.profiles)).toEqual([]);
  });
});

describe("private evidence and family task surface", () => {
  it("blocks private send without nip44.encrypt and keeps the task form free of arbiter controls", async () => {
    const signEvent = vi.fn();
    const blocked = await buildPrivateEvidenceWrap({
      signer: { signEvent } as PrivateEvidenceSigner,
      arbiterPubkey: "aa".repeat(32),
      plaintext: "tracking number 1",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.message).toBe(PRIVATE_SEND_BLOCKED);
    expect(signEvent).not.toHaveBeenCalled();

    const ada = getPublicKey(generateSecretKey());
    const encrypt = vi.fn(async () => "sealed-ciphertext");
    const signer: PrivateEvidenceSigner = {
      nip44: { encrypt },
      signEvent: async (ev) => ({ ...ev, id: "ab".repeat(32), pubkey: "cd".repeat(32), sig: "11".repeat(64) }),
    };
    const sent = await buildPrivateEvidenceWrap({ signer, arbiterPubkey: ada, plaintext: "tracking number 1", nowS: 1_700_000_000 });
    expect(sent.ok).toBe(true);
    if (sent.ok) {
      expect(sent.event.kind).toBe(1059);
      expect(sent.event.content).not.toContain("tracking number 1");
    }

    const appSrc = readFileSync(join(process.cwd(), "src/app.ts"), "utf8");
    const taskForm = appSrc.slice(appSrc.indexOf("function taskForm"), appSrc.indexOf("function blueprintPanel"));
    expect(taskForm).not.toMatch(/arbiter/i);
    expect(appSrc).toContain("buildTaskNeedEvent({");
    expect(appSrc.slice(appSrc.indexOf("form.id === \"task-form\""), appSrc.indexOf("form.dataset.testid === \"approve-paid\""))).not.toMatch(/arbiter/i);
    const html = readFileSync(join(process.cwd(), "static/index.html"), "utf8");
    expect(html).toContain("script-src 'self'");
    expect(html).toContain("connect-src wss: ws:");
    expect(html).not.toContain("cdn");
    const skill = readFileSync(join(process.cwd(), "../examples/skills/shop-with-klickymart/SKILL.md"), "utf8");
    expect(skill).toContain("docs/OPTIONAL-ARBITRATION.md");
    expect(skill).toContain("does not verify, endorse, or supervise arbiters");
    expect(skill).not.toContain("earn dispute fees");
    const doc = readFileSync(join(process.cwd(), "../docs/OPTIONAL-ARBITRATION.md"), "utf8");
    expect(doc).not.toMatch(/earn dispute fees/i);
    expect(doc).not.toMatch(/USD ticket/i);
    expect(doc).toContain("A kind 1425 ruling alone never moves funds.");
  });
});

describe("settings action does not adopt a URL", () => {
  it("saves only the typed d tag and warns on crawler reuse", async () => {
    resetArbiterUi();
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: `30000:${"aa".repeat(32)}:shared-list`, viewerPubkey: null, canEncrypt: false }));
    (document.querySelector("[data-testid='arb-list-d']") as HTMLInputElement).value = "shared-list";
    (document.querySelector("[data-testid='arb-list-coord']") as HTMLInputElement).value = "";
    const storage = { getItem: () => null, setItem: vi.fn() };
    const status = await onArbitrationAction("arb-save-settings", {
      profile: { mode: "public", publicRelays: [], privateRelay: "" },
      viewerPubkey: null,
      crawlerListCoord: `30000:${"aa".repeat(32)}:shared-list`,
      storage,
      sign: async () => { throw new Error("no"); },
      publish: async () => {},
      signer: null,
    });
    expect(status).toBe(CRAWLER_D_REUSE_WARNING);
    expect(storage.setItem).toHaveBeenCalledWith("km-client-trusted-arbiters-coord", "");
    expect(arbState.pubkeys).toEqual([]);
  });
});

describe("verify fetch, multi-421, and 1425 packing", () => {
  const now = 1_700_000_000;
  const profile = { mode: "public" as const, publicRelays: [], privateRelay: "" };

  it("loads raw pinned and newer 30424 events through the verify fetch helper", async () => {
    const thread = ruledThread(now);
    const newer = sign(thread.ada, 30424, thread.card.tags, profileBody("Ada v2"), now - 10);
    const ruling = thread.ruling("requester", now - 40, "Goods were not as agreed.");
    const calls: Record<string, unknown>[][] = [];
    const loaded = await fetchArbitrationThread(profile, thread.need.id, async (_profile, filters) => {
      calls.push(filters);
      if (calls.length === 1) return [thread.need, thread.ful, thread.dispute, ruling, thread.accepted];
      return [thread.card, newer];
    });
    expect(calls).toHaveLength(2);
    const profileFilters = calls[1]!;
    expect(profileFilters.some((f) => Array.isArray(f.ids) && (f.ids as string[]).includes(thread.card.id))).toBe(true);
    expect(profileFilters.some((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(30424) && Array.isArray(f.authors) && (f.authors as string[]).includes(thread.ada.pk) && Array.isArray(f["#d"]) && (f["#d"] as string[]).includes("ada"))).toBe(true);
    expect(profileFilters.some((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(30424) && (f.authors as string[] | undefined)?.includes(thread.ada.pk) && f.limit === 20 && f["#d"] === undefined)).toBe(true);
    expect(loaded.some((ev) => ev.id === thread.card.id)).toBe(true);
    expect(loaded.some((ev) => ev.id === newer.id)).toBe(true);
    const result = verifyLoadedThread(loaded, now);
    expect(result.profile_changed).toBe(true);
    expect(result.pinned_profile_id).toBe(thread.card.id);
    expect(result.status).toBe("ruled");
    const pinned = parseArbiterProfileEvent(thread.card);
    const changed = parseArbiterProfileEvent(newer);
    expect(pinned.ok && changed.ok).toBe(true);
    resetArbiterUi();
    if (pinned.ok && changed.ok) arbState.profiles = [changed.value, pinned.value];
    arbState.pubkeys = [thread.ada.pk];
    arbState.verification = result;
    arbState.threadEvents = loaded;
    arbState.verifiedAt = now;
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: null, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-profile-changed']")?.textContent).toBe(PROFILE_CHANGED_COPY);
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).toContain("Ada Arbiter");
    expect(document.querySelector("[data-testid='arb-in-list']")?.textContent).not.toContain("Ada v2");
  });

  it("selects the arbitrated 421 and still renders the sibling payment warning", () => {
    const thread = ruledThread(now);
    const carol = key(0x44);
    const sibling = sign(carol, 421, [
      ["e", thread.need.id, "", "need"],
      ["p", thread.alice.pk],
      ["bolt11", "lnbc10n1ptest"],
    ], "pay me", now - 10);
    const lud16 = sign(carol, 421, [
      ["e", thread.need.id, "", "need"],
      ["p", thread.alice.pk],
      ["lud16", "pay@example.com"],
    ], "lud16", now - 9);
    const cashu = sign(carol, 421, [
      ["e", thread.need.id, "", "need"],
      ["p", thread.alice.pk],
      ["cashu", "cashuAexample"],
    ], "cashu", now - 8);
    const ruling = thread.ruling("requester", now - 40, "Goods were not as agreed.");
    const events = [thread.need, thread.ful, sibling, lud16, cashu, thread.dispute, ruling, thread.card, thread.accepted];
    const result = verifyLoadedThread(events, now);
    expect(result.error).not.toBe("multiple_fulfillments");
    expect(result.status).toBe("ruled");
    expect(result.bound).toBe(true);
    expect(result.fulfillment_id).toBe(thread.ful.id);
    expect(unmatchedPaymentWarning(events, result.fulfillment_id)).toBe(UNMATCHED_PAYMENT_WARNING);
    resetArbiterUi();
    arbState.verification = result;
    arbState.threadEvents = events;
    arbState.verifiedAt = now;
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: null, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-payment-warning']")?.textContent).toBe(UNMATCHED_PAYMENT_WARNING);
    expect(document.querySelector("[data-testid='arb-status']")?.textContent).toBe("ruled");
  });

  it("keeps equivocation when unparsed and wrong-arbiter 1425s would fill the cap", () => {
    const thread = ruledThread(now);
    const carol = key(0x55);
    const requester = thread.ruling("requester", now - 40, "Goods were not as agreed.");
    const fulfiller = thread.ruling("fulfiller", now - 38, "Shipment matches the note.");
    const junk = Array.from({ length: 16 }, (_, i) => sign(thread.ada, 1425, [
      ["e", thread.need.id, "", "need"],
      ["p", thread.ada.pk],
    ], `junk ${i}`, now - 20 + i));
    const wrong = Array.from({ length: 12 }, (_, i) => sign(carol, 1425, [
      ["e", thread.need.id, "", "need"],
      ["e", thread.ful.id, "", "fulfillment"],
      ["e", thread.dispute.id, "", "dispute"],
      ["p", thread.alice.pk, "", "requester"],
      ["p", thread.bob.pk, "", "fulfiller"],
      ["rail", "ruling-only"],
      ["verdict", i % 2 === 0 ? "requester" : "fulfiller"],
      ["L", "klickymart"],
      ["l", "arbiter-ruling", "klickymart"],
    ], `Wrong arbiter rationale ${i} stays out of the bundle.`, now - 15 + i));
    const events = [thread.need, thread.ful, thread.dispute, thread.card, requester, fulfiller, ...junk, ...wrong];
    const packed = prepareArbitrationBundle(events) as { kind?: number; id?: string }[];
    expect(packed.some((ev) => ev.kind === 420 && ev.id === thread.need.id)).toBe(true);
    expect(packed.some((ev) => ev.kind === 421)).toBe(true);
    expect(packed.some((ev) => ev.kind === 30424)).toBe(true);
    expect(packed.some((ev) => ev.kind === 1424)).toBe(true);
    expect(packed.filter((ev) => ev.kind === 1425).map((ev) => ev.id).sort()).toEqual([requester.id, fulfiller.id].sort());
    const result = verifyLoadedThread(events, now);
    expect(result.status).toBe("arbiter_equivocated");
    expect(result.bound).toBe(true);
    expect(result.error).toBeNull();
    expect(result.need_id).toBe(thread.need.id);
  });

  it("fails closed with too_many_rulings instead of dropping the handshake", () => {
    const thread = ruledThread(now);
    const fitting = [0, 1, 2, 3, 4].map((i) => thread.ruling("requester", now - 40 + i, `Unique agreeing rationale ${i} for this thread.`));
    const capped = verifyLoadedThread([thread.need, thread.ful, thread.dispute, thread.card, ...fitting], now);
    expect(capped.error).toBe("too_many_rulings");
    expect(capped.bound).toBe(true);
    expect(capped.need_id).toBe(thread.need.id);
    expect(capped.fulfillment_id).toBe(thread.ful.id);
    expect(capped.status).not.toBe("ruled");
    expect(capped.canonical_ruling).toBeNull();

    const overflowing = Array.from({ length: 13 }, (_, i) => thread.ruling("requester", now - 40 + i, `Overflow rationale ${i} cannot evict the handshake.`));
    const events = [thread.need, thread.ful, thread.dispute, thread.card, ...overflowing];
    const packed = prepareArbitrationBundle(events) as { kind?: number }[];
    expect(packed.some((ev) => ev.kind === 420)).toBe(true);
    expect(packed.some((ev) => ev.kind === 421)).toBe(true);
    expect(packed.some((ev) => ev.kind === 30424)).toBe(true);
    expect(packed.some((ev) => ev.kind === 1424)).toBe(true);
    expect(packed.filter((ev) => ev.kind === 1425)).toEqual([]);
    const result = verifyLoadedThread(events, now);
    expect(result.error).toBe("too_many_rulings");
    expect(result.bound).toBe(true);
    expect(result.need_id).toBe(thread.need.id);
    expect(result.fulfillment_id).toBe(thread.ful.id);
    expect(result.status).not.toBe("ruled");
    expect(result.status).toBe("none");
    expect(result.truncated).toBe(true);
  });

  it("renders withdrawn_by_filer from a real signed withdrawal", () => {
    const thread = ruledThread(now);
    const ruling = thread.ruling("requester", now - 40, "Goods were not as agreed.");
    const withdrawn = sign(thread.alice, 1424, [
      ["e", thread.need.id, "", "need"],
      ["e", thread.ful.id, "", "fulfillment"],
      ["e", thread.dispute.id, "", "dispute"],
      ["p", thread.ada.pk, "", "arbiter"],
      ["stage", "withdrawn"],
      ["reason", "other"],
      ["L", "klickymart"],
      ["l", "dispute", "klickymart"],
    ], "", now - 30);
    const events = [thread.need, thread.ful, thread.dispute, ruling, thread.card, withdrawn];
    const result = verifyLoadedThread(events, now);
    expect(result.withdrawn_by_filer).toBe(true);
    expect(result.bound).toBe(true);
    resetArbiterUi();
    arbState.verification = result;
    arbState.threadEvents = events;
    arbState.verifiedAt = now;
    document.body.replaceChildren(renderArbitrationPanel({ crawlerListCoord: "", viewerPubkey: thread.alice.pk, canEncrypt: false }));
    expect(document.querySelector("[data-testid='arb-withdrawn-by-filer']")?.textContent).toBe("withdrawn_by_filer");
    expect(document.querySelector("[data-testid='arb-status']")?.textContent).toBe(result.status);
  });
});
