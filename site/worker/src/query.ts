/** Single source of truth in packages/core/src/query.ts, with site-only protocols & agent-native enricher injected. */
import type { Snapshot } from "./index-mem";
import {
  validateQueryParams as coreValidateQueryParams,
  querySnapshot as coreQuerySnapshot,
  type QueryParams,
  type QueryResult,
} from "../../../packages/core/src/query";
import { SITE_ENRICHER } from "./site-enricher";

export { SUB_CODES, KNOWN_PARAMS, type QueryParams, type QueryResult } from "../../../packages/core/src/query";

export function validateQueryParams(searchParams: URLSearchParams) {
  return coreValidateQueryParams(searchParams, SITE_ENRICHER);
}

export function querySnapshot(snap: Snapshot, params: QueryParams): QueryResult {
  return coreQuerySnapshot(snap, params, SITE_ENRICHER);
}
