# `@klickymart/protocol`

Zero-Cloudflare, MIT-licensed Nostr protocol kit for KlickyMart:

- **Canonical kinds & namespace** (`src/kinds.ts`):
  - `31420` — Store crawl record (NIP-32 namespace `L = klickymart`; legacy `nip-xx` accepted on read during migration)
  - `30420` — Local stall / chore board (supports additive v1.1 `["p", "<pubkey>", "<relay>", "worker"]` allowlist tags)
  - `30421` — Person-posted stall offer (single purpose only)
  - `30422` — Store endpoint binding (M2 provisional)
  - `30423` — Domain-hosted merchant offers manifest (`/.well-known/klickymart-offers.json`, `klickymart-offers/1`)
  - `420` / `421` / `422` — Handshake & stall tasks (`420` need/chore → `421` completion claim → `422` author-signed approval & rail-agnostic payout)
  - `1420` — Store suggestion
  - `1423` — Domain claim signature
- **RFC 8785 (JCS) canonicalizer** (`src/canonical.ts`) matching Python `crawler/merchant_offers.py` byte-for-byte.
- **Pure BIP-340 parsers, verifiers & deterministic task state reducer** (`src/verify.ts`) using only `@noble/hashes` and `@noble/secp256k1`.
- **O(1) Nostr `REQ` filter builders** (`src/filters.ts`) that stay strictly under relay frame and filter-item limits.
- **Draft 2020-12 JSON Schemas** (`schemas/*.schema.json`) for every kind.
- **Golden signed test vectors** (`vectors/golden-vectors.json`) covering valid + invalid events for all 10 kinds, RFC 8785 parity, and a 10-key Sybil stall-task defense test.

## Privacy Note for Family Chore Boards

Use the same open event kinds (`30420`, `420`, `421`, `422`) on a **private/home relay** for household chores and **public relays** for open neighborhood/community boards. Never publish children's names, home addresses, or schedules to public relays.
