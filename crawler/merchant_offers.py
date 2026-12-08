"""GO-KM-STEP6-MERCHANT-SELF-UPDATES: conditional fetcher and retry-safe Worker KV sync for /.well-known/klickymart-offers.json.

Guardrails:
- Honest UA (FloppyKitMapBot), robots.txt fetched first (fail-closed on 3xx/401/403/429/5xx/error; only 200/404/410 proceed),
  no redirects on manifest, <= 512 KiB cap.
- Sends If-None-Match / If-Modified-Since when validators exist in state; fails closed on unsolicited 304.
- HTTP 404 or 410 immediately clears any cached override for that domain, persists removal when state_path is given,
  and deletes the production Worker KV entry when sync is configured (retrying failed PUT/DELETE on subsequent crawls).
- Canonical payload SHA-256 follows RFC 8785 (JCS) number formatting and UTF-16 code-unit key ordering,
  matching site/worker/src/merchant-offers.ts byte-for-byte.
"""
import copy
from decimal import Decimal
import hashlib
import json
import math
import os
import sys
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


def canonical_number(value):
    """RFC 8785 (JCS) / ECMAScript Number::toString canonical number formatting (matches TS canonicalNumber byte-for-byte)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError(f"not a number: {type(value).__name__}")
    f = float(value)
    if not math.isfinite(f):
        raise ValueError("RFC 8785 forbids non-finite numbers")
    if f == 0.0:
        return "0"
    sign = "-" if f < 0 else ""
    d = Decimal(repr(abs(f))).normalize()
    t = d.as_tuple()
    digits = "".join(str(x) for x in t.digits)
    k = len(digits)
    n = t.exponent + k
    if k <= n <= 21:
        return sign + digits + ("0" * (n - k))
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + ("0" * (-n)) + digits
    e = n - 1
    e_sign = "+" if e >= 0 else "-"
    if k == 1:
        return f"{sign}{digits}e{e_sign}{abs(e)}"
    return f"{sign}{digits[0]}.{digits[1:]}e{e_sign}{abs(e)}"


def canonical_json(value):
    """Deterministic RFC 8785 (JCS) canonical JSON matching site/worker/src/merchant-offers.ts canonicalJson().
    Object keys are sorted by UTF-16 code unit order (RFC 8785 section 3.2.3)."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return canonical_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value.keys(), key=lambda k: k.encode("utf-16-be"))
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{canonical_json(value[k])}" for k in keys) + "}"
    return json.dumps(value, ensure_ascii=False)


def canonical_offers_payload_hash(manifest):
    """Deterministic SHA-256 hex matching Worker canonicalOffersPayloadHash() byte-for-byte."""
    payload = {
        "schema": manifest["schema"],
        "domain": manifest["domain"],
        "updated_at": manifest["updated_at"],
        "offers": manifest["offers"],
    }
    raw = canonical_json(payload)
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


def _fetch_robots_parser(dom, opener):
    """Fetch https://<dom>/robots.txt fail-closed.
    Only HTTP 200 (parsed) or HTTP 404/410 (no robots.txt) permit fetching.
    Any 3xx redirect, 401, 403, 429, 5xx, other status, or network error fails closed (returns None)."""
    robots_url = f"https://{dom}/robots.txt"
    req = urllib.request.Request(robots_url, headers={"User-Agent": UA, "Accept": "text/plain,*/*;q=0.5"})
    try:
        with opener.open(req, timeout=20) as resp:
            status = getattr(resp, "status", 200)
            body = resp.read(512 * 1024).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        code = e.code
        try:
            e.close()
        except Exception:
            pass
        if code in (404, 410):
            rp = urllib.robotparser.RobotFileParser()
            rp.parse([])
            return rp
        return None
    except Exception:
        return None

    if status in (404, 410):
        rp = urllib.robotparser.RobotFileParser()
        rp.parse([])
        return rp
    if status != 200:
        return None

    rp = urllib.robotparser.RobotFileParser()
    rp.parse(body.splitlines())
    return rp


def fetch_merchant_offers_manifest(domain, state=None, *, rp=None, opener=None, timeout=20, state_path=None):
    """Conditionally fetch https://<domain>/.well-known/klickymart-offers.json.

    If `rp` is omitted, fetches https://<domain>/robots.txt fail-closed first.
    If `state_path` is provided, loads state from disk when `state is None` and atomically persists state
    updates (including durable 404/410 removal) on every state-mutating outcome.
    Tracks `synced_hash` so `sync_merchant_offer_to_worker()` automatically retries failed PUTs on later 304/unchanged crawls.
    """
    dom = _norm_host(domain)
    url = f"https://{dom}{MERCHANT_OFFERS_PATH}"
    ts = iso()

    if state is None and state_path:
        state = load_state(state_path)

    def _persist():
        if state_path and isinstance(state, dict):
            save_state(state_path, state)

    op = opener or urllib.request.build_opener(_NoRedirectHandler())

    if rp is None:
        rp = _fetch_robots_parser(dom, op)
        if rp is None:
            return {"domain": dom, "url": url, "status": "robots-error", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    if not rp.can_fetch(UA_TOKEN, url):
        return {"domain": dom, "url": url, "status": "robots", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    prev = state.get(url) if isinstance(state, dict) else None
    headers = {
        "User-Agent": UA,
        "Accept": "application/json",
    }
    sent_validator = False
    if isinstance(prev, dict) and isinstance(prev.get("manifest"), dict):
        if prev.get("etag"):
            headers["If-None-Match"] = prev["etag"]
            sent_validator = True
        if prev.get("last_modified"):
            headers["If-Modified-Since"] = prev["last_modified"]
            sent_validator = True

    req = urllib.request.Request(url, headers=headers)
    try:
        with op.open(req, timeout=timeout) as resp:
            status_code = getattr(resp, "status", 200)
            hdrs = getattr(resp, "headers", None)
            raw_bytes = resp.read(MAX_MANIFEST_BYTES + 1)
            if status_code != 200:
                raise urllib.error.HTTPError(url, status_code, "", hdrs, None)
    except urllib.error.HTTPError as e:
        code = e.code
        hdrs = e.headers
        try:
            e.close()
        except Exception:
            pass
        if code == 304:
            if sent_validator and isinstance(prev, dict) and isinstance(prev.get("manifest"), dict):
                etag = _header_ci(hdrs, "ETag") or prev.get("etag")
                last_modified = _header_ci(hdrs, "Last-Modified") or prev.get("last_modified")
                payload_hash = prev.get("payload_sha256")
                synced_hash = prev.get("synced_hash")
                needs_sync_put = bool(payload_hash) and synced_hash != payload_hash
                entry = {
                    "etag": etag,
                    "last_modified": last_modified,
                    "payload_sha256": payload_hash,
                    "synced_hash": synced_hash,
                    "manifest": copy.deepcopy(prev["manifest"]),
                    "manifest_raw": prev.get("manifest_raw"),
                    "last_checked": ts,
                    "last_changed": prev.get("last_changed"),
                    "unchanged_streak": int(prev.get("unchanged_streak", 0)) + 1,
                }
                if isinstance(state, dict):
                    state[url] = entry
                    _persist()
                out = {
                    "domain": dom,
                    "url": url,
                    "status": "not-modified",
                    "manifest": copy.deepcopy(prev["manifest"]),
                    "etag": etag,
                    "last_modified": last_modified,
                    "payload_sha256": payload_hash,
                    "needs_sync_put": needs_sync_put,
                    "checked_at": ts,
                }
                if needs_sync_put and prev.get("manifest_raw"):
                    out["manifest_raw"] = prev["manifest_raw"]
                return out
            return {"domain": dom, "url": url, "status": "304-without-validator", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}
        if code in (404, 410):
            if isinstance(state, dict) and url in state:
                del state[url]
                _persist()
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
        raw_text = raw_bytes.decode("utf-8")
        manifest = json.loads(raw_text)
        if not isinstance(manifest, dict) or manifest.get("schema") != MERCHANT_OFFERS_SCHEMA or _norm_host(manifest.get("domain")) != dom or not isinstance(manifest.get("offers"), list):
            raise ValueError("invalid manifest shape")
        payload_hash = canonical_offers_payload_hash(manifest)
    except Exception:
        return {"domain": dom, "url": url, "status": "bad-json", "manifest": None, "etag": None, "last_modified": None, "payload_sha256": None, "checked_at": ts}

    etag = _header_ci(hdrs, "ETag")
    last_modified = _header_ci(hdrs, "Last-Modified")
    if prev and prev.get("payload_sha256") == payload_hash and isinstance(prev.get("manifest"), dict):
        synced_hash = prev.get("synced_hash")
        needs_sync_put = synced_hash != payload_hash
        entry = {
            "etag": etag,
            "last_modified": last_modified,
            "payload_sha256": payload_hash,
            "synced_hash": synced_hash,
            "manifest": copy.deepcopy(prev["manifest"]),
            "manifest_raw": raw_text,
            "last_checked": ts,
            "last_changed": prev.get("last_changed"),
            "unchanged_streak": int(prev.get("unchanged_streak", 0)) + 1,
        }
        if isinstance(state, dict):
            state[url] = entry
            _persist()
        out = {
            "domain": dom,
            "url": url,
            "status": "unchanged-hash",
            "manifest": copy.deepcopy(prev["manifest"]),
            "etag": etag,
            "last_modified": last_modified,
            "payload_sha256": payload_hash,
            "needs_sync_put": needs_sync_put,
            "checked_at": ts,
        }
        if needs_sync_put:
            out["manifest_raw"] = raw_text
        return out

    entry = {
        "etag": etag,
        "last_modified": last_modified,
        "payload_sha256": payload_hash,
        "synced_hash": None,
        "manifest": copy.deepcopy(manifest),
        "manifest_raw": raw_text,
        "last_checked": ts,
        "last_changed": ts,
        "unchanged_streak": 0,
    }
    if isinstance(state, dict):
        state[url] = entry
        _persist()
    return {
        "domain": dom,
        "url": url,
        "status": "updated" if (prev and isinstance(prev.get("manifest"), dict)) else "new",
        "manifest": manifest,
        "manifest_raw": raw_text,
        "etag": etag,
        "last_modified": last_modified,
        "payload_sha256": payload_hash,
        "needs_sync_put": True,
        "checked_at": ts,
    }


def sync_merchant_offer_to_worker(result, *, api_base, token, opener=None, timeout=15, state=None, state_path=None):
    """Push verified/revoked merchant manifest state to POST <api_base>/_ingest/merchant-offers (retry-safe).

    - status in ("new", "updated") OR (status in ("not-modified", "unchanged-hash") and result.get("needs_sync_put")):
        POST {action: "put", domain, manifest}; on success records synced_hash in state so subsequent 304s skip sync.
    - status in ("revoked-404", "revoked-410"):
        POST {action: "delete", domain}; on success deletes state[url]; on failure records pending_delete so retries continue.
    - Already-synced not-modified / unchanged-hash or fetch errors: no write needed (returns skipped).
    Never logs or returns `token`.
    """
    st = result.get("status")
    dom = result.get("domain")
    url = result.get("url")
    if not dom or not api_base or not token:
        return {"synced": False, "action": "skipped", "reason": "missing-config"}

    should_put = st in ("new", "updated") or (st in ("not-modified", "unchanged-hash") and bool(result.get("needs_sync_put")))
    if should_put:
        raw = result.get("manifest_raw")
        if not raw and isinstance(result.get("manifest"), dict):
            raw = json.dumps(result["manifest"], ensure_ascii=False)
        if not raw:
            return {"synced": False, "action": "skipped", "reason": "no-manifest"}
        payload = {"action": "put", "domain": dom, "manifest": raw}
    elif st in ("revoked-404", "revoked-410"):
        payload = {"action": "delete", "domain": dom}
    else:
        return {"synced": False, "action": "skipped", "reason": f"status-{st}"}

    endpoint = api_base.rstrip("/") + "/_ingest/merchant-offers"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=data,
        method="POST",
        headers={
            "User-Agent": UA,
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    op = opener or urllib.request.build_opener(_NoRedirectHandler())
    try:
        with op.open(req, timeout=timeout) as resp:
            code = getattr(resp, "status", 200)
            body = json.loads(resp.read(65536).decode("utf-8", "replace"))
            out = {"synced": 200 <= code < 300 and bool(body.get("ok")), "action": payload["action"], "http_status": code, "response": body}
    except urllib.error.HTTPError as e:
        code = e.code
        try:
            body = json.loads(e.read(65536).decode("utf-8", "replace"))
        except Exception:
            body = None
        try:
            e.close()
        except Exception:
            pass
        out = {"synced": False, "action": payload["action"], "http_status": code, "response": body}
    except Exception as e:
        out = {"synced": False, "action": payload["action"], "error": type(e).__name__}

    if isinstance(state, dict) and url:
        if payload["action"] == "put" and out["synced"] and isinstance(state.get(url), dict):
            state[url]["synced_hash"] = result.get("payload_sha256")
            state[url].pop("pending_delete", None)
            if state_path:
                save_state(state_path, state)
        elif payload["action"] == "delete":
            if out["synced"]:
                if url in state:
                    del state[url]
                    if state_path:
                        save_state(state_path, state)
            else:
                state[url] = {"pending_delete": True, "last_checked": result.get("checked_at") or iso()}
                if state_path:
                    save_state(state_path, state)
    return out


def run_batch(domains, *, state=None, state_path=None, opener=None, api_base=None, token=None, sync_opener=None, timeout=20):
    """Fetch manifests for `domains` with durable state and retry-safe Worker KV sync/revocation."""
    st = state if isinstance(state, dict) else (load_state(state_path) if state_path else {})
    results = []
    for dom in domains:
        res = fetch_merchant_offers_manifest(dom, state=st, opener=opener, timeout=timeout, state_path=state_path)
        if api_base and token:
            res["sync"] = sync_merchant_offer_to_worker(
                res,
                api_base=api_base,
                token=token,
                opener=sync_opener,
                timeout=timeout,
                state=st,
                state_path=state_path,
            )
        results.append(res)
    return results


if __name__ == "__main__":
    # Usage: python3 merchant_offers.py <domains.txt> [--state <state.json>] [--out <out.jsonl>] [--api-base https://klickymart.com] [--token-file <path>]
    args = sys.argv[1:]
    token_file = os.environ.get("KM_INGEST_TOKEN")

    def _pop_opt(flag, default=None):
        if flag in args:
            i = args.index(flag)
            val = args[i + 1]
            del args[i:i + 2]
            return val
        return default

    state_file = _pop_opt("--state")
    out_file = _pop_opt("--out")
    api_base = _pop_opt("--api-base")
    token_file = _pop_opt("--token-file", token_file)

    tok = None
    if api_base and token_file and os.path.exists(token_file):
        tok = open(token_file, encoding="utf-8").read().strip()

    domains = [l.strip() for l in open(args[0], encoding="utf-8") if l.strip() and not l.strip().startswith("#")]
    results = run_batch(domains, state_path=state_file, api_base=api_base, token=tok)
    out_fp = open(out_file, "w", encoding="utf-8") if out_file else sys.stdout
    try:
        for res in results:
            row = {k: v for k, v in res.items() if k != "manifest_raw"}
            out_fp.write(json.dumps(row) + "\n")
            out_fp.flush()
    finally:
        if out_fp is not sys.stdout:
            out_fp.close()
