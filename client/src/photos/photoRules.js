// Photos on the phone: which ids a payload names, what a photo answer looks
// like, and which cached photos the size cap evicts. Pure, with no imports
// (client/test/photoCache.test.js).

// Mirrors ATTACHMENT_ID_RE in server/forms/formRules.js: lower case only, so
// one photo has one spelling everywhere, a file path included.
export const PHOTO_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const MAX_PHOTOS_PER_FIELD = 5;

// Viewed photos kept on the phone, sealed, beyond the ones it took itself.
// Photos waiting to upload never count against it and are never evicted.
export const PHOTO_CACHE_BYTES = 50 * 1024 * 1024;

/** Whether a stored answer is a list of photo ids (not a mask, not empty). */
export function isPhotoList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && PHOTO_ID_RE.test(id));
}

/**
 * Every photo id a payload names, in any field. Without the definition: a
 * photo answer is the only array of ids a payload can hold, and a discard
 * that missed a field would delete a photo the record still names.
 */
export function photoIdsIn(payload) {
  const ids = new Set();
  if (payload === null || typeof payload !== "object") return ids;
  for (const value of Object.values(payload)) {
    if (!Array.isArray(value)) continue;
    for (const id of value) if (typeof id === "string" && PHOTO_ID_RE.test(id)) ids.add(id);
  }
  return ids;
}

/** "1 photo", "3 photos". */
export function photoCountText(count) {
  return `${count} photo${count === 1 ? "" : "s"}`;
}

/** The bytes a cached metadata row stands for: the files it holds. */
export function heldBytes(row) {
  return (row.hasFull ? row.fullSize ?? 0 : 0) + (row.hasThumb ? row.thumbSize ?? 0 : 0);
}

/**
 * Which cached photos to evict so what is held fits `capBytes`: least
 * recently viewed first. Only state "cached" is ever chosen; a photo still
 * waiting to upload, or uploaded for a record not yet accepted, is the only
 * copy there is.
 *
 * @param {Array} rows  attachments metadata rows
 * @returns {string[]}  ids to delete
 */
export function evictionPlan(rows, capBytes = PHOTO_CACHE_BYTES) {
  const cached = rows.filter((row) => row.state === "cached");
  let total = cached.reduce((sum, row) => sum + heldBytes(row), 0);
  if (total <= capBytes) return [];
  const oldestFirst = [...cached].sort(
    (a, b) => (a.lastViewedAt ?? 0) - (b.lastViewedAt ?? 0) || String(a.id).localeCompare(String(b.id))
  );
  const evict = [];
  for (const row of oldestFirst) {
    if (total <= capBytes) break;
    evict.push(row.id);
    total -= heldBytes(row);
  }
  return evict;
}
