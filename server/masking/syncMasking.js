import { ORGANISATION_ROLES } from "../sync/scopeRules.js";
import {
  isMaskedValue,
  maskPayload,
  sensitiveFieldsByForm,
  sensitiveFieldsOf,
} from "./maskRules.js";

// What the sync feeds give a supervisor's or admin's phone, and how a push from
// a phone holding masks is read.
//
// WHY THE FEEDS MASK FOR THESE ROLES. A supervisor's pull is the whole
// organisation. Sent in full, it put every household's sensitive answers in
// one IndexedDB, offline, readable with developer tools, and beside the point
// of reveal and the access log: anything the supervisor wanted to see unlogged
// was already on their phone. So /api/sync/pull, /api/sync/resolutions and the
// push answers mask sensitive answers for supervisors and admins exactly as
// the online screens do. A field worker's feeds stay whole: the worker needs
// the household's phone number at the door, and their phone holds one area.
//
// WHY MASKS CAN COME BACK. Supervisors and admins capture and edit on the
// phone like everyone else (CaptureScreen is every role's screen). Their phone
// holds "•••3210" where the household's number was, the field is read-only
// there, and the push sends the whole payload, masks included. A mask must
// never be written over the answer it hides, and refusing every such push
// would mean a supervisor could never correct a name on a record with a phone
// number. So a masked value in a push means "not changed by me": the server
// puts back the answer it holds (restoreMaskedAnswers), and refuses the one
// push where there is nothing to put back, an insert carrying a mask
// (REJECT sensitive_masked). Either way no mask is ever stored.
//
// The same reading applies to every role. On a phone shared by a supervisor
// and a worker, the supervisor's pull can leave masks in rows the worker then
// edits, and their push is read the same way.

/** Whether this actor's sync feeds carry masked answers. */
export function masksSyncFor(actor) {
  return ORGANISATION_ROLES.has(actor?.role);
}

/**
 * Map(formType -> Map(key -> kind)) from the definitions a push already
 * loaded (drafts included there; only published versions mark a key, as
 * loadSensitiveFields reads them).
 */
export function sensitiveFromDefinitions(definitions) {
  const published = [...(definitions?.values?.() ?? [])].filter((def) => def.status === "published");
  return sensitiveFieldsByForm(published);
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The keys of a payload whose answer is a mask of its own kind. */
export function maskedKeysOf(payload, sensitive) {
  const keys = [];
  if (!isPlainObject(payload) || !sensitive || sensitive.size === 0) return keys;
  for (const [key, kind] of sensitive) {
    if (Object.hasOwn(payload, key) && isMaskedValue(kind, payload[key])) keys.push(key);
  }
  return keys;
}

/**
 * The definition and payload validatePayload is shown while a push still
 * holds masks: the masked keys left out, and not required. A mask is not an
 * answer of its field's type ("•••" is no number), and it is not judged as
 * one: once the server has put the stored answer back, the whole payload is
 * validated again against the real definition (applyOne in routes/sync.js).
 */
export function relaxForMaskedAnswers(definition, payload, maskedKeys) {
  if (maskedKeys.length === 0) return { definition, payload };
  const masked = new Set(maskedKeys);
  const probe = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!masked.has(key)) probe[key] = value;
  }
  return {
    definition: {
      ...definition,
      fields: definition.fields.map((field) =>
        masked.has(field.key) ? { ...field, required: false } : field
      ),
    },
    payload: probe,
  };
}

/**
 * A pushed payload with every masked sensitive answer replaced by the answer
 * the server holds, or why it cannot be.
 *
 * @param {object}      payload        the pushed answers
 * @param {object|null} storedPayload  the record's answers as locked, null for
 *                                     an insert
 * @param {Map}         sensitive      key -> kind for the record's form type
 * @returns {{ payload: object, restored: string[] } | { error: { message } }}
 *          `payload` is a copy when anything was restored, the input otherwise.
 *
 * The stored answer is put back even when the mask is of an older one (a
 * phone that edited from a stale base): the key was not changed by this push
 * either way, and a conflict filed from it must not offer the supervisor
 * "keep the worker's version" with a mask in it.
 */
export function restoreMaskedAnswers(payload, storedPayload, sensitive) {
  const keys = maskedKeysOf(payload, sensitive);
  if (keys.length === 0) return { payload, restored: [] };

  if (!isPlainObject(storedPayload)) {
    return {
      error: {
        message:
          "This new record holds a hidden answer instead of a real one. " +
          "Enter the answer again before it can be sent.",
      },
    };
  }

  // A key the server holds no answer for goes back to unanswered: "not
  // changed by me" over nothing is nothing. The mask itself is never kept.
  const out = { ...payload };
  for (const key of keys) {
    const stored = storedPayload[key];
    out[key] = stored === undefined ? null : stored;
  }
  return { payload: out, restored: keys };
}

/** A payload as a supervisor's phone receives it, with the keys masked. */
export function syncMaskedPayload(byForm, formType, payload) {
  if (payload === null || payload === undefined) return { payload, maskedFields: [] };
  return maskPayload(payload, sensitiveFieldsOf(byForm, formType));
}

/**
 * A pulled record (or the record a resolution carries) for a supervisor's
 * phone. maskedFields travels with it, so the phone knows which answers it
 * holds only as masks: those fields are read-only there, and the row is
 * fetched again whole if a field worker on the same phone needs it.
 */
export function maskRecordForSync(byForm, record) {
  const { payload, maskedFields } = syncMaskedPayload(byForm, record.formType, record.payload);
  return { ...record, payload, maskedFields };
}

/**
 * A resolution for a supervisor's phone: the record, the copy that was filed,
 * and the copy the decision replaced, each masked under its own form type.
 */
export function maskResolutionForSync(byForm, resolution) {
  const submitted = {
    ...resolution.submitted,
    payload: syncMaskedPayload(byForm, resolution.submitted.formType, resolution.submitted.payload)
      .payload,
  };
  const superseded =
    resolution.superseded === null
      ? null
      : {
          ...resolution.superseded,
          payload: syncMaskedPayload(
            byForm,
            resolution.superseded.formType,
            resolution.superseded.payload
          ).payload,
        };
  return {
    ...resolution,
    submitted,
    superseded,
    record: maskRecordForSync(byForm, resolution.record),
  };
}
