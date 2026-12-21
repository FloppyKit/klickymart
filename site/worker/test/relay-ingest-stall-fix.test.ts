import { describe, expect, it, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import * as secp from "@noble/secp256k1";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nostrEventId } from "../src/nostr-verify";
import {
  applyDeletion, buildFilters, catchUp, DELETION_KIND, ingestEvents, INGEST_LIMITS, MAX_UNSEEN_TOMBSTONES, saveState,
  type Connect, type Ev, type IngestCtx,
} from "../src/relay-ingest";

const DOM = "store.google.com";
const R0 = "wss://relay.klickymart.com";
const R1 = "wss://nos.lol";
const ctx = (): IngestCtx => ({ domains: new Set([DOM]), ourPubkey: null, now: 1_700_000_000_000 });
const key = () => secp.utils.randomSecretKey();
function sign(sk: Uint8Array, kind: number, tags: string[][], content = "", created_at = 1_700_000_000): Ev {
  const pubkey = bytesToHex(secp.schnorr.getPublicKey(sk));
  const base = { pubkey, created_at, kind, tags, content };
  const id = nostrEventId(base);
  return { ...base, id, sig: bytesToHex(secp.schnorr.sign(hexToBytes(id), sk)) };
}
const hexId = (n: number) => n.toString(16).padStart(64, "0");

beforeEach(async () => {
  for (const t of ["nostr_events", "site_records", "ingest_state", "reviews", "experiences", "tombstones"]) {
    try { await env.DB.prepare(`DELETE FROM ${t}`).run(); } catch { /* migration pending */ }
  }
});

/** Fake relay: every REQ gets EOSE. Primary waits until the backup has emitted EOSE, so arrival order is backup-first. */
function orderedRelays(events: Record<string, Ev[]>, log: string[]): Connect {
  let backupEose: () => void = () => {};
  const backupDone = new Promise<void>((resolve) => { backupEose = resolve; });
  return async (url: string) => {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    server.accept();
    server.addEventListener("message", (m) => {
      const msg = JSON.parse(String(m.data)) as unknown[];
      if (msg[0] !== "REQ") return;
      const send = () => {
        const sub = msg[1] as string;
        const f = msg[2] as { kinds?: number[] };
        if (f.kinds?.includes(30420)) log.push(`stall-filter:${url}`);
        for (const ev of events[url] ?? []) server.send(JSON.stringify(["EVENT", sub, ev]));
        server.send(JSON.stringify(["EOSE", sub]));
        log.push(`eose:${url}`);
        if (url === R1) backupEose();
      };
      if (url === R0) void backupDone.then(send);
      else send();
    });
    client.accept();
    return client as never;
  };
}

function watchState(log: string[]): D1Database {
  return new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => {
        const stmt = t.prepare(sql);
        if (!sql.includes("INSERT INTO ingest_state")) return stmt;
        return new Proxy(stmt, {
          get(st, sk) {
            const sv = (st as any)[sk];
            if (sk !== "bind") return typeof sv === "function" ? sv.bind(st) : sv;
            return (...args: unknown[]) => {
              const bound = (st as any).bind(...args);
              return new Proxy(bound, {
                get(b, bk) {
                  const bv = (b as any)[bk];
                  if (bk !== "run") return typeof bv === "function" ? bv.bind(b) : bv;
                  return async (...a: unknown[]) => { log.push(`state:${String(args[0])}`); return bv.apply(b, a); };
                },
              });
            };
          },
        });
      };
      const v = (t as any)[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as D1Database;
}

describe("GO-KM-RELAY-INGEST-FIX", () => {
  it("drops kind-1 from #k, keeps 422/421/420 and #e, and omits unfiltered 30420/30421 only on backup relays", () => {
    const ids = ["ab".repeat(32)];
    const primary = buildFilters(ctx(), 9, ids);
    const explicitPrimary = buildFilters(ctx(), 9, ids, [], { backupRelay: false });
    const backup = buildFilters(ctx(), 9, ids, [], { backupRelay: true });
    const kOf = (f: Record<string, unknown>[]) => f.find((x) => x["#k"]);
    expect(kOf(primary)).toEqual({ kinds: [DELETION_KIND], "#k": ["422", "421", "420"], since: 9 });
    expect(kOf(explicitPrimary)).toEqual(kOf(primary));
    expect(kOf(backup)).toEqual(kOf(primary));
    expect((kOf(primary)!["#k"] as string[])).not.toContain("1");
    expect(primary).toContainEqual({ kinds: [DELETION_KIND, 1984], "#e": ids });
    expect(backup).toContainEqual({ kinds: [DELETION_KIND, 1984], "#e": ids });
    expect(primary).toContainEqual({ kinds: [30420, 30421], since: 9 });
    expect(explicitPrimary).toContainEqual({ kinds: [30420, 30421], since: 9 });
    expect(backup.some((f) => Array.isArray(f.kinds) && ((f.kinds as number[]).includes(30420) || (f.kinds as number[]).includes(30421)))).toBe(false);
    expect(backup[0]).toEqual({ kinds: [31420], since: 9 });
  });

  it("writes relays[0] before relays[1] even when the backup EOSE arrives first, and a backup write failure cannot block primary last_ok_at", async () => {
    const sk = key();
    const primaryEv = sign(sk, 420, [["r", DOM]], "primary need");
    const backupEv = sign(sk, 420, [["r", DOM]], "backup need");
    const log: string[] = [];
    const now = 1_700_000_100_000;
    const c = ctx(); c.now = now;
    const res = await catchUp(watchState(log), [R0, R1], c, orderedRelays({ [R0]: [primaryEv], [R1]: [backupEv] }, log), 3000);
    expect(log.indexOf(`eose:${R1}`)).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(`eose:${R1}`)).toBeLessThan(log.indexOf(`eose:${R0}`));
    expect(log.indexOf(`state:${R0}`)).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(`state:${R0}`)).toBeLessThan(log.indexOf(`state:${R1}`));
    expect(log.filter((x) => x === `stall-filter:${R0}`).length).toBeGreaterThan(0);
    expect(log.some((x) => x === `stall-filter:${R1}`)).toBe(false);
    expect(res[R0]!.accepted).toBeGreaterThan(0);
    expect((await env.DB.prepare("SELECT last_ok_at FROM ingest_state WHERE relay = ?").bind(R0).first<{ last_ok_at: number }>())!.last_ok_at).toBe(Math.floor(now / 1000));

    const boom = "backup ingest failed before save";
    const db = new Proxy(env.DB, {
      get(t, k) {
        if (k === "prepare") return (sql: string) => {
          const stmt = t.prepare(sql);
          if (!sql.includes("SELECT id, relays FROM nostr_events")) return stmt;
          return new Proxy(stmt, {
            get(st, sk2) {
              const sv = (st as any)[sk2];
              if (sk2 !== "bind") return typeof sv === "function" ? sv.bind(st) : sv;
              return (...args: unknown[]) => {
                if (args.includes(backupEv.id)) throw new Error(boom);
                return (st as any).bind(...args);
              };
            },
          });
        };
        const v = (t as any)[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as D1Database;
    await env.DB.prepare("DELETE FROM nostr_events").run();
    await env.DB.prepare("DELETE FROM ingest_state").run();
    const again = await catchUp(db, [R0, R1], c, orderedRelays({ [R0]: [primaryEv], [R1]: [backupEv] }, []), 3000);
    expect(again[R1]!.error).toContain("backup ingest failed");
    const rows = await env.DB.prepare("SELECT relay, last_ok_at, last_error FROM ingest_state").all<{ relay: string; last_ok_at: number | null; last_error: string | null }>();
    const by = Object.fromEntries((rows.results ?? []).map((r) => [r.relay, r]));
    expect(by[R0]!.last_ok_at).toBe(Math.floor(now / 1000));
    expect(by[R0]!.last_error).toBeNull();
    expect(by[R1]!.last_error).toContain("backup ingest failed");
  }, 15_000);

  it("saveState ok:true clears a prior last_error and last_error_at, and a neutral update keeps them", async () => {
    const t1 = 1_700_000_200_000;
    await saveState(env.DB, R0, { error: "closed early", now: t1 });
    const stuck = await env.DB.prepare("SELECT last_error, last_error_at FROM ingest_state WHERE relay = ?").bind(R0).first<{ last_error: string; last_error_at: number }>();
    expect(stuck).toEqual({ last_error: "closed early", last_error_at: Math.floor(t1 / 1000) });
    await saveState(env.DB, R0, { events: 2, now: t1 + 5_000 });
    const kept = await env.DB.prepare("SELECT last_error, last_error_at, last_ok_at FROM ingest_state WHERE relay = ?").bind(R0).first<{ last_error: string; last_error_at: number; last_ok_at: number | null }>();
    expect(kept!.last_error).toBe("closed early");
    expect(kept!.last_error_at).toBe(Math.floor(t1 / 1000));
    expect(kept!.last_ok_at).toBeNull();
    const t2 = t1 + 20_000;
    await saveState(env.DB, R0, { ok: true, events: 1, now: t2 });
    const cleared = await env.DB.prepare("SELECT last_error, last_error_at, last_ok_at FROM ingest_state WHERE relay = ?").bind(R0).first<{ last_error: string | null; last_error_at: number | null; last_ok_at: number }>();
    expect(cleared!.last_error).toBeNull();
    expect(cleared!.last_error_at).toBeNull();
    expect(cleared!.last_ok_at).toBe(Math.floor(t2 / 1000));
  });

  it("skips Schnorr on an exact stored duplicate and rejects a tampered body that reuses the stored id", async () => {
    const sk = key();
    const ev = sign(sk, 422, [["r", DOM], ["rating", "4"]], "exact copy");
    const bogus: Ev = { ...ev, sig: "ab".repeat(64) };
    expect(nostrEventId(bogus)).toBe(bogus.id);
    await env.DB.prepare("INSERT INTO nostr_events (id,kind,pubkey,created_at,d,raw_json,first_seen,relays) VALUES (?,?,?,?,?,?,?,?)")
      .bind(bogus.id, bogus.kind, bogus.pubkey, bogus.created_at, DOM, JSON.stringify(bogus), 10, R0).run();
    await env.DB.prepare("INSERT INTO site_records (pubkey,d,id,created_at,raw_json,relays) VALUES (?,?,?,?,?,?)")
      .bind(bogus.pubkey, DOM, bogus.id, bogus.created_at, JSON.stringify(bogus), R0).run();
    await env.DB.prepare("INSERT INTO reviews (id,d,pubkey,created_at,rating,rating_max,attempt,content,raw_json,received_day,relays) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .bind(bogus.id, DOM, bogus.pubkey, bogus.created_at, 4, 5, "paid", bogus.content, JSON.stringify(bogus), "2023-11-14", R0).run();
    const dup = await ingestEvents(env.DB, [{ ev: bogus, relay: R1 }], ctx());
    expect(dup.duplicate).toBe(1);
    expect(dup.rejected).toBe(0);
    expect(dup.accepted).toBe(0);
    expect(dup.maxCreated).toBe(bogus.created_at);
    for (const table of ["nostr_events", "site_records", "reviews"]) {
      const row = await env.DB.prepare(`SELECT relays FROM ${table} WHERE id = ?`).bind(bogus.id).first<{ relays: string }>();
      expect(row!.relays).toBe(`${R0},${R1}`);
    }

    const tamperedContent: Ev = { ...ev, content: "tampered body", sig: ev.sig };
    const tamperedSig: Ev = { ...ev, sig: "cd".repeat(64) };
    await env.DB.prepare("UPDATE nostr_events SET relays = ?, raw_json = ? WHERE id = ?").bind(R0, JSON.stringify(ev), ev.id).run();
    await env.DB.prepare("UPDATE site_records SET relays = ? WHERE id = ?").bind(R0, ev.id).run();
    await env.DB.prepare("UPDATE reviews SET relays = ? WHERE id = ?").bind(R0, ev.id).run();
    const bad = await ingestEvents(env.DB, [{ ev: tamperedContent, relay: R1 }, { ev: tamperedSig, relay: "wss://relay.primal.net" }], ctx());
    expect(bad.duplicate).toBe(0);
    expect(bad.accepted).toBe(0);
    expect(bad.rejected).toBe(2);
    expect(bad.reasons["id mismatch"]).toBe(1);
    expect(bad.reasons["bad signature"]).toBe(1);
    for (const table of ["nostr_events", "site_records", "reviews"]) {
      const row = await env.DB.prepare(`SELECT relays FROM ${table} WHERE id = ?`).bind(ev.id).first<{ relays: string }>();
      expect(row!.relays).toBe(R0);
    }
  });

  it("batched deletions keep K-DEL, KM-009, KM-010, and MAX_UNSEEN_TOMBSTONES; applyDeletion still works", async () => {
    const author = key();
    const stranger = key();
    const authorPk = bytesToHex(secp.schnorr.getPublicKey(author));
    const note = sign(author, 422, [["r", DOM], ["rating", "5"]], "held note");
    await ingestEvents(env.DB, [{ ev: note, relay: R0 }], ctx());
    const ignored = await ingestEvents(env.DB, [{ ev: sign(stranger, 5, [["e", note.id], ["k", "422"]], "not mine"), relay: R1 }], ctx());
    expect(ignored.accepted).toBe(1); // the deletion event is counted; the target is ignored
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM nostr_events WHERE id = ?").bind(note.id).first<{ n: number }>()).toEqual({ n: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tombstones WHERE id = ?").bind(note.id).first<{ n: number }>()).toEqual({ n: 0 });

    const unseen = sign(author, 422, [["r", DOM], ["rating", "3"]], "not stored yet");
    await ingestEvents(env.DB, [{ ev: sign(stranger, 5, [["e", unseen.id]], "grief"), relay: R1 }], ctx());
    const grief = await env.DB.prepare("SELECT pubkey FROM tombstones WHERE id = ?").bind(unseen.id).first<{ pubkey: string }>();
    expect(grief!.pubkey).toBe(bytesToHex(secp.schnorr.getPublicKey(stranger)));
    const landed = await ingestEvents(env.DB, [{ ev: unseen, relay: R0 }], ctx());
    expect(landed.reasons["deleted by author (tombstone)"]).toBeUndefined();
    expect(landed.accepted).toBe(1);

    const big = sign(author, 5, Array.from({ length: 60 }, () => ["e", bytesToHex(secp.utils.randomSecretKey())]));
    await ingestEvents(env.DB, [{ ev: big, relay: R0 }], ctx());
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tombstones WHERE deletion_id = ?").bind(big.id).first<{ n: number }>())!.n).toBe(MAX_UNSEEN_TOMBSTONES);

    const onlyExp = hexId(0x91);
    await env.DB.prepare("INSERT INTO experiences (id,kind,d,pubkey,created_at,structured,content,raw_json,source,received_day) VALUES (?,?,?,?,?,1,'x','{}','relay',?)")
      .bind(onlyExp, 422, DOM, authorPk, 1_700_000_000, "2023-11-14").run();
    const expDel = sign(author, 5, [["e", onlyExp]]);
    await ingestEvents(env.DB, [{ ev: expDel, relay: R0 }], ctx());
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM experiences WHERE id = ?").bind(onlyExp).first<{ n: number }>()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT pubkey FROM tombstones WHERE id = ? AND pubkey = ?").bind(onlyExp, authorPk).first<{ pubkey: string }>()).toEqual({ pubkey: authorPk });

    const ids = Array.from({ length: 95 }, (_, i) => hexId(0x1000 + i));
    const stmts = ids.map((id, i) => env.DB.prepare("INSERT INTO nostr_events (id,kind,pubkey,created_at,d,raw_json,first_seen,relays) VALUES (?,?,?,?,?,?,?,?)")
      .bind(id, 1, authorPk, 1_700_000_000, null, "{}", 10 + i, R0));
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    const wide = sign(author, 5, ids.map((id) => ["e", id]));
    await ingestEvents(env.DB, [{ ev: wide, relay: R0 }], ctx());
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM nostr_events WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tombstones WHERE deletion_id = ?").bind(wide.id).first<{ n: number }>())!.n).toBe(95);

    const capped = key();
    const cappedPk = bytesToHex(secp.schnorr.getPublicKey(capped));
    const nowS = Math.floor(ctx().now! / 1000);
    const seeds: D1PreparedStatement[] = [];
    for (let i = 0; i < INGEST_LIMITS.perPubkeyPerDay; i++) seeds.push(env.DB.prepare("INSERT INTO tombstones (id, pubkey, deletion_id, deleted_at) VALUES (?,?,?,?)").bind(hexId(0x8000 + i), cappedPk, hexId(0x9000 + i), nowS - 10));
    for (let i = 0; i < seeds.length; i += 40) await env.DB.batch(seeds.slice(i, i + 40));
    const limited = await ingestEvents(env.DB, [{ ev: sign(capped, 5, [["e", hexId(0xabc)]]), relay: R1 }], ctx());
    expect(limited.reasons["rate-limited pubkey"]).toBe(1);
    expect(limited.accepted).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(DISTINCT deletion_id) AS n FROM tombstones WHERE pubkey = ?").bind(cappedPk).first<{ n: number }>())!.n).toBe(INGEST_LIMITS.perPubkeyPerDay);

    const direct = sign(author, 422, [["r", DOM], ["rating", "2"]], "applyDeletion still deletes");
    await ingestEvents(env.DB, [{ ev: direct, relay: R0 }], ctx());
    const applied = await applyDeletion(env.DB, sign(author, 5, [["e", direct.id]]), nowS);
    expect(applied.deleted).toEqual([direct.id]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM nostr_events WHERE id = ?").bind(direct.id).first<{ n: number }>()).toEqual({ n: 0 });
  });
});
