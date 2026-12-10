/** Bounded relay I/O. Timers are cleared on settle. SimplePool is always closed in finally. */

import { SimplePool } from "nostr-tools";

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

async function queryOne(
  pool: PoolLike,
  relays: string[],
  filter: Record<string, unknown>,
  timeoutMs: number,
  timers: ReturnType<typeof setTimeout>[],
  closers: Array<{ close: (reason?: string) => void | Promise<void> }>,
): Promise<unknown[]> {
  if (pool.querySync) {
    return Promise.race([
      pool.querySync(relays, filter, { maxWait: timeoutMs }),
      new Promise<unknown[]>((_, reject) => {
        timers.push(setTimeout(() => reject(new Error("eose-timeout")), timeoutMs));
      }),
    ]);
  }
  if (!pool.subscribeMany) return [];
  const events: unknown[] = [];
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    timers.push(setTimeout(done, timeoutMs));
    closers.push(pool.subscribeMany!(relays, [filter], {
      onevent(ev) { events.push(ev); },
      oneose() { done(); },
      onclose() { done(); },
      maxWait: timeoutMs,
    }));
  });
  return events;
}

export async function queryWithTimeout(
  pool: PoolLike,
  relays: string[],
  filters: Record<string, unknown>[],
  timeoutMs = EOSE_TIMEOUT_MS,
): Promise<unknown[]> {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const closers: Array<{ close: (reason?: string) => void | Promise<void> }> = [];
  try {
    const batches = await Promise.all(filters.map((filter) => queryOne(pool, relays, filter, timeoutMs, timers, closers)));
    return batches.flat();
  } finally {
    for (const timer of timers) clearTimeout(timer);
    for (const sub of closers) {
      try { await sub.close("timeout-or-done"); } catch { /* closed */ }
    }
  }
}
