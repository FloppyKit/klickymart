/** Single source of truth in packages/core/src/alternatives.ts, with site-only agent-native enricher injected. */
import type { Snapshot } from "./index-mem";
import {
  categoriesFor as coreCategoriesFor,
  findAlternatives as coreFindAlternatives,
  resolveCategory as coreResolveCategory,
  type AltParams,
} from "../../../packages/core/src/alternatives";
import { SITE_ENRICHER } from "./site-enricher";

export { COARSE_CATEGORIES, SUBCATEGORIES, MAJOR_RETAILERS, resolveSub, subsFor, type AltParams } from "../../../packages/core/src/alternatives";

export function categoriesFor(d: string, raw?: Record<string, unknown>): string[] {
  return coreCategoriesFor(d, raw, SITE_ENRICHER);
}

export function resolveCategory(input: string): string | null {
  return coreResolveCategory(input, SITE_ENRICHER);
}

export function findAlternatives(snap: Snapshot, origin: string, p: AltParams) {
  return coreFindAlternatives(snap, origin, p, SITE_ENRICHER);
}
