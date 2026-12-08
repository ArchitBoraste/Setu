import { apiFetch } from "../lib/api.js";

// ONLINE-ONLY, ON PURPOSE — the third privileged surface beside
// conflicts/conflictService.js and admin/adminService.js, and for their reason:
// approving or sending back a record is a decision one person takes about
// someone else's work. Two supervisors deciding about one record from two
// offline phones would be ordered by whichever found signal first, and a
// decision queued on a phone would be about a version of the record that may
// have moved by the time it lands. So nothing here touches Dexie and nothing is
// queued. Offline, the screen says it needs a connection.
//
// It does not touch capture. No path a field worker uses to save, edit or sync
// a record imports this file. Workers LEARN of decisions through the sync feed
// (GET /api/sync/reviews), which the sync engine reads like any other.
//
// Every call goes through apiFetch on a relative /api/ path, so the Vite dev
// proxy and production Nginx both route it.

const QUEUE_PATH = "/api/reviews";
const RECORDS_PATH = "/api/records";

/**
 * One page of the organisation's records with this review status, oldest
 * change first.
 *
 * @param {object}  options
 * @param {string}  options.status  "pending" | "approved" | "rejected"
 * @param {object=} options.after   { updatedAt, id } from a previous page
 */
export function listReviewQueue({ status = "pending", after = null, limit = 50 } = {}) {
  const params = new URLSearchParams({ status, limit: String(limit) });
  if (after) {
    // Both halves of the keyset or neither.
    params.set("afterUpdatedAt", after.updatedAt);
    params.set("afterId", after.id);
  }
  return apiFetch(`${QUEUE_PATH}?${params.toString()}`);
}

/** One record as the server holds it now, with its status and review history. */
export function getRecordForReview(recordId) {
  return apiFetch(`${RECORDS_PATH}/${encodeURIComponent(recordId)}/review`);
}

/**
 * Approves or sends back ONE version of a record.
 *
 * `version` is the version the supervisor read on screen. The server refuses
 * the review with a 409 if the record has moved since, is deleted, or has an
 * open conflict — the screen reloads the record and says which.
 *
 * Not retried, like a resolution. A second press is a person deciding to; a
 * retried review that had already landed would only file the same decision
 * twice.
 */
export function submitReview(recordId, { decision, remarks, version }) {
  return apiFetch(`${RECORDS_PATH}/${encodeURIComponent(recordId)}/review`, {
    method: "POST",
    body: { decision, version, ...(remarks ? { remarks } : {}) },
  });
}
