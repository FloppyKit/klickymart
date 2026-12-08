/** Zero-dependency RFC 8785 (JCS) canonical JSON formatter (ECMAScript numbers + UTF-16 code-unit key order).
 *  Per RFC 8785 section 3.2.2.3, non-finite numbers (NaN, Infinity, -Infinity) are strictly rejected. */
export declare function canonicalNumber(value: number): string;
export declare function canonicalJson(value: unknown): string;
