# Optional arbitration (ruling-only v1)

KlickyMart can display a relay-native dispute thread. It does not run an arbitration service.

KlickyMart never holds funds, never acts as an arbiter, and does not verify, endorse, or supervise arbiters. A ruling is display-only. It never changes rankings, trust tiers, or handshake records. Trust is the intersection of the two parties' own lists, checked locally. There is no KlickyMart trust oracle and no recommended arbiter.

## Kinds and the pinned tag

| Kind | Role |
| --- | --- |
| 30424 | Addressable arbiter profile (`d` = slug). v1 binding requires the profile to list `ruling-only`. |
| 1424 | Dispute filed by a party (`stage` = `escalated` or `withdrawn`). |
| 1425 | Ruling signed by the bound arbiter. A later 1425 does not replace an earlier one. |

Handshake events stay kind 420 (need) and kind 421 (fulfillment). Optional tag, exactly five elements:

`["arbiter", <pubkey>, "ruling-only", <slug>, <profile event id>]`

Both the 420 and the 421 must carry the same tag before a thread can bind. One tag is not consent. Open needs still need a directed `p` tag, an accepted 422, or a requester-signed escalation. A rejected 422 is not consent. Family and stall task boards do not use this tag.

## Why ruling-only is v1

v1 records an opinion. It does not move bitcoin, Lightning, or Cashu. Equivocation detection is deliberate: if the bound arbiter signs two rulings that disagree on verdict, split, or rail, the result is `arbiter_equivocated` and there is no canonical ruling. First-ruling-wins would let a later clock or a friendly relay order hide the contradiction. Identical copies are not a second opinion. A different rationale or evidence list is reported as `rationale_differs` even when the verdict matches.

A 1424 may embed the signed `[420, 421]` pair in a `thread` tag. That is so a NIP-09 delete or a NIP-40 expiry of the originals cannot make the dispute unverifiable. Embedding republishes those events inside the 1424. Clients must warn before they do that. The bound arbiter is the key on the verified 420/421 intersection, not an unverified `p` tag copied off a 1424.

## Local trust list

Each user keeps a NIP-51 kind 30000 follow set with `d` = `klickymart-arbiters`. It starts empty. It is not the crawler list. A key you trust to crawl stores is not automatically a key you trust to rule on disputes. The client reads that list only from the user's own settings and from relays. It does not take arbiter pubkeys from a URL, a trade 420, or listing text. A 421 must not copy an arbiter tag unless that pubkey is already on the fulfiller's own verified list, unless the fulfiller types the pubkey to confirm. A second 421 that asks for payment without that arbiter is not covered by the arbiter named on the agreed fulfillment.

Receipts, tracking numbers, and addresses do not belong on a public 1424. The public dispute carries a reason enum (`non_delivery`, `not_as_described`, `non_payment`, `other`) and, optionally, one salted 64-hex `evidence_hash`. The salt and the document go only in an encrypted NIP-17 message (kind 1059 / NIP-44) to the arbiter. If the signer cannot encrypt, the client does not fall back to plaintext.

## What v2 is not

A future v2 may describe external escrow rails that wallets build and broadcast themselves. KlickyMart never holds funds. A Cashu mint is a custodian of any token it issues. A 2-of-3 lock means any two of the three keys can move the funds, with or without a ruling. Lightning hold invoices expire and do not fit multi-day shipping. A kind 1425 ruling alone never moves funds. v2 is not implemented here.

KlickyMart never holds funds, never acts as an arbiter, and does not verify, endorse, or supervise arbiters.
