/** Site glue: agent_readiness from observed row fields plus our own probe signals. No score. */
import { agentReadiness, type AgentReadiness } from "../../../packages/core/src/explain";
import { parseRaw } from "../../../packages/core/src/records-api";
import type { IndexRow } from "./index-mem";
import { railCheck, verifiedPaidRail } from "./agent-native";

export function agentReadinessFor(row: IndexRow): AgentReadiness {
  const no_browser_pay = railCheck(row.d)?.bolt11_no_browser.verified === true;
  return agentReadiness(row, parseRaw(row.raw_json), { no_browser_pay, verified_paid_rail: verifiedPaidRail(row.d) });
}

/** /check for a domain we have not indexed: nothing was observed, so tri-state fields stay null. */
export function unknownReadiness(): AgentReadiness {
  return {
    ready: false,
    guest_confirmed: null,
    checkout_stage_reached: null,
    first_blocker: null,
    shipping_shown_before_pay: null,
    no_browser_pay: false,
  };
}
