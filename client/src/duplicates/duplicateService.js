import { apiFetch } from "../lib/api.js";

// ONLINE-ONLY, ON PURPOSE — beside conflicts, reviews and admin, and for
// their reason. Removing a household as a duplicate is a decision about
// someone's data; two supervisors making it from two offline phones would be
// ordered by whichever found signal first, and could remove both copies. So
// nothing here touches Dexie and nothing is queued. Offline, the screen says
// it needs a connection.
//
// No field worker's path imports this file. A worker learns a duplicate was
// removed the way they learn any deletion: the tombstone arrives in their
// next pull and the record leaves their list.

const PATH = "/api/duplicates";

/**
 * One page of possible duplicates, oldest flag first.
 *
 * @param {object}  options
 * @param {string}  options.status  "open" | "dismissed" | "resolved"
 * @param {object=} options.after   { createdAt, id } from a previous page
 */
export function listDuplicates({ status = "open", after = null, limit = 25 } = {}) {
  const params = new URLSearchParams({ status, limit: String(limit) });
  if (after) {
    params.set("afterCreatedAt", after.createdAt);
    params.set("afterId", after.id);
  }
  return apiFetch(`${PATH}?${params.toString()}`);
}

/** "Not duplicates": the pair is never flagged again. */
export function dismissDuplicate(flagId) {
  return apiFetch(`${PATH}/${encodeURIComponent(flagId)}/dismiss`, { method: "POST" });
}

/**
 * Removes one record of the pair, as a tombstone written by the server.
 * Both versions are the ones on screen; if either record changed since, the
 * server refuses with a 409 and the queue is read again.
 */
export function removeDuplicate(flagId, { recordId, version, otherVersion }) {
  return apiFetch(`${PATH}/${encodeURIComponent(flagId)}/remove`, {
    method: "POST",
    body: { recordId, version, otherVersion },
  });
}
