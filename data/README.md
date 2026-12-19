# KlickyMart data: first full crawl

**v0.4-draft (2026-10-30, CASCADE GO 5.7):** records re-signed after an outside shopper's QA. Adds `category` + `sub` (product families), `why` on every non-reachable record (HTTP code / robots.txt line / ToS quote, checked + retry dates), `agent_policy` (amazon.com: pages reachable, terms restrict agents), `guest`/`co` from a second guest-checkout probe pass or the store's own help page (`guest_src`, `guest_ev`), landed-cost `ship` fields, Lightning fixes (bitrefill.com, shop.trezor.io), bestbuy.com re-crawled (was a 30 s headless timeout). Diff: `nostr-market/crawler/out/v3-diff-2026-10-30.md`. Signed, not yet published to relays.

Crawl of 250 commerce sites on 2026-10-29 (16:27–18:49 UTC), with a re-crawl of errored sites and a guest-checkout pass on bitcoin candidates the same day.

| file | contents |
|---|---|
| `sites.json` | the 250-site list: `name` (as the site names itself, null if unclear), `url`, `d` (canonical domain), `cat` (category codes) |
| `records.ndjson` | one JSON record per site (schema: `CRAWL-RUBRIC.md`, version in `v`). Status is `crawled`, `agents-not-welcome` (affirmative refusal: robots disallow, 403, 429, block page), `blocked-tos` (terms ban automation; not crawled) or `error` (network/timeout; no signal). Every payment method carries a quote and URL in `pay_q`. |
| `events.ndjson` | the same 250 records as signed Nostr events, kind `31420` (addressable, `d` = domain), content = the record. Tags are specified in `../NIP-DRAFT.md` (kind 31420 section). |
| `QA-REPORT.md` | totals by status, agent access, payment methods, bitcoin grades with evidence, checkout probe results, agent-hostile findings. |

- **License:** CC0-1.0 (public domain dedication), see `../DATA-LICENSE`. Every event carries `["license","CC0-1.0"]`.
- **Signer:** crawler pubkey `3ac44bd91d4a0544403a0dfe4edc468c0f4e1ec8a26f2b2f58e979abe34d3242`.
- **Not published.** The events are signed but have not been sent to any relay yet. Kind numbers are provisional (NIP-XX draft).
- **Vantage:** all requests came from one cloud/datacenter IP with an honest user agent (`FloppyKitMapBot/0.2 (+https://klickymart.com/bot)`), no proxies, no captcha solving. Blocks may partly reflect IP reputation, not only site policy.
- **Bitcoin grades** (0–4, see `CRAWL-RUBRIC.md`) are set only with a quote and URL (`btc_src: agent-evidence`); otherwise `btc` is null with `btc_grade_reason` and a possible range. Most bitcoin-positive sites still need hand grading.
- **Checkout probe:** guest checkout up to the payment-method screen only; no order was placed and no account created.

**Re-crawl freshness overlay (2026-11-28):** the original 250 records/events were freshness-stamped from the 2026-11-28 re-crawl (`fetch`, `ts`, `ua`, `vantage`, `ar`; same crawler key, re-signed) and swapped in by `d` tag. Every v0.5-draft enrichment was kept (name, status, pay, btc grade, `checkout_map`, `category`, `trust`); no live status changed, and the six ToS walls the re-crawl saw (eventbrite.com, doordash.com, nordvpn.com, bitwarden.com, bitrefill.com, foundation.xyz) were not applied.

**Checkout-probe refresh (2026-11-30):** checkout/guest/pay fields (`checkout_map`, `checkout_probe`, `pay_checkout`) on the 66 probed domains were re-probed and swapped in by `d` tag (same crawler key, re-signed); names, status, `btc` and `btc_src` are unchanged.

**BTC Map first 50 (2026-11-30):** 50 BTC Map `shop=*` hosts (robots, then ToS, then public pages) were appended with an assigned status: 32 `crawled`, 16 `error`, 2 `agents-not-welcome` (0 `blocked-tos`). Existing rows are untouched; the appends match by `d` and 4 of the crawled hosts are `tos: ok`.

**BTC Map batch 2 (2026-12-01):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 8 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 3 (2026-12-01):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 37 `crawled`, 3 `agents-not-welcome`, 10 `error`. Existing rows are untouched; the appends match by `d`.

**Pending-queue drain (2026-11-30):** 143 pending-queue hosts (robots, then ToS, then public pages) were appended with an assigned status: 70 `crawled`, 70 `blocked-tos`, 3 `error`. Existing rows are untouched; the appends match by `d`.

**Path 2 batch 1 (2026-10-30):** `events.path2-batch1.ndjson`, 50 traditional stores (crawl + ToS + guest checkout probe up to the payment step; no orders, no accounts). Probe results merged; new field `checkout_probe.phone_required` with tag `["l","phonereq:yes|no","nip-xx"]` (5 stores required a phone number before payment). Embedded into the main map at build time; published to relay.primal.net, nos.lol and relay.damus.io.

**BTC Map batch 4 (2026-12-03):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 8 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 5 (2026-12-03):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 34 `crawled`, 1 `blocked-tos`, 2 `agents-not-welcome`, 13 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 6 (2026-12-03):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 35 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 12 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 7 (2026-12-03):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 0 `blocked-tos`, 2 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 8 (2026-12-03):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 35 `crawled`, 1 `blocked-tos`, 3 `agents-not-welcome`, 11 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 9 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 0 `blocked-tos`, 2 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 10 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 37 `crawled`, 1 `blocked-tos`, 2 `agents-not-welcome`, 10 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 11 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 38 `crawled`, 1 `blocked-tos`, 0 `agents-not-welcome`, 11 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 12 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 1 `blocked-tos`, 1 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 13 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 14 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 38 `crawled`, 1 `blocked-tos`, 1 `agents-not-welcome`, 10 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 15 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 37 `crawled`, 4 `blocked-tos`, 2 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 16 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 0 `blocked-tos`, 3 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 17 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 1 `blocked-tos`, 3 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 18 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 1 `blocked-tos`, 3 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 19 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 1 `blocked-tos`, 3 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 20 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 2 `blocked-tos`, 2 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 21 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 38 `crawled`, 2 `blocked-tos`, 2 `agents-not-welcome`, 8 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 22 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 40 `crawled`, 0 `blocked-tos`, 3 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 23 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 1 `blocked-tos`, 2 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 24 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 44 `crawled`, 1 `blocked-tos`, 1 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 25 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 44 `crawled`, 0 `blocked-tos`, 3 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 26 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 45 `crawled`, 2 `blocked-tos`, 0 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 27 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 37 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 10 `error`. Existing rows are untouched; the appends match by `d`.


**BTC Map batch 28 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 1 `blocked-tos`, 6 `agents-not-welcome`, 1 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 29 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 43 `crawled`, 3 `blocked-tos`, 1 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 30 (2026-12-04):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 35 `crawled`, 2 `blocked-tos`, 2 `agents-not-welcome`, 11 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 31 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 40 `crawled`, 6 `blocked-tos`, 2 `agents-not-welcome`, 2 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 32 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 37 `crawled`, 5 `blocked-tos`, 3 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 33 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 1 `blocked-tos`, 1 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 34 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 4 `blocked-tos`, 5 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 35 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 43 `crawled`, 3 `blocked-tos`, 2 `agents-not-welcome`, 2 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 36 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 3 `blocked-tos`, 1 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 37 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 43 `crawled`, 3 `blocked-tos`, 1 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 38 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 8 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 39 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 3 `blocked-tos`, 1 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 40 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 2 `blocked-tos`, 2 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 41 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 34 `crawled`, 2 `blocked-tos`, 2 `agents-not-welcome`, 12 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 42 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 42 `crawled`, 3 `blocked-tos`, 1 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 43 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 5 `blocked-tos`, 2 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 44 (2026-12-05):** 49 new BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 36 `crawled`, 3 `blocked-tos`, 5 `agents-not-welcome`, 5 `error`. `xn--chsi-lngedorf-cfbe.ch` was already on the map, so that row was not appended. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 45 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 38 `crawled`, 2 `blocked-tos`, 3 `agents-not-welcome`, 7 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 46 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 47 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 8 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 48 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 43 `crawled`, 4 `blocked-tos`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 49 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 3 `blocked-tos`, 2 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 50 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 35 `crawled`, 7 `blocked-tos`, 5 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 51 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 40 `crawled`, 3 `blocked-tos`, 2 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 52 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 4 `blocked-tos`, 1 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 53 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 44 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 54 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 41 `crawled`, 2 `blocked-tos`, 1 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.

**BTC Map batch 55 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 40 `crawled`, 3 `blocked-tos`, 2 `agents-not-welcome`, 5 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 56 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 45 `crawled`, 2 `agents-not-welcome`, 3 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 57 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 3 `blocked-tos`, 8 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 58 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 40 `crawled`, 5 `blocked-tos`, 3 `agents-not-welcome`, 2 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 59 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 2 `blocked-tos`, 3 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 60 (2026-12-05):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 39 `crawled`, 4 `blocked-tos`, 3 `agents-not-welcome`, 4 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 61 (2026-12-06):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 43 `crawled`, 5 `blocked-tos`, 2 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 62 (2026-12-06):** 50 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 37 `crawled`, 5 `blocked-tos`, 2 `agents-not-welcome`, 6 `error`. Existing rows are untouched; the appends match by `d`.
**BTC Map batch 63 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 87 `crawled`, 1 `blocked-tos`, 4 `agents-not-welcome`, 8 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.
**BTC Map batch 64 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 83 `crawled`, 3 `blocked-tos`, 1 `agents-not-welcome`, 13 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.
**BTC Map batch 65 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 88 `crawled`, 2 `blocked-tos`, 5 `agents-not-welcome`, 5 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.
**BTC Map batch 66 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 84 `crawled`, 10 `blocked-tos`, 1 `agents-not-welcome`, 5 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**BTC Map batch 67 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 85 `crawled`, 7 `blocked-tos`, 3 `agents-not-welcome`, 5 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**BTC Map batch 68 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 80 `crawled`, 3 `blocked-tos`, 3 `agents-not-welcome`, 14 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**BTC Map batch 69 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 81 `crawled`, 12 `blocked-tos`, 3 `agents-not-welcome`, 4 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**BTC Map batch 70 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 83 `crawled`, 5 `blocked-tos`, 3 `agents-not-welcome`, 9 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**BTC Map batch 71 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 83 `crawled`, 6 `blocked-tos`, 5 `agents-not-welcome`, 6 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**BTC Map batch 72 (2026-12-06):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 77 `crawled`, 1 `blocked-tos`, 5 `agents-not-welcome`, 17 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.
**BTC Map batch 73 (2026-12-07):** 100 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 89 `crawled`, 1 `blocked-tos`, 2 `agents-not-welcome`, 8 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.
**BTC Map batch 74 (2026-12-07):** 83 BTC Map `shop=*` hosts (ODbL-1.0 seed, robots then ToS then public pages) were appended with an assigned status: 71 `crawled`, 3 `blocked-tos`, 4 `agents-not-welcome`, 5 `error`. Store `name` filled from verified BTC Map seed (`name_src=btcmap-seed`). Existing rows are untouched; the appends match by `d`.

**GO 4B Tier B first 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 15 crawled, 4 error, 1 agents-not-welcome (0 blocked-tos). No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B next 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 16 crawled, 2 blocked-tos (unstoppabledomains.com, seagm.com), 2 agents-not-welcome (greencloudvps.com, time4vps.com), 0 error. virmach.com was not marked blocked-tos: the terms sentence is about a cancel button, not a ban on bots. No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B third 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 13 crawled, 1 blocked-tos (mash.com), 1 agents-not-welcome (cheapair.com), 5 error (coinsnap.com, lnpay.co, ln.pizza, satoshis.games, lnmarkets.com). bitpay.com was not marked blocked-tos: the matched sentence is about collecting email addresses, not a ban on bots. No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B fourth 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 13 crawled, 3 blocked-tos (billfodl.com, satochip.io, casa.io), 1 agents-not-welcome (blockplate.com), 3 error (ronindojo.io, citadel.space, d-central.tech). The three blocks quote a ban on crawling or spidering. No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B fifth 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 10 crawled, 0 blocked-tos, 0 agents-not-welcome, 10 error (habla.news, podverse.fm, snort.social, iris.to, nostr.band, satellite.earth, void.cat, nostrcheck.me, highlighter.com, robosats.com). Five terms pages were read and did not ban bots (coracle.social, peachbitcoin.com, vexl.it, bullbitcoin.com, relai.app). No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B sixth 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 13 crawled, 2 blocked-tos (pocketbitcoin.com, nunchuk.io), 4 agents-not-welcome (phoenix.acinq.co, silvergoldbull.com, europeanmint.com, locktrip.com), 1 error (mempool.space). pocketbitcoin.com bans robots, spiders, and crawlers in its terms. nunchuk.io bans crawling or spidering. The four closed shops returned HTTP 403 from robots.txt. mempool.space did not load. bullionvault.com and goldbroker.com were not marked blocked-tos: the matched sentences are about their own trading automation and security tools, not a ban on bots. No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B seventh 20 (2026-12-19):** 20 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 15 crawled, 1 blocked-tos (starlabs.systems), 1 agents-not-welcome (goldshell.com), 3 error (purism.com, calyxinstitute.org, hosthatch.com). starlabs.systems bans crawling or spidering. goldshell.com returned HTTP 403 from robots.txt. purism.com refused the connection. calyxinstitute.org did not load. hosthatch.com returned HTTP 522. Eight terms pages were read and did not ban bots (destinia.com, pine64.com, tuta.com, migadu.com, forwardemail.net, purelymail.com, clouvider.com, vpsdime.com). vpsdime.com was not marked blocked-tos: the matched sentence limits how customers may use the VPS, not a ban on reading the site. No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.

**GO 4B Tier B eighth 19 (2026-12-19):** 19 hosts that were not already on the map were appended after a robots and terms pass, then one public page. Assigned status: 11 crawled, 6 blocked-tos (openrouter.ai, hyperbolic.ai, io.net, lightspark.com, jmbullion.com, sdbullion.com), 0 agents-not-welcome, 2 error (abelo.io, internet.bs). hyperbolic.ai, sdbullion.com, and jmbullion.com ban robots, spiders, or crawlers. io.net bans robots, spiders, and crawlers; the first matched sentence was only a security clause. openrouter.ai and lightspark.com ban crawlers and spiders; the first pass had not matched those sentences. ankr.com was not marked blocked-tos: the sentence limits bots that register accounts or get API keys, and the public page was readable. nosana.com was not marked blocked-tos: the scrape line is about its compute jobs. crossmint.com allows automated access where its robots.txt allows, and the home page was allowed. abelo.io refused the connection. internet.bs did not answer. No checkout probe and no order. Existing rows are untouched. These hosts are not a BTC Map extract.
