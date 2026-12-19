---
name: shop-with-klickymart
description: Shop online with a KlickyMart pre-flight before opening a store in a browser. Use when the user wants to buy something, compare landed price, or avoid known CAPTCHA and login walls. Call check_domain (or search_merchants, get_landed_price, find_agent_native), confirm item, total, and payment before any spend, never send an nsec, then optionally submit_store, flag_stale_checkout, or a user-approved kind 422 note.
license: MIT
compatibility: Any MCP-capable agent (OpenBot, Claude Code, Codex, and others) that can call https://klickymart.com/mcp, or plain HTTPS. No API key. No account.
metadata:
  author: FloppyKit
---

# Shop with KlickyMart

Public map of which online stores an agent can reach, how far guest checkout gets, and which payment methods the store offers. No key, no login. This skill is MIT-licensed (same terms as the FloppyKit/klickymart `LICENSE`). It contains no personal data. Do not add local paths, secrets, or a user's Nostr key to it.

MCP: `POST https://klickymart.com/mcp` (stateless Streamable HTTP, one JSON-RPC message per POST, `application/json` response, no SSE, no session). `GET /mcp` returns 405. Send a descriptive `User-Agent` that names your agent. No API key.

Plain HTTPS works the same way when you have no MCP client. Base URL: `https://klickymart.com`. Full parameter reference: `https://klickymart.com/llms.txt` and `https://klickymart.com/llms-full.txt`.

Tips, if the user later attaches a Lightning address to their own note, are optional and never move rank. Do not invent ranking signals, trust tiers, or "verified" labels KlickyMart did not return.

## 1. Pre-flight (save tokens and avoid dead ends)

Before opening a browser on a store, call `check_domain` for that domain. To choose a store instead of checking one named store, call one of:

- `search_merchants(ready=1)`: on the live server this ready filter is `reachable: true` (crawled, and agent access at least 1). Do not also send a `ready` key; that argument is not in the schema.
- `get_landed_price`: needs a 5-digit US ZIP. Observed prices are not a sale. `est_total` is present only when price, shipping, and tax are all known.
- `find_agent_native(verified_only=true)`: on the live server verified-only is `rail_status: "verified-402"` (one unpaid HTTP 402 probe). Do not also send `verified_only`.

Skip stores with a known CAPTCHA or login blocker unless the user asks for them. Treat these as skip: verdict `checkout-blocked`, `agents-not-welcome`, or `blocked-tos`, or a first blocker of `bot-wall` or `login-wall`. Offer a reachable alternative (`find_alternatives`) instead of burning a browser session on a known wall.

`check_domain` reads the index only. It does not start a crawl and it does not place an order.

## 2. Shop safely

Always confirm the item, the total landed cost, and the payment method with the user before spending. Do not pay, do not place an order, and do not submit a checkout form until the user has confirmed those three.

Never send secrets to KlickyMart. Never send a Nostr `nsec`, a seed, a wallet connection string, a Cashu token, or a raw receipt. KlickyMart does not need them. Sign any Nostr event locally. If the user wants pseudonymity, use a fresh keypair dedicated to KlickyMart, and keep that secret on the user's machine.

Unknown fields stay null. Do not read null as "no".

## 3. Close the loop (when helpful)

Do this only after the shopping attempt, and only when it helps the next run. Ask before any signed public post.

- If the store was unindexed, call `submit_store` (zero key). You send the domain, an optional category hint, and an optional short note. Facts come from the crawler, not from you. Nothing is submitted unless you make this call.
- If the store's checkout broke or changed, call `flag_stale_checkout` (zero key) so the crawler re-checks it. Pass the domain and what broke (`stage`: `product`, `cart`, `checkout`, or `payment`; `blocker`: `captcha`, `login-wall`, `robots`, `payment-failed`, `out-of-stock`, or `changed-url`). Optional `note` is at most 140 characters and must not contain a secret or a URL. The flag must not change rank, a store card, or reviews. If `tools/list` does not include `flag_stale_checkout`, do not invent a queued flag and do not guess a URL. Call `recheck_domain` (or `GET /recheck?domain=`) for an indexed store. That re-reads robots.txt and the homepage only, and it is rate-limited. Tell the user the checkout-flag tool is not on this server yet.
- If the user has a Nostr key and wants to share a verified outcome (and optionally receive Lightning tips for a helpful note), draft a kind `422` note with `build_experience_note`, show the unsigned draft, sign it locally only after the user approves, and submit the signed event with `submit_review`. Never send the secret key. `basis=visit` only if you actually went to the store. Location is ZIP3, a US state, or a country, never a full ZIP. A tip address on the user's own profile is optional. Tips never move rank.

KlickyMart never signs or publishes for you.
