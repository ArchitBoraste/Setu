import { RESOLVED_DEVICE_ID } from "./pushRules.js";
import { sensitiveFieldsOf } from "../masking/maskRules.js";
import { maskedPayload, sensitiveDifferences } from "../masking/sensitiveFields.js";

// What GET /api/conflicts answers for one conflict, shaped from its row. Pure,
// so the masking of the three payloads it returns is tested without a database
// (server/test/maskedEndpoints.test.js).

/**
 * The API shape. Two copies, side by side, plus who and when for each.
 *
 * Every payload is masked (masking/sensitiveFields.js). A merge never sends a
 * sensitive value back: the client names the side it picked, and the resolve
 * route reads the value itself (fillSensitiveAnswers). sensitiveDiffers says
 * which masked answers really differ between the pushed copy and the record,
 * because two masks can look alike while the answers do not.
 */
export function toConflictView(row, byForm) {
  const submitted = maskedPayload(byForm, row.submittedFormType, row.submittedPayload);
  const superseded = maskedPayload(byForm, row.supersededFormType, row.supersededPayload);
  const current = maskedPayload(byForm, row.currentFormType, row.currentPayload);
  return {
    id: row.id,
    recordId: row.recordId,
    // What workers call the household. Null for a record an older build
    // inserted, until migration 010 is run again.
    shortCode: row.shortCode,
    // The village the household belongs to. Null for a record with no area.
    areaName: row.areaName,
    status: row.status,
    resolution: row.resolution,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedById
      ? { id: row.resolvedById, name: row.resolvedByName }
      : null,

    // The copy that lost. `receivedAt` is when the push was rejected, not when
    // the household was visited — record_conflicts has no capture time, and
    // naming it "received" keeps the screen from claiming one it does not have.
    submitted: {
      payload: submitted.payload,
      maskedFields: submitted.maskedFields,
      // Whether the losing push was a deletion: true, false, or null when it
      // was not recorded. Three values, not two, because the screen promises
      // different things for each — keeping a known deletion deletes the
      // record, keeping a known live edit restores it, and keeping an unknown
      // does neither. Collapsing null into false would have the preview promise
      // a restore the server then refuses to carry out.
      deleted: row.submittedDeleted === null ? null : row.submittedDeleted === 1,
      formType: row.submittedFormType,
      formVersion: row.submittedFormVersion,
      baseVersion: row.baseVersion,
      collidedWithVersion: row.serverVersion,
      byId: row.submittedById,
      byName: row.submittedByName,
      deviceId: row.submittedDeviceId,
      receivedAt: row.createdAt,
    },

    // What the resolution replaced, for kept_client and merged. Null for open
    // conflicts, for kept_server (nothing replaced), and for anything resolved
    // before migration 002 — whose replaced version was overwritten with no copy
    // kept, and is gone. `resolution` beside it is what lets the screen tell the
    // last case apart from the other two.
    superseded:
      row.supersededPayload === null
        ? null
        : {
            payload: superseded.payload,
            maskedFields: superseded.maskedFields,
            version: row.supersededVersion,
            formType: row.supersededFormType,
            formVersion: row.supersededFormVersion,
          },

    // The record as it stands now.
    current: {
      payload: current.payload,
      maskedFields: current.maskedFields,
      formType: row.currentFormType,
      formVersion: row.currentFormVersion,
      version: row.currentVersion,
      deviceId: row.currentDeviceId,
      // A version written by a resolution has no authoring device; the screen
      // says "resolved on the server" rather than printing the nil UUID at a
      // supervisor as though a phone called itself that.
      writtenByResolution: row.currentDeviceId === RESOLVED_DEVICE_ID,
      capturedById: row.currentCreatedById,
      capturedByName: row.currentCreatedByName,
      // Whose change the server last accepted. Now that workers in one area
      // edit each other's records, this — not the captor — is usually the
      // person the losing push collided with. Null when not recorded.
      updatedByName: row.currentUpdatedByName,
      capturedAt: row.currentCreatedAt,
      updatedAt: row.currentUpdatedAt,
      deletedAt: row.currentDeletedAt,
    },

    sensitiveDiffers: sensitiveDifferences(
      sensitiveFieldsOf(byForm, row.currentFormType),
      row.submittedPayload,
      row.currentPayload
    ),
  };
}
