import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { npubEncode } from "nostr-tools/nip19";
import { SimplePool } from "nostr-tools/pool";
import { WebSocketServer, WebSocket as NodeWebSocket } from "ws";
import { parseTaskAcceptanceEvent, parseTaskFulfillmentEvent, parseTaskNeedEvent, deriveTaskState } from "@klickymart/protocol";
import { BunkerMemory, parseBunkerUri, connectBunker, type BunkerSignerLike } from "../src/bunker";
import { safeHttpsHref, safePaymentHref, el } from "../src/dom";
import { buildOfferEvent, buildRepostTaskEvent, buildStallEvent, buildTaskAcceptanceEvent, buildTaskClaimEvent, buildTaskNeedEvent, payoutTags } from "../src/events";
import { installBunkerWipe, signInBunker, signOut, type Session } from "../src/identity";
import { renderAfterSignIn } from "../src/app";
import { areaMatches, filterOnly, isFutureSkewed, orderFollowsFirst } from "../src/order";
import { activeRelays, bunkerOutsidePrivatePool, showsPublicTaskWarning, PUBLIC_TASK_WARNING, BUNKER_ISOLATION_WARNING, type RelayProfile } from "../src/profiles";
import { createPool, publishToRelays, queryWithTimeout, withRelayPool, PUBLISH_TIMEOUT_MS, EOSE_TIMEOUT_MS, type PoolLike } from "../src/pool";
import { paymentQrText, lightningQrDataUrl } from "../src/qr";
import { buildStoreCrawlFilters, capStoresRoundRobin, filtersForStoreReviews, loadBoard, loadFollows, loadShelf, loadStores, MAX_REVIEW_FILTER_CHUNKS, MAX_STORE_AUTHORS, MAX_STORE_EVENTS_PER_FILTER, MAX_STORE_FILTERS, MAX_TOTAL_STORE_EVENTS } from "../src/relay-client";
import { validateRelayUrl } from "../src/relay-url";
import { DEFAULT_CRAWLER_PUBKEY, filterStores, parseNip51Coord, selectWinningStores, trustedAuthorSet, type StoreFilters } from "../src/stores";
import { bucketTasks, claimViews, renderClaimBlocks, userFacingPayout } from "../src/tasks";
import { FOLLOW_SET_MEMBER_CAP, buildCrawlRecordFilter, followSetFromEvents, followsFromEvents, ingestEvents, newestByKey } from "../src/verify-ingest";

function sk() {
  return generateSecretKey();
}

function sign(draft: { kind: number; created_at: number; tags: string[][]; content: string }, secret = sk()) {
  return finalizeEvent(draft, secret);
}

const pub = (profile: Partial<RelayProfile> = {}): RelayProfile => ({
  mode: "public",
  publicRelays: ["wss://relay.klickymart.com", "wss://nos.lol", "wss://relay.primal.net"],
  privateRelay: "",
  ...profile,
});

describe("relay URL validator", () => {
  it("accepts public wss and private ws, and rejects userinfo, backslash, whitespace, bad ports, and control chars before trim", () => {
    expect(validateRelayUrl("wss://relay.klickymart.com").ok).toBe(true);
    expect(validateRelayUrl("wss://home-relay.example.ts.net").ok).toBe(true);
    const loop = validateRelayUrl("ws://127.0.0.1:7777");
    expect(loop.ok && loop.insecure).toBe(true);
    expect(validateRelayUrl("ws://192.168.1.9:7777").ok).toBe(true);
    expect(validateRelayUrl("ws://100.64.1.2:4433").ok).toBe(true);
    expect(validateRelayUrl("ws://[::1]:7777").ok).toBe(true);
    expect(validateRelayUrl("ws://home-relay.example.ts.net").ok).toBe(true);
    expect(validateRelayUrl("ws://8.8.8.8").ok).toBe(false);
    expect(validateRelayUrl("wss://user:pass@relay.klickymart.com").ok).toBe(false);
    expect(validateRelayUrl("wss://relay.klickymart.com\\@evil.test").ok).toBe(false);
    expect(validateRelayUrl("wss://relay.klickymart.com/path with space").ok).toBe(false);
    expect(validateRelayUrl("wss://bad_host.com").ok).toBe(false);
    expect(validateRelayUrl("wss://relay.klickymart.com:0").ok).toBe(false);
    expect(validateRelayUrl("wss://relay.klickymart.com:65536").ok).toBe(false);
    expect(validateRelayUrl("wss://relay.klickymart.com:65535").ok).toBe(true);
    expect(validateRelayUrl("wss://ok.example\n").ok).toBe(false);
    expect(validateRelayUrl("  wss://nos.lol").ok).toBe(true);
  });
});

describe("relay profile isolation", () => {
  it("private mode replaces the pool and never lists public relays", () => {
    const privateProfile: RelayProfile = { mode: "private", publicRelays: ["wss://relay.klickymart.com", "wss://nos.lol"], privateRelay: "ws://127.0.0.1:7777" };
    expect(activeRelays(privateProfile)).toEqual(["ws://127.0.0.1:7777"]);
    expect(activeRelays(privateProfile).join(" ")).not.toContain("nos.lol");
    expect(showsPublicTaskWarning(pub())).toBe(true);
    expect(showsPublicTaskWarning(privateProfile)).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://nos.lol" })).toBe(true);
    expect(PUBLIC_TASK_WARNING).toContain("Do not post kids' real names");
  });
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear() { m.clear(); },
    getItem(k: string) { return m.has(k) ? m.get(k)! : null; },
    setItem(k: string, v: string) { m.set(k, String(v)); },
    removeItem(k: string) { m.delete(k); },
    key(i: number) { return [...m.keys()][i] ?? null; },
  };
}

describe("NIP-46 bunker hygiene", () => {
  afterEach(() => {
    window.localStorage?.clear();
    window.sessionStorage?.clear();
    vi.restoreAllMocks();
  });

  it("rejects invalid relays and secrets without echoing the secret or writing storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const bunkerToken = "not-a-real-bunker-token";
    const bad = parseBunkerUri(`bunker://zzzz?relay=http://evil.test&secret=${bunkerToken}`);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).not.toContain(bunkerToken);
    const remote = getPublicKey(sk());
    const parsed = parseBunkerUri(`bunker://${remote}?relay=wss://nos.lol&relay=ws://8.8.8.8&secret=${bunkerToken}`);
    expect(parsed.ok).toBe(false);
    const ok = parseBunkerUri(`bunker://${remote}?relay=ws://127.0.0.1:7777&secret=${bunkerToken}`);
    expect(ok.ok).toBe(true);
    expect(window.localStorage?.length ?? 0).toBe(0);
    expect(window.sessionStorage?.length ?? 0).toBe(0);

    const closer = vi.fn(async () => {});
    const hanging: BunkerSignerLike = { connect: () => new Promise(() => {}), getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: closer };
    let held: BunkerMemory | null = null;
    await expect(connectBunker(`bunker://${remote}?relay=wss://nos.lol&secret=${bunkerToken}`, {
      generateSecretKey: sk,
      createSigner: () => hanging,
      connect: (signer) => signer.connect(),
      onMemory(mem) { held = mem; },
    }, 20)).rejects.toThrow("bunker-timeout");
    expect(closer).toHaveBeenCalled();
    expect(held?.bunkerSecret).toBeNull();
    expect(held?.clientSecret).toBeNull();
    expect(setItem).not.toHaveBeenCalled();
    expect(JSON.stringify(window.localStorage ?? {})).not.toContain(bunkerToken);
    expect(JSON.stringify(window.sessionStorage ?? {})).not.toContain(bunkerToken);
  });

  it("zeroes clientSecret when createSigner throws synchronously", async () => {
    const remote = getPublicKey(sk());
    const bunkerToken = "sync-throw-token";
    const secret = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
    let held: BunkerMemory | null = null;
    await expect(connectBunker(`bunker://${remote}?relay=wss://nos.lol&secret=${bunkerToken}`, {
      generateSecretKey: () => secret,
      createSigner() { throw new Error("sync-boom"); },
      connect: async () => {},
      onMemory(mem) { held = mem; },
    })).rejects.toThrow("sync-boom");
    expect(held).toBeInstanceOf(BunkerMemory);
    expect(held?.clientSecret).toBeNull();
    expect(held?.bunkerSecret).toBeNull();
    expect([...secret]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("wipes a real BunkerMemory on sign-out and pagehide and writes no storage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const remote = getPublicKey(sk());
    const bunkerToken = "memory-only-token";
    const secret = new Uint8Array([1, 2, 3]);
    const mem = new BunkerMemory();
    const closer = vi.fn(async () => {});
    mem.hold({ clientSecret: secret, bunkerSecret: bunkerToken, remotePubkey: remote, relays: ["wss://nos.lol"] });
    mem.signer = { connect: async () => {}, getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: closer };
    const session: Session = { kind: "nip46", pubkey: remote, memory: mem };
    await signOut(session);
    expect(mem.bunkerSecret).toBeNull();
    expect(mem.clientSecret).toBeNull();
    expect([...secret]).toEqual([0, 0, 0]);
    expect(closer).toHaveBeenCalled();

    const liveSecret = new Uint8Array([9]);
    const live = new BunkerMemory();
    live.hold({ clientSecret: liveSecret, bunkerSecret: bunkerToken, remotePubkey: remote, relays: ["wss://relay.nsec.app"] });
    live.signer = { connect: async () => {}, getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: async () => {} };
    let current: Session = { kind: "nip46", pubkey: remote, memory: live };
    installBunkerWipe(() => current, (next) => { current = next; });
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 0));
    expect(live.bunkerSecret).toBeNull();
    expect(live.clientSecret).toBeNull();
    expect(current.kind).toBe("readonly");

    const prior = new BunkerMemory();
    const priorSecret = new Uint8Array([4, 5, 6]);
    const priorClose = vi.fn(async () => {});
    prior.hold({ clientSecret: priorSecret, bunkerSecret: bunkerToken, remotePubkey: remote, relays: ["wss://nos.lol"] });
    prior.signer = { connect: async () => {}, getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: priorClose };
    const previous: Session = { kind: "nip46", pubkey: remote, memory: prior };
    const nextPk = getPublicKey(sk());
    await signOut(previous);
    const switched: Session = { kind: "nip07", pubkey: nextPk };
    expect(prior.clientSecret).toBeNull();
    expect(prior.bunkerSecret).toBeNull();
    expect([...priorSecret]).toEqual([0, 0, 0]);
    expect(priorClose).toHaveBeenCalled();
    expect(switched.kind).toBe("nip07");
    expect(setItem).not.toHaveBeenCalled();

    const uri = `bunker://${remote}?relay=ws://127.0.0.1:7777&secret=${bunkerToken}`;
    const signedIn = await signInBunker(uri, {
      generateSecretKey: () => new Uint8Array([7, 7, 7, 7]),
      createSigner: () => ({ connect: async () => {}, getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: async () => {} }),
      connect: async () => {},
    });
    expect(signedIn.kind).toBe("nip46");
    await signOut(signedIn);
    expect(setItem).not.toHaveBeenCalled();
    expect(JSON.stringify(window.localStorage ?? {})).not.toContain(bunkerToken);
    expect(JSON.stringify(window.sessionStorage ?? {})).not.toContain(bunkerToken);
  });
});

describe("ordering, skew, and filters", () => {
  it("orders follows first then newest and ignores score", () => {
    const follows = new Set(["aa"]);
    const ordered = orderFollowsFirst([
      { pubkey: "bb", created_at: 50, id: "1", score: 999 },
      { pubkey: "aa", created_at: 10, id: "2", score: 0 },
      { pubkey: "aa", created_at: 30, id: "3", score: 1 },
      { pubkey: "cc", created_at: 40, id: "4", score: 100 },
    ], follows);
    expect(ordered.map((x) => x.id)).toEqual(["3", "2", "1", "4"]);
    const filtered = filterOnly(ordered, (row) => row.pubkey === "aa" && areaMatches("us", "new-york", "us", "new-york"));
    expect(filtered.map((x) => x.id)).toEqual(["3", "2"]);
    expect(isFutureSkewed(1_000_000, 1_000_000 - 601)).toBe(true);
    expect(isFutureSkewed(1_000_000, 1_000_000 - 600)).toBe(false);
  });
});

describe("task lifecycle", () => {
  it("ignores non-author 422s, collapses non-followed 421s, and builds payout plus repost events", () => {
    const owner = sk();
    const ownerPk = getPublicKey(owner);
    const worker = sk();
    const workerPk = getPublicKey(worker);
    const now = 1_800_000_000;
    const needDraft = buildTaskNeedEvent({ stallD: "home-tasks", ownerPubkey: ownerPk, title: "Dishes", description: "Wash the dishes", reward: "10,000 sats", due: "tonight" }, now);
    const needEv = sign(needDraft, owner);
    const need = parseTaskNeedEvent(needEv);
    expect(need.ok).toBe(true);
    if (!need.ok) return;
    const claimEv = sign(buildTaskClaimEvent(need.value.id, ownerPk, "Done"), worker);
    const claim = parseTaskFulfillmentEvent(claimEv);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    const sybils = Array.from({ length: 10 }, (_, i) => {
      const secret = sk();
      const pk = getPublicKey(secret);
      const ful = sign(buildTaskClaimEvent(need.value.id, ownerPk, `sybil ${i}`), secret);
      const parsed = parseTaskFulfillmentEvent(ful);
      if (!parsed.ok) throw new Error(parsed.message);
      const acc = sign(buildTaskAcceptanceEvent({ needId: need.value.id, fulfillmentId: parsed.value.id, workerPubkey: pk, rail: "cash", proof: "nope", note: "self" }), secret);
      return { ful: parsed.value, acc };
    });
    const strangerAcceptances = sybils.map((s) => {
      const parsed = parseTaskAcceptanceEvent(s.acc);
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.value;
    });
    const openish = deriveTaskState(need.value, [claim.value, ...sybils.map((s) => s.ful)], strangerAcceptances);
    expect(openish.state).toBe("submitted");
    const paid = sign(buildTaskAcceptanceEvent({ needId: need.value.id, fulfillmentId: claim.value.id, workerPubkey: workerPk, rail: "lightning", proof: "lightning:lnbc1example", note: "paid" }), owner);
    const paidParsed = parseTaskAcceptanceEvent(paid);
    expect(paidParsed.ok).toBe(true);
    if (!paidParsed.ok) return;
    expect(paidParsed.value.payout_rail).toBe("zap");
    expect(paid.tags.some((t) => t[0] === "method" && t[1] === "lightning")).toBe(true);
    const done = deriveTaskState(need.value, [claim.value, ...sybils.map((s) => s.ful)], [...strangerAcceptances, paidParsed.value]);
    expect(done.state).toBe("completed");
    expect(done.acceptance?.pubkey).toBe(ownerPk);

    for (const rail of ["cash", "allowance", "cashu"] as const) {
      const tags = payoutTags(rail, "marked");
      expect(tags[0]?.[1]).toBe(rail);
    }
    const buckets = bucketTasks([need.value], [claim.value, ...sybils.map((s) => s.ful)], [], new Set([workerPk]), true);
    expect(buckets.submitted[0]?.collapsedClaims.length).toBe(10);
    expect(buckets.submitted[0]?.followedClaims.map((f) => f.pubkey)).toEqual([workerPk]);
    expect(buckets.submitted[0]?.derived.valid_fulfillments.length).toBe(11);

    const repost = buildRepostTaskEvent(need.value, now + 60);
    expect(repost.kind).toBe(420);
    expect(repost.created_at).toBe(now + 60);
    expect(repost.tags).toContainEqual(["title", "Dishes"]);
    expect(repost.tags).toContainEqual(["a", `30420:${ownerPk}:home-tasks`]);
    expect(JSON.stringify(repost)).not.toContain(need.value.id);
  });
});

describe("trusted crawlers and DOM safety", () => {
  it("keeps only trusted crawler pubkeys and escapes untrusted text", () => {
    expect(DEFAULT_CRAWLER_PUBKEY).toHaveLength(64);
    const followed = getPublicKey(sk());
    const authors = trustedAuthorSet([DEFAULT_CRAWLER_PUBKEY], new Set([followed]), true);
    expect(authors.has(DEFAULT_CRAWLER_PUBKEY)).toBe(true);
    expect(authors.has(followed)).toBe(true);
    const filters: StoreFilters = { query: "roast", pay: "lightning", btcpriv: "noacct", guest: true, tosOk: true, reachable: true };
    const row = {
      id: "a",
      pubkey: DEFAULT_CRAWLER_PUBKEY,
      created_at: 10,
      domain: "roast.example",
      namespace: "klickymart",
      status: "crawled",
      labels: ["pay:lightning", "btcpriv:noacct", "guest:yes", "tos:ok", "status:crawled"],
      record: { name: "Roast Shop" },
    };
    const other = { ...row, id: "b", domain: "card.example", labels: ["pay:card"], status: "error", record: { name: "Card" } };
    expect(filterStores([other, row], filters).map((r) => r.domain)).toEqual(["roast.example"]);

    const payload = `<img src=x onerror=alert(1)>`;
    const node = el("p", { text: payload });
    expect(node.textContent).toBe(payload);
    expect(node.innerHTML).not.toContain("<img");
    expect(safeHttpsHref("javascript:alert(1)")).toBeNull();
    expect(safeHttpsHref("https://user:pass@example.com/a")).toBeNull();
    expect(safePaymentHref("lightning:lnbc1example")).toBe("lightning:lnbc1example");
    expect(lightningQrDataUrl("lightning:lnbc1example")?.startsWith("data:image/")).toBe(true);
  });
});

describe("publish timeout and pool teardown", () => {
  it("times out a hung publish and destroys the pool even when publish throws", async () => {
    vi.useFakeTimers();
    const hung: PoolLike = {
      publish: () => [new Promise(() => {})],
      close: () => {},
      destroy: () => {},
    };
    const pending = publishToRelays(hung, ["wss://nos.lol"], { id: "x" }, PUBLISH_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(PUBLISH_TIMEOUT_MS);
    await expect(pending).resolves.toEqual([{ relay: "wss://nos.lol", status: "timeout" }]);
    vi.useRealTimers();

    const destroy = vi.fn();
    const boom: PoolLike = {
      publish() { throw new Error("sync"); },
      close: () => {},
      destroy,
    };
    await expect(withRelayPool(["wss://nos.lol"], async (pool) => {
      pool.publish(["wss://nos.lol"], {});
    }, () => boom)).rejects.toThrow("sync");
    expect(destroy).toHaveBeenCalled();
    expect(EOSE_TIMEOUT_MS).toBe(12000);
  });
});

describe("source guard", () => {
  it("does not use innerHTML or the word chore in the client", () => {
    const root = process.cwd();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === "test-results") continue;
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk(abs);
        else if (/\.(ts|js|mjs|css|html|md)$/.test(name)) files.push(abs);
      }
    };
    walk(join(root, "src"));
    walk(join(root, "static"));
    files.push(join(root, "README.md"));
    const source = files.map((f) => readFileSync(f, "utf8")).join("\n");
    const mirror: string[] = [];
    walk(join(root, "../site/public/client"));
    // walk appended mirror files onto `files`; split by the README boundary.
    const readme = join(root, "README.md");
    const sourceFiles = files.slice(0, files.indexOf(readme) + 1);
    const mirrorFiles = files.slice(files.indexOf(readme) + 1);
    const sourceBlob = sourceFiles.map((f) => readFileSync(f, "utf8")).join("\n");
    const mirrorBlob = mirrorFiles.map((f) => readFileSync(f, "utf8")).join("\n");
    expect(sourceBlob + "\n" + mirrorBlob).not.toMatch(/\bchores?\b/i);
    expect(sourceBlob).not.toMatch(/\.innerHTML\s*=/);
    expect(sourceBlob).not.toMatch(/nsec1/);
    expect(ingestEvents).toBeTypeOf("function");
    void source;
    void mirror;
  });
});

describe("relay URL numeric and IPv6 hosts", () => {
  it("rejects invalid numeric hosts and broken IPv6, and accepts strict quads and real IPv6", () => {
    for (const bad of ["wss://999.1.1.1", "wss://256.256.256.256:443", "wss://1.2.3", "wss://[:::]", "wss://[::]"]) {
      expect(validateRelayUrl(bad).ok, bad).toBe(false);
    }
    expect(validateRelayUrl("wss://1.2.3.4").ok).toBe(true);
    expect(validateRelayUrl("wss://8.8.8.8").ok).toBe(true);
    expect(validateRelayUrl("wss://[::1]").ok).toBe(true);
    expect(validateRelayUrl("wss://[2001:db8::1]").ok).toBe(true);
    expect(validateRelayUrl("wss://relay.example.com").ok).toBe(true);
  });
});

describe("privacy warning hosts", () => {
  it("warns for public and unacknowledged external relays, not for local or Tailscale hosts", () => {
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://relay.damus.io" })).toBe(true);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://relay.damus.io", privateRelayAck: true })).toBe(true);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://relay.nsec.app", privateRelayAck: true })).toBe(true);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://family.example.com" })).toBe(true);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://family.example.com", privateRelayAck: true })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "ws://127.0.0.1:7777" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "ws://10.1.2.3:7777" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://192.168.1.9" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://172.16.5.5" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://100.64.1.2" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://[::1]" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://relay.lan" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://nas.home.arpa" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://home-relay.example.ts.net" })).toBe(false);
    expect(showsPublicTaskWarning({ mode: "private", publicRelays: [], privateRelay: "wss://printer.local" })).toBe(false);
  });

  it("warns when a public bunker relay is used in Private / Family Mode", () => {
    const profile: RelayProfile = { mode: "private", publicRelays: [], privateRelay: "ws://127.0.0.1:7777" };
    expect(bunkerOutsidePrivatePool(profile, ["wss://relay.nsec.app"])).toBe(true);
    expect(bunkerOutsidePrivatePool(profile, ["wss://relay.damus.io"])).toBe(true);
    expect(bunkerOutsidePrivatePool(profile, ["ws://127.0.0.1:7777"])).toBe(false);
    expect(bunkerOutsidePrivatePool({ ...profile, mode: "public" }, ["wss://relay.nsec.app"])).toBe(false);
    expect(BUNKER_ISOLATION_WARNING).toMatch(/outside the Private/);
    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
    expect(readme).toMatch(/Private \/ Family Mode/);
    expect(readme).toMatch(/bunker relay outside the Private relay pool/i);
    const app = readFileSync(join(process.cwd(), "src/app.ts"), "utf8");
    expect(app).toContain("bunker-isolation-warning");
    expect(app).toContain("BUNKER_ISOLATION_WARNING");
  });
});

describe("backdated 421 cannot hijack Approve & Mark Paid", () => {
  it("keeps the followed claim primary and binds approve to that claim, not created_at 1", () => {
    const owner = sk();
    const ownerPk = getPublicKey(owner);
    const kid = sk();
    const kidPk = getPublicKey(kid);
    const sybil = sk();
    const sybilPk = getPublicKey(sybil);
    const now = 1_700_000_100;
    const needEv = sign(buildTaskNeedEvent({
      stallD: "home-tasks",
      ownerPubkey: ownerPk,
      title: "Dishes",
      description: "Wash the dishes",
      reward: "10,000 sats",
      due: "tonight",
    }, now - 50), owner);
    const need = parseTaskNeedEvent(needEv);
    expect(need.ok).toBe(true);
    if (!need.ok) return;
    const sybilEv = sign({ ...buildTaskClaimEvent(need.value.id, ownerPk, "stranger backdated", 1), created_at: 1 }, sybil);
    const kidEv = sign(buildTaskClaimEvent(need.value.id, ownerPk, "kid done", now - 10), kid);
    const ingested = ingestEvents([needEv, sybilEv, kidEv], now);
    expect(ingested.fulfillments).toHaveLength(2);
    for (const onPublic of [true, false]) {
      const buckets = bucketTasks(ingested.needs, ingested.fulfillments, [], new Set([kidPk]), onPublic);
      const row = buckets.submitted[0];
      expect(row).toBeTruthy();
      expect(row!.derived.valid_fulfillments[0]?.pubkey).toBe(sybilPk);
      const views = claimViews(row!);
      expect(views[0]?.claim.note).toBe("kid done");
      expect(views[0]?.claim.pubkey).toBe(kidPk);
      expect(views[0]?.primary).toBe(true);
      expect(views[0]?.autoSelected).toBe(false);
      const stranger = views.find((v) => v.claim.pubkey === sybilPk);
      expect(stranger?.primary).toBe(false);
      expect(stranger?.autoSelected).toBe(false);
      expect(stranger?.followed).toBe(false);
      expect(views.every((v) => v.autoSelected === false)).toBe(true);
      if (onPublic) expect(stranger?.collapsed).toBe(true);

      document.body.innerHTML = '<div id="host"></div>';
      document.getElementById("host")!.append(renderClaimBlocks(row!, true));
      const forms = [...document.querySelectorAll<HTMLFormElement>("[data-testid='approve-paid']")];
      expect(forms.length).toBe(2);
      expect(forms.every((f) => f.dataset.autoSelected === "false")).toBe(true);
      const kidForm = forms.find((f) => f.dataset.worker === kidPk);
      expect(kidForm?.dataset.fulfillment).toBe(kidEv.id);
      expect(kidForm?.dataset.worker).toBe(kidPk);
      expect(kidForm?.textContent).toContain(npubEncode(kidPk));
      expect(kidForm?.textContent).toContain("kid done");
      const first = document.querySelector<HTMLFormElement>("[data-testid='approve-paid']");
      expect(first?.dataset.worker).toBe(kidPk);
      expect(first?.dataset.worker).not.toBe(sybilPk);
      const notes = [...document.querySelectorAll("[data-testid='claim-note']")].map((n) => n.textContent ?? "");
      expect(notes.some((n) => n.includes(npubEncode(kidPk)) && n.includes("kid done") && n.includes("followed"))).toBe(true);
      expect(notes.some((n) => n.includes("non-followed") && n.includes(npubEncode(sybilPk)))).toBe(true);
      expect(notes.every((n) => n.includes("claim by npub"))).toBe(true);
      if (onPublic) {
        const disclosure = document.querySelector("[data-testid='non-followed-disclosure']");
        expect(disclosure?.textContent).toContain("non-followed");
        expect(disclosure?.querySelector("[data-testid='approve-paid']")?.getAttribute("data-worker")).toBe(sybilPk);
      }
    }
    const app = readFileSync(join(process.cwd(), "src/app.ts"), "utf8");
    expect(app).not.toContain("valid_fulfillments[0]");
    expect(app).toContain("renderClaimBlocks");
    const nip = app.slice(app.indexOf('id === "nip07-signin"'), app.indexOf('id === "bunker-signin"'));
    const bunk = app.slice(app.indexOf('id === "bunker-signin"'), app.indexOf('id === "sign-out"'));
    expect(nip.indexOf("await signOut(state.session)")).toBeGreaterThan(-1);
    expect(nip.indexOf("await signOut(state.session)")).toBeLessThan(nip.indexOf("state.session = next"));
    expect(bunk.indexOf("await signOut(state.session)")).toBeGreaterThan(-1);
    expect(bunk.indexOf("await signOut(state.session)")).toBeLessThan(bunk.indexOf("state.session = next"));
  });
});

describe("offer dedupe and payout display", () => {
  it("keeps the newest 30421 for the same pubkey and d", () => {
    const secret = sk();
    const pk = getPublicKey(secret);
    const old = sign(buildOfferEvent({
      d: "bread", stallD: "home", ownerPubkey: pk, name: "Old", price: "$1", note: "", link: "", category: "books", tags: [],
    }, 100), secret);
    const neu = sign(buildOfferEvent({
      d: "bread", stallD: "home", ownerPubkey: pk, name: "New", price: "$9", note: "", link: "", category: "books", tags: [],
    }, 200), secret);
    const ingested = ingestEvents([old, neu], 1_000);
    expect(ingested.offers).toHaveLength(1);
    expect(ingested.offers[0]?.name).toBe("New");
    expect(ingested.offers[0]?.price).toBe("$9");
    const tieA = { ...ingested.offers[0]!, id: "a".repeat(64), created_at: 50, price: "$1", name: "Old" };
    const tieB = { ...ingested.offers[0]!, id: "b".repeat(64), created_at: 50, price: "$9", name: "New" };
    expect(newestByKey([tieA, tieB], (o) => `${o.pubkey}:${o.d}`)[0]?.id).toBe(tieA.id);
    expect(newestByKey([tieB, tieA], (o) => `${o.pubkey}:${o.d}`)[0]?.id).toBe(tieA.id);
  });

  it("shows lightning for zap and preimage and refuses https payment QR text", () => {
    expect(userFacingPayout([["payout", "zap", "note"], ["method", "lightning"]])).toBe("lightning");
    expect(userFacingPayout([["payout", "preimage", "ab".repeat(32)]])).toBe("lightning");
    expect(userFacingPayout([["payout", "cash", "marked"]])).toBe("cash");
    expect(paymentQrText("https://wallet.example/pay")).toBeNull();
    expect(paymentQrText("http://wallet.example/pay")).toBeNull();
    expect(paymentQrText("lightning:lnbc1example")).toBe("lightning:lnbc1example");
    expect(paymentQrText("kid@pay.example")).toBe("lightning:kid@pay.example");
    expect(lightningQrDataUrl("https://wallet.example/pay")).toBeNull();
    const app = readFileSync(join(process.cwd(), "src/app.ts"), "utf8");
    expect(app).toContain("userFacingPayout");
  });
});

describe("kind-3 follows survive a hostile relay", () => {
  it("ignores a forged newer kind-3 and a future-skewed kind-3", () => {
    const viewer = sk();
    const viewerPk = getPublicKey(viewer);
    const followed = getPublicKey(sk());
    const now = 1_800_000_000;
    const real = sign({ kind: 3, created_at: now - 100, tags: [["p", followed]], content: "" }, viewer);
    const forged = { ...real, id: "f".repeat(64), created_at: now - 1, tags: [] as string[][], sig: "0".repeat(128) };
    const future = sign({ kind: 3, created_at: now + 1_000, tags: [["p", getPublicKey(sk())]], content: "" }, viewer);
    const follows = followsFromEvents([real, forged, future], viewerPk, now);
    expect(follows).toEqual([followed]);
    expect(new Set(follows).size).toBe(1);
  });

  it("keeps the lowest id when two valid kind-3 events share created_at", () => {
    const viewer = sk();
    const viewerPk = getPublicKey(viewer);
    const now = 1_800_000_000;
    const createdAt = now - 10;
    const ev1 = sign({ kind: 3, created_at: createdAt, tags: [["p", getPublicKey(sk())]], content: "" }, viewer);
    const ev2 = sign({ kind: 3, created_at: createdAt, tags: [["p", getPublicKey(sk())]], content: "" }, viewer);
    expect(ev1.created_at).toBe(ev2.created_at);
    expect(ev1.pubkey).toBe(ev2.pubkey);
    expect(ev1.id).not.toBe(ev2.id);
    const winner = ev1.id < ev2.id ? ev1 : ev2;
    const loser = winner === ev1 ? ev2 : ev1;
    const expected = winner.tags.filter((t) => t[0] === "p").map((t) => t[1]);
    const discarded = loser.tags.filter((t) => t[0] === "p").map((t) => t[1]);
    expect(expected).not.toEqual(discarded);
    expect(followsFromEvents([ev1, ev2], viewerPk, now)).toEqual(expected);
    expect(followsFromEvents([ev2, ev1], viewerPk, now)).toEqual(expected);
  });
});

function recordingPool(eventsFor: (filter: Record<string, unknown>) => unknown[], seen: { relays: string[]; filters: Record<string, unknown>[] }): PoolLike {
  return {
    querySync: async (relays, filter) => {
      seen.relays.push(...relays);
      seen.filters.push(filter);
      return eventsFor(filter);
    },
    publish: () => [],
    close() {},
    destroy() {},
  };
}

describe("relay reads against a pool", () => {
  const privateProfile = (): RelayProfile => ({
    mode: "private",
    publicRelays: ["wss://relay.klickymart.com", "wss://nos.lol", "wss://relay.primal.net"],
    privateRelay: "ws://127.0.0.1:7777",
  });

  it("loads shelf, board, stores, and follows without querying public relays in Private mode", async () => {
    const owner = sk();
    const ownerPk = getPublicKey(owner);
    const followed = getPublicKey(sk());
    const now = Math.floor(Date.now() / 1000) - 30;
    const stall = sign(buildStallEvent({
      d: "home-tasks", name: "Home", offer: "Tasks", place: "Kitchen", when: "Tonight", pay: "cash", link: "", country: "us", metro: "",
    }, now), owner);
    const need = sign(buildTaskNeedEvent({
      stallD: "home-tasks", ownerPubkey: ownerPk, title: "Dishes", description: "Wash the dishes", reward: "", due: "",
    }, now), owner);
    const contact = sign({ kind: 3, created_at: now, tags: [["p", followed]], content: "" }, owner);
    const store = finalizeEvent({
      kind: 31420,
      created_at: now,
      tags: [["d", "roast.example"], ["L", "klickymart"], ["l", "status:crawled", "klickymart"]],
      content: JSON.stringify({ d: "roast.example", status: "crawled", name: "Roast" }),
    }, owner);
    const seen = { relays: [] as string[], filters: [] as Record<string, unknown>[] };
    const factory = () => recordingPool((filter) => {
      const kinds = filter.kinds as number[] | undefined;
      if (kinds?.includes(30420)) return [stall];
      if (kinds?.includes(420)) return [need];
      if (kinds?.includes(3)) return [contact];
      if (kinds?.includes(31420)) return [store];
      return [];
    }, seen);
    const profile = privateProfile();
    const shelf = await loadShelf(profile, factory, 200);
    expect(shelf.stalls.map((s) => s.d)).toEqual(["home-tasks"]);
    const board = await loadBoard(profile, ownerPk, "home-tasks", factory, 200);
    expect(board.needs.map((n) => n.title)).toEqual(["Dishes"]);
    const follows = await loadFollows(profile, ownerPk, factory, 200);
    expect([...follows]).toEqual([followed]);
    const stores = await loadStores(profile, [ownerPk], factory, 200);
    expect(stores.stores.map((s) => s.domain)).toEqual(["roast.example"]);
    const reviewFilters = seen.filters.filter((f) => Array.isArray(f["#a"]) && Array.isArray(f.kinds) && (f.kinds as number[]).includes(422));
    expect(reviewFilters.some((f) => (f["#a"] as string[]).includes(`31420:${ownerPk}:roast.example`))).toBe(true);
    expect(seen.relays.length).toBeGreaterThan(0);
    expect(seen.relays.every((r) => r === "ws://127.0.0.1:7777")).toBe(true);
    expect(seen.relays.join(" ")).not.toContain("nos.lol");
    expect(seen.relays.join(" ")).not.toContain("relay.klickymart.com");
    expect(seen.relays.join(" ")).not.toContain("relay.primal.net");
  });

  it("does not query kind 422 when no 31420 stores were loaded", async () => {
    const seen = { relays: [] as string[], filters: [] as Record<string, unknown>[] };
    const factory = () => recordingPool(() => [], seen);
    await loadStores(privateProfile(), [DEFAULT_CRAWLER_PUBKEY], factory, 200);
    expect(seen.filters.some((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(422))).toBe(false);
    expect(filtersForStoreReviews([])).toEqual([]);
  });
});

describe("one hung relay does not fail the read", () => {
  it("returns the healthy relay event from loadShelf and queryWithTimeout", async () => {
    const owner = sk();
    const now = Math.floor(Date.now() / 1000) - 20;
    const stall = sign(buildStallEvent({
      d: "home-tasks", name: "Home", offer: "Tasks", place: "Kitchen", when: "Tonight", pay: "cash", link: "", country: "us", metro: "",
    }, now), owner);
    const servers: WebSocketServer[] = [];
    const start = (reply: boolean) => new Promise<{ url: string }>((resolve, reject) => {
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      servers.push(wss);
      wss.on("error", reject);
      wss.on("listening", () => {
        const addr = wss.address();
        if (!addr || typeof addr === "string") throw new Error("no port");
        resolve({ url: `ws://127.0.0.1:${addr.port}` });
      });
      wss.on("connection", (socket) => {
        socket.on("message", (data) => {
          if (!reply) return;
          let msg: unknown[];
          try { msg = JSON.parse(String(data)) as unknown[]; } catch { return; }
          if (msg[0] !== "REQ") return;
          const sub = String(msg[1]);
          const filters = msg.slice(2);
          if (filters.some((f) => !f || typeof f !== "object" || Array.isArray(f))) {
            socket.send(JSON.stringify(["CLOSED", sub, "ERROR: bad req: provided filter is not an object"]));
            return;
          }
          const typed = filters as Array<{ kinds?: number[] }>;
          const wantsStall = typed.some((f) => Array.isArray(f.kinds) && f.kinds.includes(30420));
          if (wantsStall || typed.length === 0) socket.send(JSON.stringify(["EVENT", sub, stall]));
          else if (JSON.stringify(typed).includes("30420")) socket.send(JSON.stringify(["EVENT", sub, stall]));
          socket.send(JSON.stringify(["EOSE", sub]));
        });
      });
    });
    const healthy = await start(true);
    const hung = await start(false);
    const factory = () => new SimplePool({ websocketImplementation: NodeWebSocket }) as unknown as PoolLike;
    const profile: RelayProfile = { mode: "public", publicRelays: [healthy.url, hung.url], privateRelay: "" };
    try {
      const loaded = await loadShelf(profile, factory, 1500);
      expect(loaded.stalls.map((s) => s.id)).toContain(stall.id);
      const pool = factory();
      try {
        const raw = await queryWithTimeout(pool, [healthy.url, hung.url], [{ kinds: [30420], limit: 5 }], 1500);
        expect(raw.some((ev) => !!ev && typeof ev === "object" && (ev as { id?: string }).id === stall.id)).toBe(true);
      } finally {
        pool.close([healthy.url, hung.url]);
        pool.destroy();
      }
    } finally {
      await Promise.all(servers.map((wss) => new Promise<void>((resolve) => wss.close(() => resolve()))));
    }
  }, 15000);
});

describe("strict NIP-01 REQ filters", () => {
  it("sends plain filter objects on the wire and returns matching events", async () => {
    const owner = sk();
    const now = Math.floor(Date.now() / 1000) - 20;
    const stall = sign(buildStallEvent({
      d: "home-tasks", name: "Home", offer: "Tasks", place: "Kitchen", when: "Tonight", pay: "cash", link: "", country: "us", metro: "",
    }, now), owner);
    const frames: string[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const url = await new Promise<string>((resolve, reject) => {
      wss.on("error", reject);
      wss.on("listening", () => {
        const addr = wss.address();
        if (!addr || typeof addr === "string") throw new Error("no port");
        resolve(`ws://127.0.0.1:${addr.port}`);
      });
      wss.on("connection", (socket) => {
        socket.on("message", (data) => {
          const text = String(data);
          frames.push(text);
          let msg: unknown[];
          try { msg = JSON.parse(text) as unknown[]; } catch { return; }
          if (msg[0] !== "REQ") return;
          const sub = String(msg[1]);
          const filters = msg.slice(2);
          if (filters.some((f) => !f || typeof f !== "object" || Array.isArray(f))) {
            socket.send(JSON.stringify(["CLOSED", sub, "ERROR: bad req: provided filter is not an object"]));
            return;
          }
          const wantsStall = (filters as Array<{ kinds?: number[] }>).some((f) => Array.isArray(f.kinds) && f.kinds.includes(30420));
          if (wantsStall) socket.send(JSON.stringify(["EVENT", sub, stall]));
          socket.send(JSON.stringify(["EOSE", sub]));
        });
      });
    });
    const pool = createPool();
    try {
      const raw = await queryWithTimeout(pool, [url], [{ kinds: [30420], limit: 5 }], 2000);
      const reqs = frames.map((text) => JSON.parse(text) as unknown[]).filter((msg) => msg[0] === "REQ");
      expect(reqs.length).toBeGreaterThan(0);
      for (const msg of reqs) {
        const filters = msg.slice(2);
        expect(filters.length).toBeGreaterThan(0);
        for (const filter of filters) {
          expect(filter && typeof filter === "object" && !Array.isArray(filter)).toBe(true);
        }
      }
      expect(raw.some((ev) => !!ev && typeof ev === "object" && (ev as { id?: string }).id === stall.id)).toBe(true);
    } finally {
      pool.close([url]);
      pool.destroy();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }, 15000);
});

describe("service worker and bundle hygiene", () => {
  it("stamps a content hash and uses network-first for the app shell", () => {
    const sw = readFileSync(join(process.cwd(), "dist/sw.js"), "utf8");
    expect(sw).toMatch(/km-client-shell-[0-9a-f]{12}/);
    expect(sw).not.toContain("km-client-shell-v1");
    expect(sw).not.toContain("__KM_SHELL_HASH__");
    const fn = sw.slice(sw.indexOf("async function networkFirst"));
    expect(fn.indexOf("fetch(req)")).toBeGreaterThan(-1);
    expect(fn.indexOf("fetch(req)")).toBeLessThan(fn.indexOf("caches.match"));
    expect(sw).toContain("index.html");
    expect(sw).toContain("app.js");
    expect(sw).toContain("skipWaiting");
    expect(sw).toContain("clients.claim");
    expect(sw).toContain('k.startsWith("km-client-shell-")');
  });

  it("does not bundle nostr-tools fetch helpers", () => {
    const js = readFileSync(join(process.cwd(), "dist/app.js"), "utf8");
    expect(js).not.toContain("fetch(");
    expect(js).not.toContain("fetchRelayInformation");
    expect(js).not.toContain("gist.github.com");
  });
});

describe("sign-in still renders when follows refresh fails", () => {
  it("re-renders after a non-fatal follows error", async () => {
    document.body.innerHTML = '<div id="app"></div>';
    const pk = "ab".repeat(32);
    await renderAfterSignIn({ kind: "nip07", pubkey: pk }, async () => { throw new Error("eose-timeout"); }, "Signed in with NIP-07.");
    expect(document.querySelector("[data-testid='status']")?.textContent).toContain("Signed in with NIP-07.");
    expect(document.getElementById("app")?.childElementCount).toBeGreaterThan(0);
  });
});

describe("NIP-51 kind-30000 trusted crawler follow-sets", () => {
  it("parses valid coordinates and verifies owner-signed kind-30000 lists with Sybil rejection", () => {
    const ownerSk = new Uint8Array(32).fill(0x11);
    const ownerPk = getPublicKey(ownerSk);
    const attackerSk = new Uint8Array(32).fill(0x22);
    const crawlerA = "aa".repeat(32);
    const crawlerB = "bb".repeat(32);
    const sybilCrawler = "cc".repeat(32);
    const now = 1_796_828_274;

    const coord = parseNip51Coord(`30000:${ownerPk}:klickymart-crawlers`, (x) => x.toLowerCase());
    expect(coord).toEqual({ pubkey: ownerPk, d: "klickymart-crawlers", raw: `30000:${ownerPk}:klickymart-crawlers` });
    expect(parseNip51Coord("30001:" + ownerPk + ":bad", (x) => x)).toBeNull();

    const makeList = (sk: Uint8Array, d: string, ps: string[], created_at: number) =>
      finalizeEvent({ kind: 30000, created_at, tags: [["d", d], ...ps.map((pk) => ["p", pk])], content: "" }, sk);

    const valid = makeList(ownerSk, "klickymart-crawlers", [crawlerA, crawlerB, crawlerA], now);
    const wrongD = makeList(ownerSk, "other-list", [sybilCrawler], now + 10);
    const forged = makeList(attackerSk, "klickymart-crawlers", [sybilCrawler], now + 20);
    const future = makeList(ownerSk, "klickymart-crawlers", [sybilCrawler], now + 3600);

    const res = followSetFromEvents([forged, wrongD, future, valid], ownerPk, "klickymart-crawlers", now + 30);
    expect(res).toEqual([crawlerA, crawlerB]);
  });

  it("caps followSetFromEvents at FOLLOW_SET_MEMBER_CAP pubkeys", () => {
    expect(FOLLOW_SET_MEMBER_CAP).toBe(90);
    const ownerSk = new Uint8Array(32).fill(0x44);
    const ownerPk = getPublicKey(ownerSk);
    const now = 1_796_828_274;
    const pubkeys = Array.from({ length: 100 }, (_, i) => (i + 1).toString(16).padStart(64, "b"));
    const ev = finalizeEvent({
      kind: 30000,
      created_at: now,
      tags: [["d", "klickymart-crawlers"], ...pubkeys.map((pk) => ["p", pk])],
      content: "",
    }, ownerSk);
    const out = followSetFromEvents([ev], ownerPk, "klickymart-crawlers", now + 10);
    expect(out).toEqual(pubkeys.slice(0, 90));
    expect(out).toHaveLength(FOLLOW_SET_MEMBER_CAP);
  });
});

function hexAuthor(n: number): string {
  return n.toString(16).padStart(64, "c");
}

describe("fair multi-author store loads", () => {
  it("builds synchronous bounded crawl filters for 0, 1, 2, 3, 10, 11, 20, and 90 authors", () => {
    expect(MAX_STORE_AUTHORS).toBe(90);
    expect(MAX_STORE_EVENTS_PER_FILTER).toBe(2000);
    expect(MAX_TOTAL_STORE_EVENTS).toBe(5000);
    expect(MAX_STORE_FILTERS).toBe(10);
    const empty = buildStoreCrawlFilters([]);
    expect(empty).not.toBeInstanceOf(Promise);
    expect(empty).toEqual([buildCrawlRecordFilter({ includeLegacyNamespace: true, limit: 50 })]);

    const one = buildStoreCrawlFilters([hexAuthor(1).toUpperCase()]);
    expect(one).toHaveLength(1);
    expect(one[0]?.authors).toEqual([hexAuthor(1)]);
    expect(one[0]?.limit).toBe(2000);

    const two = buildStoreCrawlFilters([hexAuthor(1), hexAuthor(2)]);
    expect(two).toHaveLength(2);
    expect(two.map((f) => f.authors)).toEqual([[hexAuthor(1)], [hexAuthor(2)]]);
    expect(two.every((f) => f.limit === 2000)).toBe(true);

    const three = buildStoreCrawlFilters([hexAuthor(1), hexAuthor(1), "nope", hexAuthor(2), hexAuthor(3)]);
    expect(three).toHaveLength(3);
    expect(three.map((f) => f.authors)).toEqual([[hexAuthor(1)], [hexAuthor(2)], [hexAuthor(3)]]);
    expect(three.every((f) => f.limit === 1666 && (f.limit ?? 0) <= MAX_STORE_EVENTS_PER_FILTER)).toBe(true);

    const ten = buildStoreCrawlFilters(Array.from({ length: 10 }, (_, i) => hexAuthor(i + 1)));
    expect(ten).toHaveLength(10);
    expect(ten.every((f) => f.authors?.length === 1 && f.limit === 500 && (f.limit ?? 0) <= MAX_STORE_EVENTS_PER_FILTER)).toBe(true);

    for (const n of [11, 20, 90]) {
      const authors = Array.from({ length: n }, (_, i) => hexAuthor(i + 1));
      const filters = buildStoreCrawlFilters(authors);
      expect(filters).toHaveLength(10);
      expect(filters.every((f) => f.limit === 500 && (f.limit ?? 0) <= MAX_STORE_EVENTS_PER_FILTER)).toBe(true);
      expect(filters.flatMap((f) => f.authors ?? [])).toEqual(authors);
      const sizes = filters.map((f) => f.authors?.length ?? 0);
      expect(sizes.every((size) => size === Math.floor(n / 10) || size === Math.ceil(n / 10))).toBe(true);
      if (n === 11) expect(sizes.filter((size) => size === 1)).toHaveLength(9);
    }

    const capped = buildStoreCrawlFilters(Array.from({ length: 95 }, (_, i) => hexAuthor(i + 1)));
    expect(capped.flatMap((f) => f.authors ?? [])).toEqual(Array.from({ length: 90 }, (_, i) => hexAuthor(i + 1)));
    expect(capped).toHaveLength(MAX_STORE_FILTERS);
  });

  it("loads a 1500-store prolific author without 500-event truncation, filters Sybils, round-robins 5000 stores, and ingests reviews once", async () => {
    const skA = sk();
    const skB = sk();
    const skSybil = sk();
    const pkA = getPublicKey(skA);
    const pkB = getPublicKey(skB);
    const pkSybil = getPublicKey(skSybil);
    const now = Math.floor(Date.now() / 1000) - 60;
    const crawl = (secret: Uint8Array, domain: string, created_at: number, name: string) => finalizeEvent({
      kind: 31420,
      created_at,
      tags: [["d", domain], ["L", "klickymart"], ["l", "status:crawled", "klickymart"]],
      content: JSON.stringify({ d: domain, status: "crawled", name }),
    }, secret);
    const prolific = Array.from({ length: 1500 }, (_, i) => crawl(skA, `a${i}.example`, now - (i % 20), `A${i}`));
    const older = crawl(skA, "a0.example", now - 500, "Old A0");
    const sibling = crawl(skB, "sibling.example", now - 5, "Sibling");
    const sybil = crawl(skSybil, "sybil.example", now - 1, "Sybil");
    const review = finalizeEvent({
      kind: 422,
      created_at: now,
      tags: [["a", `31420:${pkA}:a0.example`]],
      content: "kept review",
    }, skA);
    const seen = { relays: [] as string[], filters: [] as Record<string, unknown>[] };
    const factory = () => recordingPool((filter) => {
      const kinds = filter.kinds as number[] | undefined;
      if (kinds?.includes(422)) return [review, sybil];
      if (kinds?.includes(31420)) return [sybil, older, ...prolific, sibling];
      return [];
    }, seen);
    const loaded = await loadStores(pub({ publicRelays: ["wss://relay.klickymart.com"] }), [pkA, pkB], factory, 200);
    expect(loaded.stores.some((s) => s.pubkey === pkSybil)).toBe(false);
    expect(loaded.stores.some((s) => s.domain === "sibling.example" && s.pubkey === pkB)).toBe(true);
    expect(loaded.stores.filter((s) => s.domain === "a0.example")).toHaveLength(1);
    expect(loaded.stores.find((s) => s.domain === "a0.example")?.record.name).toBe("A0");
    expect(loaded.stores).toHaveLength(1501);
    expect(loaded.reviews.map((r) => r.note)).toEqual(["kept review"]);
    expect(loaded.stores.some((s) => s.id === sybil.id)).toBe(false);

    // Prolific author with >5000 stores is capped at MAX_TOTAL_STORE_EVENTS (5000) and cannot starve sibling scout.
    const synth = (pubkey: string, domain: string, idx: number): import("@klickymart/protocol").ParsedCrawlRecord => ({
      id: idx.toString(16).padStart(64, "a"),
      pubkey,
      created_at: now - (idx % 100),
      domain,
      namespace: "klickymart",
      status: "crawled",
      labels: [],
      record: { name: domain },
    });
    const hugeA = Array.from({ length: 5200 }, (_, i) => synth(pkA, `huge${i}.example`, i + 1));
    const smallB = Array.from({ length: 25 }, (_, i) => synth(pkB, `sib${i}.example`, 6000 + i));
    const capped = capStoresRoundRobin([...hugeA, ...smallB], [pkA, pkB]);
    expect(capped).toHaveLength(MAX_TOTAL_STORE_EVENTS);
    expect(capped.filter((s) => s.pubkey === pkB)).toHaveLength(25);
    expect(capped.filter((s) => s.pubkey === pkA)).toHaveLength(MAX_TOTAL_STORE_EVENTS - 25);

    const reviewFilters = seen.filters.filter((f) => Array.isArray(f.kinds) && (f.kinds as number[]).includes(422));
    expect(reviewFilters.length).toBeLessThanOrEqual(MAX_REVIEW_FILTER_CHUNKS);
    expect(reviewFilters.length).toBeGreaterThan(0);
    const reviewCoords = reviewFilters.flatMap((f) => f["#a"] as string[]);
    expect(reviewCoords.some((c) => c.includes(pkSybil))).toBe(false);
    expect(reviewCoords.some((c) => c.includes(pkB))).toBe(true);
    expect(new Set(reviewCoords).size).toBe(reviewCoords.length);

    const dupStores = [
      { pubkey: pkA.toUpperCase(), domain: "Shop.Example" },
      { pubkey: pkA, domain: "shop.example" },
      ...Array.from({ length: 450 }, (_, i) => ({ pubkey: pkA, domain: `extra${i}.example` })),
    ];
    const chunks = filtersForStoreReviews(dupStores);
    expect(chunks.length).toBe(MAX_REVIEW_FILTER_CHUNKS);
    expect(chunks.reduce((n, f) => n + (f["#a"] as string[]).length, 0)).toBe(400);
    expect(chunks[0]?.["#a"]).toContain(`31420:${pkA}:shop.example`);
    const relaySrc = readFileSync(join(process.cwd(), "src/relay-client.ts"), "utf8");
    expect(relaySrc).not.toContain("coords.includes");
    expect(relaySrc).not.toContain("ingestEvents([...records, ...reviews])");
  }, 120_000);
});

describe("selectWinningStores", () => {
  function rec(pubkey: string, domain: string, created_at: number, id: string, name = domain): import("@klickymart/protocol").ParsedCrawlRecord {
    return {
      id,
      pubkey,
      created_at,
      domain,
      namespace: "klickymart",
      status: "crawled",
      labels: [],
      record: { name },
    };
  }

  it("drops untrusted Sybils, honors allowedFollows, and picks one NIP-01 winner per domain", () => {
    const trustedA = hexAuthor(1);
    const trustedB = hexAuthor(2);
    const follow = hexAuthor(3);
    const sybil = hexAuthor(4);
    const lowId = "a".repeat(64);
    const highId = "f".repeat(64);
    const records = [
      rec(sybil, "sybil-only.example", 500, "1".repeat(64), "Sybil Only"),
      rec(sybil, "shared.example", 900, "2".repeat(64), "Sybil Shared"),
      rec(trustedB.toUpperCase(), "shared.example", 800, "3".repeat(64), "Scout B"),
      rec(trustedA, "shared.example", 100, "4".repeat(64), "Scout A older"),
      rec(trustedA, "solo.example", 50, highId, "Old solo"),
      rec(trustedA, "solo.example", 50, lowId, "New solo tie"),
      rec(follow, "followed.example", 10, "5".repeat(64), "Follow shop"),
      rec(follow, "shared.example", 999, "6".repeat(64), "Follow newer"),
      rec(follow, "follow-tie.example", 40, highId, "Follow high id"),
      rec(follow, "follow-tie.example", 40, lowId, "Follow low id"),
      rec("not-a-key", "junk.example", 1, "7".repeat(64)),
    ];
    const closed = selectWinningStores(records, [trustedA, trustedB], new Set());
    expect(closed.winners.map((w) => w.domain).sort()).toEqual(["shared.example", "solo.example"]);
    expect(closed.winners.find((w) => w.domain === "shared.example")?.record.name).toBe("Scout A older");
    expect(closed.winners.find((w) => w.domain === "solo.example")?.id).toBe(lowId);
    expect(closed.scoutCountByDomain.get("shared.example")).toBe(2);
    expect(closed.scoutCountByDomain.has("sybil-only.example")).toBe(false);
    expect(closed.scoutCountByDomain.has("followed.example")).toBe(false);

    const open = selectWinningStores(records, [trustedB, trustedA], new Set([follow.toUpperCase()]));
    expect(open.winners.find((w) => w.domain === "shared.example")?.record.name).toBe("Scout B");
    expect(open.winners.find((w) => w.domain === "followed.example")?.pubkey).toBe(follow);
    expect(open.winners.find((w) => w.domain === "follow-tie.example")?.id).toBe(lowId);
    expect(open.scoutCountByDomain.get("shared.example")).toBe(3);
    expect(open.winners.some((w) => w.pubkey === sybil)).toBe(false);
    const storesSrc = readFileSync(join(process.cwd(), "src/stores.ts"), "utf8");
    const helper = storesSrc.slice(storesSrc.indexOf("function selectWinningStores"), storesSrc.indexOf("function storeBeats"));
    expect(helper).not.toContain("localeCompare");
    expect(helper).not.toContain("score");
    const app = readFileSync(join(process.cwd(), "src/app.ts"), "utf8");
    expect(app).toContain("selectWinningStores(state.stores, trustedOrder, state.includeFollows ? state.follows : new Set())");
    expect(app).toContain('testid: "store-scout-count"');
    expect(app).toContain("observed by ${scoutCount} trusted crawlers");
    expect(app).toContain("orderFollowsFirst(winners, state.follows)");
    expect(app).not.toMatch(/\.innerHTML\s*=/);
  });
});
