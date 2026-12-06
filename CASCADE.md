# KlickyMart — public build plan

A signed map of online stores for software agents. Live at [klickymart.com](https://klickymart.com). MCP: `https://klickymart.com/mcp`.

## Guardrails

- Honest user agent `FloppyKitMapBot`. No stealth, no proxies, no IP rotation.
- robots.txt first. A block is a finding, not something to work around.
- Public pages only: no logins, no accounts, no orders, no captcha solving.
- Every payment method in a record carries a quote and a URL. Unknowns stay null.

Opt out: `User-agent: FloppyKitMapBot` / `Disallow: /` — details at https://klickymart.com/bot

## Shipped

- NIP draft for directory and payment handshake kinds (`NIP-DRAFT.md`)
- Crawl rubric and record schema (`CRAWL-RUBRIC.md`)
- Playwright crawler with robots, ToS check, and tests (`crawler/`)
- Site Worker, agent API, MCP endpoint (`site/`), serving Schnorr-verified static catalog assets (`site/public/_catalog/` via `env.ASSETS`) built from CC0-1.0 `data/`
- Dual license: MIT software, CC0 published records

## Open

- Watch items (`watch_item` is a draft template; watches are not served yet)
- Merchant-signed catalog self-updates for claimed domains (mechanism design proposal pending sign-off)
- Optional Web Bot Auth signing

See [README.md](README.md) and [crawler/KNOWN-LIMITATIONS.md](crawler/KNOWN-LIMITATIONS.md).
