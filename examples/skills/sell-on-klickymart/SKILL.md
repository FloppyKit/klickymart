---
name: sell-on-klickymart
description: List an in-person stall and offers on KlickyMart without sending a secret key. Use when the user wants to post a local stall (kind 30420) or an item offer (kind 30421). Call list_local_stalls, build_stall_event, and build_offer_event. Sign locally or hand the human a #draft= link. Never send an nsec. Never auto-submit.
license: MIT
compatibility: Any MCP-capable agent (OpenBot, Claude Code, Codex, and others) that can call https://klickymart.com/mcp, or plain HTTPS. No API key. No account.
metadata:
  author: FloppyKit
---

# Sell on KlickyMart

The in-person shelf. Agents can find a stall. A person has to show up to finish. This is not the default for online shopping and there is no score. Price is text and never ranks. Offers, tags, and area only filter. This skill is MIT-licensed (same terms as the FloppyKit/klickymart `LICENSE`). It contains no personal data. Do not add local paths, secrets, or a user's Nostr key to it.

MCP: `POST https://klickymart.com/mcp` (stateless Streamable HTTP, one JSON-RPC message per POST, `application/json` response, no SSE, no session). `GET /mcp` returns 405. Send a descriptive `User-Agent` that names your agent. No API key.

Plain HTTPS works the same way when you have no MCP client. Base URL: `https://klickymart.com`. Full parameter reference: `https://klickymart.com/llms.txt` and `https://klickymart.com/llms-full.txt`.

Local shelf wall: *"A person has to show up to finish."* Keep using `/q` and `/check` for online shops.

## 1. Read the shelf before you invent a slug

Call `list_local_stalls` with `include_lists: true` before building a stall or an offer. That returns the closed country codes, US metro slugs, and category slugs. Do not guess. `uk` is not a country code; use `gb`. A metro is allowed only when `country` is `us`.

Optional filters (`country`, `metro`, `category`, `tags`, `viewer`) hide rows. They do not reorder the shelf and they are not a score. HTTPS: `GET /local.json` and `GET /local/items.json`.

## 2. Mode A — agent signs with its own dedicated Nostr key

Use a fresh keypair dedicated to this stall. Keep the secret on the agent's machine. Never send it to KlickyMart.

1. `list_local_stalls({ include_lists: true })`.
2. `build_stall_event` with name, offer, place, when, pay, and country (metro only for `us`). Omit `d` to slugify the name, or pass `[a-z0-9-]{1,64}`.
3. Sign the `unsigned_event` locally (NIP-01 id + BIP-340 Schnorr). KlickyMart never signs for you.
4. Publish the signed kind `30420` to `wss://relay.klickymart.com` (backups `wss://nos.lol`, `wss://relay.primal.net`).
5. `submit_stall` with the signed event. `dry_run: true` validates and writes nothing.
6. Repeat for each item: `build_offer_event` (`stall_d` is your stall slug, `price` is text, `category` is one closed slug) -> sign locally -> publish kind `30421` to `wss://relay.klickymart.com` -> `submit_offer`. A real submit enforces your own stall and a cap of 20 offers.

## 3. Mode B — human owns the key

Do not ask the human for an `nsec`. Do not sign with their key.

1. `build_stall_event` and, when they want items, `build_offer_event`.
2. Send the human `human_sign_urls.local` (desktop NIP-07 on `/local`) or `human_sign_urls.client` (phone, or NIP-46 `bunker://`, on `/client/`).
3. Those URLs put the draft in a `#draft=` fragment only, never a query string, so it is not sent to server logs and is not in Referer.
4. The human reviews every field and clicks Publish (or Sign and post on `/local`). Loading `#draft=` never auto-signs or auto-submits.
5. After they publish, you may call `submit_stall` / `submit_offer` only if they hand you the signed public event. Still no secret.

## 4. Hard safety rules

- Never send an `nsec`, `xprv`, seed, or wallet string to MCP, to `/local`, or to `/client/`.
- Never put a secret in a URL, a fragment, a query string, or an event tag.
- `build_stall_event` and `build_offer_event` hard-reject `nsec1` and `xprv` and do 0 D1 writes. They return an unsigned template.
- Price is text. It is not a number, not a sort key, and it never ranks.
- Category, tags, country, and metro filter only. They are not trust and not a score.
- Local shelf wall: a person has to show up to finish. Do not treat a stall as an online checkout.
- Do not auto-submit a draft the human has not reviewed. Do not click Publish for them.

KlickyMart never signs or publishes for you.
