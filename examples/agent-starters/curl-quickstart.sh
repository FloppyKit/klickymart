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

preview() { printf "%.400s\n" "$1"; }

echo "== 1. Pre-flight check (/check) =="
preview "$(curl -sS -A "$UA" "$BASE_URL/check?domain=bitrefill.com")"

echo "== 2. Filter reachable Lightning stores (/q) =="
preview "$(curl -sS -A "$UA" "$BASE_URL/q?pay_group=lightning&reachable=1&limit=3")"

echo "== 3. Reachable alternatives (/alternatives) =="
preview "$(curl -sS -A "$UA" "$BASE_URL/alternatives?domain=amazon.com&category=headphones&zip=10001")"

echo "== 4. Streamable HTTP MCP tools/list (/mcp) =="
preview "$(curl -sS -A "$UA" -X POST "$BASE_URL/mcp"   -H "Content-Type: application/json"   -H "Accept: application/json, text/event-stream"   -d '''{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}''')"
