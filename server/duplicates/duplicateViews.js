import { maskedPayload } from "../masking/sensitiveFields.js";

// What GET /api/duplicates answers for one pair, shaped from its row. Pure, so
// the masking of the payloads it returns is tested without a database
// (server/test/maskedEndpoints.test.js).

// Payloads masked (masking/sensitiveFields.js). The reasons say what matched
// ("same phone") without the value, and each answer can be revealed, logged,
// through POST /api/records/:id/reveal.
function toSide(row, alias, byForm) {
  const masked = maskedPayload(byForm, row[`${alias}FormType`], row[`${alias}Payload`]);
  return {
    id: row[`${alias}Id`],
    shortCode: row[`${alias}ShortCode`],
    formType: row[`${alias}FormType`],
    formVersion: row[`${alias}FormVersion`],
    payload: masked.payload,
    maskedFields: masked.maskedFields,
    version: row[`${alias}Version`],
    areaName: row[`${alias}AreaName`],
    createdByName: row[`${alias}CreatedByName`],
    updatedByName: row[`${alias}UpdatedByName`],
    createdAt: row[`${alias}CreatedAt`],
    updatedAt: row[`${alias}UpdatedAt`],
    deletedAt: row[`${alias}DeletedAt`],
    hasOpenConflict: row[`${alias}HasOpenConflict`] === 1,
  };
}

export function toQueueItem(row, byForm) {
  const removed = maskedPayload(byForm, row.removedFormType, row.removedPayload);
  return {
    id: row.id,
    status: row.status,
    score: Number(row.score),
    reasons: row.reasons,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
    decidedByName: row.decidedByName,
    // The record whose write found the pair, and the one it looked like.
    record: toSide(row, "a", byForm),
    candidate: toSide(row, "b", byForm),
    // What a removal replaced with a tombstone, kept because records keeps
    // no history. Null unless resolved.
    removed:
      row.removedRecordId === null
        ? null
        : {
            recordId: row.removedRecordId,
            version: row.removedVersion,
            formType: row.removedFormType,
            formVersion: row.removedFormVersion,
            payload: removed.payload,
            maskedFields: removed.maskedFields,
          },
  };
}
