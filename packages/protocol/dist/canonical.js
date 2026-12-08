/** RFC 8785 (JCS) canonical JSON and SHA-256 payload hash helpers. */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { canonicalJson, canonicalNumber } from "./canonical-json.js";
export { canonicalJson, canonicalNumber };
export function canonicalOffersPayloadHash(manifest) {
    const payload = {
        schema: manifest.schema,
        domain: manifest.domain,
        updated_at: manifest.updated_at,
        offers: manifest.offers,
    };
    return bytesToHex(sha256(utf8ToBytes(canonicalJson(payload))));
}
