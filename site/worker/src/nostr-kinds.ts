/** Nostr event kinds used by KlickyMart (single source of truth). Matt accepted these numbers on 2026-12-02. */
export const NOSTR_KIND_CRAWL_RECORD = 31420;

/** NIP-32 label namespace for crawl-record tags (unassigned NIP placeholder). */
export const NIP_CRAWL_NAMESPACE = "nip-xx";

/** Provisional handshake kinds (NIP-XX draft): need, fulfillment, acceptance. A 422 that references a 31420 record via
 * an `a` tag and carries a `rating` tag is also a merchant review. */
export const NOSTR_KIND_NEED = 420;
export const NOSTR_KIND_FULFILLMENT = 421;
export const NOSTR_KIND_ACCEPTANCE = 422;

/** Community "store suggestion" (Path 3): a regular event, one note per suggestion. 1420 is unassigned in the NIP kind
 * index (checked 2026-12-02); see NIP-DRAFT.md. Matt accepted 1420 on 2026-12-02. */
export const NOSTR_KIND_STORE_SUGGESTION = 1420;

/** Domain-claim signature (Path 3): the key named in the published proof line signs one of these, with a ["claim", ...]
 * tag. 1423 is unassigned in the NIP kind index (checked 2026-12-02). Matt accepted 1423 on 2026-12-02. */
export const NOSTR_KIND_DOMAIN_CLAIM = 1423;

/** Person-posted stall card: addressable, one per (pubkey, own slug). The route is `/local` (POST /local for a signed
 *  30420, the HTML shelf at /local, the same shelf as JSON at /local.json). Matt accepted 30420 on 2026-12-02. */
export const NOSTR_KIND_STALL = 30420;

/** Person-posted stall offer: one signed 30421 on the signer's own stored stall card (`POST /local/offer`), shown under
 *  that card on /local. It is the only use of this number: nothing is published under it. Matt accepted 30421 on
 *  2026-12-02. */
export const NOSTR_KIND_OFFER = 30421;

/** M2 endpoint binding (v9.2 §2): addressable, one per store key, fixed d tag. PROVISIONAL: v9.2 picks no number (not
 * 30078); Matt accepted 30422 on 2026-12-02 and nothing is published under it. Change here only. */
export const NOSTR_KIND_ENDPOINT_BINDING = 30422;
