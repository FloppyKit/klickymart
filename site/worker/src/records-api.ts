/** Single source of truth in packages/core/src/records-api.ts, with site-only agent-native enricher injected. */
import type { IndexRow } from "./index-mem";
import { rowToCompact as coreRowToCompact } from "../../../packages/core/src/records-api";
import { SITE_ENRICHER } from "./site-enricher";
import { agentReadinessFor } from "./readiness";

export {
  type CompactRecord,
  parseRaw,
  recordUrl,
  merchantUrl,
  acceptsBitcoin,
  computeStats,
  payLabel,
  uniquePayLabels,
  suggestDomains,
} from "../../../packages/core/src/records-api";

export function rowToCompact(row: IndexRow, origin: string) {
  return { ...coreRowToCompact(row, origin, SITE_ENRICHER), agent_readiness: agentReadinessFor(row) };
}
