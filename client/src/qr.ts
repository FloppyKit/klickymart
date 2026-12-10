/** Vendored QR renderer. Payment strings are validated before they become an image. */

import qrcode from "qrcode-generator";
import { lud16ToLightning, safePaymentHref } from "./dom.js";

export function paymentQrText(raw: string): string | null {
  const lightning = safePaymentHref(raw);
  if (lightning) return lightning;
  return lud16ToLightning(raw);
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
