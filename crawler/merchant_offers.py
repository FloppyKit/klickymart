"""GO-KM-STEP6-MERCHANT-SELF-UPDATES: conditional fetcher for domain-hosted /.well-known/klickymart-offers.json.

Guardrails:
- Honest UA (FloppyKitMapBot), robots.txt first, no cross-domain redirects, <= 512 KiB response cap.
- Sends If-None-Match / If-Modified-Since when validators exist in state; fails closed on unsolicited 304.
- HTTP 404 or 410 immediately clears any cached override for that domain (automatic revocation when file removed).
- Canonical payload SHA-256 matches site/worker/src/merchant-offers.ts canonicalOffersPayloadHash() byte-for-byte.
"""
import copy
import hashlib
import json
import urllib.error
import urllib.request
import urllib.robotparser
from urllib.parse import urljoin, urlparse

from offers import iso, load_state, save_state
from ua import UA, UA_TOKEN

MERCHANT_OFFERS_SCHEMA = "klickymart-offers/1"
MERCHANT_OFFERS_PATH = "/.well-known/klickymart-offers.json"
MAX_MANIFEST_BYTES = 512 * 1024


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def canonical_offers_payload_hash(manifest):
    """Deterministic SHA-256 hex matching Worker canonicalOffersPayloadHash()."""
    payload = {
        "schema": manifest["schema"],
        "domain": manifest["domain"],
        "updated_at": manifest["updated_at"],
        "offers": manifest["offers"],
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _header_ci(headers, name):
    if not headers:
        return None
    target = name.lower()
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if str(k).lower() == target and v is not None and str(v).strip():
                return str(v).strip()
    return None


def _norm_host(host):
    h = (host or "").strip().lower()
    return h[4:] if h.startswith("www.") else h


def fetch_merchant_offers_manifest(domain, state=None, opener=None, rp=None, now_fn=iso):
    """Conditionally fetch https://<domain>/.well-known/klickymart-offers.json.

    Returns dict:
      { "domain", "url", "status", "manifest", "etag", "last_modified", "payload_sha256", "checked_at" }
    Statuses:
      - "updated" | "new" | "unchanged-304" | "unchanged-hash"
      - "revoked-404" | "revoked-410" (clears cached manifest from state)
      - "robots-skip" | "redirect-refused" | "too-large" | "bad-json" | "304-without-validator" | "http-<code>" | "error"
    """
    dom = _norm_host(domain)
    url = f"https://{dom}{MERCHANT_OFFERS_PATH}"
    ts = now_fn()
    prev = copy.deepcopy(state.get(url)) if isinstance(state, dict) and isinstance(state.get(url), dict) else None

    if rp is not None and not rp.can_fetch(UA_TOKEN, url):
        return {"domain": dom, "url": url, "status": "robots-skip", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    headers = {"User-Agent": UA, "Accept": "application/json"}
    has_validator = False
    if prev:
        if prev.get("etag"):
            headers["If-None-Match"] = str(prev["etag"])
            has_validator = True
        if prev.get("last_modified"):
            headers["If-Modified-Since"] = str(prev["last_modified"])
            has_validator = True

    req = urllib.request.Request(url, headers=headers)
    if opener is None:
        opener = urllib.request.build_opener(_NoRedirectHandler())

    try:
        with opener.open(req, timeout=20) as resp:
            status = getattr(resp, "status", 200)
            hdrs = dict(resp.headers.items()) if getattr(resp, "headers", None) is not None else {}
            if 300 <= status < 400:
                return {"domain": dom, "url": url, "status": "redirect-refused", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}
            raw_bytes = resp.read(MAX_MANIFEST_BYTES + 1)
    except urllib.error.HTTPError as e:
        code = e.code
        hdrs = dict(e.headers.items()) if getattr(e, "headers", None) is not None else {}
        try:
            e.close()
        except Exception:
            pass
        if code == 304:
            if prev and has_validator and isinstance(prev.get("manifest"), dict):
                entry = {
                    "etag": _header_ci(hdrs, "ETag") or prev.get("etag"),
                    "last_modified": _header_ci(hdrs, "Last-Modified") or prev.get("last_modified"),
                    "payload_sha256": prev.get("payload_sha256"),
                    "manifest": copy.deepcopy(prev["manifest"]),
                    "last_checked": ts,
                    "last_changed": prev.get("last_changed"),
                    "unchanged_streak": int(prev.get("unchanged_streak", 0)) + 1,
                }
                if isinstance(state, dict):
                    state[url] = entry
                return {"domain": dom, "url": url, "status": "unchanged-304", "manifest": copy.deepcopy(prev["manifest"]), "etag": entry["etag"], "last_modified": entry["last_modified"], "payload_sha256": entry["payload_sha256"], "checked_at": ts}
            return {"domain": dom, "url": url, "status": "304-without-validator", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}
        if code in (404, 410):
            if isinstance(state, dict) and url in state:
                del state[url]
            return {"domain": dom, "url": url, "status": f"revoked-{code}", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}
        if 300 <= code < 400:
            loc = _header_ci(hdrs, "Location") or ""
            target = _norm_host(urlparse(urljoin(url, loc)).hostname or "")
            return {"domain": dom, "url": url, "status": "redirect-refused", "redirect_target": target, "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}
        return {"domain": dom, "url": url, "status": f"http-{code}", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}
    except Exception:
        return {"domain": dom, "url": url, "status": "error", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    if len(raw_bytes) > MAX_MANIFEST_BYTES:
        return {"domain": dom, "url": url, "status": "too-large", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    try:
        manifest = json.loads(raw_bytes.decode("utf-8"))
        if not isinstance(manifest, dict) or manifest.get("schema") != MERCHANT_OFFERS_SCHEMA or _norm_host(manifest.get("domain")) != dom or not isinstance(manifest.get("offers"), list):
            raise ValueError("invalid manifest shape")
        payload_hash = canonical_offers_payload_hash(manifest)
    except Exception:
        return {"domain": dom, "url": url, "status": "bad-json", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    etag = _header_ci(hdrs, "ETag")
    last_modified = _header_ci(hdrs, "Last-Modified")
    if prev and prev.get("payload_sha256") == payload_hash and isinstance(prev.get("manifest"), dict):
        entry = {
            "etag": etag,
            "last_modified": last_modified,
            "payload_sha256": payload_hash,
            "manifest": copy.deepcopy(prev["manifest"]),
            "last_checked": ts,
            "last_changed": prev.get("last_changed"),
            "unchanged_streak": int(prev.get("unchanged_streak", 0)) + 1,
        }
        if isinstance(state, dict):
            state[url] = entry
        return {"domain": dom, "url": url, "status": "unchanged-hash", "manifest": copy.deepcopy(prev["manifest"]), "etag": etag, "last_modified": last_modified, "payload_sha256": payload_hash, "checked_at": ts}

    entry = {
        "etag": etag,
        "last_modified": last_modified,
        "payload_sha256": payload_hash,
        "manifest": copy.deepcopy(manifest),
        "last_checked": ts,
        "last_changed": ts,
        "unchanged_streak": 0,
    }
    if isinstance(state, dict):
        state[url] = entry
    return {"domain": dom, "url": url, "status": "updated" if prev else "new", "manifest": manifest, "etag": etag, "last_modified": last_modified, "payload_sha256": payload_hash, "checked_at": ts}
