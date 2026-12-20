"""Offline tests: gate.py loads tracked data/records.ndjson and never downgrades a refusal."""
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import gate


def _lines(*rows):
    return "".join(json.dumps(r) + "\n" for r in rows)


@pytest.fixture(autouse=True)
def offline(monkeypatch, tmp_path):
    monkeypatch.setattr(gate._egress, "public_host", lambda h, resolve=None: True)
    monkeypatch.setattr(gate, "_robots_ok", lambda url: True)
    monkeypatch.setattr(gate, "O", lambda *p: os.path.join(str(tmp_path), *p))
    monkeypatch.setattr(gate, "DATA_RECORDS", str(tmp_path / "missing-records.ndjson"))
    gate.reload()
    yield
    gate.reload()


def _use_records(monkeypatch, tmp_path, text):
    path = tmp_path / "records.ndjson"
    path.write_text(text)
    monkeypatch.setattr(gate, "DATA_RECORDS", str(path))
    gate.reload()


def test_tracked_ok_loads_when_out_is_empty_and_missing_tos_is_not_a_block(monkeypatch, tmp_path):
    _use_records(monkeypatch, tmp_path, _lines(
        {"d": "WWW.Shop.Example", "status": "crawled", "tos": "ok"},
        {"d": "new.example", "status": "crawled", "tos": None},
        {"domain": "  Bare.Example  ", "status": "crawled"},
    ))
    assert not os.path.exists(os.path.join(str(tmp_path), "records.v1.jsonl"))

    ok = gate.verdict("shop.example")
    assert ok["status"] == "crawled" and ok["tos"] == "ok" and ok["src"] == "data/records.ndjson"
    assert gate.verdict("WWW.Shop.Example") == ok
    assert gate.check("https://www.shop.example/products.json") == "allowed (terms ok)"
    assert gate.check("https://shop.example/sitemap.xml") == "allowed (terms ok)"

    # Matt 2026-12-18: a missing terms verdict is not a block. Public pages stay allowed.
    fresh = gate.verdict("new.example")
    assert fresh["status"] == "crawled" and fresh["tos"] is None and fresh["src"] == "data/records.ndjson"
    assert gate.check("https://new.example/") == "allowed (terms ok)"
    assert gate.check("https://new.example/policies/terms-of-service") == "allowed (terms ok)"
    assert gate.check("https://new.example/products.json") == "allowed (terms ok)"
    assert gate.check("https://www.new.example/products/mug") == "allowed (terms ok)"

    bare = gate.verdict("bare.example")
    assert bare["tos"] is None and bare["status"] == "crawled"
    assert gate.check("https://bare.example/products/x") == "allowed (terms ok)"


def test_tracked_refusals_are_enforced(monkeypatch, tmp_path):
    _use_records(monkeypatch, tmp_path, _lines(
        {"d": "blocked.example", "status": "blocked-tos", "tos": "bans-automation"},
        {"d": "Agents.Example", "status": "agents-not-welcome", "tos": None},
        {"d": "err.example", "status": "error", "tos": "error"},
        {"d": "bans.example", "status": "crawled", "tos": "bans-automation"},
        {"d": "unknown-tos.example", "status": "crawled", "tos": "unknown"},
    ))
    for host in ("blocked.example", "www.agents.example", "err.example", "bans.example", "unknown-tos.example"):
        with pytest.raises(gate.GateRefused):
            gate.check(f"https://{host}/")
        with pytest.raises(gate.GateRefused):
            gate.check(f"https://{host}/products/x")
    assert gate.verdict("blocked.example")["src"] == "data/records.ndjson"
    assert gate.verdict("agents.example")["status"] == "agents-not-welcome"
    assert gate.verdict("err.example")["tos"] == "error"
    assert gate._is_refusal("crawled", "bans-automation") is True
    assert gate._is_refusal("crawled", "ok") is False


def test_duplicate_tracked_lines_never_downgrade_a_refusal(monkeypatch, tmp_path):
    _use_records(monkeypatch, tmp_path, _lines(
        {"d": "dup.example", "status": "blocked-tos", "tos": "bans-automation"},
        {"d": "WWW.Dup.Example", "status": "crawled", "tos": "ok"},
        {"d": "later-refuse.example", "status": "crawled", "tos": "ok"},
        {"d": "later-refuse.example", "status": "error", "tos": "error"},
    ))
    kept = gate.verdict("dup.example")
    assert kept["status"] == "blocked-tos" and kept["tos"] == "bans-automation"
    assert kept["src"] == "data/records.ndjson"
    with pytest.raises(gate.GateRefused):
        gate.check("https://dup.example/products/x")
    later = gate.verdict("later-refuse.example")
    assert later["status"] == "error" and later["tos"] == "error"


def test_local_records_and_tos_cannot_downgrade_refusal_but_blocklist_wins(monkeypatch, tmp_path):
    _use_records(monkeypatch, tmp_path, _lines(
        {"d": "blocked.example", "status": "blocked-tos", "tos": None},
        {"d": "agents.example", "status": "agents-not-welcome", "tos": "unknown"},
        {"d": "err.example", "status": "error", "tos": "error"},
        {"d": "bans.example", "status": "crawled", "tos": "bans-automation"},
        {"d": "ok-store.example", "status": "crawled", "tos": "ok"},
        {"d": "unknown-store.example", "status": "crawled", "tos": "unknown"},
        {"d": "wacaco.com", "status": "crawled", "tos": "ok"},
    ))
    rec_path = tmp_path / "records.v4.jsonl"
    rec_path.write_text(_lines(
        {"d": "blocked.example", "status": "crawled", "tos": "ok"},
        {"d": "WWW.Ok-Store.Example", "status": "error", "tos": "error"},
        {"d": "wacaco.com", "status": "crawled", "tos": "ok"},
        {"d": "only-local.example", "status": "crawled", "tos": "ok"},
    ))
    # Older local version must be ignored in favor of v4, except it still cannot clear a tracked refusal.
    (tmp_path / "records.v1.jsonl").write_text(_lines(
        {"d": "only-local.example", "status": "blocked-tos", "tos": "bans-automation"},
        {"d": "blocked.example", "status": "crawled", "tos": "ok"},
    ))
    tos_dir = tmp_path / "v9"
    tos_dir.mkdir()
    (tos_dir / "tos.jsonl").write_text(_lines(
        {"d": "blocked.example", "tos": "ok"},
        {"domain": "WWW.Agents.Example", "tos": "ok"},
        {"d": "err.example", "tos": "ok"},
        {"d": "bans.example", "tos": "ok"},
        {"d": "unknown-store.example", "tos": "ok"},
        {"d": "fresh-local.example", "tos": "bans-automation"},
        {"d": "wacaco.com", "tos": "ok"},
    ))
    gate.reload()

    blocked = gate.verdict("blocked.example")
    assert blocked["status"] == "blocked-tos" and blocked["tos"] is None
    assert blocked["src"] == "data/records.ndjson"
    agents = gate.verdict("agents.example")
    assert agents["status"] == "agents-not-welcome" and agents["tos"] == "unknown"
    err = gate.verdict("err.example")
    assert err["status"] == "error" and err["tos"] == "error"
    bans = gate.verdict("bans.example")
    assert bans["tos"] == "bans-automation" and bans["src"] == "data/records.ndjson"
    for host in ("blocked.example", "agents.example", "err.example", "bans.example"):
        with pytest.raises(gate.GateRefused):
            gate.check(f"https://{host}/products/x")

    # unknown tos may still be verified ok when status is not itself a refusal.
    upgraded = gate.verdict("unknown-store.example")
    assert upgraded["status"] == "crawled" and upgraded["tos"] == "ok"
    assert upgraded["src"].endswith(os.path.join("v9", "tos.jsonl"))
    assert gate.check("https://unknown-store.example/products/x") == "allowed (terms ok)"

    # A local refusal may replace a tracked non-refusal. Latest records file wins over an older one.
    replaced = gate.verdict("ok-store.example")
    assert replaced["status"] == "error" and replaced["tos"] == "error" and replaced["src"] == "records.v4.jsonl"
    with pytest.raises(gate.GateRefused):
        gate.check("https://ok-store.example/")
    assert gate.verdict("only-local.example")["tos"] == "ok"
    assert gate.verdict("only-local.example")["src"] == "records.v4.jsonl"

    # tos.jsonl may still add a refusal, and the hard blocklist overrides every earlier source.
    assert gate.verdict("fresh-local.example")["tos"] == "bans-automation"
    with pytest.raises(gate.GateRefused):
        gate.check("https://fresh-local.example/")
    blocked_host = gate.verdict("www.wacaco.com")
    assert blocked_host["src"] == "gate_blocklist.json"
    assert blocked_host["status"] == "blocked-tos" and blocked_host["tos"] == "bans-automation"
    assert "why" in blocked_host
    with pytest.raises(gate.GateRefused):
        gate.check("https://wacaco.com/products/prestina")
