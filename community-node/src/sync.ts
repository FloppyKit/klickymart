import {
  NOSTR_KIND_ACCEPTANCE,
  NOSTR_KIND_CRAWL_RECORD,
  NOSTR_KIND_DOMAIN_CLAIM,
  NOSTR_KIND_FULFILLMENT,
  NOSTR_KIND_MERCHANT_OFFERS,
  NOSTR_KIND_NEED,
  NOSTR_KIND_OFFER,
  NOSTR_KIND_STALL,
  NOSTR_KIND_STORE_SUGGESTION,
  type NostrFilter,
} from "@klickymart/protocol";
import { NOSTR_KIND_FOLLOW_SET } from "@klickymart/core";
import type { CommunityStore } from "./store.js";
import { validateRelayUrl } from "./relay-url.js";

const MAX_MESSAGE_BYTES = 1 << 20; // 1 MiB cap per WS message

export interface RelaySyncOptions {
  allowInsecureHosts?: ReadonlySet<string>;
  timeoutMs?: number;
  pageLimit?: number;
  maxPages?: number;
  maxEvents?: number;
  since?: number;
}

export interface RelaySyncReport {
  relay: string;
  received: number;
  accepted: number;
  rejected: number;
  timedOut: boolean;
  truncatedSameTs?: boolean;
  trustListApplied?: boolean;
  error?: string;
}

async function fetchRawEventsBounded(
  ws: WebSocket,
  filter: NostrFilter,
  timeoutMs: number,
  maxEvents: number,
): Promise<{ events: unknown[]; timedOut: boolean }> {
  const subId = `km_list_${Math.random().toString(36).slice(2, 8)}`;
  const events: unknown[] = [];
  const timedOut = await new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (to: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(["CLOSE", subId]));
      } catch { /* ignore */ }
      resolve(to);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    const onClose = () => finish(false);
    const onError = () => finish(false);
    const onMessage = (ev: MessageEvent) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      if (!raw || Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) return;
      let msg: unknown;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!Array.isArray(msg) || msg.length < 2) return;
      if (msg[0] === "EVENT" && msg[1] === subId && msg.length >= 3) {
        if (events.length < maxEvents) events.push(msg[2]);
        if (events.length >= maxEvents) finish(false);
      } else if (msg[0] === "EOSE" && msg[1] === subId) {
        finish(false);
      }
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);
    ws.send(JSON.stringify(["REQ", subId, filter]));
  });
  return { events, timedOut };
}

async function fetchFilterPages(
  ws: WebSocket,
  baseFilter: NostrFilter,
  store: CommunityStore,
  relayUrl: string,
  opts: Required<Pick<RelaySyncOptions, "timeoutMs" | "pageLimit" | "maxPages" | "maxEvents">>,
  acc: RelaySyncReport,
): Promise<void> {
  let until: number | undefined;
  let page = 0;

  while (page < opts.maxPages && acc.received < opts.maxEvents) {
    page++;
    const subId = `km_${page}_${Math.random().toString(36).slice(2, 8)}`;
    const remaining = opts.maxEvents - acc.received;
    const reqLimit = Math.min(opts.pageLimit, remaining);
    const filter: NostrFilter = { ...baseFilter, limit: reqLimit };
    if (until !== undefined) filter.until = until;

    const pageEvents: unknown[] = [];
    const pageResult = await new Promise<{ count: number; minTs: number | null; maxTs: number | null; timedOut: boolean }>((resolve) => {
      let count = 0;
      let minTs: number | null = null;
      let maxTs: number | null = null;
      let done = false;

      const finish = (timedOut: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", onClose);
        ws.removeEventListener("error", onError);
        try {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(["CLOSE", subId]));
        } catch { /* ignore */ }
        resolve({ count, minTs, maxTs, timedOut });
      };

      let idleTimer = setTimeout(() => finish(true), opts.timeoutMs);
      const hardTimer = setTimeout(() => finish(true), opts.timeoutMs * 4);
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(true), opts.timeoutMs);
      };

      const onClose = () => finish(false);
      const onError = () => finish(false);

      const onMessage = (ev: MessageEvent) => {
        const raw = typeof ev.data === "string" ? ev.data : "";
        if (!raw || Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) return;
        let msg: unknown;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!Array.isArray(msg) || msg.length < 2) return;
        if (msg[0] === "EVENT" && msg[1] === subId && msg.length >= 3) {
          if (acc.received >= opts.maxEvents) {
            finish(false);
            return;
          }
          resetIdle();
          const eventObj = msg[2];
          count++;
          acc.received++;
          if (eventObj && typeof eventObj === "object" && typeof (eventObj as { created_at?: unknown }).created_at === "number") {
            const ts = (eventObj as { created_at: number }).created_at;
            if (minTs === null || ts < minTs) minTs = ts;
            if (maxTs === null || ts > maxTs) maxTs = ts;
          }
          pageEvents.push(eventObj);
        } else if (msg[0] === "EOSE" && msg[1] === subId) {
          finish(false);
        }
      };

      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);
      ws.send(JSON.stringify(["REQ", subId, filter]));
    });

    if (pageEvents.length) {
      const batch = store.ingestBatch(pageEvents, relayUrl);
      acc.accepted += batch.accepted;
      acc.rejected += batch.rejected;
    }

    if (pageResult.timedOut) {
      acc.timedOut = true;
      break;
    }
    if (
      pageResult.count >= 500 &&
      pageResult.minTs !== null &&
      pageResult.minTs === pageResult.maxTs &&
      (pageResult.count >= reqLimit || pageResult.count === 500)
    ) {
      acc.truncatedSameTs = true;
    }
    if (pageResult.count < reqLimit || pageResult.minTs === null) break;
    if (until !== undefined && pageResult.minTs >= until) break;
    until = pageResult.minTs - 1;
  }
}

/**
 * Pull verified KlickyMart events from one relay in bounded pages.
 * - Kind 31420 is filtered by store.trustedCrawlers at the relay AND re-verified locally.
 * - Local/community kinds (30420, 30421, 30423, 420/421/422, 1420, 1423) are fetched and verified locally.
 */
export async function syncFromRelay(
  store: CommunityStore,
  rawRelayUrl: string,
  opts: RelaySyncOptions = {},
): Promise<RelaySyncReport> {
  const relayUrl = validateRelayUrl(rawRelayUrl, opts.allowInsecureHosts);
  const report: RelaySyncReport = {
    relay: relayUrl,
    received: 0,
    accepted: 0,
    rejected: 0,
    timedOut: false,
  };
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const pageLimit = Math.max(1, Math.min(20_000, opts.pageLimit ?? 10_000));
  const maxPages = Math.max(1, Math.min(50, opts.maxPages ?? 20));
  const maxEvents = Math.max(1, Math.min(50_000, opts.maxEvents ?? 20_000));

  const ws = new WebSocket(relayUrl);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("connect_timeout")), timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("connect_error"));
      }, { once: true });
    });

    if (store.trustedCrawlersList) {
      const coord = store.trustedCrawlersList;
      const listFilter: NostrFilter = {
        kinds: [NOSTR_KIND_FOLLOW_SET],
        authors: [coord.pubkey],
        "#d": [coord.d],
        limit: 20,
      };
      const res = await fetchRawEventsBounded(ws, listFilter, timeoutMs, 20);
      if (res.events.length) {
        const applied = store.applyTrustedCrawlerList(res.events);
        if (applied.applied) report.trustListApplied = true;
      }
    }

    const crawlFilter: NostrFilter = {
      kinds: [NOSTR_KIND_CRAWL_RECORD],
      authors: store.trustedCrawlers,
      ...(opts.since !== undefined ? { since: opts.since } : {}),
    };
    await fetchFilterPages(ws, crawlFilter, store, relayUrl, { timeoutMs, pageLimit, maxPages, maxEvents }, report);

    const communityFilter: NostrFilter = {
      kinds: [
        NOSTR_KIND_STALL,
        NOSTR_KIND_OFFER,
        NOSTR_KIND_MERCHANT_OFFERS,
        NOSTR_KIND_NEED,
        NOSTR_KIND_FULFILLMENT,
        NOSTR_KIND_ACCEPTANCE,
        NOSTR_KIND_STORE_SUGGESTION,
        NOSTR_KIND_DOMAIN_CLAIM,
      ],
      ...(opts.since !== undefined ? { since: opts.since } : {}),
    };
    await fetchFilterPages(ws, communityFilter, store, relayUrl, { timeoutMs, pageLimit, maxPages, maxEvents }, report);

    store.setMeta("last_sync_at", new Date().toISOString());
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
  } finally {
    try {
      ws.close();
    } catch { /* ignore */ }
  }
  return report;
}
