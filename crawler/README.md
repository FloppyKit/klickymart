# klicky-crawl (Federated KlickyMart Crawler CLI)

Run your own KlickyMart store crawler, sign canonical `L=klickymart` kind `31420` records with your own Nostr key, and publish to any Nostr relay—without depending on `FloppyKitMapBot` or `klickymart.com`.

## Rules built into the tool
- **Honest User-Agent only:** Browser-spoofing tokens (`Mozilla/`, `Chrome/`, `Safari/`) are rejected. Always identify your bot and link to an info/opt-out contact.
- **Respects `robots.txt` and site terms:** Every crawl goes through `egress.py` and `gate.py`. No stealth, no login, no CAPTCHA bypassing. Walls are recorded honestly in `ar`.
- **Key hygiene:** Secret keys (`nsec`) are loaded by file path only (`--key-file` or `$KM_CRAWLER_NSEC`, mode `0600`), never accepted as raw CLI values, and never printed or logged.
- **Dry-run by default:** `publish`, `request-freshness`, and `scout` verify or write local files and do not open relay write sockets unless `--publish` is explicitly passed.
- **Scout kinds are 30425 and 1426, not 420/421.** Kind 420/421 remain stall tasks and handshake notes. See `docs/RUN-A-SCOUT.md`.

## Quick start

Zero native dependencies are required for `keygen`, `sign`, `verify`, `list-event`, and `publish` (Python 3.10+ stdlib BIP-340 fallback; install `coincurve` for faster C signing and `playwright` for live crawling):

```bash
# Optional editable install
pip install -e ./crawler
# Or run directly without installing:
python3 crawler/klicky_crawl.py --help
```

### 1. Generate your crawler keypair
```bash
klicky-crawl keygen --key-file ~/.config/klickymart/my-crawler.nsec
# Prints only npub + hex pubkey; writes 0600 nsec file.
```

### 2. Crawl stores from your vantage
```bash
pip install -e "./crawler[crawl]" && playwright install chromium
klicky-crawl crawl --domains example-shop.com,coffee.example \
  --agent-name MyShopBot/0.1 --contact https://example.org/bot \
  --vantage residential-us --out ./my-crawl
```

### 3. Sign & verify kind `31420` records
```bash
klicky-crawl sign ./my-crawl/records.jsonl \
  --key-file ~/.config/klickymart/my-crawler.nsec \
  --out ./my-crawl/events.ndjson

klicky-crawl verify ./my-crawl/events.ndjson
```

### 4. Publish to relays (opt-in)
```bash
# Dry-run verification (no sockets)
klicky-crawl publish ./my-crawl/events.ndjson --relay wss://relay.example.org

# Live publish
klicky-crawl publish ./my-crawl/events.ndjson --relay wss://relay.example.org --publish
```

### 5. Curate a NIP-51 (`30000`) trusted crawler list
Publish a signed follow-set of crawler pubkeys so Community Nodes (`KM_TRUSTED_CRAWLERS_LIST`) and `/client/` users can subscribe to your curated crawler list instead of hardcoding one pubkey:

```bash
klicky-crawl list-event \
  --pubkeys "<pubkey-hex-or-npub-1>,<pubkey-hex-or-npub-2>" \
  --d klickymart-crawlers \
  --key-file ~/.config/klickymart/my-crawler.nsec \
  --out ./my-crawl/crawler-list.json

# Inspect coordinate printed as 30000:<owner-pubkey>:<d>, then publish:
klicky-crawl publish ./my-crawl/crawler-list.json --relay wss://relay.example.org --publish
```

The list event includes `["L", "klickymart"]` so a relay subscription can stay on that namespace.

### 6. Run a scout

`docs/RUN-A-SCOUT.md` is the operator guide (flags match the CLI). Short version:

```bash
# Local only. Writes signed kind 31420 JSON. Does not open a relay write socket.
klicky-crawl scout --once \
  --domains example.com \
  --agent-name MyScout/0.1 \
  --contact https://example.org/bot \
  --key-file ~/.config/klickymart/my-crawler.nsec \
  --out-dir ./scout-out

# Ask for a freshness check (kind 30425). Add --publish and --relay to send it.
klicky-crawl request-freshness --domain example.com \
  --key-file ~/.config/klickymart/my-crawler.nsec \
  --out ./scout-out/need.json
```
