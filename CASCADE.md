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

- **Protocol Kit (`packages/protocol/`, Phase 1):** single source of truth for kinds (`31420`, `30420`, `30421`, `30422`, `30423`, `420/421/422`, `1420`, `1423`), NIP-32 namespace `klickymart` (legacy `nip-xx` read-compatible), zero-Cloudflare BIP-340 verifiers, RFC 8785 canonicalizer, O(1) `REQ` filter builders, Draft 2020-12 JSON Schemas, and golden signed test vectors
- **Relay-First & Re-signed Catalog (Phase 2):** live `strfry` relay with NIP-77 Negentropy (`wss://relay.klickymart.com`), D1 ingest tables, relay-first browser writes, and 5,000+ store records re-signed onto the canonical `klickymart` namespace
- **Zero-Server Static Client (`client/`, `/client/`, Phase 3):** pure HTML/JS/PWA talking directly to Nostr relays over WebSockets (local stalls, offers, store directory, private/family mode, zero Cloudflare dependency)
- **Portable Community Node & Federated Crawler (`community-node/`, `packages/core/`, `crawler/klicky_crawl.py`, Phase 4a/4b):** 1-command `docker compose` (`strfry` + SQLite HTTP/MCP indexer) and standalone `klicky-crawl` CLI with NIP-51 (`30000`) trusted crawler lists
- **Stall Tasks v1.1 & Optional NIP-99 Bridge (Phase 5):** optional `30420` worker allowlists (`p` tags), relay-synced recurring task blueprints (`420`), and opt-in NIP-99 (`30402`) export/read interop
- **Agent Beacon Hygiene (Steps 1–2):** compact `<= 8 KB` `/llms.txt` routing index (with full reference at `/llms-full.txt`), public `/changelog` + `/changelog.json`, and reproducible aggregate `/report/state.json` + `scripts/gen-state-report.mjs`
- **Core Site, Crawler & Licensing:** Playwright crawler (`crawler/`), merchant-hosted `/.well-known/klickymart-offers.json` (kind `30423`), Cloudflare Worker serving Schnorr-verified static assets (`site/public/_catalog/` via `env.ASSETS`), MIT software / CC0-1.0 data

## Open

- **Agent Beacon Cascade:**
  - Step 3: Zero-dependency agent starter snippets (`examples/agent-starters/`), reproducible pre-flight benchmark (`examples/benchmark/`), and `/.well-known/agent-card.json`
  - Step 4: Scoped Cloudflare read-only access for bare agent HTTP clients + `v0.5` checkout/payment depth pass on top high-demand stores
  - Step 5: External registry refresh and verifiable aggregate "State of Agent Checkout" distribution pack (Hard-Stop gated)
- **Protocol follow-ups:** shopper watch items (GO D8), optional Web Bot Auth signing

See [README.md](README.md), [packages/protocol/README.md](packages/protocol/README.md), [crawler/KNOWN-LIMITATIONS.md](crawler/KNOWN-LIMITATIONS.md), and `/changelog`.
