import { db } from "../db/index.js";
import { deletePhotosOfRecords } from "../photos/photoStore.js";

// A household withdrew consent: this device deletes everything it holds about
// the record.
//
// THE ONE EXCEPTION TO "NEVER TOUCH A ROW WITH UNSENT WORK". Everywhere else
// sync protects a worker's unsent edit, because it is collected data that
// exists nowhere else (sync/pullRules.js). A withdrawn record's answers are
// what the household asked to have destroyed, and the server has already
// destroyed its own copies (server/consent/withdrawConsent.js). Keeping the
// edit would keep the answers on this phone; pushing it would be refused,
// consent_withdrawn, whatever its base. So it goes: the row, its payload, its
// unsent edits, the conflict copy beside it (serverConflict), the copy a
// resolution notice kept (resolvedNotice), the supervisor's review, and every
// photo of it the phone holds: taken here and not yet uploaded, or a viewed
// copy (the server has deleted its files too).
//
// Three ways a phone learns of it, and all three end here:
//   - a push for the record is answered REJECTED consent_withdrawn;
//   - the pull delivers the withdrawn tombstone (PULL_ACTION.PURGE);
//   - the resolutions feed delivers the closing of a conflict the withdrawal
//     closed (RESOLUTION_ACTION.PURGE).
//
// A hard delete, not a tombstone. A tombstone is how sync tells a phone that a
// record is gone; this one already knows, and a row saying the household
// existed is itself what was withdrawn. The record can never come back: the
// server refuses every push for it, and every later pull of it is the same
// withdrawn tombstone, written with the nil device id (so no device's pull
// leaves it out) and purged again on arrival. That is also why the purge may
// leave this install's device id in place, which deleting records otherwise
// may not (CLAUDE.md, "an install's device id never outlives its records").

/** The push answer that means "delete your copy". */
export const CONSENT_WITHDRAWN_REASON = "consent_withdrawn";

/** Whether a push result tells this device to purge the record. */
export function isWithdrawnPushResult(result) {
  return result?.status === "rejected" && result.reason === CONSENT_WITHDRAWN_REASON;
}

/**
 * Deletes this device's copies of the given records.
 *
 * @param {object} store  the deletes, inside the caller's transaction:
 *        { deleteRecord(id), deleteReview(recordId), deletePhotos(recordId) }
 * @param {Iterable<string>} recordIds
 * @returns {Promise<number>} how many distinct ids were purged
 */
export async function purgeWithdrawn(store, recordIds) {
  const ids = new Set(recordIds);
  for (const id of ids) {
    await store.deleteRecord(id);
    await store.deleteReview(id);
    await store.deletePhotos(id);
  }
  return ids.size;
}

/**
 * The store over IndexedDB. The caller's transaction must hold db.records,
 * db.reviews, db.attachments and db.attachmentBytes, so the record, its review
 * and its photos go together or not at all.
 */
export function dexieWithdrawnStore() {
  return {
    deleteRecord: (id) => db.records.delete(id),
    deleteReview: (recordId) => db.reviews.delete(recordId),
    deletePhotos: (recordId) => deletePhotosOfRecords([recordId]),
  };
}
