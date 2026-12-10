// The one Cache Storage cache Setu writes itself: offline map packs and what
// the phone knows about the areas it may map.
//
//   /map-packs/<area id>.pmtiles   a pack's bytes, as the server sent them
//   /map-packs/<area id>.json      that pack's metadata (version, size, zooms)
//   /map-packs/areas.json          the areas this user may map, with names
//
// Synthetic URLs nothing ever fetches: Cache Storage is used as a file store
// here, not as an HTTP cache, and nothing under /api/ is ever put in it (the
// service worker's /api route is NetworkOnly).
//
// NOT SEALED, deliberately: a pack is public OpenStreetMap data cut to a box,
// and an area's name and box are the organisation's, not a household's. No
// household's answers, location or record id is ever written here; the at-rest
// test (client/test/atRest.test.js) looks for them.
//
// Small and free of Leaflet on purpose: the app shell imports this (Remove
// account clears the cache, a supervisor's household card reads area names),
// while everything that draws a map is in the lazy MapScreen chunk.

export const MAP_PACK_CACHE = "setu-map-packs";

export const AREA_DIRECTORY_URL = "/map-packs/areas.json";

export const packUrl = (areaId) => `/map-packs/${areaId}.pmtiles`;
export const packMetaUrl = (areaId) => `/map-packs/${areaId}.json`;

function cacheStorage(scope = globalThis) {
  return scope?.caches ?? null;
}

/** Deletes every pack and the area directory. Remove account calls this. */
export async function removeMapPacks(scope = globalThis) {
  const caches = cacheStorage(scope);
  if (!caches) return false;
  return caches.delete(MAP_PACK_CACHE);
}

/**
 * Stores the area list GET /api/maps answered, for this organisation. Area
 * names and boxes only: what a household card prints and where a map opens.
 */
export async function saveAreaDirectory({ organizationId, areas }, scope = globalThis) {
  const caches = cacheStorage(scope);
  if (!caches) return;
  const cache = await caches.open(MAP_PACK_CACHE);
  const body = JSON.stringify({
    organizationId,
    areas: (areas ?? []).map(({ areaId, areaName, bbox }) => ({ areaId, areaName, bbox: bbox ?? null })),
  });
  await cache.put(AREA_DIRECTORY_URL, new Response(body, { headers: { "Content-Type": "application/json" } }));
}

/**
 * The stored area list, or [] when there is none or it belongs to another
 * organisation (a shared phone that changed hands).
 */
export async function readAreaDirectory(organizationId, scope = globalThis) {
  const caches = cacheStorage(scope);
  if (!caches) return [];
  try {
    const cache = await caches.open(MAP_PACK_CACHE);
    const response = await cache.match(AREA_DIRECTORY_URL);
    if (!response) return [];
    const stored = await response.json();
    return stored?.organizationId === organizationId && Array.isArray(stored.areas) ? stored.areas : [];
  } catch {
    return [];
  }
}

/**
 * The name to print for a record's area: the user's own area's from the
 * sign-in, else the stored directory's, else null (the card then leaves a
 * line to write it on).
 */
export function areaNameFor(areaId, { user, directory }) {
  if (!areaId) return null;
  if (user?.areaId === areaId && user.areaName) return user.areaName;
  return directory?.find((area) => area.areaId === areaId)?.areaName ?? null;
}
