import type { Snapshot } from "./index-mem.js";
import type { CoreEnricher } from "./enricher.js";
export type CoreVerdict = "reachable" | "checkout-blocked" | "agents-not-welcome" | "blocked-tos" | "error" | "not-in-index";
export declare const PAY_NOT_OBSERVED = "payment methods not observed: our crawl did not read this store's payment options (for example the checkout asks for an address before showing them). An empty pay list here means unknown, not none.";
export declare function payNotObserved(raw: Record<string, unknown>): boolean;
export declare function normalizeDomainInput(input: string): string | null;
/** Portable, index-only domain check. Never triggers a live crawl. */
export declare function checkDomainCore(snap: Snapshot, input: string, origin: string, enricher?: CoreEnricher): {
    ok: true;
    body: Record<string, unknown>;
} | {
    ok: false;
    message: string;
};
