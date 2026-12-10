import { isMaskedValue, maskValue } from "./maskRules.js";
import { seesWholeOrganisation } from "../records/scope.js";

// Which sensitive answers the edit form shows read-only, and what is sent for
// them.
//
// A supervisor's or admin's phone is sent sensitive answers masked
// (server/masking/syncMasking.js): it holds "•••3210" where a household's
// number is. Those fields cannot be edited there. An input that started from
// a mask would either save the mask as an answer or make the supervisor type
// over an answer they were never shown. So the form shows the mask, read-only,
// and the save sends back exactly what the row held. The server reads a mask
// in a push as "not changed" and puts its own answer back.
//
// Read-only on the edit of a record the server already has:
//
//   any sensitive answer held as a mask   whoever is signed in. On a phone a
//                                         supervisor also uses, a worker can
//                                         meet one; their next sync brings the
//                                         answer back whole.
//   every sensitive field                 for a supervisor or admin. Their
//                                         phone is not where sensitive answers
//                                         are changed, even ones it still
//                                         holds whole until its next sync.
//
// A new record, and a supervisor's own capture not yet sent, are answered
// normally: those answers were typed on this phone.

/**
 * The read-only answers of a record being edited: Map(key -> the value the
 * row holds), empty for a new record.
 *
 * @param {object}      args
 * @param {object}      args.definition  the form version on screen
 * @param {object|null} args.record      the row being edited, null for new
 * @param {Map}         args.sensitive   key -> kind for the record's form type
 * @param {object|null} args.user        the signed-in user
 */
export function lockedAnswers({ definition, record, sensitive, user }) {
  const locked = new Map();
  if (!record || !definition || !sensitive || sensitive.size === 0) return locked;

  const onServer = record.syncedVersion !== null && record.syncedVersion !== undefined;
  const organisation = seesWholeOrganisation(user);
  const payload = record.payload ?? {};

  for (const field of definition.fields) {
    const kind = sensitive.get(field.key);
    if (kind === undefined) continue;
    const value = Object.hasOwn(payload, field.key) ? payload[field.key] : null;
    if (isMaskedValue(kind, value) || (organisation && onServer)) {
      locked.set(field.key, value ?? null);
    }
  }
  return locked;
}

/**
 * What a locked field shows: the mask the row holds, or the mask of an answer
 * it still holds whole. "—" when unanswered.
 */
export function lockedDisplay(kind, value) {
  if (value === null || value === undefined) return "—";
  return isMaskedValue(kind, value) ? value : maskValue(kind, value);
}

/** The payload a save sends: the form's answers, with every locked key as the row held it. */
export function withLockedAnswers(payload, locked) {
  if (!locked || locked.size === 0) return payload;
  const out = { ...payload };
  for (const [key, value] of locked) out[key] = value;
  return out;
}

/**
 * The definition the phone's own check is run against: the locked fields left
 * out. A mask is not an answer of its field's type, and the field was not
 * edited here; the server judges the answer it puts back.
 */
export function withoutLockedFields(definition, locked) {
  if (!locked || locked.size === 0) return definition;
  return { ...definition, fields: definition.fields.filter((field) => !locked.has(field.key)) };
}
