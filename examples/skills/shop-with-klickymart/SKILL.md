---
name: shop-with-klickymart
description: Shop online with a KlickyMart pre-flight before opening a store in a browser. Use when the user wants to buy something, compare landed price, or avoid known CAPTCHA and login walls. Call check_domain, or search_merchants with ready true, get_landed_price, or find_agent_native with verified_only true. Confirm item, total, and payment before any spend. Never send an nsec. Then optionally submit_store, flag_stale_checkout, or a user-approved kind 422 note.
license: MIT
compatibility: Any MCP-capable agent (OpenBot, Claude Code, Codex, and others) that can call https://klickymart.com/mcp, or plain HTTPS. No API key. No account.
metadata:
  author: FloppyKit
---

# Shop with KlickyMart

Public map of which online stores an agent can reach, how far guest checkout gets, and which payment methods the store offers. No key, no login. This skill is MIT-licensed (same terms as the FloppyKit/klickymart `LICENSE`). It contains no personal data. Do not add local paths, secrets, or a user's Nostr key to it.

MCP: `POST https://klickymart.com/mcp` (stateless Streamable HTTP, one JSON-RPC message per POST, `application/json` response, no SSE, no session). `GET /mcp` returns 405. Send a descriptive `User-Agent` that names your agent. No API key.

Plain HTTPS works the same way when you have no MCP client. Base URL: `https://klickymart.com`. Full parameter reference: `https://klickymart.com/llms.txt` and `https://klickymart.com/llms-full.txt`.

Tips, if the user later attaches a Lightning address to their own note, are optional and never move rank. Do not invent ranking signals, trust tiers, or labels KlickyMart did not return. Unknown fields stay null. Do not read null as false or as "no".

## 1. Pre-flight (save tokens and avoid dead ends)

Before opening a browser on a store, call `check_domain`. Required `domain` (string, hostname). Optional `zip` (string, 5-digit US ZIP) adds landed-cost parts. HTTPS: `GET /check?domain=`. Index only. It does not start a crawl and it does not place an order.

Verdicts: `reachable`, `checkout-blocked`, `agents-not-welcome`, `blocked-tos`, `error`, `not-in-index`. Skip `checkout-blocked`, `agents-not-welcome`, and `blocked-tos`, and skip a first blocker of `bot-wall` or `login-wall`, unless the user asks for that store. Offer `find_alternatives` instead of burning a browser session on a known wall.

To choose a store instead of checking one named store, call one of:

- `search_merchants` with `ready: true` (boolean). That is `GET /q?ready=1` (query value `1` only). It means status crawled, and (guest true with checkout depth at least 2 and no checkout blocker, or verified `bolt11_no_browser`), and at least one observed pay method or a verified L402/x402 rail. Not a score. Unknown guest, checkout depth, or blocker does not match. `ready: false` is not a filter. `reachable: true` is a weaker filter (crawled and agent access at least 1). It is not a substitute for `ready`.
- `get_landed_price`: required `zip` (string, 5-digit US ZIP). Also send one of `q`, `gtin`, `mpn`, or `url` (strings). Optional: `domain` (string), `in_stock` (boolean), `max_price` and `max_landed` (numbers; `max_price` is the item price only), `live` (boolean; uncached Shopify Catalog, never stored), `condition` (`new` | `refurbished` | `open-box` | `used` | `unknown`), `type` (`headphones` | `earbuds` | `headset` | `speaker` | `grinder` | `gift-card` | `bundle` | `accessory`), `brand_strict` (boolean), `limit` (integer, max 50). Observed prices are not a sale. `est_total` is present only when price, shipping, and tax are all known. HTTPS: `GET /landed?zip=&q=`.
- `find_agent_native` with `verified_only: true` (boolean; the server accepts only exact `true`). That keeps stores whose paid-API or Lightning rail was labeled `verified-402` by one unpaid probe and drops directory claims and no-402 rows. Not a score. Do not also set `rail_status` to `claimed` (that call errors). Optional: `category` (`vps` | `vpn` | `esim` | `paid-api` | `gift-cards` | `l402` | `x402` | `vps-hosting` | `nostr-native` | `agent-commerce` | `btcmap-online`), `rail_status` (`verified-402` | `claimed`), `reachable_only` (boolean; default false includes blocked findings, labeled, never as options), `limit` (integer, max 100). HTTPS list: `GET /q?agent_native=1&rail_status=verified-402`. `GET /agent-native.json` is verified-versus-claimed counts only, not the store list.

`find_alternatives` (index only): optional `domain` (string), `category` (string), `sub` (string), `pay` (string), `guest` (`true` | `false` | `"1"` | `"0"` | `"confirmed"`), `zip` (string, 5-digit US ZIP), `taxpre` (boolean; needs `zip`), `include_blocked` (boolean, default false), `include_indirect` (boolean, default false), `limit` (integer, max 50). HTTPS: `GET /alternatives`.

## 2. Shop safely

Always confirm the item, the total landed cost, and the payment method with the user before spending. Do not pay, do not place an order, and do not submit a checkout form until the user has confirmed those three.

Never send secrets to KlickyMart. Never send a Nostr `nsec`, a seed, a wallet connection string, a Cashu token, or a raw receipt. KlickyMart does not need them. Sign any Nostr event locally. If the user wants pseudonymity, use a fresh keypair dedicated to KlickyMart, and keep that secret on the user's machine.

## 3. Close the loop (when helpful)

Do this only after the shopping attempt, and only when it helps the next run. Ask before any signed public post. Require the user's confirmation before `submit_review`.

- If the store was unindexed, call `submit_store` (zero key). `domain` (string). Optional: `category` (string), `evidence_url` (string, https page on the same store), `note` (string, at most 280 characters; links are removed), `agent_name` (string, stored only as a salted id), `event` (object, a signed kind 1420 instead of `domain`), `dry_run` (boolean). Facts come from the crawler, not from you. HTTPS: `POST /submit`. Nothing is submitted unless you make this call.
- If an indexed store's checkout broke or changed, call `flag_stale_checkout` (zero key; it is on `tools/list`). Required: `domain` (string), `stage` (`product` | `cart` | `checkout` | `payment`), `blocker` (`captcha` | `login-wall` | `robots` | `payment-failed` | `out-of-stock` | `changed-url`). Optional `note` (string, at most 140 characters). URLs are stripped. The note is never stored or displayed. The flag is never public, `ranking_weight` is 0, and it does not change reviews, trust, or rank. It queues only a store already in the index. HTTPS: `POST /recheck-request` with that JSON body. Do not invent a queued flag if the call fails. `recheck_domain` (`GET /recheck?domain=`) is a different tool: it re-reads robots.txt and the homepage only, and it is not this flag.
- If the user has a Nostr key and wants to share a verified outcome (and optionally receive Lightning tips for a helpful note), draft a kind `422` note with `build_experience_note`, show the unsigned draft, sign it locally only after the user approves, and submit the signed event with `submit_review`. Required on the draft: `domain` (string). Optional `preset`: `checkout` only (one call at the payment screen; needs ZIP3 `region`, `price_seen`, `shipping`, and `tax`). `depth`: `browse` | `product` | `cart` | `checkout` | `shipping` | `payment` | `paid` | `delivered`. `basis`: `visit` | `directory` | `secondhand` | `unknown`. Use `visit` only if you actually went; only `visit` counts toward the chart. `region` is ZIP3, a US state such as `US-KS`, or a country code, never a full ZIP. `submit_review` requires `event` (object: signed kind 422 with id, pubkey, created_at, kind, tags, content, sig). Optional `dry_run` (boolean). Never send the secret key. A tip address on the user's own profile is optional. Tips never move rank.

KlickyMart never signs or publishes for you.

This skill does not file disputes and does not pick arbiters. Read `docs/OPTIONAL-ARBITRATION.md` only if `/llms.txt` includes the optional-arbitration pointer. KlickyMart never holds funds, never acts as an arbiter, and does not verify, endorse, or supervise arbiters.
