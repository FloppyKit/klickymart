# KlickyMart

KlickyMart is a public, signed map of online stores for software agents: whether an agent can reach a store, how checkout works, and which payment methods the store accepts, with attention to Bitcoin and privacy-respecting Bitcoin options. Records are published as Nostr events (see `NIP-DRAFT.md`). A FloppyKit project.

Status: live map at [klickymart.com](https://klickymart.com). This repository holds the crawler, the site Worker, the NIP draft, and the signed CC0-1.0 catalog data in `data/` (`data/events.ndjson`, `data/records.ndjson`, `data/offers.ndjson`). At build time, `site/scripts/embed-fixtures.js` verifies Nostr Schnorr signatures and emits gitignored static assets under `site/public/_catalog/` served by the Worker via `env.ASSETS`.

## Contents
- `NIP-DRAFT.md`: draft event kinds for the directory and payment handshakes.
- `CRAWL-RUBRIC.md`: record schema and grading rules (v0.3 draft changes at the end).
- `CASCADE.md`: public build plan.
- `crawler/`: Playwright crawler (`crawl.py`), deterministic payment extractor (`extract.py`), terms-of-service checker (`tos.py`), signing helpers, tests.
- `crawler/KNOWN-LIMITATIONS.md`: known limitations.
- `site/bot/index.html`: the crawler info and opt-out page, served at https://klickymart.com/bot.
- `site/`: KlickyMart web app (Worker, API, dashboard). See [site/README.md](site/README.md).
- [`examples/skills/shop-with-klickymart/`](examples/skills/shop-with-klickymart/SKILL.md): portable MIT Agent Skill for the check, shop, report loop.

## Use it from an agent (MCP)

Agents should start at https://klickymart.com/llms.txt, the agent start file (endpoints, record schema, tool parameters). MCP endpoint: `https://klickymart.com/mcp`. It uses a minimal, stateless Streamable HTTP transport: one JSON-RPC message per POST, answered with a single `application/json` body. It negotiates protocol versions 2024-11-05, 2025-03-26 or 2025-06-18 (tools only). There is no SSE stream and no session ID, and `GET /mcp` returns 405. No key needed. `tools/list` returns these 15 tools (`watch_item` stays hidden until `WATCH_TOOL_ENABLED=1`):

- `search_merchants`, `get_record`, `check_domain`
- `find_offers`, `get_landed_price`: prices carry `checked_at` and are what KlickyBot observed on store pages (JSON-LD / Shopify JSON); that observation can be old, and an old `checked_at` is not a sale. On the web UI (`/landed`), goods search defaults to a US city (40 metros) with an optional 5-digit US ZIP for shipping and tax estimates (tax/shipping are never guessed for a city without a ZIP). Pass `live=true` to query today's Shopify Catalog instead: those results are uncached (not stored) and clearly badged as live listings, not KlickyMart-observed quotes.
- `find_alternatives`, `find_agent_native`
- `get_checkout_map`, `recheck_domain`, `flag_stale_checkout` (unsigned crawler recheck; never public, ranking weight 0)
- `get_reviews`, `submit_review`, `build_experience_note`
- `submit_store`
- `wallet_setup_guide`

Claude Desktop (`claude_desktop_config.json` launches stdio servers, so this goes through the `mcp-remote` bridge, which needs Node.js):

```json
{
  "mcpServers": {
    "klickymart": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://klickymart.com/mcp"
      ]
    }
  }
}
```

Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "klickymart": {
      "url": "https://klickymart.com/mcp"
    }
  }
}
```

Any Streamable HTTP client:

```sh
curl -s https://klickymart.com/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_domain","arguments":{"domain":"example.com"}}}'
```

Reviews: anyone can review a merchant with a signed **kind 422** event (`a` tag `31420:<record-author>:<domain>`, `rating`, `attempt`, optional `pay`). Submit it with `POST /reviews` (`?dry_run=1` validates without storing) or the MCP tool `submit_review`, and read reviews with `GET /reviews?domain=` or `get_reviews`. Agents should use a fresh keypair dedicated to KlickyMart for pseudonymity and must never send a secret key. Reviews are signed claims; we verify signatures and format, not the opinion. Full guide: `/llms.txt` and `/about#reviews`. Spec: `NIP-DRAFT.md` → "422 as a merchant review".

Plain HTTP: `GET /check?domain=example.com` answers "can my agent shop here?" from the index only. It never starts a live crawl.

## Agent starters & pre-flight benchmark

Zero-dependency starter snippets (`curl`, Python stdlib, Node MCP) and a reproducible read-only pre-flight benchmark live in [`examples/agent-starters/`](examples/agent-starters/README.md) and [`examples/benchmark/preflight_bench.mjs`](examples/benchmark/preflight_bench.mjs).

The same loop as a drop-in Agent Skill (OpenBot, Claude Code, Codex, or any MCP client; no personal data, no API key) is [`examples/skills/shop-with-klickymart/`](examples/skills/shop-with-klickymart/SKILL.md), MIT-licensed with the rest of this repository.

## Crawler guardrails
- Honest user agent: `FloppyKitMapBot/0.2 (+https://klickymart.com/bot)`. No stealth plugins or fingerprint changes, no proxies or IP rotation.
- robots.txt is read first; an error, 401, 403 or timeout means the whole site is treated as disallowed.
- If a site's terms ban automated access, the site is not crawled; only that finding is recorded, with a quote and URL.
- Public pages only: no login, no accounts, no orders, no payment details, no form submits beyond add-to-cart, no captcha solving. Blocks are recorded as findings.
- At least 2 s between requests, at most 10 pages per site.
- Customer reviews, Q&A and comments are never used as evidence. Every payment method in a record carries a quote and a URL; unknowns stay null.

Opt out: add `User-agent: FloppyKitMapBot` / `Disallow: /` to robots.txt. Details: https://klickymart.com/bot

## Run the tests
    cd crawler
    python3 -m venv .venv && . .venv/bin/activate
    pip install -r requirements.txt && python -m playwright install chromium
    python -m unittest discover -s tests -v

The tests use synthetic fixtures and make no network requests.

## License

- **Software** (this repository, including the crawler and site Worker): [MIT License](LICENSE).
- **Crawl records** (API JSON, NDJSON export, published directory data): [CC0 1.0 Universal](DATA-LICENSE) (public domain).

See also [site/README.md](site/README.md).
