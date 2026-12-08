# Relay REQ filters (kind 31420)

KlickyMart crawl records are **Nostr kind 31420** events. Filterable facts are duplicated as NIP-32 **`l`** tags with shape `key:value` and label namespace **`L` = `klickymart`** (legacy `nip-xx` events remain readable during Phase 2 re-signing).

Replace `klickymart` with the namespace from [`nostr-kinds.ts`](../worker/src/nostr-kinds.ts) when it changes.

## Minimal REQ skeleton

```json
{
  "kinds": [31420],
  "#L": ["klickymart"],
  "#t": ["shopping"]
}
```

Add **`#l`** for one selective fact (all values are lowercase). Per NIP-01, multiple values inside the same `"#l"` array are evaluated as **OR** (not AND), so query your most selective label on the relay and filter additional labels client-side.

## Recipes by `#l` label

| Goal | `#l` filter |
|------|-------------|
| Reachable merchants | `status:crawled` |
| Blocked by ToS | `status:blocked-tos` |
| Agents not welcome | `status:agents-not-welcome` |
| Crawl error | `status:error` |
| ToS allows automation | `tos:ok` |
| ToS bans automation | `tos:bans-automation` |
| Agent access ≥ 2 | `ag:2` (also try `ag:3`) |
| BTC privacy grade 3 | `btc:3` |
| Accepts Lightning (tag) | `pay:lightning` |
| Accepts on-chain BTC (tag) | `pay:btc-onchain` |
| Guest checkout | `guest:yes` |

### Example: Lightning + guest + BTC grade 2 (AND via client-side filtering)

Query the most selective label (`pay:lightning`) on the relay, then check `status:crawled`, `guest:yes`, and `btc:2` on the returned events client-side:

```json
{
  "kinds": [31420],
  "#L": ["klickymart"],
  "#l": ["pay:lightning"]
}
```

### Example: Bitcoin-accepting (Lightning OR on-chain BTC)

Because NIP-01 evaluates multiple values inside `"#l"` as **OR**, one subscription matches either rail (then filter `status:crawled` client-side):

```json
{
  "kinds": [31420],
  "#L": ["klickymart"],
  "#l": ["pay:lightning", "pay:btc-onchain"]
}
```

## Author key

Only events signed by the KlickyMart crawler should be trusted for the official map:

- **NIP-05:** `bot@klickymart.com` → see `/.well-known/nostr.json`
- **npub:** listed in `/.well-known/klickymart.json` under `crawler.npub`

## HTTP mirror

Server-side AND filters exist on **`GET /q`** (JSON and HTML). Example:

`/q?btc=2&guest=1&pay=lightning`

See [`/docs/api`](/docs/api) and [`/openapi.json`](/openapi.json).
