/** Zero-dependency RFC 8785 (JCS) canonical JSON formatter (ECMAScript numbers + UTF-16 code-unit key order).
 *  Per RFC 8785 section 3.2.2.3, non-finite numbers (NaN, Infinity, -Infinity) are strictly rejected. */
export function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new RangeError("RFC 8785 forbids non-finite numbers");
  }
  return Object.is(value, -0) || value === 0 ? "0" : String(value);
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return canonicalNumber(value);
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
