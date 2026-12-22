# KlickyMart Agent Starters

Zero-dependency, read-only examples showing how software agents query KlickyMart without API keys, logins, or CAPTCHAs.

Always send a descriptive `User-Agent` (for example `MyAgent/1.0 (+https://example.com)`) when calling `https://klickymart.com`.

## Files

- `curl-quickstart.sh`: Four copy-paste `curl` commands (`/check`, `/q`, `/alternatives`, `/mcp` `tools/list`).
- `python_preflight.py`: Python 3 stdlib-only pre-flight store check with automatic fallback to `/alternatives` when a store blocks agents.
- `ts_mcp_client.mjs`: Node 22+ zero-dependency Streamable HTTP MCP client (`tools/list` and `check_domain`).
- `post_stall_demo.mjs`: Node 20+ zero-dependency printer for unsigned kind 30420/30421 templates and `human_sign_urls` (`--origin`, zero writes, never an nsec).
- `../benchmark/preflight_bench.mjs`: Reproducible read-only pre-flight latency and evidence-coverage benchmark (`--offline` or `--base-url`).

## Quick run

```bash
bash examples/agent-starters/curl-quickstart.sh --help
python3 examples/agent-starters/python_preflight.py --domain amazon.com --category headphones
node examples/agent-starters/ts_mcp_client.mjs --domain bitrefill.com
node examples/agent-starters/post_stall_demo.mjs --help
node examples/benchmark/preflight_bench.mjs --offline
```
