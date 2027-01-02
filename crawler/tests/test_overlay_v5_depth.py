"""Unit tests for crawler/overlay_v5_depth.py (GO-KM-BEACON-4B-TOP-STORE-DEPTH)."""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
from pathlib import Path

import pytest

CRAWLER_DIR = Path(__file__).resolve().parent.parent
if str(CRAWLER_DIR) not in sys.path:
    sys.path.insert(0, str(CRAWLER_DIR))

import bip340
import overlay_v5_depth as ov
import url_redact
from nostr_tags import tags_for, tags_match_content


def _base_record(domain: str = "shop.example", **extra) -> dict:
    r = {
        "d": domain,
        "name": "Example Shop",
        "status": "crawled",
        "v": "0.3-draft",
        "ts": 1796000000,
        "tos": "ok",
        "ar": [{"c": "cap", "at": "home", "ev": f"https://{domain}/", "n": "script present"}],
        "pay": ["card"],
        "pay_online": ["card"],
        "pay_q": [{"c": "card", "neg": False, "url": f"https://{domain}/", "q": "Visa", "conf": "med", "scope": "online"}],
    }
    r.update(extra)
    return r


def _signed_ev(record: dict, seckey: bytes, created_at: int | None = None) -> dict:
    ts = int(created_at if created_at is not None else record["ts"])
    return bip340.sign_nostr_event(
        seckey=seckey,
        kind=31420,
        content=json.dumps(record, separators=(",", ":")),
        tags=tags_for(record),
        created_at=ts,
    )


def test_canonical_co_guest_scale_matches_explain_ts():
    assert ov.classify_co_guest("payment_methods", "none", 1) == (3, True, "checkout-probe")
    assert ov.classify_co_guest("payment_methods", "none", 3) == (3, True, "checkout-probe")
    assert ov.classify_co_guest("payment_methods", "none", 4) == (2, True, "checkout-probe")
    assert ov.classify_co_guest("checkout", "form-gate", 1) == (2, True, "checkout-probe")
    assert ov.classify_co_guest("after_contact", "form-gate", 2) == (2, True, "checkout-probe")
    assert ov.classify_co_guest("after_address", "form-gate", 2) == (2, True, "checkout-probe")
    assert ov.classify_co_guest("login_required", "login-wall", None) == (1, False, "checkout-probe")
    assert ov.classify_co_guest("product_blocked", "http-refusal", None) == (0, None, None)
    assert ov.classify_co_guest("home_blocked", "bot-wall", None) == (0, None, None)
    for k in (
        "network-error",
        "probe-error",
        "no-product-link",
        "no-add-to-cart",
        "no-checkout-button",
        "robots",
        "page-budget",
        "offsite",
        "unclassified",
    ):
        assert ov.classify_co_guest("home", k, None) == (None, None, None)


def test_track_a_backfill_preserves_fields_and_handles_http_refusal():
    cases = [
        ("none", "payment_methods", "paypage", 1, 3, True),
        ("form-gate", "checkout", "checkout", 1, 2, True),
        ("login-wall", "login_required", "checkout", None, 1, False),
        ("http-refusal", "product_blocked", "product", None, 0, None),
    ]
    for kind, step, stage, pages, exp_co, exp_guest in cases:
        rec = _base_record(
            domain=f"{kind}.example",
            v="0.5-draft",
            co=None,
            guest=None,
            btc="C",
            ship={"free_min_usd": 50},
            checkout_map={
                "stage": stage,
                "first_blocker": {"kind": kind, "evidence": "ev", "url": f"https://{kind}.example/c"},
                "steps": [{"n": 1, "stage": stage, "url": f"https://{kind}.example/c", "status": 200}],
                "checked_at": "2026-12-21T01:00:00Z",
                "attempts": 1,
                "method": "probe-step",
            },
            checkout_probe={"step_reached": step, "checkout_pages": pages, "ts": 1797800000},
        )
        assert ov.is_track_a_eligible(rec)
        out = ov.backfill_track_a_record(rec, max_existing_ts=1797845000, now=1797800000)
        assert out["co"] == exp_co
        assert out["guest"] is exp_guest
        if exp_guest is not None:
            assert out["guest_src"] == "checkout-probe"
        else:
            assert "guest_src" not in out
        # Preserved untouched
        assert out["checkout_map"] == rec["checkout_map"]
        assert out["ar"] == rec["ar"]
        assert out["pay"] == rec["pay"]
        assert out["ship"] == rec["ship"]
        assert out["btc"] == "C"
        assert out["ts"] == 1797845001
        assert out["fields_checked"]["checkout"] == "2026-12-21T01:00:00Z"


def test_overlay_probe_preserves_ar_redacts_urls_and_carries_last_good():
    rec = _base_record(
        domain="acme.example",
        co=2,
        guest=True,
        checkout_map={
            "stage": "checkout",
            "first_blocker": {"kind": "form-gate", "evidence": "form"},
            "checked_at": "2026-12-01T00:00:00Z",
        },
    )
    # 1. Clean payment_methods probe with sensitive query/checkout path token -> must redact
    probe_ok = {
        "d": "acme.example",
        "ts": 1798866000,
        "step_reached": "payment_methods",
        "pm_visible": "yes",
        "checkout_pages": 2,
        "guest_seen": "Guest checkout",
        "btc_offered": "yes",
        "methods": [{"c": "ln", "ev": "Pay with Lightning"}, {"c": "btc", "ev": "Bitcoin"}],
        "processors": ["btcpay"],
        "privacy": ["noacct", "selfhosted"],
        "path": [
            ["home", "https://acme.example/", 200],
            ["checkout", "https://acme.example/checkouts/cn/AbCdEfGhIjKlMnOpQrStUvWx?session_id=tok12345678901234567890", 200],
        ],
        "n": None,
    }
    out = ov.overlay_probe_record(rec, probe_ok, max_existing_ts=1798000000, now=1798866500)
    assert out["v"] == "0.5-draft"
    assert out["co"] == 3
    assert out["guest"] is True
    assert out["guest_src"] == "checkout-probe"
    assert out["ar"] == rec["ar"]
    assert "ln" in out["pay"] and "btc" in out["pay_online"]
    assert any(q["c"] == "ln" for q in out["pay_q"])
    assert not url_redact.affected(out)
    assert "AbCdEfGhIjKlMnOpQrStUvWx" not in json.dumps(out)
    assert "tok12345678901234567890" not in json.dumps(out)
    assert out["ts"] == 1798866500

    # 2. Network-error probe carries last_good forward
    probe_net = {
        "d": "acme.example",
        "ts": 1798867000,
        "step_reached": "home",
        "pm_visible": "unknown",
        "btc_offered": "unknown",
        "methods": [],
        "processors": [],
        "privacy": [],
        "path": [["home", "https://acme.example/", None]],
        "n": "TimeoutError: Timeout 15000ms exceeded",
    }
    out_net = ov.overlay_probe_record(out, probe_net, max_existing_ts=1798866500, now=1798867100)
    assert out_net["checkout_map"]["first_blocker"]["kind"] == "network-error"
    assert out_net["checkout_map"]["last_good"]["co"] == 3
    assert out_net["checkout_map"]["last_good"]["guest"] is True
    assert out_net["checkout_map"]["first_blocker"]["retry_after"]


def test_hand_protected_btc_grade_honored_on_overlay():
    today = dt.date(2027, 1, 1)
    rec = _base_record(
        domain="hand.example",
        btc="A",
        btc_src="hand",
        btc_hand_at="2026-12-15",
        btc_any=True,
    )
    probe = {
        "d": "hand.example",
        "ts": 1798866000,
        "step_reached": "payment_methods",
        "pm_visible": "yes",
        "checkout_pages": 1,
        "btc_offered": "no",
        "methods": [{"c": "card", "ev": "Visa"}],
        "processors": [],
        "privacy": [],
        "path": [["checkout", "https://hand.example/checkout", 200]],
        "n": None,
    }
    anomalies: list[dict] = []
    out = ov.overlay_probe_record(rec, probe, max_existing_ts=1796000000, now=1798866500, today=today, anomaly_sink=anomalies)
    # 90-day hand lock keeps btc == "A" and btc_src == "hand"
    assert out["btc"] == "A"
    assert out["btc_src"] == "hand"
    assert out["co"] == 3


def test_build_sign_apply_end_to_end_lockstep_parity(tmp_path: Path):
    seckey = bip340.generate_secret_bytes()
    key_file = tmp_path / "test.nsec"
    key_file.write_text(bip340.encode_nsec(seckey) + "\n", encoding="utf-8")

    rec_a = _base_record(
        domain="alpha.example",
        v="0.5-draft",
        co=None,
        guest=None,
        checkout_map={
            "stage": "paypage",
            "first_blocker": {"kind": "none", "evidence": None, "url": "https://alpha.example/pay"},
            "steps": [{"n": 1, "stage": "paypage", "url": "https://alpha.example/pay", "status": 200}],
            "checked_at": "2026-12-21T02:00:00Z",
            "attempts": 1,
            "method": "probe-step",
        },
        checkout_probe={"step_reached": "payment_methods", "checkout_pages": 2, "ts": 1797800000},
    )
    rec_b = _base_record(domain="beta.example", v="0.3-draft")
    rec_keep = _base_record(domain="gamma.example", v="0.3-draft")

    data_events = tmp_path / "events.ndjson"
    data_records = tmp_path / "records.ndjson"
    extra_events = tmp_path / "events.agent-native.ndjson"

    evs = [_signed_ev(rec_a, seckey, 1797850000), _signed_ev(rec_b, seckey, 1796000000), _signed_ev(rec_keep, seckey, 1796000000)]
    data_events.write_text("\n".join(json.dumps(e, separators=(",", ":")) for e in evs) + "\n", encoding="utf-8")
    data_records.write_text("\n".join(json.dumps(r, separators=(",", ":")) for r in (rec_a, rec_b, rec_keep)) + "\n", encoding="utf-8")
    # Extra file with newer timestamp for beta.example -> build must beat it strictly
    extra_events.write_text(json.dumps(_signed_ev(rec_b, seckey, 1799000000), separators=(",", ":")) + "\n", encoding="utf-8")

    probes_file = tmp_path / "probes.jsonl"
    probes_file.write_text(
        json.dumps(
            {
                "d": "beta.example",
                "ts": 1798866000,
                "step_reached": "login_required",
                "pm_visible": "unknown",
                "btc_offered": "unknown",
                "methods": [],
                "processors": [],
                "privacy": [],
                "path": [["checkout", "https://beta.example/login", 200]],
                "n": "login required",
            }
        )
        + "\n",
        encoding="utf-8",
    )

    out_records = tmp_path / "updated.records.jsonl"
    signed_events = tmp_path / "updated.events.jsonl"

    assert ov.main([
        "build",
        "--events", str(data_events),
        "--extra-events", str(extra_events),
        "--backfill-track-a",
        "--probes", str(probes_file),
        "--out-records", str(out_records),
        "--now", "1798866500",
    ]) == 0

    assert ov.main([
        "sign",
        "--records", str(out_records),
        "--out-events", str(signed_events),
        "--key-file", str(key_file),
    ]) == 0

    assert ov.main([
        "apply",
        "--signed-events", str(signed_events),
        "--data-events", str(data_events),
        "--data-records", str(data_records),
    ]) == 0

    final_evs = [json.loads(l) for l in data_events.read_text().splitlines() if l.strip()]
    final_recs = [json.loads(l) for l in data_records.read_text().splitlines() if l.strip()]
    assert len(final_evs) == 3 and len(final_recs) == 3
    by_d_ev = {json.loads(e["content"])["d"]: e for e in final_evs}
    by_d_rec = {r["d"]: r for r in final_recs}

    # Exact parity: data/events.ndjson holds signed envelopes, data/records.ndjson holds unsigned raw payloads
    for d in ("alpha.example", "beta.example", "gamma.example"):
        assert "sig" in by_d_ev[d] and "sig" not in by_d_rec[d]
        assert json.loads(by_d_ev[d]["content"]) == by_d_rec[d]
        ok, _ = bip340.verify_nostr_event(by_d_ev[d], expected_kind=31420)
        assert ok
        assert tags_match_content(by_d_ev[d]["tags"], by_d_rec[d])

    assert by_d_rec["alpha.example"]["co"] == 3 and by_d_rec["alpha.example"]["guest"] is True
    assert by_d_rec["beta.example"]["co"] == 1 and by_d_rec["beta.example"]["guest"] is False
    # Monotonic strictly greater than extra_events timestamp 1799000000
    assert by_d_rec["beta.example"]["ts"] == 1799000001
    assert by_d_ev["beta.example"]["created_at"] == 1799000001


def test_probe_error_does_not_overwrite_existing_checkout_map(tmp_path: Path):
    seckey = bip340.generate_secret_bytes()
    rec = _base_record(
        domain="kept.example",
        v="0.5-draft",
        co=None,
        guest=None,
        checkout_map={
            "stage": "home",
            "first_blocker": {"kind": "network-error", "evidence": "reset"},
            "checked_at": "2026-12-01T00:00:00Z",
        },
    )
    ev_file = tmp_path / "events.ndjson"
    ev_file.write_text(json.dumps(_signed_ev(rec, seckey), separators=(",", ":")) + "\n", encoding="utf-8")
    probes_file = tmp_path / "probes.jsonl"
    probes_file.write_text(
        json.dumps({"d": "kept.example", "ts": 1798866000, "step_reached": "home", "n": "error Error: Playwright internal crash"}) + "\n",
        encoding="utf-8",
    )
    updated, stats = ov.build_updated_records(ev_file, [], probes_path=probes_file, now=1798866500)
    assert updated == []
    assert stats["track_b_skipped_probe_error"] == 1
