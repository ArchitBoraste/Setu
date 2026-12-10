import { maskPayload, sensitiveFieldsByForm, sensitiveFieldsOf } from "./maskRules.js";
import { samePayload } from "../lib/payload.js";

// Sensitive answers on a field worker's screen: masked until tapped.
//
// NOT A SECURITY BOUNDARY, and nothing here pretends to be. The phone holds the
// full answers in IndexedDB, offline, because the worker needs them at the
// household; anyone with the unlocked phone and developer tools can read them.
// What this does is keep a household's phone number off the screen of whoever
// is standing next to the worker, the way a banking app hides a balance. The
// boundary is the server: every supervisor and admin API masks before anything
// leaves it, and unmasks one answer only through POST /api/records/:id/reveal,
// which logs it (server/masking/). A reveal here is local and logged nowhere.
//
// The same rules as the server (maskRules.js, held to them by
// client/test/maskRulesParity.test.js), read from the forms on this phone: a
// key is sensitive if any version of the form marks it.

/** Map(formType -> Map(key -> kind)) from the forms this phone holds. */
export function deviceSensitiveFields(catalog) {
  return sensitiveFieldsByForm(catalog ?? []);
}

/**
 * The copies kept beside a row — the server's copy beside a conflict, the
 * answers a resolution notice holds — with their sensitive answers masked, as
 * a patch for the row, or null when nothing changes.
 *
 * For a supervisor's or admin's phone, where this IS stored, not just shown:
 * the server now sends those copies masked, and this masks the ones it sent
 * whole before. The row's own payload is not touched here; a synced row is
 * re-masked by its pull, and an unsent one is work the phone has not
 * delivered.
 */
export function maskHeldCopies(row, byForm) {
  const sensitive = sensitiveFieldsOf(byForm, row?.formType);
  if (!row || sensitive.size === 0) return null;

  const patch = {};
  const conflictPayload = row.serverConflict?.payload;
  if (conflictPayload) {
    const masked = maskPayload(conflictPayload, sensitive);
    if (!samePayload(masked.payload, conflictPayload)) {
      patch.serverConflict = { ...row.serverConflict, payload: masked.payload };
    }
  }
  if (row.resolvedNotice) {
    let changed = false;
    const notice = { ...row.resolvedNotice };
    for (const key of Object.keys(notice)) {
      if (!key.endsWith("Payload") || !notice[key]) continue;
      const masked = maskPayload(notice[key], sensitive).payload;
      if (!samePayload(masked, notice[key])) {
        notice[key] = masked;
        changed = true;
      }
    }
    if (changed) patch.resolvedNotice = notice;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * A record as the list shows it with its sensitive answers hidden: its own
 * payload, the server's copy beside a conflict, and the copies a resolution
 * notice kept, all masked. The input is never changed.
 *
 * @returns {{ record: object, hidden: boolean }}  hidden: whether anything was
 *          masked, so the screen offers "Show" only when there is something
 *          to show.
 */
export function maskedRecordView(record, byForm) {
  const sensitive = sensitiveFieldsOf(byForm, record?.formType);
  if (!record || sensitive.size === 0) return { record, hidden: false };

  let hidden = false;
  const mask = (payload) => {
    if (payload === null || payload === undefined) return payload;
    const result = maskPayload(payload, sensitive);
    if (result.maskedFields.length > 0) hidden = true;
    return result.payload;
  };

  const view = { ...record, payload: mask(record.payload) };
  if (record.serverConflict?.payload) {
    view.serverConflict = { ...record.serverConflict, payload: mask(record.serverConflict.payload) };
  }
  if (record.resolvedNotice) {
    const notice = { ...record.resolvedNotice };
    for (const key of Object.keys(notice)) {
      if (key.endsWith("Payload")) notice[key] = mask(notice[key]);
    }
    view.resolvedNotice = notice;
  }
  return { record: view, hidden };
}
