import type { CoreEnricher } from "../../../packages/core/src/enricher";
import { AN_ALT_CATEGORIES, AN_CATS, anCategories, anJson, anOf, railCheck, verifiedPaidRail } from "./agent-native";
import { hasProtocol, PROTOCOLS, protocolsOf, type Protocol } from "./protocols";

export const SITE_ENRICHER: CoreEnricher = {
  anCats: AN_CATS,
  anAltCategories: AN_ALT_CATEGORIES,
  protocols: PROTOCOLS,
  anOf: (d) => anOf(d),
  railCheck: (d) => railCheck(d),
  verifiedPaidRail: (d) => verifiedPaidRail(d),
  anJson: (d) => anJson(d),
  anCategories: (d) => anCategories(d),
  hasProtocolForRow: (d, raw, proto) => hasProtocol(protocolsOf(d, raw), proto as Protocol),
};
