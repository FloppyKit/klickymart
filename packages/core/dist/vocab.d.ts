/** The one vocabulary: every code/category list used by /q, /alternatives, /offers, MCP schemas, llms.txt and openapi.json comes from here. */
import { PAY_CODES, CAT_CODES, STATUS_VALUES } from "./codes.js";
import { V1_CATEGORIES } from "./category.js";
export declare const COARSE_CATEGORIES: readonly ["electronics", "gift-cards", "groceries", "apparel", "hardware", "books", "travel", "crypto-hardware", "other"];
export declare const SUBCATEGORIES: readonly ["audio", "computers", "phones", "tv-video", "cameras", "gaming", "wearables", "smart-home", "appliances", "networking", "accessories", "gift-cards", "wholesale", "handbags"];
export { PAY_CODES, CAT_CODES, STATUS_VALUES, V1_CATEGORIES };
export declare const PAY_GROUP_NAMES: string[];
/** Friendly names agents use -> canonical pay code. */
export declare const PAY_ALIASES: Record<string, string>;
/** Customer audit 2026-10-31 (Linkly): every pay code and friendly alias works too (card, link, stripe-link, paypal...), not only bitcoin. */
export declare const ALT_PAY_FILTERS: Record<string, string[]>;
/** What each first_blocker kind means (rendered in llms.txt and /vocab.json). */
export declare const BLOCKER_DESCRIPTIONS: Record<string, string>;
export declare const BLOCKER_KINDS: readonly ["none", "login-wall", "bot-wall", "http-refusal", "network-error", "no-product-link", "no-add-to-cart", "form-gate", "no-checkout-button", "probe-error", "robots", "unclassified"];
/** Categories accepted by /q `category`: the v1 vertical plus coarse product categories. */
export declare const Q_CATEGORIES: string[];
/** Canonicalize one pay code: aliases -> canonical; groups (bitcoin/lightning/ecash) kept as group names. */
export declare function canonPay(c: string): string;
export declare function isPayCode(c: string): boolean;
export declare function vocabulary(): {
    q_bool_filters: ("guest" | "reachable" | "ship_pre" | "ships_us" | "btc_indirect")[];
    btc_processors: ("bitpay" | "coinbase-commerce" | "confirmo" | "opennode" | "nowpayments" | "coinpayments" | "cryptomus" | "triple-a" | "coingate" | "strike" | "speed" | "zaprite-hosted" | "bitrefill-giftcard")[];
    pay_codes: ("card" | "apay" | "gpay" | "spay" | "pp" | "venmo" | "cashapp" | "zelle" | "ach" | "check" | "cod" | "gift" | "bnpl" | "ebt" | "btc" | "ln" | "lnurl" | "bolt12" | "sp" | "ark" | "cashu" | "fedi" | "liq" | "usdc" | "usdt" | "eth" | "xmr" | "ltc" | "crypto" | "oth" | "hsa" | "link")[];
    pay_aliases: Record<string, string>;
    pay_groups: string[];
    alternatives_pay: string[];
    cat_codes: ("gift" | "oth" | "gen" | "elec" | "groc" | "appr" | "home" | "beau" | "food" | "trav" | "tix" | "auto" | "pet" | "toy" | "book" | "sw" | "mkt" | "btcnative" | "sport" | "office" | "craft" | "jewel")[];
    categories: ("electronics" | "gift-cards" | "groceries" | "apparel" | "hardware" | "books" | "travel" | "crypto-hardware" | "other")[];
    q_categories: string[];
    subs: ("gift-cards" | "audio" | "computers" | "phones" | "tv-video" | "cameras" | "gaming" | "wearables" | "smart-home" | "appliances" | "networking" | "accessories" | "wholesale" | "handbags")[];
    status: ("crawled" | "blocked-tos" | "agents-not-welcome" | "error")[];
    first_blocker_kinds: ("none" | "login-wall" | "bot-wall" | "http-refusal" | "network-error" | "no-product-link" | "no-add-to-cart" | "form-gate" | "no-checkout-button" | "probe-error" | "robots" | "unclassified")[];
    first_blocker_descriptions: Record<string, string>;
};
/** /q boolean filters (0|1). Kept here so llms.txt, openapi and MCP list the same set. */
export declare const Q_BOOL_FILTERS: readonly ["guest", "reachable", "ship_pre", "ships_us", "btc_indirect"];
/** Third-party bitcoin processors: a store using one takes BTC only indirectly (btc_indirect), not natively. */
export declare const BTC_PROCESSORS: readonly ["bitpay", "coinbase-commerce", "confirmo", "opennode", "nowpayments", "coinpayments", "cryptomus", "triple-a", "coingate", "strike", "speed", "zaprite-hosted", "bitrefill-giftcard"];
