#!/usr/bin/env python3
"""Deterministic v0.5 checkout/payment depth overlay & Track A backfill for kind 31420 records.

Subcommands:
  build  --events data/events.ndjson [--extra-events PATH ...] [--backfill-track-a]
         [--probes PROBES.jsonl] --out-records OUT.jsonl [--now UNIX_TS] [--commit-ledger]
  sign   --records IN.jsonl --out-events OUT.jsonl [--key-file PATH]
  apply  --signed-events IN.jsonl --data-events data/events.ndjson --data-records data/records.ndjson

Invariants:
  - Canonical co scale (packages/core/src/explain.ts:119, crawler/build_v4.py:114-126):
      3 = payment_methods / first_blocker.kind == "none" with (checkout_pages or 1) <= 3 -> guest=True
      2 = payment_methods with checkout_pages > 3 OR checkout/after_contact/after_address/form-gate -> guest=True
      1 = login_required / login-wall -> guest=False
      0 = bot-wall / http-refusal -> guest=None (403/429/bot-wall before cart does not prove guest checkout)
      None = inconclusive or transient -> guest=None
  - Preserves existing ar (anti-robot list[{c, at, ev, n}]) untouched; agent_readiness is computed at serve time.
  - Full-record url_redact.redact() + assert not url_redact.affected(r) before emit or sign.
  - Monotonic ts / created_at = int(ts) strictly greater than any existing event across all catalog NDJSON files.
  - Reads secret key by file path only; never prints, logs, or accepts key material as a CLI value.
"""
from __future__ import annotations

import argparse
import copy
import datetime as dt
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import bip340
import checkout_parse
from kinds import KIND_SITE
from nostr_tags import tags_for, tags_match_content
import url_redact

NET_RE = re.compile(
    r"net::ERR_|TimeoutError|Timeout \d+ms|Unable to retrieve content|Target closed|ECONNRESET",
    re.I,
)
WALL_RE = re.compile(
    r"wall (px|cap!|cf|ak)|just a moment|captcha|access denied|perimeterx|akamai",
    re.I,
)
STAGE_MAP = {
    "payment_methods": "paypage",
    "after_address": "shipform",
    "after_contact": "shipform",
    "checkout": "checkout",
    "login_required": "checkout",
    "cart": "cart",
    "added_to_cart": "cart",
    "checkout_disallowed": "cart",
    "product": "product",
    "product_blocked": "product",
    "home": "home",
    "home_blocked": "home",
}
NET_RETRY_DAYS = 1
TRACK_A_BLOCKERS = frozenset({"none", "form-gate", "login-wall", "http-refusal"})
MAX_EVENTS_BYTES = 20 * 1024 * 1024

READABLE_REASONS = [
    (r"ERR_HTTP2_PROTOCOL_ERROR", "the site reset the connection (HTTP/2 protocol error)"),
    (r"ERR_CONNECTION_(RESET|CLOSED|REFUSED)", "the site closed the connection"),
    (r"ERR_NAME_NOT_RESOLVED", "the domain did not resolve (DNS)"),
    (r"ERR_TOO_MANY_REDIRECTS", "the page redirected in a loop"),
    (r"ERR_CERT|SSL", "TLS certificate error"),
    (r"ERR_ABORTED", "the page load was aborted by the site"),
    (r"Timeout \d+ms|TimeoutError|timed out", "the page did not finish loading in time"),
    (r"Target closed|Unable to retrieve content", "the browser page closed before it loaded"),
    (r"robots disallows", "robots.txt disallows the next page"),
    (r"page budget \d+ reached", "the probe hit its per-site page budget"),
    (r"no product link", "no product link found on the pages we may visit"),
    (r"no add-to-cart|click did not register", "no working add-to-cart button (or out of stock)"),
    (r"no checkout", "no checkout button found on the cart page"),
    (r"HTTP (403|429|503)", None),
    (r"captcha|just a moment|perimeterx|akamai|access denied|wall ", "a bot-check page was shown"),
]


def iso_utc(ts: int | float) -> str:
    return dt.datetime.fromtimestamp(int(ts), tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def readable_reason(raw: str | None) -> str | None:
    if not raw:
        return None
    for rx, msg in READABLE_REASONS:
        m = re.search(rx, raw, re.I)
        if m:
            return msg or f"the site answered {m.group(0)}"
    return "the probe stopped for an unclassified reason (see debug)"


def last_good_of(
    prev_map: dict[str, Any] | None,
    prev_co: int | None,
    prev_guest: bool | None,
) -> dict[str, Any] | None:
    """Carry forward the last non-network-error probe snapshot."""
    if not isinstance(prev_map, dict):
        return None
    fb = prev_map.get("first_blocker") or {}
    if isinstance(fb, dict) and fb.get("kind") == "network-error":
        return copy.deepcopy(prev_map.get("last_good"))
    return {
        "co": prev_co,
        "stage": prev_map.get("stage"),
        "guest": prev_guest,
        "checked_at": prev_map.get("checked_at"),
    }


def classify_probe(probe: dict[str, Any]) -> tuple[str, str | None]:
    """Classify checkout_probe output into canonical first_blocker kind + raw evidence."""
    st = probe.get("step_reached")
    n = (probe.get("n") or "").strip()
    if st == "payment_methods":
        return "none", None
    if st == "login_required":
        return "login-wall", n or "login required"
    if probe.get("robots_stop") or "robots disallows" in n.lower():
        return "robots", n or "robots disallows"
    if WALL_RE.search(n):
        return "bot-wall", n
    m = re.search(r"HTTP (403|429|503)", n)
    if m:
        return "http-refusal", f"HTTP {m.group(1)}"
    if NET_RE.search(n):
        return "network-error", n.split("\n")[0][:160]
    if "page budget" in n.lower():
        return "page-budget", n[:160]
    if "no product link" in n.lower():
        return "no-product-link", n
    if "no add-to-cart" in n.lower() or "click did not register" in n.lower():
        return "no-add-to-cart", n
    if "no checkout" in n.lower():
        return "no-checkout-button", n
    if "offsite" in n.lower():
        return "offsite", n[:160]
    if st in ("checkout", "after_contact", "after_address"):
        return "form-gate", n or f"stopped at {probe.get("pm_visible")}"
    if n.lower().startswith("error "):
        return "probe-error", n.split("\n")[0][:160]
    return "unclassified", n[:160] or None


def classify_co_guest(
    step_reached: str | None,
    first_blocker_kind: str | None,
    checkout_pages: int | None = None,
) -> tuple[int | None, bool | None, str | None]:
    """Return canonical (co, guest, guest_src) matching packages/core/src/explain.ts:119."""
    if step_reached == "payment_methods" or first_blocker_kind == "none":
        pages = checkout_pages if isinstance(checkout_pages, int) and checkout_pages > 0 else 1
        co = 3 if pages <= 3 else 2
        return co, True, "checkout-probe"
    if step_reached in ("checkout", "after_contact", "after_address") or first_blocker_kind == "form-gate":
        return 2, True, "checkout-probe"
    if step_reached == "login_required" or first_blocker_kind == "login-wall":
        return 1, False, "checkout-probe"
    if first_blocker_kind in ("bot-wall", "http-refusal"):
        return 0, None, None
    return None, None, None


def is_track_a_eligible(record: dict[str, Any]) -> bool:
    """True when an existing record has a conclusive checkout_map with co=None and guest=None."""
    cm = record.get("checkout_map")
    if not isinstance(cm, dict):
        return False
    if record.get("co") is not None or record.get("guest") is not None:
        return False
    fb = cm.get("first_blocker")
    kind = fb.get("kind") if isinstance(fb, dict) else None
    return kind in TRACK_A_BLOCKERS


def backfill_track_a_record(
    record: dict[str, Any],
    max_existing_ts: int,
    now: int,
) -> dict[str, Any]:
    """Deterministically backfill co/guest on an already-probed conclusive Dec 21 record.

    Preserves existing checkout_map, pay*, ship, btc, and ar completely untouched.
    """
    if not is_track_a_eligible(record):
        raise ValueError(f"record {record.get("d")!r} is not Track A eligible")

    r = copy.deepcopy(record)
    cm = r["checkout_map"]
    fb = cm.get("first_blocker") or {}
    kind = fb.get("kind")
    cp = r.get("checkout_probe") if isinstance(r.get("checkout_probe"), dict) else {}
    step_reached = cp.get("step_reached")
    if not step_reached:
        stage = cm.get("stage")
        if kind == "none" or stage == "paypage":
            step_reached = "payment_methods"
        elif kind == "login-wall":
            step_reached = "login_required"
        elif kind == "form-gate":
            step_reached = "checkout"
    checkout_pages = cp.get("checkout_pages")

    co, guest, guest_src = classify_co_guest(step_reached, kind, checkout_pages)
    if co is None:
        raise ValueError(f"Track A record {r.get("d")!r} resolved to co=None for kind={kind!r}")

    r["co"] = co
    if guest is not None:
        r["guest"] = guest
        r["guest_src"] = guest_src
    else:
        r["guest"] = None

    new_ts = max(int(now), int(max_existing_ts) + 1)
    r["ts"] = new_ts
    fc = dict(r["fields_checked"]) if isinstance(r.get("fields_checked"), dict) else {}
    fc["checkout"] = cm.get("checked_at") or iso_utc(new_ts)
    r["fields_checked"] = fc

    r = url_redact.redact(r)
    if url_redact.affected(r):
        raise ValueError(f"url_redact still affected after redaction for {r.get("d")!r}")
    return r


def _build_steps(probe: dict[str, Any]) -> list[dict[str, Any]]:
    steps: list[dict[str, Any]] = []
    for i, item in enumerate(probe.get("path") or []):
        if not isinstance(item, (list, tuple)) or not item:
            continue
        raw_stage = item[0]
        arg1 = item[1] if len(item) > 1 else None
        status = item[2] if len(item) > 2 else None
        is_url = isinstance(arg1, str) and arg1.startswith("http")
        steps.append(
            {
                "n": i + 1,
                "stage": STAGE_MAP.get(raw_stage, raw_stage),
                "url": arg1 if is_url else None,
                "action": arg1 if (arg1 and not is_url) else None,
                "status": status,
            }
        )
    st = probe.get("step_reached")
    if st:
        mapped = STAGE_MAP.get(st, st)
        if not steps or steps[-1]["stage"] != mapped:
            steps.append({"n": len(steps) + 1, "stage": mapped, "url": None, "status": None})
    return steps


def _last_http_url(probe: dict[str, Any]) -> str | None:
    for item in reversed(probe.get("path") or []):
        if isinstance(item, (list, tuple)) and len(item) > 1 and isinstance(item[1], str) and item[1].startswith("http"):
            return item[1]
    return None


def overlay_probe_record(
    record: dict[str, Any],
    probe: dict[str, Any],
    max_existing_ts: int,
    now: int,
    *,
    today: dt.date | None = None,
    anomaly_sink: list[dict[str, Any]] | None = None,
    attempts: int = 1,
) -> dict[str, Any]:
    """Overlay a fresh checkout_probe.py observation onto a canonical store record."""
    if not probe or probe.get("d") != record.get("d"):
        raise ValueError(f"probe domain mismatch: {probe.get("d")!r} != {record.get("d")!r}")

    orig_ar = copy.deepcopy(record.get("ar"))
    prev_map = copy.deepcopy(record.get("checkout_map")) if isinstance(record.get("checkout_map"), dict) else None
    prev_co = record.get("co")
    prev_guest = record.get("guest")

    merged = checkout_parse.merge(copy.deepcopy(record), probe, today=today, anomaly_sink=anomaly_sink)
    if orig_ar is not None:
        merged["ar"] = orig_ar
    elif "ar" in merged and record.get("ar") is None:
        merged["ar"] = record.get("ar")

    merged["v"] = "0.5-draft"

    kind, raw_ev = classify_probe(probe)
    ev_text = readable_reason(raw_ev) if (raw_ev and kind != "none") else None
    probe_ts = int(probe.get("ts") or now)
    checkout_url = _last_http_url(probe)

    checkout_map: dict[str, Any] = {
        "stage": STAGE_MAP.get(probe.get("step_reached")),
        "first_blocker": {
            "kind": kind,
            "evidence": ev_text,
            "debug": (raw_ev or "")[:600] or None,
            "url": checkout_url,
        },
        "steps": _build_steps(probe),
        "checked_at": iso_utc(probe_ts),
        "attempts": max(1, int(attempts)),
        "method": "probe-step",
    }
    if kind == "network-error":
        checkout_map["first_blocker"]["retry_after"] = iso_utc(probe_ts + NET_RETRY_DAYS * 86400)
        lg = last_good_of(prev_map, prev_co, prev_guest)
        if lg is not None:
            checkout_map["last_good"] = lg

    merged["checkout_map"] = checkout_map

    co, guest, guest_src = classify_co_guest(
        probe.get("step_reached"),
        kind,
        probe.get("checkout_pages"),
    )
    if kind == "network-error":
        if merged.get("co") == 0:
            merged["co"] = None
    elif co is not None:
        merged["co"] = co
        if guest is not None:
            merged["guest"] = guest
            merged["guest_src"] = guest_src
            if co in (2, 3) and isinstance(probe.get("checkout_pages"), int) and probe["checkout_pages"] > 0:
                merged["steps"] = probe["checkout_pages"]
        else:
            merged["guest"] = None
            merged.pop("guest_src", None)

    cp = dict(merged.get("checkout_probe") or {})
    cp["guest_seen"] = probe.get("guest_seen")
    cp["checkout_pages"] = probe.get("checkout_pages")
    cp["n"] = readable_reason(probe.get("n")) if (probe.get("n") and kind != "none") else (probe.get("n") or None)
    if probe.get("n"):
        cp["n_debug"] = str(probe["n"])[:600]
    merged["checkout_probe"] = cp

    # Merge observed payment methods + evidence when payment_methods screen was reached
    if probe.get("step_reached") == "payment_methods" and isinstance(probe.get("methods"), list):
        pay_set = set(merged.get("pay") or [])
        pay_online_set = set(merged.get("pay_online") or [])
        pay_q = list(merged.get("pay_q") or [])
        existing_q_keys = {
            (q.get("c"), q.get("url"), q.get("q"))
            for q in pay_q
            if isinstance(q, dict)
        }
        ev_url = checkout_url or f"https://{merged[d]}/"
        for m in probe["methods"]:
            if not isinstance(m, dict):
                continue
            code = m.get("c")
            quote = (m.get("ev") or "").strip()
            if not code or not isinstance(code, str):
                continue
            pay_set.add(code)
            pay_online_set.add(code)
            if quote:
                key = (code, ev_url, quote)
                if key not in existing_q_keys:
                    pay_q.append(
                        {
                            "c": code,
                            "neg": False,
                            "url": ev_url,
                            "q": quote[:240],
                            "conf": "high",
                            "scope": "online",
                        }
                    )
                    existing_q_keys.add(key)
        if pay_set:
            merged["pay"] = sorted(pay_set)
            merged["pay_online"] = sorted(pay_online_set)
        if pay_q:
            merged["pay_q"] = pay_q

    new_ts = max(int(now), int(max_existing_ts) + 1)
    merged["ts"] = new_ts
    fc = dict(merged["fields_checked"]) if isinstance(merged.get("fields_checked"), dict) else {}
    fc["checkout"] = iso_utc(probe_ts)
    merged["fields_checked"] = fc

    merged = url_redact.redact(merged)
    if url_redact.affected(merged):
        raise ValueError(f"url_redact still affected after redaction for {merged.get("d")!r}")
    return merged


def max_existing_timestamps(event_paths: list[Path]) -> dict[str, int]:
    """Compute max(created_at, content.ts) per domain across all provided NDJSON event files."""
    max_ts: dict[str, int] = {}
    for p in event_paths:
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            ev = json.loads(line)
            content = json.loads(ev["content"]) if isinstance(ev.get("content"), str) else ev
            d = (content.get("d") or "").strip().lower()
            if not d:
                continue
            t = max(int(ev.get("created_at") or 0), int(content.get("ts") or 0))
            if t > max_ts.get(d, 0):
                max_ts[d] = t
    return max_ts


def _probe_rank(probe: dict[str, Any]) -> tuple[int, int]:
    order = {
        "payment_methods": 6,
        "after_address": 5,
        "after_contact": 4,
        "checkout": 3,
        "login_required": 3,
        "cart": 2,
        "added_to_cart": 2,
        "product": 1,
    }
    return (order.get(probe.get("step_reached") or "", 0), int(probe.get("ts") or 0))


def load_probes_by_domain(path: Path) -> tuple[dict[str, dict[str, Any]], dict[str, int]]:
    best: dict[str, dict[str, Any]] = {}
    counts: dict[str, int] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        p = json.loads(line)
        d = (p.get("d") or "").strip().lower()
        if not d:
            continue
        p["d"] = d
        counts[d] = counts.get(d, 0) + 1
        if d not in best or _probe_rank(p) >= _probe_rank(best[d]):
            best[d] = p
    return best, counts


def build_updated_records(
    events_path: Path,
    extra_event_paths: list[Path],
    *,
    backfill_track_a: bool = False,
    probes_path: Path | None = None,
    now: int | None = None,
    today: dt.date | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    now_ts = int(now if now is not None else time.time())
    all_event_paths = [events_path, *extra_event_paths]
    max_ts_map = max_existing_timestamps(all_event_paths)

    records_by_domain: dict[str, dict[str, Any]] = {}
    domain_order: list[str] = []
    for line in events_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        ev = json.loads(line)
        r = json.loads(ev["content"])
        d = (r.get("d") or "").strip().lower()
        if d:
            if d not in records_by_domain:
                domain_order.append(d)
            records_by_domain[d] = r

    probes_by_domain: dict[str, dict[str, Any]] = {}
    probe_counts: dict[str, int] = {}
    if probes_path is not None:
        probes_by_domain, probe_counts = load_probes_by_domain(probes_path)

    updated: list[dict[str, Any]] = []
    stats = {
        "track_a_updated": 0,
        "track_b_updated": 0,
        "track_b_skipped_missing": 0,
        "track_b_skipped_non_crawled": 0,
        "track_b_skipped_probe_error": 0,
        "co_counts": {},
        "guest_counts": {},
        "hand_anomalies": 0,
    }
    anomalies: list[dict[str, Any]] = []

    for d in domain_order:
        r = records_by_domain[d]
        if d in probes_by_domain:
            if r.get("status") != "crawled" or r.get("tos") == "bans-automation":
                stats["track_b_skipped_non_crawled"] += 1
                continue
            if classify_probe(probes_by_domain[d])[0] == "probe-error" and isinstance(r.get("checkout_map"), dict):
                stats["track_b_skipped_probe_error"] += 1
                continue
            out_r = overlay_probe_record(
                r,
                probes_by_domain[d],
                max_ts_map.get(d, 0),
                now_ts,
                today=today,
                anomaly_sink=anomalies,
                attempts=probe_counts.get(d, 1),
            )
            updated.append(out_r)
            stats["track_b_updated"] += 1
        elif backfill_track_a and is_track_a_eligible(r):
            out_r = backfill_track_a_record(r, max_ts_map.get(d, 0), now_ts)
            updated.append(out_r)
            stats["track_a_updated"] += 1
        else:
            continue

        co_key = str(out_r.get("co"))
        g_key = str(out_r.get("guest"))
        stats["co_counts"][co_key] = stats["co_counts"].get(co_key, 0) + 1
        stats["guest_counts"][g_key] = stats["guest_counts"].get(g_key, 0) + 1

    for d in probes_by_domain:
        if d not in records_by_domain:
            stats["track_b_skipped_missing"] += 1

    stats["total_updated"] = len(updated)
    stats["hand_anomalies"] = len(anomalies)
    return updated, stats


def sign_records_file(
    records_path: Path,
    out_events_path: Path,
    key_file: Path,
) -> dict[str, Any]:
    """Sign raw records as kind 31420 Nostr events with created_at = int(record[ts])."""
    seckey = bip340.parse_secret_bytes(key_file.read_text(encoding="utf-8").strip())
    pubkey_hex = bip340.xonly_pubkey(seckey).hex()
    npub = bip340.encode_npub(bytes.fromhex(pubkey_hex))

    signed_lines: list[str] = []
    verified = 0
    rejected = 0

    for line in records_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        r = url_redact.redact(json.loads(line))
        if url_redact.affected(r):
            raise ValueError(f"url_redact affected before signing: {r.get("d")!r}")
        tags = tags_for(r)
        ts = int(r["ts"])
        content = json.dumps(r, separators=(",", ":"))
        ev = bip340.sign_nostr_event(
            seckey=seckey,
            kind=KIND_SITE,
            content=content,
            tags=tags,
            created_at=ts,
        )
        ok, why = bip340.verify_nostr_event(ev, expected_kind=KIND_SITE)
        if not ok or ev["pubkey"] != pubkey_hex or not tags_match_content(ev["tags"], r):
            rejected += 1
            raise ValueError(f"signature/tag verification failed for {r.get("d")!r}: {why}")
        verified += 1
        signed_lines.append(json.dumps(ev, separators=(",", ":")))

    out_events_path.parent.mkdir(parents=True, exist_ok=True)
    out_events_path.write_text("\n".join(signed_lines) + ("\n" if signed_lines else ""), encoding="utf-8")
    return {
        "signed": len(signed_lines),
        "verified": verified,
        "rejected": rejected,
        "author": npub,
    }


def apply_signed_events(
    signed_events_path: Path,
    data_events_path: Path,
    data_records_path: Path,
    *,
    max_bytes: int = MAX_EVENTS_BYTES,
) -> dict[str, Any]:
    """Overlay verified kind 31420 signed events into data/events.ndjson & raw records into data/records.ndjson."""
    updates_ev: dict[str, dict[str, Any]] = {}
    updates_rec: dict[str, dict[str, Any]] = {}
    verified = 0
    rejected = 0

    for line in signed_events_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        ev = json.loads(line)
        ok, why = bip340.verify_nostr_event(ev, expected_kind=KIND_SITE)
        if not ok:
            rejected += 1
            raise ValueError(f"BIP-340 verify failed: {why}")
        rec = json.loads(ev["content"])
        if not tags_match_content(ev["tags"], rec):
            rejected += 1
            raise ValueError(f"tags_match_content failed for {rec.get("d")!r}")
        if url_redact.affected(rec):
            rejected += 1
            raise ValueError(f"url_redact affected for {rec.get("d")!r}")
        if int(ev["created_at"]) != int(rec["ts"]):
            rejected += 1
            raise ValueError(f"created_at != ts for {rec.get("d")!r}")
        d = rec["d"]
        updates_ev[d] = ev
        updates_rec[d] = rec
        verified += 1

    # Update data/events.ndjson preserving existing domain order
    ev_out: list[str] = []
    seen_ev: set[str] = set()
    replaced_ev = 0
    for line in data_events_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        ev = json.loads(line)
        rec = json.loads(ev["content"])
        d = (rec.get("d") or "").strip().lower()
        if d in updates_ev:
            ev_out.append(json.dumps(updates_ev[d], separators=(",", ":")))
            seen_ev.add(d)
            replaced_ev += 1
        else:
            ev_out.append(line.strip())
    appended_ev = 0
    for d, ev in updates_ev.items():
        if d not in seen_ev:
            ev_out.append(json.dumps(ev, separators=(",", ":")))
            appended_ev += 1

    ev_blob = ("\n".join(ev_out) + "\n").encode("utf-8")
    if len(ev_blob) >= max_bytes:
        raise ValueError(f"data/events.ndjson size {len(ev_blob)} >= cap {max_bytes}")

    # Update data/records.ndjson with matching unsigned raw records in lockstep
    rec_out: list[str] = []
    seen_rec: set[str] = set()
    replaced_rec = 0
    for line in data_records_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        rec = json.loads(line)
        d = (rec.get("d") or "").strip().lower()
        if d in updates_rec:
            rec_out.append(json.dumps(updates_rec[d], separators=(",", ":")))
            seen_rec.add(d)
            replaced_rec += 1
        else:
            rec_out.append(line.strip())
    appended_rec = 0
    for d, rec in updates_rec.items():
        if d not in seen_rec:
            rec_out.append(json.dumps(rec, separators=(",", ":")))
            appended_rec += 1

    data_events_path.write_bytes(ev_blob)
    data_records_path.write_text("\n".join(rec_out) + "\n", encoding="utf-8")

    return {
        "verified": verified,
        "rejected": rejected,
        "events_replaced": replaced_ev,
        "events_appended": appended_ev,
        "records_replaced": replaced_rec,
        "records_appended": appended_rec,
        "events_bytes": len(ev_blob),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Deterministic v0.5 depth overlay & Track A backfill")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build", help="Build unsigned updated raw records JSONL")
    p_build.add_argument("--events", required=True, type=Path)
    p_build.add_argument("--extra-events", action="append", default=[], type=Path)
    p_build.add_argument("--backfill-track-a", action="store_true")
    p_build.add_argument("--probes", type=Path, default=None)
    p_build.add_argument("--out-records", required=True, type=Path)
    p_build.add_argument("--now", type=int, default=None)
    p_build.add_argument("--commit-ledger", action="store_true")

    p_sign = sub.add_parser("sign", help="Sign raw records JSONL into kind 31420 events")
    p_sign.add_argument("--records", required=True, type=Path)
    p_sign.add_argument("--out-events", required=True, type=Path)
    p_sign.add_argument("--key-file", type=Path, default=None)

    p_apply = sub.add_parser("apply", help="Apply verified signed events to data/events.ndjson & data/records.ndjson")
    p_apply.add_argument("--signed-events", required=True, type=Path)
    p_apply.add_argument("--data-events", required=True, type=Path)
    p_apply.add_argument("--data-records", required=True, type=Path)

    args = ap.parse_args(argv)

    if args.cmd == "build":
        def _run_build():
            return build_updated_records(
                args.events,
                list(args.extra_events),
                backfill_track_a=args.backfill_track_a,
                probes_path=args.probes,
                now=args.now,
            )

        if args.commit_ledger:
            import ledger_commit
            with ledger_commit.ledger_pass():
                updated, stats = _run_build()
        else:
            updated, stats = _run_build()

        args.out_records.parent.mkdir(parents=True, exist_ok=True)
        args.out_records.write_text(
            "\n".join(json.dumps(r, separators=(",", ":")) for r in updated) + ("\n" if updated else ""),
            encoding="utf-8",
        )
        print(json.dumps(stats, sort_keys=True))
        return 0

    if args.cmd == "sign":
        kf = args.key_file or Path(os.environ.get("KM_CRAWLER_NSEC", "/home/box/secrets/klickymart/crawler.nsec"))
        res = sign_records_file(args.records, args.out_events, kf)
        print(json.dumps(res, sort_keys=True))
        return 0 if res["rejected"] == 0 else 1

    if args.cmd == "apply":
        res = apply_signed_events(args.signed_events, args.data_events, args.data_records)
        print(json.dumps(res, sort_keys=True))
        return 0 if res["rejected"] == 0 else 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
