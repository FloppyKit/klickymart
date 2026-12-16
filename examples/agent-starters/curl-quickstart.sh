#!/usr/bin/env bash
# Zero-dependency KlickyMart curl quickstart (read-only, no API key).
set -euo pipefail

BASE_URL="${BASE_URL:-https://klickymart.com}"
UA="${USER_AGENT:-KlickyStarter/1.0 (+https://github.com/FloppyKit/klickymart)}"

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<EOF
Usage: BASE_URL=https://klickymart.com bash examples/agent-starters/curl-quickstart.sh
Runs 4 read-only KlickyMart API/MCP calls with a descriptive User-Agent.
EOF
  exit 0
fi

echo "== 1. Pre-flight check (/check) =="
curl -sS -A "$UA" "$BASE_URL/check?domain=bitrefill.com" | head -c 400; echo ""

echo "== 2. Filter reachable Lightning stores (/q) =="
curl -sS -A "$UA" "$BASE_URL/q?pay_group=lightning&reachable=1&limit=3" | head -c 400; echo ""

echo "== 3. Reachable alternatives (/alternatives) =="
curl -sS -A "$UA" "$BASE_URL/alternatives?domain=amazon.com&category=headphones&zip=10001" | head -c 400; echo ""

echo "== 4. Streamable HTTP MCP tools/list (/mcp) =="
curl -sS -A "$UA" -X POST "$BASE_URL/mcp"   -H "Content-Type: application/json"   -H "Accept: application/json, text/event-stream"   -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | head -c 400; echo ""
