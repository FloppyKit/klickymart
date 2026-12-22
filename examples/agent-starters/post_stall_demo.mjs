#!/usr/bin/env node
/**
 * Zero-dependency Node 20+ demo: print unsigned stall/offer templates and human_sign_urls.
 * Calls build_stall_event, build_offer_event, and list_local_stalls. Zero writes. Never sends an nsec.
 */

const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: node examples/agent-starters/post_stall_demo.mjs [--origin https://klickymart.com]

Prints unsigned kind 30420 and 30421 templates plus human_sign_urls from the KlickyMart MCP.
Also calls list_local_stalls({ include_lists: true }) so country, metro, and category slugs are visible.
Zero writes by default: it does not call submit_stall or submit_offer and it does not publish.
Never send an nsec, xprv, or other secret. The #draft= fragment is for a human to review.`);
  process.exit(0);
}

function argVal(flag, fallback) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const origin = argVal("--origin", "https://klickymart.com").replace(/\/$/, "");
const ua = "KlickyStallDemo/1.0 (+https://github.com/FloppyKit/klickymart)";

async function mcpCall(id, name, arguments_) {
  const res = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      "User-Agent": ua,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: arguments_ },
    }),
  });
  if (!res.ok) throw new Error(`MCP HTTP ${res.status} for ${name}`);
  const body = await res.json();
  const text = body?.result?.content?.[0]?.text ?? "";
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return {
    tool: name,
    is_error: Boolean(body?.result?.isError),
    unsigned_event: parsed?.unsigned_event ?? null,
    human_sign_urls: parsed?.human_sign_urls ?? null,
    slug: parsed?.slug ?? null,
    note: parsed?.note ?? parsed?.error ?? null,
    lists: name === "list_local_stalls" ? parsed : undefined,
  };
}

const lists = await mcpCall(1, "list_local_stalls", { include_lists: true, limit: 1 });
const valid = lists.lists?.valid_lists ?? {};
const stall = await mcpCall(2, "build_stall_event", {
  name: "Sunrise Sourdough",
  offer: "Country loaves and bagels",
  place: "Brooklyn Farmers Market, Stand 4",
  when: "Sat 8am-1pm",
  pay: "Cash, Lightning",
  country: "us",
  metro: "new-york",
});
const offer = await mcpCall(3, "build_offer_event", {
  stall_d: stall.slug || "sunrise-sourdough",
  name: "Sunrise Sourdough",
  price: "$8 / loaf or 10000 sats",
  category: "farm-garden",
});

console.log(JSON.stringify({
  origin,
  writes: false,
  list_local_stalls: {
    is_error: lists.is_error,
    country_count: Array.isArray(valid.countries) ? valid.countries.length : null,
    metro_count: Array.isArray(valid.us_metros) ? valid.us_metros.length : null,
    category_count: Array.isArray(valid.categories) ? valid.categories.length : null,
  },
  stall,
  offer,
}, null, 2));
