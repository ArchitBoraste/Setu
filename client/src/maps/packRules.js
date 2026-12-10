// What the Map screen says about an area's offline map, decided from what the
// phone holds and what the server last said.
//
// Pure, no browser globals: client/test/packRules.test.js. The downloads
// themselves are packStore.js.

export const PACK_STATE = Object.freeze({
  // The server has no pack for this area yet: an admin has not placed one.
  UNAVAILABLE: "unavailable",
  // The server has one; this phone does not.
  NOT_DOWNLOADED: "not_downloaded",
  // This phone holds the server's current version.
  CURRENT: "current",
  // The server's version is newer (or just different) than this phone's.
  UPDATE_AVAILABLE: "update_available",
  // This phone holds one, and the server could not be asked (offline).
  DOWNLOADED_UNCHECKED: "downloaded_unchecked",
  // This phone holds one the server no longer offers. Kept and used: a map
  // a worker relies on does not disappear because an admin moved a file.
  WITHDRAWN: "withdrawn",
  // Neither: offline, and nothing on the phone.
  UNKNOWN: "unknown",
});

/**
 * @param {object|null}      local   the stored metadata ({ version, bytes, ... }) or null
 * @param {object|null|undefined} remote  the server's area view ({ pack }), or
 *                                   undefined when the server could not be asked
 */
export function packState(local, remote) {
  if (remote === undefined) return local ? PACK_STATE.DOWNLOADED_UNCHECKED : PACK_STATE.UNKNOWN;
  const offered = remote?.pack ?? null;
  if (!offered) return local ? PACK_STATE.WITHDRAWN : PACK_STATE.UNAVAILABLE;
  if (!local) return PACK_STATE.NOT_DOWNLOADED;
  return local.version === offered.version ? PACK_STATE.CURRENT : PACK_STATE.UPDATE_AVAILABLE;
}

/** The version an ETag names: our server's ETags are the version in quotes. */
export function versionFromEtag(etag) {
  if (typeof etag !== "string") return null;
  const match = /^"([^"]+)"$/.exec(etag.trim());
  return match ? match[1] : null;
}

/** "7.4 MB", "820 KB": what a person on a data plan needs to know. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1000 * 1000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  const mb = bytes / (1000 * 1000);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

// Room to spare beyond the pack itself: the browser's own bookkeeping, and
// the old version of the pack, which stays until the new one is stored.
export const QUOTA_MARGIN_BYTES = 5 * 1000 * 1000;

/**
 * Whether a pack of `bytes` should fit, from navigator.storage.estimate().
 * True when the browser will not say (the put itself then decides).
 */
export function fitsQuota(estimate, bytes) {
  const quota = estimate?.quota;
  const usage = estimate?.usage;
  if (!Number.isFinite(quota) || !Number.isFinite(usage)) return true;
  return quota - usage >= bytes + QUOTA_MARGIN_BYTES;
}

/** Download progress as a whole percentage, or null when the size is unknown. */
export function percentOf(received, total) {
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.min(100, Math.floor((received / total) * 100));
}
