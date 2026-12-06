"""GO-KM-STEP3: deterministic store name extraction and verified BTC Map seed backfill.

Never invents a store name from a domain; returns (None, None) when unknown.
Provenance values (`name_src`): "og:site_name" | "application-name" | "title" | "btcmap-seed".
"""
import html
import re

_META_PROP_FIRST = re.compile(
    r'<meta\b[^>]*\b(?:property|name)\s*=\s*(["\'])([^"\']+)\1[^>]*\bcontent\s*=\s*(["\'])([^"\']*)\3',
    re.I | re.S,
)
_META_CONTENT_FIRST = re.compile(
    r'<meta\b[^>]*\bcontent\s*=\s*(["\'])([^"\']*)\1[^>]*\b(?:property|name)\s*=\s*(["\'])([^"\']+)\3',
    re.I | re.S,
)
_TITLE_RX = re.compile(r"<title\b[^>]*>(.*?)</title>", re.I | re.S)

_GENERIC_SUFFIX_RX = re.compile(
    r"\s*(?:[|\-–—:•·]+|::)\s*(?:home(?:\s*page)?|welcome|official\s+(?:site|store|website|online\s+store)|online\s+(?:shop|store)|shop(?:\s+online)?|store|index)\s*$",
    re.I,
)

_GENERIC_EXACT = frozenset({
    "home",
    "homepage",
    "home page",
    "welcome",
    "index",
    "store",
    "shop",
    "online store",
    "online shop",
    "official site",
    "official store",
    "404",
    "not found",
    "page not found",
    "403 forbidden",
    "forbidden",
    "access denied",
    "just a moment...",
    "just a moment",
    "attention required!",
    "attention required",
    "checking your browser",
    "untitled",
    "document",
})


def _clean_text(raw, max_len=120):
    if not isinstance(raw, str):
        return None
    s = html.unescape(raw)
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        return None
    if len(s) > max_len:
        s = s[:max_len].strip()
    return s or None


def _is_generic(name):
    low = name.lower().strip(" -|:•·—–")
    if not low or low in _GENERIC_EXACT:
        return True
    if low.startswith(("just a moment", "attention required", "access denied", "404 ", "403 ", "502 ", "503 ")):
        return True
    return False


def _meta_content(html_text, target_name):
    target = target_name.lower()
    for m in _META_PROP_FIRST.finditer(html_text):
        if m.group(2).strip().lower() == target:
            val = _clean_text(m.group(4))
            if val:
                return val
    for m in _META_CONTENT_FIRST.finditer(html_text):
        if m.group(4).strip().lower() == target:
            val = _clean_text(m.group(2))
            if val:
                return val
    return None


def extract_store_name(html_text, fallback_name=None):
    """Extract a deterministic store name and its provenance `(name, name_src)`.

    Priority:
      1. `<meta property="og:site_name">` -> `"og:site_name"`
      2. `<meta name="application-name">` -> `"application-name"`
      3. Clean `<title>` (stripping generic suffixes like `" | Home"`) -> `"title"`
      4. Verified `fallback_name` (e.g. BTC Map seed name) -> `"btcmap-seed"`
      5. `(None, None)` when unknown. Never invents a name.
    """
    if isinstance(html_text, str) and html_text:
        og = _meta_content(html_text, "og:site_name")
        if og and not _is_generic(og):
            return og, "og:site_name"

        app = _meta_content(html_text, "application-name")
        if app and not _is_generic(app):
            return app, "application-name"

        tm = _TITLE_RX.search(html_text)
        if tm:
            raw_title = _clean_text(tm.group(1))
            if raw_title:
                cleaned = raw_title
                while True:
                    stripped = _GENERIC_SUFFIX_RX.sub("", cleaned).strip()
                    if stripped == cleaned or not stripped:
                        break
                    cleaned = stripped
                if cleaned and not _is_generic(cleaned):
                    return cleaned, "title"

    fb = _clean_text(fallback_name)
    if fb and not _is_generic(fb):
        return fb, "btcmap-seed"

    return None, None


def backfill_record_name(record, html_text=None, fallback_name=None):
    """Fill `name` and `name_src` on a copy of `record` only when `name` is missing/empty."""
    out = dict(record)
    if _clean_text(out.get("name")):
        return out
    name, src = extract_store_name(html_text or "", fallback_name=fallback_name)
    if name:
        out["name"] = name
        out["name_src"] = src
    return out
