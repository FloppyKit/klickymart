import {
  checkDomainCore,
  findAlternatives,
  normalizeDomainInput,
  parseRaw,
  querySnapshot,
  rowToCompact,
  validateQueryParams,
} from "@klickymart/core";
import type { CommunityStore } from "./store.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "search_merchants",
    description: "Search verified store records in this Community Node using the same filters as klickymart.com/q.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Search text (domain, name, product word)" },
        pay: { type: "string", description: "Payment code or alias (e.g. ln, btc, card)" },
        pay_group: { type: "string", description: "Payment group (e.g. lightning, bitcoin, card)" },
        category: { type: "string", description: "Store category (e.g. electronics, books, groceries)" },
        guest: { type: "string", description: "1 = allow guest/unknown, confirmed = confirmed guest only, 0 = account required" },
        reachable: { type: "boolean", description: "Only crawled reachable stores" },
        btc_min: { type: "number", description: "Minimum BTC grade (0-4)" },
        limit: { type: "number", description: "Max items (1-500, default 20)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "check_domain",
    description: "Pre-flight check whether an agent can shop a domain (index-only; never crawls live).",
    inputSchema: {
      type: "object",
      required: ["domain"],
      properties: {
        domain: { type: "string", description: "Merchant hostname (e.g. example.com)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_record",
    description: "Read the full verified store record for a domain.",
    inputSchema: {
      type: "object",
      required: ["domain"],
      properties: {
        domain: { type: "string", description: "Merchant hostname" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "find_alternatives",
    description: "Find alternative stores in the same category or subcategory (optionally filtered by pay/guest).",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Reference store domain" },
        category: { type: "string", description: "Category or product word (e.g. headphones, electronics, books)" },
        sub: { type: "string", description: "Subcategory (e.g. audio, computers)" },
        pay: { type: "string", description: "Payment filter (e.g. lightning, bitcoin, card)" },
        guest: { type: "boolean", description: "Exclude account-required stores" },
        limit: { type: "number", description: "Max items (1-50, default 10)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_local_stalls",
    description: "List verified kind-30420 local stalls synced to this Community Node (newest-first, no score).",
    inputSchema: {
      type: "object",
      properties: {
        country: { type: "string", description: "Optional 2-letter country code filter (e.g. US)" },
        metro: { type: "string", description: "Optional US metro filter (e.g. kansas-city)" },
        limit: { type: "number", description: "Max items (1-200, default 50)" },
      },
      additionalProperties: false,
    },
  },
];

export interface McpResponse {
  status: number;
  body?: Record<string, unknown>;
}

function rpcOk(id: unknown, result: unknown): McpResponse {
  return { status: 200, body: { jsonrpc: "2.0", id: id ?? null, result } };
}

function rpcErr(id: unknown, code: number, message: string, status = 200): McpResponse {
  return { status, body: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } };
}

function toolJson(id: unknown, payload: unknown, isError = false): McpResponse {
  return rpcOk(id, {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  });
}

export function handleMcpRequest(payload: unknown, store: CommunityStore, origin: string): McpResponse {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return rpcErr(null, -32600, "Invalid Request", 400);
  }
  const req = payload as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return rpcErr(req.id ?? null, -32600, "Invalid JSON-RPC 2.0 request", 400);
  }

  if (req.method === "notifications/initialized") {
    return { status: 202 };
  }
  if (req.method === "ping") {
    return rpcOk(req.id, {});
  }
  if (req.method === "initialize") {
    return rpcOk(req.id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "klickymart-community-node", version: "0.1.0" },
    });
  }
  if (req.method === "tools/list") {
    return rpcOk(req.id, { tools: TOOLS });
  }
  if (req.method !== "tools/call") {
    return rpcErr(req.id, -32601, `Method not found: ${req.method}`);
  }

  const params = (req.params && typeof req.params === "object" ? req.params : {}) as {
    name?: unknown;
    arguments?: unknown;
  };
  const name = typeof params.name === "string" ? params.name : "";
  const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
    ? params.arguments
    : {}) as Record<string, unknown>;

  const snap = store.getSnapshot();

  if (name === "search_merchants") {
    const sp = new URLSearchParams();
    for (const k of ["q", "pay", "pay_group", "category", "guest"] as const) {
      if (typeof args[k] === "string" && args[k]!.trim()) sp.set(k, args[k] as string);
    }
    if (args.reachable === true) sp.set("reachable", "1");
    if (typeof args.btc_min === "number") sp.set("btc_min", String(args.btc_min));
    sp.set("limit", String(typeof args.limit === "number" ? args.limit : 20));
    const v = validateQueryParams(sp);
    if (!v.ok) return toolJson(req.id, { error: v.message, param: v.param }, true);
    const qr = querySnapshot(snap, v.params);
    return toolJson(req.id, {
      version: snap.version,
      total: qr.total,
      count: qr.count,
      next: qr.next,
      filter_ms: qr.filter_ms,
      items: qr.items.map((r) => rowToCompact(r, origin)),
    });
  }

  if (name === "check_domain") {
    const domain = typeof args.domain === "string" ? args.domain : "";
    const r = checkDomainCore(snap, domain, origin);
    if (!r.ok) return toolJson(req.id, { error: r.message }, true);
    return toolJson(req.id, r.body);
  }

  if (name === "get_record") {
    const d = typeof args.domain === "string" ? normalizeDomainInput(args.domain) : null;
    if (!d) return toolJson(req.id, { error: "domain must be a hostname like example.com" }, true);
    const row = snap.rows.find((r) => r.d === d || r.d === `www.${d}`);
    if (!row) return toolJson(req.id, { error: "not_found", domain: d }, true);
    return toolJson(req.id, { domain: row.d, record: parseRaw(row.raw_json), compact: rowToCompact(row, origin) });
  }

  if (name === "find_alternatives") {
    const r = findAlternatives(snap, origin, {
      domain: typeof args.domain === "string" ? args.domain : undefined,
      category: typeof args.category === "string" ? args.category : undefined,
      sub: typeof args.sub === "string" ? args.sub : undefined,
      pay: typeof args.pay === "string" ? args.pay : undefined,
      guest: args.guest === true,
      limit: typeof args.limit === "number" ? args.limit : 10,
    });
    if (!r.ok) return toolJson(req.id, { error: r.message }, true);
    return toolJson(req.id, r.body);
  }

  if (name === "list_local_stalls") {
    const stalls = store.listStalls({
      country: typeof args.country === "string" ? args.country : undefined,
      metro: typeof args.metro === "string" ? args.metro : undefined,
      limit: typeof args.limit === "number" ? args.limit : 50,
    });
    return toolJson(req.id, { count: stalls.length, stalls });
  }

  return rpcErr(req.id, -32602, `Unknown tool: ${name}`);
}
