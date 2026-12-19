/** Inert reservation for a future zkTLS / TLSNotary tag. Shape-check only.
 * Never fetches, never verifies a presentation, never moves trust_tier or selection.
 * tls_proof_verified is a constant false. No branch may set it true. */
export declare const TLS_PROOF_MAX_BYTES = 512;
export declare const TLS_PROOF_SCHEMES: readonly ["tlsn", "reclaim", "deco"];
export type TlsProofWarning = "tls_proof_duplicate" | "tls_proof_malformed" | "tls_proof_oversize" | "tls_proof_unknown_scheme";
export interface TlsProofInspection {
    present: boolean;
    well_formed: boolean;
    /** Constant. A later verifier must not flip this from this function. */
    tls_proof_verified: false;
    /** Constant. Attaching the tag is not "proof attached" and adds no weight. */
    trust_delta: 0;
    warning: TlsProofWarning | null;
}
/**
 * Pure tag check for kinds 31420 and 422. Other kinds are ignored (not an error).
 * A bad tag does not fail event verification. Callers must not fetch the locator.
 */
export declare function inspectTlsProof(tags: readonly (readonly string[])[] | undefined | null, kind?: number): TlsProofInspection;
