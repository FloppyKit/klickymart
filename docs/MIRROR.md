# Mirror KlickyMart with strfry (NIP-77)

One command copies the public catalog down to a relay you run. Nothing in this guide publishes back to `wss://relay.klickymart.com`. Phase 2B (re-signing the catalog under `L=klickymart` and publishing it) stays behind an explicit approval and is not part of standing this mirror up.

Primary relay: `wss://relay.klickymart.com`. Backups the site also reads: `wss://nos.lol`, `wss://relay.primal.net`. The Worker catch-up is the daily cron (`15 6 * * *`), not a 5-minute loop.

## strfry.conf snippet

Bind to localhost. Put a reverse proxy in front only if you want a `wss://` name. `strfry sync` is the Negentropy client; it does not need an extra conf key.

```
db = "./strfry-db/"

dbParams {
    maxreaders = 256
    mapsize = 10995116277760
    noReadAhead = true
}

events {
    maxEventSize = 65536
    rejectEventsNewerThanSeconds = 900
    rejectEventsOlderThanSeconds = 94608000
    rejectEphemeralEventsOlderThanSeconds = 60
    ephemeralEventsLifetimeSeconds = 300
    maxNumTags = 2000
    maxTagValSize = 1024
}

relay {
    bind = "127.0.0.1"
    port = 7777
    nofiles = 524288
    realIpHeader = ""

    info {
        name = "family klickymart"
        description = "Private mirror of wss://relay.klickymart.com plus local Phase 3 boards."
        pubkey = ""
        contact = ""
        nips = "[1,11,42,77]"
    }

    maxWebsocketPayloadSize = 131072
    maxReqFilterSize = 10
    maxFilterLimit = 500
}
```

Start it with `strfry relay` (config path as strfry expects, usually `strfry.conf` in the working directory). Confirm NIP-11 on `http://127.0.0.1:7777` before syncing.

## 1-command NIP-77 Negentropy sync

From the directory that holds the database above:

```
strfry sync wss://relay.klickymart.com --filter '{"kinds":[31420,30420,30421,30423,420,421,422,1420,1423]}' --dir down
```

`--dir down` only pulls. It does not upload local notes. Re-run the same command to catch up; Negentropy sends the difference, not the whole catalog. Kinds in that filter:

| Kind | What it is |
| --- | --- |
| 31420 | Crawl records (`L=klickymart` once re-signed; older notes may still say `nip-xx`) |
| 30420 | In-person stall cards |
| 30421 | Stall offers |
| 30423 | Merchant offers manifests |
| 420 / 421 / 422 | Needs, fulfillments, reviews and shopping notes |
| 1420 / 1423 | Store suggestions and domain-claim signatures |

Do not add `--dir up` or `--dir both` against the public relay unless you mean to publish.

## Private / family relay for Phase 3 chore boards

A family relay is the same strfry process, still bound to `127.0.0.1`, used two ways:

1. **Read mirror.** The sync command above keeps a local copy of the public kinds. Phones on the LAN can point at `ws://127.0.0.1:7777` (or an SSH tunnel) and read the catalog when the public relay is slow or off. That copy is not a second source of truth for klickymart.com; the Worker still ingests from `wss://relay.klickymart.com` and the two backups.
2. **Local writes.** Phase 3 chore boards (family task notes that are not merchant records) are published only to this relay. Keep them off the public filter: do not sync those kinds `--dir up` to `wss://relay.klickymart.com`. Anyone who should post needs the relay URL and their own key. strfry does not see nsec material if clients sign first (NIP-07 or a local signer) and send only the signed event.

Practical split:

- Sync **down** the kinds listed above on a timer (`systemd` oneshot or cron, once a day is enough to match the site).
- Let family members publish chore notes to `ws://127.0.0.1:7777` only.
- If the relay must leave the house, do not treat NIP-42 as a read ACL. In strfry, `relay.auth` (NIP-42) authenticates the connection and requires `relay.auth.serviceUrl`. Enabling `relay.auth.enabled` does **not** by itself restrict `REQ` subscriptions: an unauthenticated client, or any authenticated client, can still read private chore kinds unless something else filters them.
- Safe deployments for a private or family chore relay: keep `bind` on `127.0.0.1` (SSH tunnel only), or bind only to a LAN or VPN address that is not routed to the public internet (Tailscale or WireGuard). The other safe option is an authenticated read-filtering proxy or relay in front of strfry that enforces a per-pubkey read ACL on `REQ`. Do not put the database directory in a world-readable backup.

A second household can run the same conf and the same sync command. They each get their own chore boards; the public catalog stays the one on `wss://relay.klickymart.com`.
