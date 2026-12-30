"""Offline referee tests. No live crawl, no relay, no signing."""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import swarm_referee  # noqa: E402

PK_A = "ab" * 32
PK_B = "cd" * 32
TOKEN = "km-swarm-referee-fixture"
HUMAN = swarm_referee.HUMAN_REVIEW


def _feed(*items: dict) -> str:
    return "".join(json.dumps(item) + "\n" for item in items)


def _write_feed(path: Path, text: str) -> None:
    path.write_text(text, encoding="utf-8")


def test_processes_conflict_then_spotcheck_then_slack_and_dedupes(tmp_path, monkeypatch):
    calls = []

    def probe(domain, _out):
        calls.append(domain)
        return {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none", "urls": [f"https://{domain}/"]}

    monkeypatch.setattr(swarm_referee, "live_probe", lambda *a, **k: (_ for _ in ()).throw(AssertionError("live probe")))
    feed = tmp_path / "feed.ndjson"
    _write_feed(feed, _feed(
        {"domain": "slack.example", "bucket": "slack", "reason": "not-in-index"},
        {"domain": "spot.example", "bucket": "spotcheck", "target_pubkey": PK_A, "claimed": {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none"}},
        {"domain": "conflict.example", "bucket": "conflict", "authors": [{"pubkey": PK_A, "id": "11" * 32, "facts": {"status": "crawled", "guest": True, "co": 1}}]},
        {"domain": "slack.example", "bucket": "slack"},
        {"domain": "conflict.example", "bucket": "slack"},
    ))
    out = tmp_path / "out"
    rc = swarm_referee.main(["--feed", str(feed), "--out-dir", str(out), "--probe", "--limit", "30"], probe=probe)
    assert rc == 0
    assert calls == ["conflict.example", "spot.example", "slack.example"]
    report = json.loads((out / "referee-report.json").read_text(encoding="utf-8"))
    assert report["order"] == calls
    assert report["signed"] is False
    assert report["published"] is False
    assert report["numeric_reputation_score"] is None
    assert not (out / "proposed-trust-list-update.json").exists()


def test_agree_versus_mismatch_and_draft_only_at_threshold(tmp_path, capsys):
    pk = PK_A

    def probe(domain, _out):
        if domain == "ok.example":
            return {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none", "urls": ["https://ok.example/"], "name": "Ok"}
        if domain == "drift.example":
            return {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none", "urls": ["https://drift.example/"], "minor_drift": True}
        if domain == "bad.example":
            return {"status": "error", "guest": False, "co": 0, "first_blocker": "login-wall", "urls": ["https://bad.example/checkout"]}
        if domain == "wall.example":
            return {"status": "agents-not-welcome", "robots_disallow": True, "login_wall": False, "urls": ["https://wall.example/robots.txt"]}
        return {"unreachable": True, "status": "error", "urls": []}

    items = [
        {"domain": "ok.example", "bucket": "spotcheck", "target_pubkey": pk, "target_event_id": "aa" * 32, "claimed": {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none", "name": "Ok"}},
        {"domain": "drift.example", "bucket": "spotcheck", "target_pubkey": pk, "claimed": {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none"}},
        {"domain": "bad.example", "bucket": "conflict", "authors": [{"pubkey": pk, "id": "bb" * 32, "facts": {"status": "crawled", "guest": True, "co": 3, "first_blocker": "none"}}]},
    ]
    out = tmp_path / "one"
    report = swarm_referee.run_referee(items, probe, str(out), limit=30, probing=True)
    by_domain = {row["domain"]: row["verdict"] for row in report["items"]}
    assert by_domain["ok.example"] == "agree"
    assert by_domain["drift.example"] == "minor_drift"
    assert by_domain["bad.example"] == "factual_mismatch"
    assert report["by_pubkey"][pk]["factual_mismatches"] == 1
    assert not (out / "proposed-trust-list-update.json").exists()
    assert HUMAN not in capsys.readouterr().out
    recs = (out / "records.jsonl").read_text(encoding="utf-8")
    assert "ok.example" in recs
    assert "\"signed\": false" in recs

    severe_items = [
        {"domain": "wall.example", "bucket": "spotcheck", "target_pubkey": pk, "target_event_id": "cc" * 32, "claimed": {"status": "crawled", "guest": True, "co": 3}},
    ]
    out2 = tmp_path / "severe"
    swarm_referee.run_referee(severe_items, probe, str(out2), limit=30, trust_list=("klickymart-swarm", [pk, PK_B]), probing=True)
    captured = capsys.readouterr()
    assert captured.out.strip() == HUMAN
    draft = json.loads((out2 / "proposed-trust-list-update.json").read_text(encoding="utf-8"))
    assert draft["signed"] is False
    assert draft["published"] is False
    assert draft["kind"] == 30000
    assert "sig" not in draft
    assert draft["proposed_event"].get("sig") is None
    assert pk in draft["remove"]
    assert PK_B not in draft["remove"]
    assert ["p", PK_B] in draft["proposed_event"]["tags"]
    assert "not signed" in draft["proposed_event"]["content"]


def test_two_mismatches_draft_and_one_does_not(tmp_path, capsys):
    pk = PK_B

    def probe(domain, _out):
        return {"status": "error", "guest": False, "co": 0, "first_blocker": "login-wall", "urls": [f"https://{domain}/"]}

    one = [{"domain": "only.example", "bucket": "spotcheck", "target_pubkey": pk, "claimed": {"status": "crawled", "guest": False, "co": 3, "first_blocker": "none"}}]
    out = tmp_path / "one-miss"
    swarm_referee.run_referee(one, probe, str(out), probing=True)
    assert not (out / "proposed-trust-list-update.json").exists()
    capsys.readouterr()
    two = one + [{"domain": "second.example", "bucket": "spotcheck", "target_pubkey": pk, "claimed": {"status": "crawled", "guest": True, "co": 3, "first_blocker": "none"}}]
    out2 = tmp_path / "two-miss"
    swarm_referee.run_referee(two, probe, str(out2), probing=True)
    assert (out2 / "proposed-trust-list-update.json").exists()
    assert capsys.readouterr().out.strip() == HUMAN


def test_never_leaks_token(tmp_path, capsys, monkeypatch):
    feed = tmp_path / "feed.ndjson"
    _write_feed(feed, _feed({"domain": "slack.example", "bucket": "slack"}))
    token_file = tmp_path / "token"
    token_file.write_text(TOKEN + "\n", encoding="utf-8")
    out = tmp_path / "out"
    monkeypatch.setenv("KM_INGEST_TOKEN", TOKEN)
    monkeypatch.setattr(swarm_referee.urllib.request, "urlopen", lambda *a, **k: (_ for _ in ()).throw(AssertionError("network")))
    rc = swarm_referee.main(["--feed", str(feed), "--token-file", str(token_file), "--out-dir", str(out), "--dry-run"])
    captured = capsys.readouterr()
    assert rc == 0
    blob = captured.out + captured.err + (out / "referee-report.json").read_text(encoding="utf-8")
    assert TOKEN not in blob
    assert not (out / "records.jsonl").exists()
    raw = "raw-cli-token-should-not-echo"
    rc2 = swarm_referee.main(["--token", raw, "--feed", str(feed), "--out-dir", str(out)])
    captured2 = capsys.readouterr()
    assert rc2 == 2
    assert raw not in captured2.out and raw not in captured2.err
    assert "refusing raw token" in captured2.err


def test_dry_run_does_not_call_probe(tmp_path):
    feed = tmp_path / "feed.ndjson"
    _write_feed(feed, _feed(
        {"domain": "a.example", "bucket": "slack"},
        {"domain": "b.example", "bucket": "conflict", "authors": [{"pubkey": PK_A, "facts": {"status": "crawled", "guest": True}}]},
    ))

    def boom(*_a, **_k):
        raise AssertionError("probe should not run")

    rc = swarm_referee.main(["--feed", str(feed), "--out-dir", str(tmp_path / "dry"), "--limit", "1"], probe=boom)
    assert rc == 0
    report = json.loads((tmp_path / "dry" / "referee-report.json").read_text(encoding="utf-8"))
    assert report["mode"] == "dry-run"
    assert report["order"] == ["b.example"]
    assert report["items"][0]["verdict"] == "not_probed"


def test_unreachable_and_minor_drift_never_draft_removal(tmp_path, capsys):
    pk = PK_A

    def probe(domain, _out):
        if domain.startswith("down"):
            return {"unreachable": True, "status": "error", "urls": [], "fetch": {"home": None}}
        return {
            "status": "crawled",
            "guest": True,
            "co": 2,
            "first_blocker": "none",
            "minor_drift": True,
            "urls": [f"https://{domain}/"],
            "fetch": {"home": 200},
            "ar": [{"at": "home", "n": "title drifted"}],
        }

    items = []
    for i in range(5):
        items.append({"domain": f"down{i}.example", "bucket": "spotcheck", "target_pubkey": pk, "claimed": {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none"}})
        items.append({"domain": f"drift{i}.example", "bucket": "spotcheck", "target_pubkey": pk, "claimed": {"status": "crawled", "guest": True, "co": 2, "first_blocker": "none", "name": "A"}})
    out = tmp_path / "drift-out"
    report = swarm_referee.run_referee(items, probe, str(out), limit=30, trust_list=("swarm", [pk]), probing=True)
    assert report["by_pubkey"][pk]["factual_mismatches"] == 0
    assert report["by_pubkey"][pk]["severe"] == 0
    assert report["trust_list_drafted"] is False
    assert not (out / "proposed-trust-list-update.json").exists()
    assert HUMAN not in capsys.readouterr().out
    observed = report["items"][0]["observed"]
    assert "http_status" in observed and "robots_rule_matched" in observed and "evidence_snippet" in observed


def test_evidence_fields_from_fetch_ar_and_gate_text():
    redactor = swarm_referee._Redactor()
    redactor.add(TOKEN)
    observed = swarm_referee.probe_evidence({
        "record": {
            "fetch": {"home": 403},
            "ar": [{"at": "robots", "n": f"Disallow: / {TOKEN}"}],
        },
        "gate_refused": "https://shop.example/: robots.txt disallows",
        "checkout_note": "login wall\x00 seen",
    }, redactor)
    assert observed["http_status"] == 403
    assert observed["robots_rule_matched"].startswith("Disallow:")
    assert TOKEN not in observed["evidence_snippet"]
    assert "\x00" not in observed["evidence_snippet"]
    assert len(observed["evidence_snippet"]) <= 240
    missing = swarm_referee.probe_evidence({"unreachable": True, "status": "error"})
    assert missing == {"http_status": None, "robots_rule_matched": None, "evidence_snippet": None}


def test_lock_busy_exits_3_and_does_not_unlink(tmp_path):
    import fcntl
    feed = tmp_path / "feed.ndjson"
    _write_feed(feed, _feed({"domain": "a.example", "bucket": "slack"}))
    lock = tmp_path / "held.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        rc = swarm_referee.main(["--feed", str(feed), "--out-dir", str(tmp_path / "out"), "--lock-file", str(lock), "--dry-run"])
        assert rc == 3
        assert lock.exists()
        assert not (tmp_path / "out" / "referee-report.json").exists()
    finally:
        os.close(fd)


def test_json_stdout_is_valid_on_human_review_exit_4(tmp_path, capsys):
    pk = PK_A

    def probe(domain, _out):
        return {"status": "agents-not-welcome", "robots_disallow": True, "urls": [f"https://{domain}/robots.txt"], "fetch": {"home": 200}, "ar": [{"at": "robots", "n": "Disallow: /"}]}

    feed = tmp_path / "feed.ndjson"
    _write_feed(feed, _feed({"domain": "wall.example", "bucket": "spotcheck", "target_pubkey": pk, "claimed": {"status": "crawled", "guest": True, "co": 3}}))
    out = tmp_path / "json-out"
    rc = swarm_referee.main(["--feed", str(feed), "--out-dir", str(out), "--probe", "--json"], probe=probe)
    captured = capsys.readouterr()
    assert rc == 4
    summary = json.loads(captured.out)
    assert summary["human_review_required"] is True
    assert summary["mode"] == "probe"
    assert summary["items_processed"] == 1
    assert HUMAN in captured.err
    assert captured.out.strip().startswith("{")
    assert TOKEN not in captured.out
    report = json.loads((out / "referee-report.json").read_text(encoding="utf-8"))
    assert report["items"][0]["observed"]["robots_rule_matched"] == "Disallow: /"
    assert report["items"][0]["observed"]["http_status"] == 200


def test_module_does_not_sign_or_publish():
    src = Path(swarm_referee.__file__).read_text(encoding="utf-8")
    assert "sign_events" not in src
    assert "publish_relay" not in src
    assert "import gate" in src
    assert "import egress" in src
    assert "import checkout_probe" in src
    assert "klicky_scout" in src
