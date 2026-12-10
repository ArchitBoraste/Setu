import { apiFetch } from "../lib/api.js";
import { MAP_PACK_CACHE, packMetaUrl, packUrl } from "./packCache.js";
import { fitsQuota, versionFromEtag } from "./packRules.js";

// Offline map packs on the phone: downloading, reading and deleting them.
//
// In Cache Storage (packCache.js says what is where), not IndexedDB: a pack is
// one file of several MB that is read in small slices, which a Blob from the
// Cache API does without loading it into memory; IndexedDB would hold it as
// one value in the same store as the households' data. Not sealed: a pack is
// public map data, no household's.
//
// NO RESUME. A download that breaks starts again from the beginning: the
// Cache API cannot append to an entry, so a half-downloaded pack is never
// stored at all, and the old version (if any) stays usable until the new one
// is complete. See Known gaps in CLAUDE.md.
//
// Every function takes an optional `scope` (globalThis in the app, fakes in
// client/test/packStore.test.js).

// A pack is a few MB to a few tens of MB over a village's mobile data.
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

export class PackError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "PackError";
    this.reason = reason;
  }
}

export const PACK_ERROR = Object.freeze({
  QUOTA: "quota",
  INCOMPLETE: "incomplete",
  NOT_A_PACK: "not_a_pack",
  NO_STORAGE: "no_storage",
});

const QUOTA_MESSAGE =
  "There is not enough free space on this phone for the map. Free some space (photos, other apps), then try again.";

function cachesOf(scope) {
  const caches = scope?.caches;
  if (!caches) {
    throw new PackError(PACK_ERROR.NO_STORAGE, "This browser cannot store a map for offline use.");
  }
  return caches;
}

function isQuotaError(error) {
  return error?.name === "QuotaExceededError" || error?.code === 22;
}

/**
 * Asks the browser not to evict Setu's storage under pressure. Granted or not,
 * the download goes ahead; the answer is shown so a worker knows whether the
 * map might vanish when the phone runs short of space.
 */
export async function requestPersistence(scope = globalThis) {
  const storage = scope?.navigator?.storage;
  if (!storage?.persist) return null;
  try {
    if (await storage.persisted?.()) return true;
    return await storage.persist();
  } catch {
    return null;
  }
}

/** The stored metadata of every pack on this phone, by area id. */
export async function listLocalPacks(scope = globalThis) {
  const caches = scope?.caches;
  if (!caches) return new Map();
  const cache = await caches.open(MAP_PACK_CACHE);
  const found = new Map();
  for (const request of await cache.keys()) {
    const path = new URL(request.url, "https://setu.invalid").pathname;
    const match = /^\/map-packs\/([0-9a-f-]{36})\.json$/i.exec(path);
    if (!match) continue;
    const response = await cache.match(request);
    try {
      const meta = await response.json();
      // A meta without its bytes (a put interrupted between the two) is not a
      // pack.
      if (await cache.match(packUrl(match[1]))) found.set(match[1], meta);
    } catch {
      // Unreadable metadata: treated as no pack; a new download replaces it.
    }
  }
  return found;
}

/** A stored pack's bytes (a Blob, read in slices) and metadata, or null. */
export async function readLocalPack(areaId, scope = globalThis) {
  const caches = scope?.caches;
  if (!caches) return null;
  const cache = await caches.open(MAP_PACK_CACHE);
  const [bytes, meta] = await Promise.all([cache.match(packUrl(areaId)), cache.match(packMetaUrl(areaId))]);
  if (!bytes || !meta) return null;
  return { blob: await bytes.blob(), meta: await meta.json() };
}

export async function deletePack(areaId, scope = globalThis) {
  const caches = scope?.caches;
  if (!caches) return;
  const cache = await caches.open(MAP_PACK_CACHE);
  await Promise.all([cache.delete(packUrl(areaId)), cache.delete(packMetaUrl(areaId))]);
}

const PMTILES_MAGIC = [0x50, 0x4d, 0x54, 0x69, 0x6c, 0x65, 0x73]; // "PMTiles"

async function looksLikePack(blob) {
  const head = new Uint8Array(await blob.slice(0, PMTILES_MAGIC.length).arrayBuffer());
  return PMTILES_MAGIC.every((byte, i) => head[i] === byte);
}

/**
 * Downloads an area's pack and stores it, replacing any older version only
 * once the new one is complete.
 *
 * @param {object}   args
 * @param {object}   args.area        the server's area view ({ areaId, areaName, pack })
 * @param {Function} [args.onProgress]  ({ received, total }) as bytes arrive
 * @param {AbortSignal} [args.signal]   Cancel
 * @param {Function} [args.fetchPack]   stands in for apiFetch in tests
 * @returns {Promise<object>} the stored metadata
 */
export async function downloadPack({ area, onProgress, signal, fetchPack, scope = globalThis }) {
  const caches = cachesOf(scope);
  const expected = area.pack?.bytes ?? null;

  const estimate = await scope?.navigator?.storage?.estimate?.().catch(() => null);
  if (expected !== null && !fitsQuota(estimate, expected)) throw new PackError(PACK_ERROR.QUOTA, QUOTA_MESSAGE);

  const get =
    fetchPack ??
    ((path) => apiFetch(path, { responseType: "response", timeoutMs: DOWNLOAD_TIMEOUT_MS, signal }));
  const response = await get(`/api/maps/${area.areaId}/pack`);

  const total = Number(response.headers.get("Content-Length")) || expected;
  const version = versionFromEtag(response.headers.get("ETag")) ?? area.pack?.version ?? null;
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  onProgress?.({ received, total });
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress?.({ received, total });
  }

  const blob = new Blob(chunks, { type: "application/octet-stream" });
  if (total && blob.size !== total) {
    throw new PackError(PACK_ERROR.INCOMPLETE, "The map download did not finish. Try again on a steadier connection.");
  }
  if (!(await looksLikePack(blob))) {
    throw new PackError(PACK_ERROR.NOT_A_PACK, "The server sent something that is not a map. Tell your admin.");
  }

  const meta = {
    areaId: area.areaId,
    areaName: area.areaName,
    version,
    bytes: blob.size,
    minZoom: area.pack?.minZoom ?? null,
    maxZoom: area.pack?.maxZoom ?? null,
    bounds: area.pack?.bounds ?? null,
    bbox: area.bbox ?? null,
  };

  const cache = await caches.open(MAP_PACK_CACHE);
  try {
    await cache.put(
      packUrl(area.areaId),
      new Response(blob, { headers: { "Content-Type": "application/octet-stream" } })
    );
    await cache.put(
      packMetaUrl(area.areaId),
      new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } })
    );
  } catch (error) {
    // Half a pack is no pack: neither entry stays. The old version went with
    // the first put, which is the price of no partial state.
    await deletePack(area.areaId, scope).catch(() => {});
    if (isQuotaError(error)) throw new PackError(PACK_ERROR.QUOTA, QUOTA_MESSAGE);
    throw error;
  }
  return meta;
}
