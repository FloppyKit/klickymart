/** Live agent visits: daily aggregates by coarse agent family. Stores no IPs, no full UAs, nothing personal. */
export const COUNTED_PATHS = ["/mcp", "/q", "/check", "/llms.txt", "/export.ndjson"] as const;
export type CountedPath = (typeof COUNTED_PATHS)[number];

/** Closed family vocabulary (<= 20). New names must be added here; never store a raw client string. */
export const AGENT_FAMILIES = [
  "self", "openbot", "claude", "openai", "cursor", "gemini", "perplexity", "smithery", "glama", "inspector", "windsurf", "cline", "langchain",
  "curl", "python", "node", "go", "browser", "other",
] as const;
export type AgentFamily = (typeof AGENT_FAMILIES)[number];

/** Fixed `/mcp` sub-paths. Tool calls are `/mcp:call/<known tool|_unknown>` so row count stays bounded. */
export const MCP_FIXED_PATHS = ["/mcp:get_405", "/mcp:initialize", "/mcp:tools/list", "/mcp:notification", "/mcp:other"] as const;
const MCP_CALL_PREFIX = "/mcp:call/";

/** Simulated shoppers shown on the landscape until real traffic exists. */
export const SIMULATED_SHOPPER_FLOOR = 2;
export const MAX_SHOPPERS = 8;
/** Agent requests per walking shopper. */
export const VISITS_PER_SHOPPER = 5;

const SELF_UA = /FloppyKitSelf|km-smoke/i;
const RULES: [AgentFamily, RegExp][] = [
  ["claude", /claude|anthropic/i],
  ["openai", /openai|chatgpt|gptbot|oai-searchbot/i],
  ["cursor", /cursor/i],
  ["gemini", /gemini|google-extended|googleother/i],
  ["perplexity", /perplexity/i],
  ["curl", /^curl\/|\bwget\//i],
  ["python", /python|aiohttp|httpx/i],
  ["node", /node|undici|axios|node-fetch/i],
  ["go", /go-http-client/i],
  ["browser", /mozilla\/5\.0/i],
];
/** MCP initialize `clientInfo.name` only. Falls through to User-Agent rules when nothing matches. */
const CLIENT_RULES: [AgentFamily, RegExp][] = [
  ["openbot", /openbot/i],
  ["claude", /claude|anthropic/i],
  ["openai", /openai|chatgpt|gptbot/i],
  ["cursor", /cursor/i],
  ["gemini", /gemini/i],
  ["perplexity", /perplexity/i],
  ["smithery", /smithery/i],
  ["glama", /glama/i],
  ["inspector", /inspector/i],
  ["windsurf", /windsurf/i],
  ["cline", /cline/i],
  ["langchain", /langchain/i],
];

export interface VisitHints {
  /** `X-KM-Source` header value. Only the token `self` is recognized; the raw header is never stored. */
  source?: string | null;
  /** `params.clientInfo.name` from POST /mcp initialize. Used for family only; never stored. */
  clientInfoName?: string | null;
}

export function isSelfSource(ua: string | null | undefined, source?: string | null): boolean {
  if ((source ?? "").trim().toLowerCase() === "self") return true;
  return SELF_UA.test((ua ?? "").slice(0, 512));
}

export function agentFamily(ua: string | null | undefined, hints?: VisitHints): AgentFamily {
  if (isSelfSource(ua, hints?.source)) return "self";
  const client = (hints?.clientInfoName ?? "").slice(0, 128);
  if (client) {
    for (const [fam, rx] of CLIENT_RULES) if (rx.test(client)) return fam;
  }
  const s = (ua ?? "").slice(0, 512);
  if (!s) return "other";
  for (const [fam, rx] of RULES) if (rx.test(s)) return fam;
  return "other";
}

export function clientInfoName(params: unknown): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const ci = (params as { clientInfo?: unknown }).clientInfo;
  if (!ci || typeof ci !== "object" || Array.isArray(ci)) return null;
  const name = (ci as { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name : null;
}

/** Structured `/mcp` sub-path. Unknown tool names collapse to `_unknown` (cardinality bound). */
export function mcpVisitPath(httpMethod: string, parsed: { method: string; params: unknown } | null, knownTools: ReadonlySet<string>): string {
  if (httpMethod === "GET") return "/mcp:get_405";
  if (!parsed?.method) return "/mcp:other";
  const method = parsed.method;
  if (method.startsWith("notifications/")) return "/mcp:notification";
  if (method === "initialize") return "/mcp:initialize";
  if (method === "tools/list") return "/mcp:tools/list";
  if (method === "tools/call") {
    const params = parsed.params;
    const name = params && typeof params === "object" && !Array.isArray(params) && typeof (params as { name?: unknown }).name === "string"
      ? (params as { name: string }).name
      : "";
    return knownTools.has(name) ? `${MCP_CALL_PREFIX}${name}` : `${MCP_CALL_PREFIX}_unknown`;
  }
  return "/mcp:other";
}

export function countedPath(path: string): string | null {
  if ((COUNTED_PATHS as readonly string[]).includes(path)) return path;
  if ((MCP_FIXED_PATHS as readonly string[]).includes(path)) return path;
  if (path.startsWith(MCP_CALL_PREFIX) && /^[a-z0-9_]{1,64}$/.test(path.slice(MCP_CALL_PREFIX.length))) return path;
  return null;
}

const SUBSTANTIVE_EXACT = new Set<string>(["/q", "/check", "/llms.txt", "/export.ndjson", "/mcp"]);
const HANDSHAKE_PATHS = new Set<string>([...MCP_FIXED_PATHS, "/mcp"]);

/** Non-self tool/API hits, plus legacy bare `/mcp` rows from before sub-path accounting. */
export function isSubstantiveVisit(family: string, path: string): boolean {
  if (family === "self") return false;
  return SUBSTANTIVE_EXACT.has(path) || path.startsWith(MCP_CALL_PREFIX);
}

export function isExternalToolPath(path: string): boolean {
  return path === "/q" || path === "/check" || path === "/llms.txt" || path === "/export.ndjson" || path.startsWith(MCP_CALL_PREFIX);
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** visitsToday() for one (database, UTC day). HTML GETs were each reading agent_visits (~5.5k/day); 60 s is enough. */
type VisitsTodayEntry = { at: number; n: number };
const VISITS_TODAY = new Map<D1Database, Map<string, VisitsTodayEntry>>();
export function clearVisitsTodayCache(): void { VISITS_TODAY.clear(); }
function dropVisitsToday(db: D1Database, day: string): void { VISITS_TODAY.get(db)?.delete(day); }

export async function recordAgentVisit(db: D1Database | undefined, path: string, ua: string | null, now = Date.now(), hints?: VisitHints): Promise<void> {
  const p = countedPath(path);
  if (!db || !p) return;
  const day = utcDay(now);
  try {
    await db.prepare(
      "INSERT INTO agent_visits (day, family, path, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, family, path) DO UPDATE SET n = n + 1",
    ).bind(day, agentFamily(ua, hints), p).run();
    dropVisitsToday(db, day);
  } catch {
    /* table missing (migration pending): never fail the request over a counter */
  }
}

export interface AgentStats {
  day: string;
  total_today: number;
  by_family: Record<string, number>;
  by_path: Record<string, number>;
  last_7_days: { day: string; n: number }[];
  shoppers: { real: number; simulated: number; total: number; visits_per_shopper: number; simulated_floor: number };
  privacy: string;
  /** Non-self `/mcp:call/*`, `/q`, `/check`, `/llms.txt`, `/export.ndjson`. */
  external_tool_calls_today: number;
  /** Handshake and noise paths, including legacy bare `/mcp`. */
  mcp_handshakes_today: number;
  self_today: number;
  /** Non-self `/mcp:call/<toolName>` counts for today. */
  by_mcp_tool: Record<string, number>;
}

export function shopperSplit(visitsToday: number): { real: number; simulated: number; total: number } {
  const real = Math.min(MAX_SHOPPERS, Math.ceil(Math.max(0, visitsToday) / VISITS_PER_SHOPPER));
  const total = Math.min(MAX_SHOPPERS, Math.max(real, SIMULATED_SHOPPER_FLOOR));
  return { real, simulated: total - real, total };
}

interface VisitRow { family: string; path: string; n: number }

export function rollupVisits(rows: readonly VisitRow[]): {
  total: number;
  by_family: Record<string, number>;
  by_path: Record<string, number>;
  external_tool_calls_today: number;
  mcp_handshakes_today: number;
  self_today: number;
  by_mcp_tool: Record<string, number>;
  substantive: number;
} {
  const by_family: Record<string, number> = {};
  const by_path: Record<string, number> = {};
  const by_mcp_tool: Record<string, number> = {};
  let total = 0;
  let external = 0;
  let handshakes = 0;
  let self = 0;
  let substantive = 0;
  for (const r of rows) {
    const n = Number(r.n) || 0;
    by_family[r.family] = (by_family[r.family] ?? 0) + n;
    by_path[r.path] = (by_path[r.path] ?? 0) + n;
    total += n;
    if (r.family === "self") self += n;
    if (r.family !== "self" && isExternalToolPath(r.path)) external += n;
    if (HANDSHAKE_PATHS.has(r.path)) handshakes += n;
    if (r.family !== "self" && r.path.startsWith(MCP_CALL_PREFIX)) {
      const tool = r.path.slice(MCP_CALL_PREFIX.length);
      by_mcp_tool[tool] = (by_mcp_tool[tool] ?? 0) + n;
    }
    if (isSubstantiveVisit(r.family, r.path)) substantive += n;
  }
  return { total, by_family, by_path, external_tool_calls_today: external, mcp_handshakes_today: handshakes, self_today: self, by_mcp_tool, substantive };
}

export async function visitsToday(db: D1Database | undefined, now = Date.now()): Promise<number> {
  if (!db) return 0;
  const day = utcDay(now);
  const hit = VISITS_TODAY.get(db)?.get(day);
  if (hit && now - hit.at < 60_000) return hit.n;
  try {
    const { results } = await db.prepare("SELECT family, path, n FROM agent_visits WHERE day = ?").bind(day).all<VisitRow>();
    const n = rollupVisits(results ?? []).substantive;
    let byDay = VISITS_TODAY.get(db);
    if (!byDay) { byDay = new Map(); VISITS_TODAY.set(db, byDay); }
    byDay.set(day, { at: now, n });
    return n;
  } catch {
    return 0;
  }
}

export async function agentStats(db: D1Database | undefined, now = Date.now()): Promise<AgentStats> {
  const day = utcDay(now);
  let roll = rollupVisits([]);
  const last: { day: string; n: number }[] = [];
  if (db) {
    try {
      const { results } = await db.prepare("SELECT family, path, n FROM agent_visits WHERE day = ?").bind(day).all<VisitRow>();
      roll = rollupVisits(results ?? []);
      const since = utcDay(now - 6 * 86400_000);
      const w = await db.prepare("SELECT day, SUM(n) AS n FROM agent_visits WHERE day >= ? GROUP BY day ORDER BY day").bind(since).all<{ day: string; n: number }>();
      for (const r of w.results ?? []) last.push({ day: r.day, n: Number(r.n) });
    } catch {
      /* migration pending */
    }
  }
  return {
    day,
    total_today: roll.total,
    by_family: roll.by_family,
    by_path: roll.by_path,
    last_7_days: last,
    shoppers: { ...shopperSplit(roll.total), visits_per_shopper: VISITS_PER_SHOPPER, simulated_floor: SIMULATED_SHOPPER_FLOOR },
    privacy: "Daily counts per coarse agent family and endpoint only. No IP addresses, no full user agents, nothing personal is stored.",
    external_tool_calls_today: roll.external_tool_calls_today,
    mcp_handshakes_today: roll.mcp_handshakes_today,
    self_today: roll.self_today,
    by_mcp_tool: roll.by_mcp_tool,
  };
}
