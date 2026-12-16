/** Shipping-rule conditions. A rule that applies only to members, loyalty programs, subscribers, promo codes, first orders,
 * students/military or signed-in accounts never applies to a guest agent, so it must not set a guest's shipping price. */
export declare const CONDITIONAL_RX: RegExp;
export type RuleLike = {
    type?: string;
    quote?: string;
    conditions?: string | null;
    region?: string | null;
    min_usd?: number | null;
};
export declare function ruleCondition(r: RuleLike): string | null;
/** Free-shipping threshold that applies to everyone in the US (unconditional free_over rule), else null. */
export declare function guestFreeMin(rules: RuleLike[] | undefined): number | null;
