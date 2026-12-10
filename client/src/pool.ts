/** Bounded relay I/O. Timers are cleared on settle. SimplePool is always closed in finally. */

import { SimplePool } from "nostr-tools/pool";

export const PUBLISH_TIMEOUT_MS = 8000;
export const EOSE_TIMEOUT_MS = 12000;

export interface PublishResult {
  relay: string;
  status: "ok" | "timeout" | "error";
  message?: string;
}

export interface PoolLike {
  publish(relays: string[], event: unknown): Promise<unknown> | Array<Promise<unknown>>;
  querySync?(relays: string[], filter: Record<string, unknown>, params?: { maxWait?: number }): Promise<unknown[]>;
  subscribeMany?(relays: string[], filters: Record<string, unknown>[], params: {
    onevent?: (ev: unknown) => void;
    oneose?: () => void;
    onclose?: (reasons: string[]) => void;
    maxWait?: number;
  }): { close: (reason?: string) => void | Promise<void> };
  close(relays: string[]): void;
  destroy(): void;
}

export function createPool(): PoolLike {
  return new SimplePool() as unknown as PoolLike;
}

export async function withRelayPool<T>(
  relays: string[],
  work: (pool: PoolLike) => Promise<T>,
  factory: () => PoolLike = createPool,
): Promise<T> {
  const pool = factory();
  try {
    return await work(pool);
  } finally {
    try { pool.close(relays); } catch { /* already closed */ }
    try { pool.destroy(); } catch { /* already destroyed */ }
  }
}

export async function publishToRelays(
  pool: PoolLike,
  relays: string[],
  event: unknown,
  timeoutMs = PUBLISH_TIMEOUT_MS,
): Promise<PublishResult[]> {
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    const pending = pool.publish(relays, event);
    const list = Array.isArray(pending) ? pending : relays.map(() => pending);
    return await Promise.all(relays.map((relay, i) => new Promise<PublishResult>((resolve) => {
      let settled = false;
      const finish = (result: PublishResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const timer = setTimeout(() => finish({ relay, status: "timeout" }), timeoutMs);
      timers.push(timer);
      Promise.resolve(list[i]).then(
        () => finish({ relay, status: "ok" }),
        (err: unknown) => finish({ relay, status: "error", message: err instanceof Error ? err.message : "rejected" }),
      );
    })));
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
}

function eventId(ev: unknown): string {
  if (!ev || typeof ev !== "object") return "";
  const id = (ev as { id?: unknown }).id;
  return typeof id === "string" ? id : "";
}

function dedupeEvents(events: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const ev of events) {
    const id = eventId(ev);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(ev);
  }
  return out;
}

type SubCloser = { close: (reason?: string) => void | Promise<void> };

/** One relay, one filter. A hang, timeout, or error rejects only this call. */
async function queryRelay(
  pool: PoolLike,
  relay: string,
  filter: Record<string, unknown>,
  timeoutMs: number,
  timers: ReturnType<typeof setTimeout>[],
  closers: SubCloser[],
): Promise<unknown[]> {
  if (pool.subscribeMany) {
    const events: unknown[] = [];
    let sub: SubCloser | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let failed = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (failed && events.length === 0) reject(new Error("eose-timeout"));
          else resolve();
        };
        timers.push(setTimeout(() => {
          failed = true;
          finish();
        }, timeoutMs));
        try {
          sub = pool.subscribeMany!([relay], [filter], {
            onevent(ev) { events.push(ev); },
            oneose() { queueMicrotask(finish); },
            onclose(reasons) {
              const text = JSON.stringify(reasons ?? "");
              // Connection failures synthesize oneose before onclose. Treat those reasons as failures
              // unless this relay already delivered events.
              if (events.length === 0 && /timed out|timeout|fail|error|skipped|refused/i.test(text)) failed = true;
              queueMicrotask(finish);
            },
            // Longer than our timer so a silent relay is a failure, not a synthetic EOSE success.
            maxWait: timeoutMs + 30_000,
          });
        } catch (err) {
          failed = true;
          finish();
          if (!settled) reject(err instanceof Error ? err : new Error("eose-timeout"));
        }
      });
      return events;
    } finally {
      if (sub) closers.push(sub);
    }
  }
  if (pool.querySync) {
    return Promise.race([
      pool.querySync([relay], filter, { maxWait: timeoutMs }),
      new Promise<unknown[]>((_, reject) => {
        timers.push(setTimeout(() => reject(new Error("eose-timeout")), timeoutMs));
      }),
    ]);
  }
  return [];
}

export async function queryWithTimeout(
  pool: PoolLike,
  relays: string[],
  filters: Record<string, unknown>[],
  timeoutMs = EOSE_TIMEOUT_MS,
): Promise<unknown[]> {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const closers: SubCloser[] = [];
  try {
    if (relays.length === 0 || filters.length === 0) return [];
    const jobs = relays.flatMap((relay) => filters.map((filter) => queryRelay(pool, relay, filter, timeoutMs, timers, closers)));
    const settled = await Promise.allSettled(jobs);
    const events: unknown[] = [];
    let failures = 0;
    for (const result of settled) {
      if (result.status === "fulfilled") events.push(...result.value);
      else failures += 1;
    }
    const deduped = dedupeEvents(events);
    if (deduped.length === 0 && failures > 0 && failures === settled.length) {
      throw new Error("eose-timeout");
    }
    return deduped;
  } finally {
    for (const timer of timers) clearTimeout(timer);
    for (const sub of closers) {
      try { await sub.close("done"); } catch { /* closed */ }
    }
  }
}
