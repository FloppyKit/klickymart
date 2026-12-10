/** Safe DOM helpers. Untrusted event fields go through textContent only. */

const CTRL_RE = /[\u0000-\u001f\u007f]/;

export function safeHttpsHref(raw: unknown): string | null {
  return safeHref(raw, false);
}

export function safePaymentHref(raw: unknown): string | null {
  return safeHref(raw, true);
}

function safeHref(raw: unknown, allowLightning: boolean): string | null {
  if (typeof raw !== "string") return null;
  if (CTRL_RE.test(raw)) return null;
  const s = raw.trim();
  if (!s || s.length > 2048 || CTRL_RE.test(s) || /\s/.test(s) || s.includes("\\")) return null;
  if (!allowLightning && s.includes("@")) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol === "https:") return u.toString();
  if (allowLightning && u.protocol === "lightning:") return s;
  return null;
}

const LUD16_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}$/i;

export function lud16ToLightning(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!LUD16_RE.test(s) || CTRL_RE.test(s) || s.includes("\\") || /\s/.test(s)) return null;
  return `lightning:${s}`;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: { className?: string; text?: string; testid?: string; attrs?: Record<string, string> } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.testid) node.dataset.testid = opts.testid;
  if (opts.text !== undefined) node.textContent = opts.text;
  if (opts.attrs) {
    for (const [key, value] of Object.entries(opts.attrs)) {
      if (key.startsWith("on") || key === "innerHTML" || key === "srcdoc") continue;
      if (key === "href") {
        const href = safePaymentHref(value) ?? safeHttpsHref(value);
        if (href) node.setAttribute("href", href);
        continue;
      }
      node.setAttribute(key, value);
    }
  }
  return node;
}

export function appendText(parent: Node, text: string): Text {
  const n = document.createTextNode(text);
  parent.appendChild(n);
  return n;
}

export function renderExternalLink(href: string, label: string): HTMLAnchorElement | HTMLSpanElement {
  const safe = safeHttpsHref(href) ?? safePaymentHref(href);
  if (!safe) return el("span", { className: "km-bad-link", text: label || href });
  const a = el("a", { text: label || safe, attrs: { href: safe, rel: "nofollow noopener noreferrer" } });
  return a;
}
