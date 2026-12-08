import { canonicalJson, canonicalNumber } from "./canonical-json.js";
export { canonicalJson, canonicalNumber };
export interface CanonicalOffersPayload {
    schema: string;
    domain: string;
    updated_at: string;
    offers: unknown[];
}
export declare function canonicalOffersPayloadHash(manifest: CanonicalOffersPayload): string;
