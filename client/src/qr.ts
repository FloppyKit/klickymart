/** Vendored QR renderer. Payment strings are validated before they become an image. */

import qrcode from "qrcode-generator";
import { lud16ToLightning, safePaymentHref } from "./dom.js";

export function paymentQrText(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (/^https?:/i.test(s)) return null;
  if (/^lightning:/i.test(s)) {
    const href = safePaymentHref(s);
    return href && href.toLowerCase().startsWith("lightning:") ? href : null;
  }
  return lud16ToLightning(s);
}

export function lightningQrDataUrl(raw: string): string | null {
  const text = paymentQrText(raw);
  if (!text) return null;
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const url = qr.createDataURL(4, 8);
  return url.startsWith("data:image/") ? url : null;
}
