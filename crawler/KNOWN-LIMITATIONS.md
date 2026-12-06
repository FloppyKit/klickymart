# Known limitations and findings (updated 2026-12-06)

## Crawl vantage history (single fixed host per campaign)
- **Oct 2026 pilots (pilot 1, pilot 2, 2026-10-29 `--force` re-run, ToS test):** ran from one cloud/datacenter IP (`vantage: {"ip":"single-datacenter",...}`). Many bot-management products (Cloudflare, Akamai, PerimeterX/HUMAN) score datacenter IPs as more suspicious than residential ones, so some blocks recorded in those runs may be caused partly by the IP rather than the user agent or the browser.
- **Dec 2026 BTC Map shop batches:** moved to the dedicated forge host. Each batch still runs from one fixed host with the honest user agent `FloppyKitMapBot` — no stealth plugins, no proxies, no IP rotation, and no retries from alternate addresses.

How we treat it:
- A block seen from this IP is recorded as a finding (`ar` entry with evidence), not worked around. It is a real result: it is what an agent running in the cloud will hit.
- No proxies, no residential IPs, no IP rotation, no retries from other addresses.
- Records should say where they were crawled from. Every record carries `vantage: {"ip":"single-datacenter",...}` (added 2026-10-29).
- Published numbers must say "from one datacenter IP" next to any block rate.

## Other limitations
- Payment scope (online vs in-store) is detected from wording and section headings only; when a page does not say, scope stays null (`pay_unscoped`).
- ToS classification is a regex over the terms page. `ok` means "no automation clause matched", not legal clearance; `null` means unknown.
- The UGC filter uses DOM class/id names and text shape. Reviews rendered with unusual markup may still get through; review-only hits on non-payment pages are low confidence.
