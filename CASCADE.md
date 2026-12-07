# KlickyMart — public build plan

A signed, Nostr-first map of online stores, local stalls, and stall tasks for software agents and people. Live at [klickymart.com](https://klickymart.com). MCP: `https://klickymart.com/mcp`.

## Guardrails

- Honest user agent `FloppyKitMapBot`. No stealth, no proxies, no IP rotation.
- `robots.txt` first. A block is a finding, not something to work around.
- Public pages only: no logins, no accounts, no orders, no captcha solving.
- Every payment method in a record carries a quote and a URL. Unknowns stay null.
- Free to list and buy, no ads or paid rank, no custody of keys or funds, no hosted files/images.

Opt out: `User-agent: FloppyKitMapBot` / `Disallow: /` — details at https://klickymart.com/bot

## Shipped

- Protocol Kit (`packages/protocol/`): single source of truth for kinds (`31420`, `30420`, `30421`, `30422`, `30423`, `420/421/422`, `1420`, `1423`), NIP-32 namespace `klickymart` (legacy `nip-xx` read-compatible), zero-Cloudflare BIP-340 verifiers, RFC 8785 canonicalizer, O(1) `REQ` filter builders, Draft 2020-12 JSON Schemas, and golden signed test vectors
- NIP draft for directory, payment handshake, merchant self-updates, and stall tasks (`NIP-DRAFT.md`)
- Crawl rubric and record schema (`CRAWL-RUBRIC.md`)
- Playwright crawler with robots, ToS check, conditional price refresh, and tests (`crawler/`)
- Domain-hosted merchant-signed catalog overrides (`/.well-known/klickymart-offers.json`, kind `30423`, fail-closed verification against active domain claims, zero rank lift)
- Site Worker, agent API, MCP endpoint (`site/`), serving Schnorr-verified static catalog assets (`site/public/_catalog/` via `env.ASSETS`) built from CC0-1.0 `data/`
- Dual license: MIT software, CC0 published records

## Open (Decentralization Roadmap)

- Phase 2: Relay-first writes, `strfry` NIP-77 Negentropy mirror guide, and re-signing historical `nip-xx` `31420` events under `klickymart`
- Phase 3: Zero-server static HTML/JS/PWA client (local stalls, family chore boards on private relays, store lookup straight from relays)
- Phase 4: Portable 1-command Community Node (`docker compose`: `strfry` + SQLite HTTP/MCP indexer) and federated `klicky-crawl` CLI
- Phase 5: Stall Tasks v1.1 (`30420` `worker` allowlist UI + recurring chore blueprints), optional NIP-99 (`30402`) bridge, watch items, optional Web Bot Auth signing

See [README.md](README.md), [packages/protocol/README.md](packages/protocol/README.md), and [crawler/KNOWN-LIMITATIONS.md](crawler/KNOWN-LIMITATIONS.md).
