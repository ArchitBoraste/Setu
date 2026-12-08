// What a supervisor's review may say, when it may be recorded, and what a
// record's review status is.
//
// Pure, like sync/pushRules.js and sync/conflictRules.js: no Express, no MySQL,
// no clock. routes/reviews.js locks the record, reads what these functions
// need, and does what they decide. Every refusal a supervisor can meet is
// decided here, so each one is tested with literals.
//
// THE RULE EVERYTHING ELSE FOLLOWS: A REVIEW NEVER WRITES TO `records`.
//
// A review is a remark about one VERSION of a record, kept in record_reviews.
// The record's status is the latest review (reviewed_at, then id) of the
// version it holds now, and "pending" when there is none. An edit makes a new
// version nobody has reviewed, so a fixed rejection returns to the queue with
// no state to update — and an approval cannot race a worker's edit into a
// conflict, because it never touches the version the edit is checked against.
//
// reviewSql.js states the same rule as the SQL fragment every query uses;
// currentReview() below is its statement in JavaScript, held to the same
// ordering by tests.

export const REVIEW_DECISION = Object.freeze({
  APPROVED: "approved",
  REJECTED: "rejected",
});

export const REVIEW_STATUS = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
});

// What the queue may be asked for, in the order its tabs show them.
export const REVIEW_STATUSES = Object.freeze([
  REVIEW_STATUS.PENDING,
  REVIEW_STATUS.APPROVED,
  REVIEW_STATUS.REJECTED,
]);

/** Characters, as MySQL's CHAR_LENGTH counts them: code points, not bytes. */
export const MAX_REMARKS_LENGTH = 500;

// Why a review was refused. The screen picks its sentence by these, and its
// next step: a stale or conflicted record is reloaded, a missing one dropped.
export const REVIEW_REFUSAL = Object.freeze({
  INVALID_DECISION: "invalid_decision",
  INVALID_VERSION: "invalid_version",
  INVALID_REMARKS: "invalid_remarks",
  REMARKS_REQUIRED: "remarks_required",
  REMARKS_TOO_LONG: "remarks_too_long",
  NOT_FOUND: "not_found",
  DELETED: "deleted",
  OPEN_CONFLICT: "open_conflict",
  STALE_VERSION: "stale_version",
});

const DECISIONS = new Set(Object.values(REVIEW_DECISION));

// Code points, so a remark in Devanagari is measured the way the database
// measures it. Every Devanagari letter and sign is one code point; an emoji
// outside the Basic Multilingual Plane is one here and two in .length, and
// counting it as two would refuse a remark MySQL would have stored.
function characterCount(text) {
  return [...text].length;
}

/**
 * The body of POST /api/records/:id/review, checked and normalised.
 *
 *   decision  "approved" or "rejected"
 *   version   the record version the reviewer READ — a positive integer, sent as
 *             a number. It is what makes a review about something definite:
 *             without it, a supervisor reading v3 could approve v4 that a
 *             worker saved a second earlier, answers they never saw.
 *   remarks   plain text, trimmed. Required (1–500) to reject: "rejected" with
 *             no reason tells a worker in a village nothing they can fix.
 *             Optional (≤ 500) to approve; empty is stored as NULL, not "".
 *
 * Remarks are kept exactly as typed apart from the trim: no HTML is parsed or
 * stripped, because none is ever rendered. Every screen shows them as text.
 *
 * @returns {{ value: { decision, version, remarks } } | { error: { reason, message } }}
 */
export function validateReviewInput(body) {
  const fail = (reason, message) => ({ error: { reason, message } });
  const { decision, version, remarks } = body ?? {};

  if (!DECISIONS.has(decision)) {
    return fail(REVIEW_REFUSAL.INVALID_DECISION, "decision must be approved or rejected.");
  }

  // A number, not "4": the version is something the client was given as a
  // number and hands back, and accepting text invites "4.0" and " 4".
  if (!Number.isInteger(version) || version < 1) {
    return fail(REVIEW_REFUSAL.INVALID_VERSION, "version must be the record version you reviewed.");
  }

  let text = null;
  if (remarks !== undefined && remarks !== null) {
    if (typeof remarks !== "string") {
      return fail(REVIEW_REFUSAL.INVALID_REMARKS, "remarks must be text.");
    }
    const trimmed = remarks.trim();
    text = trimmed === "" ? null : trimmed;
  }

  if (decision === REVIEW_DECISION.REJECTED && text === null) {
    return fail(
      REVIEW_REFUSAL.REMARKS_REQUIRED,
      "Say what needs fixing: remarks are required to reject a record."
    );
  }
  if (text !== null && characterCount(text) > MAX_REMARKS_LENGTH) {
    return fail(
      REVIEW_REFUSAL.REMARKS_TOO_LONG,
      `Remarks can be at most ${MAX_REMARKS_LENGTH} characters.`
    );
  }

  return { value: { decision, version, remarks: text } };
}

/**
 * Whether a checked review may be recorded against the record as it stands,
 * read under its row lock.
 *
 * Each refusal is something the supervisor did not see and should:
 *
 *   404 not_found       no record, or one in another organisation. One answer
 *                       for both: which of the two it is, is itself none of
 *                       the caller's business.
 *   409 deleted         a deleted household is not in the queue; there is
 *                       nothing left to approve or send back.
 *   409 open_conflict   two versions are in dispute. Reviewing either would
 *                       judge answers that may not survive the resolution;
 *                       resolve the conflict first, then review what stands.
 *   409 stale_version   the record changed after the supervisor opened it.
 *                       The review was of answers that are no longer the
 *                       record's, so it is refused rather than filed against
 *                       a version nobody read.
 *
 * Checked in that order, from the most final to the most fixable: a reload
 * cannot help a deleted record, and a stale version re-read under an open
 * conflict would only be refused again for the conflict. Every 409 carries the
 * current version so the screen can reload and say what changed.
 *
 * @param {object} input
 * @param {object} input.actor            { organizationId } from the verified token
 * @param {object|null} input.record      { id, organizationId, version, deletedAt }
 * @param {boolean} input.hasOpenConflict
 * @param {object} input.review           validateReviewInput's value
 */
export function planReview({ actor, record, hasOpenConflict, review }) {
  if (!record || record.organizationId !== actor.organizationId) {
    return {
      error: { status: 404, reason: REVIEW_REFUSAL.NOT_FOUND, message: "Record not found." },
    };
  }

  const refuse = (reason, message) => ({
    error: { status: 409, reason, message, currentVersion: record.version },
  });

  if (record.deletedAt !== null && record.deletedAt !== undefined) {
    return refuse(REVIEW_REFUSAL.DELETED, "This record has been deleted, so it no longer needs a review.");
  }
  if (hasOpenConflict) {
    return refuse(
      REVIEW_REFUSAL.OPEN_CONFLICT,
      "This record has an open conflict. Resolve it first, then review the version that stands."
    );
  }
  if (record.version !== review.version) {
    return refuse(
      REVIEW_REFUSAL.STALE_VERSION,
      `This record changed after you opened it: it is now version ${record.version}, ` +
        `and you reviewed version ${review.version}.`
    );
  }

  return {
    value: {
      // The record's own organisation, already checked equal to the caller's.
      // Taken from the locked row so nothing off the wire can file a review
      // under another organisation.
      organizationId: record.organizationId,
      recordId: record.id,
      recordVersion: record.version,
      decision: review.decision,
      remarks: review.remarks,
    },
  };
}

/**
 * The feed's and the status rule's order: reviewed_at, then id. Ascending.
 *
 * id breaks ties because two reviews of one record can share a millisecond —
 * the row lock serialises them, but NOW(3) can read the same value twice. The
 * winner of such a tie is arbitrary, and it is the SAME arbitrary winner in
 * MySQL, on the server's screens and on every phone, which is what matters.
 */
export function compareReviews(a, b) {
  if (a.reviewedAt !== b.reviewedAt) return a.reviewedAt < b.reviewedAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/**
 * The review that decides this record's status now: the latest review of the
 * version the record holds, or null. Reviews of earlier versions never count —
 * they were about answers the record no longer has.
 *
 * @param {{ version }} record
 * @param {Array<{ id, recordVersion, decision, reviewedAt }>} reviews  any order
 */
export function currentReview(record, reviews) {
  let latest = null;
  for (const review of reviews ?? []) {
    if (review.recordVersion !== record.version) continue;
    if (latest === null || compareReviews(review, latest) > 0) latest = review;
  }
  return latest;
}

/** pending, approved or rejected: the rule in the header, for one record. */
export function reviewStatus(record, reviews) {
  const review = currentReview(record, reviews);
  return review === null ? REVIEW_STATUS.PENDING : review.decision;
}

/** The queue's ?status=, or null when it is not one of the three. */
export function parseReviewStatus(status) {
  if (status === undefined) return REVIEW_STATUS.PENDING;
  return REVIEW_STATUSES.includes(status) ? status : null;
}
