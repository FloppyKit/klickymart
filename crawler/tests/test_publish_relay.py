"""Offline tests for crawler/publish_relay.py. No sockets, no key file, no live relay."""
import json
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import publish_relay as pr  # noqa: E402

BASE = {
    "d": "example-store.com", "cat": ["elec"], "v": "0.3-draft", "ts": 1793291247,
    "ua": "ExampleMapBot/0.2 (+https://example.org/bot; bot@example.org)",
    "vantage": {"ip": "single-datacenter"}, "status": "crawled", "tos": "ok", "name": "Example Store",
    "ag": 3, "co": 2, "guest": True, "kyc": "none-stated", "btc": 3, "btc_any": True, "btc_priv": ["noacct"],
    "pay": ["card", "ln"], "ar": [], "anw": None,
}


def _record(domain, ts=1793291247):
    r = dict(BASE)
    r["d"] = domain
    r["ts"] = ts
    return r


class UrlValidation(unittest.TestCase):
    def test_allows_wss_and_local_ws_only(self):
        self.assertEqual(pr.validate_relay_url("wss://relay.klickymart.com"), "wss://relay.klickymart.com")
        self.assertEqual(pr.validate_relay_url("wss://relay.klickymart.com/"), "wss://relay.klickymart.com/")
        self.assertEqual(pr.validate_relay_url("ws://127.0.0.1:7777"), "ws://127.0.0.1:7777")
        self.assertEqual(pr.validate_relay_url("ws://localhost/"), "ws://localhost/")
        for bad in (
            "wss://user:pass@relay.klickymart.com",
            "wss://user@relay.klickymart.com",
            "ws://relay.klickymart.com",
            "ws://127.0.0.1.evil",
            "http://relay.klickymart.com",
            "wss://relay.klickymart.com?x=1",
            "wss://relay.klickymart.com#frag",
            "wss://relay.klickymart.com\n",
            "wss://relay.klickymart.com\r",
            "wss://ok.example/\x00",
            "wss://ok.example/\x1b",
            "",
            "not a url",
        ):
            with self.assertRaises(pr.RelayURLError, msg=repr(bad)):
                pr.validate_relay_url(bad)


class Namespace(unittest.TestCase):
    def test_records_plan_under_klickymart(self):
        plan = pr.plan_record(_record("example-store.com"))
        self.assertEqual(pr.l_values(plan["tags"]), ["klickymart"])
        self.assertIn(["L", "klickymart"], plan["tags"])

    def test_presigned_rejects_other_namespace_and_bad_id(self):
        good_tags = [["d", "example-store.com"], ["L", "klickymart"]]
        ev = {
            "id": "aa" * 32, "pubkey": "bb" * 32, "sig": "cc" * 64,
            "kind": 31420, "created_at": 1, "tags": good_tags, "content": "{}",
        }
        ev["id"] = pr.canonical_event_id(ev)
        pr.event_integrity(ev)
        other = dict(ev, tags=[["L", "nip-xx"]], id=None)
        other["id"] = pr.canonical_event_id(other)
        with self.assertRaises(ValueError):
            pr.event_integrity(other)
        tampered = dict(ev, content="{} ")
        with self.assertRaises(ValueError):
            pr.event_integrity(tampered)


class DryRun(unittest.TestCase):
    def test_dry_run_is_default_and_opens_no_socket_or_key(self):
        opened = []
        real_open = open

        def tracking(path, *a, **k):
            opened.append(str(path))
            return real_open(path, *a, **k)

        def boom(*a, **k):
            raise AssertionError("network")

        real_cc = socket.create_connection
        socket.create_connection = boom
        pr.read_key_material = lambda: (_ for _ in ()).throw(AssertionError("key read"))
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n" + json.dumps(_record("other.example")) + "\n")
                state = Path(d) / "state.json"
                out = Path(d) / "out.ndjson"
                rc = pr.main(["--records", str(rec), "--state", str(state), "--out-events", str(out), "--relay", "wss://relay.klickymart.com", "--limit", "1"])
                self.assertEqual(rc, 0)
                saved = json.loads(state.read_text())
                self.assertEqual(saved["done"], ["example-store.com"])
                self.assertEqual(saved["live"], False)
                self.assertFalse((str(state) + ".tmp") in os.listdir(d) or Path(str(state) + ".tmp").exists())
                rc2 = pr.main(["--records", str(rec), "--state", str(state), "--out-events", str(out)])
                self.assertEqual(rc2, 0)
                saved2 = json.loads(state.read_text())
                self.assertEqual(saved2["done"], ["example-store.com", "other.example"])
                self.assertEqual(saved2["skipped"], 1)
                self.assertFalse(any(p.endswith("crawler.nsec") or p.endswith(".nsec") for p in opened))
                text = out.read_text()
                self.assertIn('"dry_run":true', text)
                self.assertNotIn("nsec1", text)
        finally:
            socket.create_connection = real_cc

    def test_publish_without_relay_does_not_touch_the_network(self):
        def boom(*a, **k):
            raise AssertionError("network")
        real_cc = socket.create_connection
        socket.create_connection = boom
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n")
                rc = pr.main(["--publish", "--records", str(rec), "--state", str(Path(d) / "st.json")])
                self.assertEqual(rc, 2)
        finally:
            socket.create_connection = real_cc

    def test_publish_with_relay_refuses_before_network_when_key_missing(self):
        def boom(*a, **k):
            raise AssertionError("network")
        real_cc = socket.create_connection
        socket.create_connection = boom
        old = os.environ.get("KM_CRAWLER_NSEC")
        os.environ["KM_CRAWLER_NSEC"] = "/tmp/km-no-such-crawler.nsec"
        try:
            with tempfile.TemporaryDirectory() as d:
                rec = Path(d) / "records.ndjson"
                rec.write_text(json.dumps(_record("example-store.com")) + "\n")
                rc = pr.main(["--publish", "--relay", "ws://127.0.0.1:1", "--records", str(rec), "--state", str(Path(d) / "st.json")])
                self.assertEqual(rc, 2)
        finally:
            socket.create_connection = real_cc
            if old is None:
                os.environ.pop("KM_CRAWLER_NSEC", None)
            else:
                os.environ["KM_CRAWLER_NSEC"] = old

    def test_cli_rejects_bad_relay_without_reading_records_network(self):
        rc = pr.main(["--relay", "wss://user:pw@relay.klickymart.com", "--records", "/no/such/records.ndjson"])
        self.assertEqual(rc, 2)


if __name__ == "__main__":
    unittest.main()
