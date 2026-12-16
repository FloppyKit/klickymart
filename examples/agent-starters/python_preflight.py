#!/usr/bin/env python3
"""Zero-dependency Python 3 pre-flight check against KlickyMart.

Checks whether a shopping agent can reach a domain via GET /check and
automatically queries GET /alternatives when the store blocks agents or
restricts automated ordering.
"""
import argparse
import json
import sys
import urllib.parse
import urllib.request

DEFAULT_UA = "KlickyPythonStarter/1.0 (+https://github.com/FloppyKit/klickymart)"


def fetch_json(url: str, ua: str, timeout: float = 10.0) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": ua, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Pre-flight a store with KlickyMart (/check + /alternatives fallback).")
    parser.add_argument("--base-url", default="https://klickymart.com", help="KlickyMart base URL (default: https://klickymart.com)")
    parser.add_argument("--domain", default="amazon.com", help="Store domain to check")
    parser.add_argument("--category", default="headphones", help="Category for /alternatives fallback")
    parser.add_argument("--zip", dest="zip_code", default="10001", help="Optional 5-digit US ZIP for tax estimate")
    parser.add_argument("--user-agent", default=DEFAULT_UA, help="Descriptive User-Agent header")
    args = parser.parse_args()

    base = args.base_url.rstrip("/")
    check_url = f"{base}/check?{urllib.parse.urlencode({'domain': args.domain, 'zip': args.zip_code})}"
    check = fetch_json(check_url, args.user_agent)

    out = {
        "domain": check.get("domain", args.domain),
        "verdict": check.get("verdict"),
        "verdict_reason": check.get("verdict_reason"),
        "guest": check.get("guest"),
        "checkout_depth": check.get("co"),
        "alternatives": [],
    }

    if check.get("verdict") in ("blocked-tos", "agents-not-welcome", "checkout-blocked", "error") or check.get("agent_ordering"):
        alt_url = f"{base}/alternatives?{urllib.parse.urlencode({'domain': args.domain, 'category': args.category, 'zip': args.zip_code})}"
        alt = fetch_json(alt_url, args.user_agent)
        rows = alt.get("items") or alt.get("alternatives") or alt.get("results") or []
        out["alternatives"] = [
            {"domain": r.get("d") or r.get("domain"), "checkout": r.get("checkout", r.get("co")), "guest": r.get("guest")}
            for r in rows[:5]
        ]

    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
