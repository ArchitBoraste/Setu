import { SYNC_STATE } from "../records/syncState.js";

// What a supervisor's review means on THIS device, decided over plain objects.
//
// Pure, with no Dexie, like sync/pullRules.js and records/scope.js, so it can be
// tested with literals. The sync engine stores what these functions choose; the
// record list draws what they say.
//
// A review is about ONE VERSION of a record, as the server confirmed it. It
// never changes the record (see server/reviews/reviewRules.js), so the device
// keeps reviews in a table of their own and compares the two only on screen.
//
// WHICH VERSION A DEVICE HOLDS. Not `record.version`: that is this phone's own
// write counter, bumped by every local save, and it parts from the server's
// numbering as soon as a worker saves twice between syncs — a record captured
// and edited twice offline is local version 3 and server version 1. The
// server-confirmed version is `syncedVersion`. And a row holding unsent work
// (pending, refused, or in conflict) has been edited on this phone since
// whatever the server last confirmed, whatever that number is.

export const REVIEW_DECISION = Object.freeze({
  APPROVED: "approved",
  REJECTED: "rejected",
});

// What the list shows beside a record.
export const REVIEW_BADGE = Object.freeze({
  PENDING: "pending_review",
  APPROVED: "approved",
  REJECTED: "rejected",
  // A decision exists, but about answers this device no longer holds: the
  // record was changed since — here and not yet sent, or by somebody else.
  EDITED: "edited_since_review",
});

export const REVIEW_BADGE_LABEL = Object.freeze({
  [REVIEW_BADGE.PENDING]: "Pending review",
  [REVIEW_BADGE.APPROVED]: "Approved",
  [REVIEW_BADGE.REJECTED]: "Rejected",
  [REVIEW_BADGE.EDITED]: "Edited since review",
});

// The server's limit (server/reviews/reviewRules.js), counted the same way:
// characters as a person sees them, after trimming. Not textarea maxLength,
// which counts UTF-16 units and would stop at 250 of some emoji.
export const MAX_REMARKS_LENGTH = 500;

/** Characters in remarks as the server will count them: trimmed, by code point. */
export function remarksLength(text) {
  return typeof text === "string" ? [...text.trim()].length : 0;
}

/**
 * Why this decision cannot be sent with these remarks, or null if it can.
 *
 * The screen's half of rule 4, so a supervisor is told before pressing rather
 * than by a 400. The server checks again and has the last word.
 */
export function remarksProblem(decision, text) {
  const length = remarksLength(text);
  if (decision === REVIEW_DECISION.REJECTED && length === 0) {
    return "Say what needs fixing. The worker sees these remarks.";
  }
  if (length > MAX_REMARKS_LENGTH) {
    return `Remarks can be at most ${MAX_REMARKS_LENGTH} characters (now ${length}).`;
  }
  return null;
}

/**
 * Is `candidate` newer than the review already stored for its record?
 *
 * Newer is later reviewedAt, then larger id — exactly the server's order
 * (compareReviews in server/reviews/reviewRules.js), so a phone and the
 * supervisor's screen pick the same winner even for two reviews filed inside
 * one millisecond.
 *
 * reviewedAt is the server's fixed-width timestamp, so string order is time
 * order and it is never parsed (see lib/time.js). An equal review is NOT newer:
 * the same review delivered twice — a replayed window, a second worker's sync on
 * a shared phone — changes nothing.
 *
 * @param {{ reviewedAt, reviewId }}       candidate
 * @param {{ reviewedAt, reviewId }|null}  stored
 */
export function isNewerReview(candidate, stored) {
  if (!stored) return true;
  if (candidate.reviewedAt !== stored.reviewedAt) return candidate.reviewedAt > stored.reviewedAt;
  return candidate.reviewId > stored.reviewId;
}

/**
 * The row the device stores for one review from GET /api/sync/reviews. Fields
 * named, not spread, so nothing the server adds later lands in IndexedDB
 * unexamined.
 */
export function toStoredReview(wire) {
  return {
    recordId: wire.recordId,
    reviewId: wire.reviewId,
    recordVersion: wire.recordVersion,
    decision: wire.decision,
    // Plain text. Rendered as text, never as markup.
    remarks: wire.remarks ?? null,
    reviewedById: wire.reviewedById ?? null,
    reviewedByName: wire.reviewedByName ?? null,
    // The server's string, stored as sent and only ever sliced for display.
    reviewedAt: wire.reviewedAt,
  };
}

/**
 * The badge for one record on this device, or null for none.
 *
 *   no badge          a deleted record (it is not in anyone's queue), or one
 *                     this device captured and has never sent: the server has
 *                     no version of it for anybody to review yet
 *   Pending review    on the server, no review of any version known here
 *   Edited since      a review exists, but not of the version this device
 *     review          holds — the worker's own unsent fix, or a later version
 *                     somebody else saved. The decision is shown beside it as
 *                     history, never as the record's status.
 *   Approved /        the review is of exactly the version this device holds,
 *     Rejected        and nothing on this phone has changed it since
 *
 * A device that holds an OLDER version than the one reviewed (a pull still to
 * come) also reads "Edited since review": its copy is not what the supervisor
 * judged. The next sync brings the reviewed version, and the badge with it.
 *
 * @param {object}      record  the Dexie row
 * @param {object|null} review  the stored review for that record, or null
 */
export function reviewBadge(record, review) {
  if (!record || record.deletedAt != null) return null;
  if (!review) {
    return record.syncedVersion == null ? null : REVIEW_BADGE.PENDING;
  }
  if (record.syncState !== SYNC_STATE.SYNCED) return REVIEW_BADGE.EDITED;
  if (record.syncedVersion !== review.recordVersion) return REVIEW_BADGE.EDITED;
  return review.decision === REVIEW_DECISION.REJECTED
    ? REVIEW_BADGE.REJECTED
    : REVIEW_BADGE.APPROVED;
}

/**
 * The "Needs fixing" filter: rejected, and not yet edited. Once the worker
 * saves a fix the record leaves this list at once, offline, before any sync —
 * the fix is waiting to go, and nothing about it is the supervisor's turn yet.
 */
export function needsFixing(record, review) {
  return reviewBadge(record, review) === REVIEW_BADGE.REJECTED;
}

/**
 * Of the rejections a sync just delivered, the records that now need fixing on
 * this device — for the notice shown after that sync. Counted once the record
 * pages have been applied too, so a rejection of a version the worker has
 * already moved past, or of a record they cannot see, is not announced.
 *
 * A supervisor's own rejections are left out: news to the worker, not to the
 * person who wrote them.
 *
 * @param {Array<{ record, review }>} delivered  each delivered rejection, with
 *        the local record (or null) and the review now stored for it
 * @param {{ userId }} user
 */
export function rejectionsToAnnounce(delivered, user) {
  return delivered.filter(
    ({ record, review }) =>
      review != null &&
      review.reviewedById !== user.userId &&
      needsFixing(record, review)
  ).length;
}
