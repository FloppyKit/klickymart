"""Fails if any fetch helper can reach the network without going through gate.py."""
import ast, glob, os, sys, unittest, urllib.request
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import ua, gate  # noqa: E402  (importing ua installs the gate)

FETCH = ("urlopen", "build_opener", "OpenerDirector", "http.client", "HTTPSConnection", "HTTPConnection",
         "socket.create_connection", "import requests", "import httpx", "aiohttp", "playwright", ".goto(", "new_page", "pycurl")
GATED_IMPORTS = {"ua", "gate", "crawl", "offers"}  # crawl/offers import ua, which installs the gate

def imported(path):
    mods = set()
    with open(path) as fh:
        tree = ast.parse(fh.read())
    for n in ast.walk(tree):
        if isinstance(n, ast.Import): mods |= {a.name.split(".")[0] for a in n.names}
        elif isinstance(n, ast.ImportFrom) and n.module: mods.add(n.module.split(".")[0])
    return mods

class TestEveryFetchHelperIsGated(unittest.TestCase):
    def test_every_fetch_helper_imports_the_gate(self):
        bad = []
        for p in sorted(glob.glob(os.path.join(HERE, "*.py"))):
            name = os.path.basename(p)
            if name in ("gate.py", "test_gate.py", "egress.py", "egress_proxy.py") or name.startswith("test_"): continue  # the gate layer itself
            with open(p) as fh:
                src = fh.read()
            if not any(k in src for k in FETCH): continue
            if not (imported(p) & GATED_IMPORTS): bad.append(name)
        self.assertEqual(bad, [], f"fetch helpers that bypass gate.py: {bad}")

    def test_no_raw_socket_or_http_client_fetches(self):
        bad = []
        for p in glob.glob(os.path.join(HERE, "*.py")):
            name = os.path.basename(p)
            if name in ("gate.py", "test_gate.py", "egress_proxy.py"): continue  # egress_proxy is the pinning proxy itself
            with open(p) as fh:
                src = fh.read()
            if any(k in src for k in ("http.client", "HTTPSConnection", "socket.create_connection", "import requests", "import httpx", "aiohttp", "async_playwright")):
                bad.append(name)
        self.assertEqual(bad, [], f"unpatched fetch layer used (gate covers urllib + sync playwright only): {bad}")

    def test_urlopen_is_patched(self):
        self.assertEqual(urllib.request.OpenerDirector.open.__name__, "gated_open")

class TestVerdicts(unittest.TestCase):
    def setUp(self):
        # Every verdict check must stay offline: egress resolves before the terms verdict.
        orig = gate._egress.public_host
        gate._egress.public_host = lambda host, resolve=None: True
        self.addCleanup(setattr, gate._egress, "public_host", orig)

    def test_wacaco_is_refused_including_incident_urls(self):
        for u in ("https://www.wacaco.com/", "https://www.wacaco.com/products/prestina", "https://wacaco.com/policies/terms-of-service"):
            with self.assertRaises(gate.GateRefused): gate.check(u)
        with self.assertRaises(gate.GateRefused): urllib.request.urlopen("https://www.wacaco.com/", timeout=1)
        self.assertEqual(gate.verdict("wacaco.com")["src"], "gate_blocklist.json")

    def test_robots_txt_and_api_hosts_pass(self):
        self.assertEqual(gate.check("https://www.wacaco.com/robots.txt"), "robots.txt")
        self.assertEqual(gate.check("https://openrouter.ai/api/v1/chat/completions"), "api host")
        # Site pages are blocked-tos / bans-automation. Only a real /api/ path is the chat API.
        # Dot-segments and percent-encoded dots are not that path; they use the stored refusal.
        for u in (
            "https://openrouter.ai/",
            "https://openrouter.ai/models",
            "https://openrouter.ai/api/../models",
            "https://openrouter.ai/api/../",
            "https://openrouter.ai/api/v1/../../models",
            "https://openrouter.ai/api/%2e%2e/models",
        ):
            with self.assertRaises(gate.GateRefused, msg=u): gate.check(u)
        self.assertEqual(gate.check("https://openrouter.ai/api/v1/chat/completions"), "api host")
        with self.assertRaises(gate.GateRefused):
            gate.check("http://openrouter.ai/api/v1/chat/completions")

    def test_every_blocked_or_error_record_is_refused(self):
        import json
        recs = sorted(glob.glob(os.path.join(HERE, "out", "records.v*.jsonl")))
        if recs:
            path = max(recs, key=lambda p: int(p.rsplit("v", 1)[1].split(".")[0]))
        elif os.path.exists(gate.DATA_RECORDS):
            path = gate.DATA_RECORDS
        else:
            self.skipTest("no records on disk")
        # Egress DNS runs before the terms verdict. Prove tracked refusals offline (no live lookups).
        orig_public = gate._egress.public_host
        gate._egress.public_host = lambda h, resolve=None: True
        gate.reload()
        try:
            n = 0
            with open(path) as fh:
                for l in fh:
                    if not l.strip(): continue
                    r = json.loads(l)
                    if r.get("status") in ("blocked-tos", "error", "agents-not-welcome") or r.get("tos") in ("bans-automation", "unknown"):
                        with self.assertRaises(gate.GateRefused, msg=r["d"]): gate.check(f"https://{r['d']}/")
                        n += 1
        finally:
            gate._egress.public_host = orig_public
            gate.reload()
        self.assertGreater(n, 100)

    def test_no_terms_page_is_not_a_block(self):
        """A shop with no terms page has no terms blocker. Public pages stay allowed. Robots still apply."""
        orig_public = gate._egress.public_host
        orig_robots = gate._robots_ok
        gate._egress.public_host = lambda h, resolve=None: True
        gate._robots_ok = lambda url: True
        try:
            self.assertEqual(gate.check("https://never-seen-store.example/products/x"), "allowed (terms ok)")
        finally:
            gate._egress.public_host = orig_public
            gate._robots_ok = orig_robots
            gate.reload()

if __name__ == "__main__": unittest.main()
