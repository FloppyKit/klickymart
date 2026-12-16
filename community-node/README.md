# KlickyMart Community Node

Run your own portable KlickyMart relay, SQLite HTTP API, MCP server, and static client (`/client/`) with zero Cloudflare dependencies.

## 1-command start (Docker Compose)

From `community-node/`:

```bash
docker compose up -d --build
```

Pull the public catalog down into your local `strfry` relay via NIP-77 Negentropy (`--dir down` only — never pushes local or family chore events upstream):

```bash
docker compose --profile sync run --rm strfry-sync
```

Then restart or wait for the indexer sync, and query your own node on localhost:

- Health: `http://127.0.0.1:8787/health`
- Store search: `http://127.0.0.1:8787/q?pay_group=lightning&reachable=1`
- Domain pre-flight: `http://127.0.0.1:8787/check?domain=amazon.com`
- Alternatives: `http://127.0.0.1:8787/alternatives?category=electronics&pay=bitcoin`
- MCP endpoint: `POST http://127.0.0.1:8787/mcp`
- Signed Nostr export: `http://127.0.0.1:8787/export.ndjson`
- Static zero-server client & Family Task Board: `http://127.0.0.1:8787/client/` (point its private relay at `ws://127.0.0.1:7777`)

## Running without Docker (Node 22.13+ / Node 24+)

```bash
cd packages/protocol && npm install && npm run build
cd ../core && npx tsc -p tsconfig.json
cd ../../community-node && npm install && npm run build
KM_SEED_FILES=../data/events.ndjson KM_RELAYS="" node dist/cli.js
```

## Trust and privacy defaults

- **Localhost only by default:** Both `strfry` (`127.0.0.1:7777`) and the indexer (`127.0.0.1:8787`) bind to loopback so private family chore boards stay off the public internet.
- **Trusted crawlers (Sybil defense):** Kind `31420` store records are verified with BIP-340 Schnorr signatures and accepted only from pubkeys listed in `KM_TRUSTED_CRAWLERS` (priority order, comma-separated 64-hex pubkeys; defaults to `FloppyKitMapBot`). No global reputation score; tips and claims never affect ranking.
- **No secrets:** The indexer never asks for or stores an `nsec`. All writes stay client-signed and relay-first.
