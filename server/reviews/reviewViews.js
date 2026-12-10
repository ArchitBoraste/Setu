import { maskedPayload } from "../masking/sensitiveFields.js";

// What the review routes answer, shaped from their rows. Pure, so the masking
// of every payload they return is tested without a database
// (server/test/maskedEndpoints.test.js).
//
// Every payload is masked (masking/sensitiveFields.js); maskedFields lists the
// keys hidden, which the screen offers to reveal through POST
// /api/records/:id/reveal, logged.

/** GET /api/records/:id/review: the record. */
export function toRecordReviewView(record, byForm) {
  const masked = maskedPayload(byForm, record.formType, record.payload);
  return {
    id: record.id,
    shortCode: record.shortCode ?? null,
    formType: record.formType,
    formVersion: record.formVersion,
    payload: masked.payload,
    maskedFields: masked.maskedFields,
    version: record.version,
    areaName: record.areaName ?? null,
    createdByName: record.createdByName,
    updatedByName: record.updatedByName ?? null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
    // How consent was recorded (no answer in it), and whether it has been
    // withdrawn: the screen offers "Withdraw consent" while it has not.
    consent: record.consent ?? null,
    consentWithdrawnAt: record.consentWithdrawnAt ?? null,
    // EXISTS comes back as 1/0. The API speaks booleans.
    hasOpenConflict: Number(record.hasOpenConflict) === 1,
  };
}

function reviewFrom(row, prefix) {
  if (row[`${prefix}Id`] === null) return null;
  return {
    id: row[`${prefix}Id`],
    recordVersion: row[`${prefix}Version`],
    decision: row[`${prefix}Decision`],
    remarks: row[`${prefix}Remarks`],
  };
}

/** GET /api/reviews: one row of the queue. */
export function toQueueItem(row, byForm) {
  const review = reviewFrom(row, "review");
  const last = reviewFrom(row, "lastReview");
  const masked = maskedPayload(byForm, row.formType, row.payload);
  return {
    recordId: row.id,
    shortCode: row.shortCode ?? null,
    areaName: row.areaName ?? null,
    formType: row.formType,
    formVersion: row.formVersion,
    payload: masked.payload,
    maskedFields: masked.maskedFields,
    version: row.version,
    createdByName: row.createdByName,
    updatedByName: row.updatedByName ?? null,
    updatedAt: row.updatedAt,
    status: row.status,
    hasOpenConflict: Number(row.hasOpenConflict) === 1,
    // The review that sets the status; null on the pending tab.
    review: review && {
      ...review,
      reviewedByName: row.reviewedByName ?? null,
      reviewedAt: row.reviewedAt,
    },
    // The latest review of any version. On the pending tab, the one a record
    // came back from: what the supervisor asked to have fixed.
    lastReview: last && {
      ...last,
      reviewedByName: row.lastReviewedByName ?? null,
      reviewedAt: row.lastReviewedAt,
    },
  };
}
