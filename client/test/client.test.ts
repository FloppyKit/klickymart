import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { parseTaskAcceptanceEvent, parseTaskFulfillmentEvent, parseTaskNeedEvent, deriveTaskState } from "@klickymart/protocol";
import { parseBunkerUri, connectBunker, type BunkerSignerLike } from "../src/bunker";
import { safeHttpsHref, safePaymentHref, el } from "../src/dom";
import { buildRepostTaskEvent, buildTaskAcceptanceEvent, buildTaskClaimEvent, buildTaskNeedEvent, payoutTags } from "../src/events";
import { installBunkerWipe, signOut } from "../src/identity";
import { areaMatches, filterOnly, isFutureSkewed, orderFollowsFirst } from "../src/order";
import { activeRelays, showsPublicTaskWarning, PUBLIC_TASK_WARNING, type RelayProfile } from "../src/profiles";
import { publishToRelays, withRelayPool, PUBLISH_TIMEOUT_MS, EOSE_TIMEOUT_MS, type PoolLike } from "../src/pool";
import { validateRelayUrl } from "../src/relay-url";
import { DEFAULT_CRAWLER_PUBKEY, filterStores, trustedAuthorSet, type StoreFilters } from "../src/stores";
import { bucketTasks } from "../src/tasks";
import { ingestEvents } from "../src/verify-ingest";
import { lightningQrDataUrl } from "../src/qr";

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
    localStorage.clear();
    sessionStorage.clear();
  });
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());

  it("rejects invalid relays and secrets without echoing the secret or writing storage", async () => {
    const bunkerToken = "not-a-real-bunker-token";
    const bad = parseBunkerUri(`bunker://zzzz?relay=http://evil.test&secret=${bunkerToken}`);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).not.toContain(bunkerToken);
    const remote = getPublicKey(sk());
    const parsed = parseBunkerUri(`bunker://${remote}?relay=wss://nos.lol&relay=ws://8.8.8.8&secret=${bunkerToken}`);
    expect(parsed.ok).toBe(false);
    const ok = parseBunkerUri(`bunker://${remote}?relay=ws://127.0.0.1:7777&secret=${bunkerToken}`);
    expect(ok.ok).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    const closer = vi.fn(async () => {});
    const hanging: BunkerSignerLike = { connect: () => new Promise(() => {}), getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: closer };
    await expect(connectBunker(`bunker://${remote}?relay=wss://nos.lol&secret=${bunkerToken}`, {
      generateSecretKey: sk,
      createSigner: () => hanging,
      connect: (signer) => signer.connect(),
    }, 20)).rejects.toThrow("bunker-timeout");
    expect(closer).toHaveBeenCalled();
    expect(JSON.stringify(localStorage)).not.toContain(bunkerToken);
    expect(JSON.stringify(sessionStorage)).not.toContain(bunkerToken);
  });

  it("nulls bunker material on sign-out and pagehide", async () => {
    const remote = getPublicKey(sk());
    const bunkerToken = "memory-only-token";
    let memSecret: string | null = bunkerToken;
    const memory = {
      clientSecret: new Uint8Array([1, 2, 3]),
      bunkerSecret: memSecret,
      remotePubkey: remote,
      relays: ["wss://nos.lol"],
      signer: { connect: async () => {}, getPublicKey: async () => remote, signEvent: async () => { throw new Error("no"); }, close: async () => { memSecret = null; } },
      wipeSecrets() { this.bunkerSecret = null; this.clientSecret = null; },
      async close() { this.wipeSecrets(); await this.signer.close(); },
    };
    const session = { kind: "nip46" as const, pubkey: remote, memory: memory as never };
    await signOut(session);
    expect(memory.bunkerSecret).toBeNull();
    expect(memory.clientSecret).toBeNull();

    const live = {
      kind: "nip46" as const,
      pubkey: remote,
      memory: {
        clientSecret: new Uint8Array([9]),
        bunkerSecret: bunkerToken,
        remotePubkey: remote,
        relays: [],
        signer: null,
        wipeSecrets(this: { bunkerSecret: string | null; clientSecret: Uint8Array | null }) { this.bunkerSecret = null; this.clientSecret = null; },
        async close(this: { wipeSecrets: () => void }) { this.wipeSecrets(); },
      },
    };
    let current: typeof live | { kind: "readonly" } = live;
    installBunkerWipe(() => current as never, (next) => { current = next as typeof live; });
    window.dispatchEvent(new Event("pagehide"));
    await new Promise((r) => setTimeout(r, 0));
    expect(live.memory.bunkerSecret).toBeNull();
    expect(current.kind).toBe("readonly");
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
  it("does not use innerHTML or the word Chore in the client", () => {
    const root = process.cwd();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist") continue;
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk(abs);
        else if (/\.(ts|js|mjs|css|html|md)$/.test(name)) files.push(abs);
      }
    };
    walk(join(root, "src"));
    walk(join(root, "static"));
    files.push(join(root, "README.md"));
    const blob = files.map((f) => readFileSync(f, "utf8")).join("\n");
    expect(blob).not.toMatch(/Chore/);
    expect(blob).not.toMatch(/\.innerHTML\s*=/);
    expect(blob).not.toMatch(/nsec1/);
    expect(ingestEvents).toBeTypeOf("function");
  });
});
