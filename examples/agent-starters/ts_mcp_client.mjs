#!/usr/bin/env node
/**
 * Zero-dependency Node 22+ Streamable HTTP MCP client for KlickyMart.
 * Calls tools/list and check_domain with no API key or external packages.
 */

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: node examples/agent-starters/ts_mcp_client.mjs [--base-url https://klickymart.com] [--domain bitrefill.com]`);
  process.exit(0);
}

function argVal(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const baseUrl = argVal("--base-url", "https://klickymart.com").replace(/\/$/, "");
const domain = argVal("--domain", "bitrefill.com");
const ua = "KlickyNodeMcpStarter/1.0 (+https://github.com/FloppyKit/klickymart)";

async function mcpCall(id, method, params) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      "User-Agent": ua,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
  return res.json();
}

const list = await mcpCall(1, "tools/list", {});
const toolNames = (list?.result?.tools ?? []).map((t) => t.name);
const check = await mcpCall(2, "tools/call", { name: "check_domain", arguments: { domain } });

console.log(JSON.stringify({
  endpoint: `${baseUrl}/mcp`,
  tool_count: toolNames.length,
  tools: toolNames,
  check_domain: domain,
  is_error: Boolean(check?.result?.isError),
  preview: String(check?.result?.content?.[0]?.text ?? "").slice(0, 300),
}, null, 2));
