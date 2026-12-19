/**
 * Optional runtime enricher hook for generated site-only datasets (probe-402, ucp-caps, agent-native).
 * Portable Community Nodes run cleanly with the empty default enricher; the Cloudflare site injects its generated lookups.
 */
export interface CoreEnricher {
    anCats?: readonly string[];
    anAltCategories?: Readonly<Record<string, readonly string[]>>;
    protocols?: readonly string[];
    anOf?: (d: string) => {
        an_cat: string;
        label?: string;
    } | null;
    railCheck?: (d: string) => {
        bolt11_no_browser: {
            verified?: unknown;
        };
    } | null;
    /** True only when our own probe-402 saw HTTP 402 on an l402 or x402 rail. Directory claims are not verified. */
    verifiedPaidRail?: (d: string) => boolean;
    anJson?: (d: string) => Record<string, unknown> | null;
    anCategories?: (d: string) => string[];
    hasProtocolForRow?: (d: string, raw: Record<string, unknown>, protocol: string) => boolean;
}
export declare const EMPTY_ENRICHER: CoreEnricher;
