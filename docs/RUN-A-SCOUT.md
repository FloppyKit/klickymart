# Run a KlickyMart scout

A scout is a small honest crawler that publishes what it actually saw. It does not log in, place orders, solve CAPTCHAs, or pretend to be a browser. Freshness requests are kind **30425** (not kind 420). Answers are a kind **31420** observation plus, when you are answering a request, a kind **1426** fulfillment (not kind 421). A 1426 carries exactly two `a` tags: `31420:<scout-pubkey>:<domain>` and `30425:<requester-pubkey>:<domain>`, plus `e`, `p`, `d`, and `r`. Kind 420/421 stay stall tasks and handshake notes so a scout flood cannot starve relay catch-up. Kind 422 is not part of the scout flow.

Reward text on a 30425 is informational only. It has zero ranking weight.

## Honesty contract

- The User-Agent is your real bot name plus a contact URL or email. Browser tokens (`Mozilla`, `Chrome`, `Safari`, `Firefox`, and the rest of that list) are rejected.
- Every probe goes through `validate_domain`, `crawler/gate_blocklist.json`, and `egress.py` (no loopback, private, or link-local targets).
- `crawl.py` fetches public pages only and honors `robots.txt`. A wall is recorded. It is not bypassed.
- One domain is probed at most once per `--domain-cooldown-s` (default 3600, minimum 60), and at most `--max-domains-per-cycle` domains per cycle (default 20, maximum 100). Ten keys asking for the same shop still cause one probe.
- The secret key is read from `--key-file` or `$KM_CRAWLER_NSEC`. A raw `nsec` on the command line is refused. The key is never printed.
- Nothing is sent to a relay unless you pass `--publish`. The default writes signed JSON under `--out-dir`.

## 1. Create a key

```bash
python3 crawler/klicky_crawl.py keygen --key-file ~/.config/klickymart/scout.nsec
```

The command prints `npub` and hex pubkey only, and writes the secret as mode `0600`.

## 2. Dry-run one pass

```bash
python3 crawler/klicky_crawl.py scout --once \
  --domains example.com \
  --agent-name MyScout/0.1 \
  --contact https://example.org/bot \
  --key-file ~/.config/klickymart/scout.nsec \
  --out-dir ./scout-out
```

Read `./scout-out/events.ndjson`. You should see a signed kind `31420` and no relay traffic.

To answer other people's freshness requests, add `--watch-needs` and one or more `--relay wss://...` URLs. Optional `--allow-requesters pubkeys.txt` (one hex pubkey or `npub` per line, comments with `#`) ignores everyone else. Authors on the relay subscription are capped at 200.

Ask for a refresh of your own shop (still local, until you add `--publish`):

```bash
python3 crawler/klicky_crawl.py request-freshness \
  --domain example.com \
  --scope checkout \
  --key-file ~/.config/klickymart/scout.nsec \
  --out ./scout-out/need.json
```

`--scope` is `basic`, `checkout` (default), `402`, or `offers`. `--reward` is optional text of at most 80 characters. `--max-age-s` is an optional positive integer.

## 3. Publish, then share your pubkey

```bash
python3 crawler/klicky_crawl.py scout --once \
  --domains-file ./domains.txt \
  --watch-needs \
  --allow-requesters ./requesters.txt \
  --relay wss://relay.example \
  --agent-name MyScout/0.1 \
  --contact https://example.org/bot \
  --key-file ~/.config/klickymart/scout.nsec \
  --out-dir ./scout-out \
  --publish
```

Maintenance domains older than `--freshness-days` (default 30) are eligible. A domain still inside `--domain-cooldown-s` is skipped even if a 30425 asks for it.

Share the pubkey from step 1. Other people can put it on a NIP-51 kind `30000` list:

```bash
python3 crawler/klicky_crawl.py list-event \
  --pubkeys "<your-scout-pubkey-hex>" \
  --d klickymart-crawlers \
  --key-file ~/.config/klickymart/scout.nsec \
  --out ./scout-out/crawler-list.json
```

That event includes `["L", "klickymart"]`. Publish it with `klicky-crawl publish ... --publish` when you want others to load the list. Enrollment onto the public KlickyMart snapshot is a human decision. The scout never adds itself to the operator trust list.

## Flags (scout)

| Flag | Meaning |
| --- | --- |
| `--once` | One cycle, then exit. |
| `--interval-s N` | Repeat forever. `N` is at least 30. If both `--once` and `--interval-s` are set, `--once` wins. |
| `--watch-needs` | Read verified kind `30425` events from `--relay`. Requires at least one relay. |
| `--allow-requesters FILE-or-csv` | Only these pubkeys can trigger a crawl. |
| `--domains d1,d2` | Your own maintenance list. |
| `--domains-file PATH` | One domain per line. |
| `--work-feed PATH-or-URL` | Optional local NDJSON file or `https://` URL (e.g. `https://klickymart.com/submit/swarm-work.ndjson`) supplying `conflict` and `slack` domains (`spotcheck` ignored; capped at 100 unique domains/cycle; merged after `30425` needs and before `--domains-file`). |
| `--token-file PATH` | Optional bearer token file for `--work-feed` (read by path only; raw `--token` on the CLI is refused and token bytes are never printed or logged). |
| `--freshness-days N` | Skip maintenance and work-feed domains observed sooner than this (default 30, range 1..3650). |
| `--agent-name TOKEN` | Required. Example: `MyScout/0.1`. |
| `--contact URL-or-email` | Required. `https://` or an email. |
| `--key-file PATH` | Secret file. Default `$KM_CRAWLER_NSEC` or `~/.config/klickymart/crawler.nsec`. |
| `--relay URL` | Repeatable. `wss://` only, except `ws://` on localhost, `127.0.0.1`, or `[::1]`. |
| `--publish` | Open relay write sockets. Omit it to stay local. |
| `--domain-cooldown-s N` | Default 3600, minimum 60. |
| `--egress-backoff-s N` | Backoff seconds after an egress skip before retrying a maintenance/work-feed domain (default 86400, range 3600..604800). Failed observations also back off for `--domain-cooldown-s`. Stored in `skip_backoff` in `--state` (expired entries pruned, capped at 5000). |
| `--max-domains-per-cycle N` | Default 20, maximum 100. |
| `--out-dir PATH` | Required. Signed events land in `events.ndjson`. |
| `--state PATH` | Cooldown and need cursor. Default `<out-dir>/scout-state.json`. Written even on dry-run. |
| `--lock-file PATH` | Exclusive `flock` held for the whole `scout` command. Default `<state>.lock`. Never unlinked. Exit `3` if another runner holds it. State is not touched and nothing is crawled. |
| `--json` | One JSON object on stdout (one per cycle if `--interval-s` is looping). Diagnostics, including lock-busy, go to stderr. |
| `--timeout SECONDS` | Relay read/write budget. Default 15. |
| `--created-at UNIX` | Optional fixed timestamp on signed events. |

`--watch-needs` asks relays with `since = max(0, needs_since - 600)` when `needs_since > 0`, so a skewed clock cannot drop a need. `handled_need_ids` is the exact dedupe (insertion order, cap 5000, oldest dropped). Cooldowns are written to `--state` before any relay publish.

## Flags (request-freshness)

| Flag | Meaning |
| --- | --- |
| `--domain` | Required. Canonical registrable domain. |
| `--scope` | `basic`, `checkout` (default), `402`, or `offers`. |
| `--reward` | Optional text, at most 80 characters. Zero ranking weight. |
| `--max-age-s` | Optional positive integer. |
| `--out` | Write the signed event JSON here. |
| `--relay URL` | Repeatable. `wss://` only, except `ws://` on localhost, `127.0.0.1`, or `[::1]`. |
| `--publish` | Send the event. Dry-run unless this is set. |
| `--key-file PATH` | Secret file. A raw `nsec` on the command line is refused. |
| `--created-at UNIX` | Optional fixed timestamp. |
| `--timeout SECONDS` | Relay timeout. Default 15. |
| `--json` | One JSON object on stdout. Diagnostics go to stderr. |

Blocklisted and non-public domains are refused.

## Flags (`crawler/swarm_referee.py`)

Offline referee. It never signs and never publishes a trust-list edit. A raw token on the command line is refused. `$KM_INGEST_TOKEN` is never printed.

| Flag | Meaning |
| --- | --- |
| `--feed PATH-or-URL` | Required. Local NDJSON, or `http(s)://` pull. Query-string tokens are stripped. |
| `--token-file PATH` | Bearer token file. Else `$KM_INGEST_TOKEN`. |
| `--out-dir PATH` | Required. Writes `referee-report.json`, and `records.jsonl` when probing. |
| `--limit N` | Items to probe. Default 30, maximum 200. |
| `--dry-run` | Do not probe (also the default when `--probe` is omitted). |
| `--probe` | Fetch public pages. Honors `gate.py` and `robots.txt`. |
| `--trust-list-json PATH` | Current kind 30000 (or `{d, pubkeys}`) used only to draft a removal. |
| `--lock-file PATH` | Exclusive `flock`. Default `<out-dir>/swarm-referee.lock`. Never unlinked. Exit `3` if held. |
| `--json` | One JSON object on stdout (`mode`, `items_processed`, `verdicts`, `human_review_required`, `report_path`, `records_path`, `proposed_update_path`). `HUMAN_REVIEW` prose goes to stderr. |

`unreachable_now` and `minor_drift` never count as a factual mismatch and never draft `proposed-trust-list-update.json`.

## Exit codes

`request-freshness`, `scout`, and `swarm_referee.py` share this contract:

| Code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | Runtime, network, IO, or relay error. |
| `2` | CLI argument, input validation, or forbidden raw secret. |
| `3` | Lock busy (`--lock-file` already held). |
| `4` | `swarm_referee.py` only. Finished cleanly and drafted `proposed-trust-list-update.json` (`HUMAN_REVIEW_REQUIRED`). Not signed. Not published. |

## systemd timer

```ini
# /etc/systemd/system/klickymart-scout.service
[Service]
Type=oneshot
User=scout
ExecStart=/usr/bin/python3 /opt/klickymart/crawler/klicky_crawl.py scout --once --watch-needs --domains-file /etc/klickymart/domains.txt --relay wss://relay.example --agent-name MyScout/0.1 --contact https://example.org/bot --key-file /etc/klickymart/scout.nsec --out-dir /var/lib/klickymart/scout --publish
```

```ini
# /etc/systemd/system/klickymart-scout.timer
[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
```

Cron equivalent:

```cron
15 * * * * scout python3 /opt/klickymart/crawler/klicky_crawl.py scout --once --domains-file /etc/klickymart/domains.txt --agent-name MyScout/0.1 --contact https://example.org/bot --key-file /etc/klickymart/scout.nsec --out-dir /var/lib/klickymart/scout
```

Leave `--publish` off until you have read a dry-run file and are willing to send it.

### Daily `swarm_referee.py` ops recipe

Run the referee once daily after relay ingest completes. Exit code `4` means `HUMAN_REVIEW_REQUIRED` (an unsigned draft trust-list removal was written to `proposed-trust-list-update.json`; the referee never signs or publishes):

```bash
python3 /opt/klickymart/crawler/swarm_referee.py \
  --probe --json \
  --feed https://klickymart.com/submit/swarm-work.ndjson \
  --token-file ~/.config/klickymart/ingest.token \
  --trust-list-json ~/.config/klickymart/klickymart-crawlers.30000.json \
  --lock-file ~/.local/state/klickymart/referee/referee.lock \
  --out-dir ~/.local/state/klickymart/referee
```

Alert an operator only when the exit code is `4` (review `referee-report.json` and `proposed-trust-list-update.json` before deciding whether to sign an updated `kind 30000` list manually).
