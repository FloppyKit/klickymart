import { CATALOG_ASSET_PATHS } from "./fixture-data";
import { EMBEDDED_OFFERS_NDJSON, OFFERS_ASSET_PATH } from "./fixture-offers";
import { parseOffers } from "./offers";
type OfferList = ReturnType<typeof parseOffers>;

const ASSETS_ORIGIN = "https://assets.local";

let cachedOffers: OfferList | null = null;

/** Read a build-generated catalog asset from Cloudflare Workers Static Assets (env.ASSETS). */
export async function fetchCatalogText(env: { ASSETS?: Fetcher }, path: string): Promise<string> {
  if (!env.ASSETS) return "";
  try {
    const res = await env.ASSETS.fetch(new Request(`${ASSETS_ORIGIN}${path}`));
    if (!res.ok) return "";
    return new TextDecoder().decode(await res.arrayBuffer()).trim();
  } catch {
    return "";
  }
}

export async function loadCatalogEventsText(env: { ASSETS?: Fetcher }): Promise<string> {
  return fetchCatalogText(env, CATALOG_ASSET_PATHS.events);
}

export async function loadCatalogAgentNativeText(env: { ASSETS?: Fetcher }): Promise<string> {
  return fetchCatalogText(env, CATALOG_ASSET_PATHS.agentNative);
}

/** Load and parse observed offers once per isolate from env.ASSETS (/_catalog/offers.ndjson). */
export async function loadCatalogOffers(env: { ASSETS?: Fetcher }): Promise<OfferList> {
  if (cachedOffers) return cachedOffers;
  if (env.ASSETS) {
    try {
      const res = await env.ASSETS.fetch(new Request(`${ASSETS_ORIGIN}${OFFERS_ASSET_PATH}`));
      if (res.ok) {
        const text = new TextDecoder().decode(await res.arrayBuffer());
        cachedOffers = parseOffers(text);
        return cachedOffers;
      }
    } catch {
      /* fall through */
    }
  }
  if (EMBEDDED_OFFERS_NDJSON) {
    cachedOffers = parseOffers(EMBEDDED_OFFERS_NDJSON);
    return cachedOffers;
  }
  return [];
}

export function resetCatalogAssetsCache(): void {
  cachedOffers = null;
}
