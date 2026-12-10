// Consent: what a form version asks a household before its answers are
// recorded, what a record must carry to show it was asked, and what withdrawing
// it requires. Pure, like the other *Rules.js files.
//
// Mirrored by client/src/consent/consentRules.js, which builds the block on the
// phone and checks it the same way; client/test/consentParity.test.js holds the
// two (and the two SHA-256 implementations) to the same answers.
//
// THE FORM SIDE. An admin ticks "Requires consent" on a form version and writes
// the statement the worker reads out, in any script. Both are part of the
// version and immutable once it is published, like its fields. The statement is
// stored NFC-normalised and trimmed, so the text a phone hashes is the text the
// server hashes, whatever keyboard typed it.
//
// THE RECORD SIDE. A new record on such a version carries, in its envelope and
// not in its answers:
//
//   { given: true, method: "verbal", formVersion, statementHash,
//     capturedBy, capturedAt }
//
// statementHash is SHA-256 of the statement's UTF-8 bytes, lower-case hex: it
// proves which words were read out, and that they were the words of THIS
// version, without the record repeating the statement. capturedAt is the
// phone's clock, informational only, like a location's capturedAt. capturedBy
// is overwritten by the server with the verified pusher, as created_by is.
//
// It is read ONLY from the push that inserts the record and never changes
// afterwards, the way short_code is handled: a later push may carry it, and it
// is not read. A refusal ("Consent refused") saves nothing at all, so there is
// no "given: false" to send.

import crypto from "node:crypto";

export const CONSENT_METHOD = Object.freeze({ VERBAL: "verbal" });

// Exactly these properties, so the block cannot carry anything else into the
// record past a check that only knew about these.
export const CONSENT_KEYS = Object.freeze([
  "given",
  "method",
  "formVersion",
  "statementHash",
  "capturedBy",
  "capturedAt",
]);

// Code points. A statement is read aloud at a doorstep; two thousand
// characters is several minutes of it.
export const MAX_CONSENT_STATEMENT_LENGTH = 2000;

// What a withdrawn record's review remarks become.
export const REDACTED_REMARKS = "[redacted]";

// Why consent was withdrawn: required, trimmed, in code points.
export const WITHDRAWAL_REASON = Object.freeze({ min: 3, max: 500 });

const HASH_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What Date.prototype.toISOString() writes, as for a location's capturedAt.
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** SHA-256 of the statement's UTF-8 bytes, lower-case hex. */
export function statementHash(statement) {
  return crypto.createHash("sha256").update(String(statement), "utf8").digest("hex");
}

/** The one spelling of a statement that is stored and hashed. "" when none. */
export function normaliseStatement(text) {
  return typeof text === "string" ? text.normalize("NFC").trim() : "";
}

/**
 * A definition's consent settings: { required, statement }. Returns
 * { value: { required, statement|null } } or { errors: [{ prop, message }] }.
 * Absent altogether means no consent asked, which is every form built before
 * consent existed.
 */
export function checkConsentSettings(consent) {
  if (consent === null || consent === undefined) {
    return { value: { required: false, statement: null } };
  }
  if (!isPlainObject(consent)) {
    return { errors: [{ prop: "consent", message: "Consent settings must be an object." }] };
  }

  const errors = [];
  for (const prop of Object.keys(consent)) {
    if (prop !== "required" && prop !== "statement") {
      errors.push({ prop: "consent", message: `"${prop.slice(0, 40)}" is not a consent setting.` });
    }
  }
  if (consent.required !== undefined && typeof consent.required !== "boolean") {
    errors.push({ prop: "consent.required", message: "Requires consent must be true or false." });
  }
  if (
    consent.statement !== undefined &&
    consent.statement !== null &&
    typeof consent.statement !== "string"
  ) {
    errors.push({ prop: "consent.statement", message: "The consent statement must be text." });
  }

  const required = consent.required === true;
  const statement = normaliseStatement(consent.statement);
  if (required && statement === "") {
    errors.push({
      prop: "consent.statement",
      message: "Write the consent statement the worker reads to the household.",
    });
  }
  if ([...statement].length > MAX_CONSENT_STATEMENT_LENGTH) {
    errors.push({
      prop: "consent.statement",
      message: `The consent statement must be at most ${MAX_CONSENT_STATEMENT_LENGTH} characters.`,
    });
  }

  if (errors.length > 0) return { errors };
  return { value: { required, statement: statement === "" ? null : statement } };
}

/**
 * Why this consent block does not show consent for this record, or null.
 *
 * @param {*} consent  the block off the wire
 * @param {object} expected
 * @param {number} expected.formVersion    the record's form version
 * @param {string} expected.statementHash  SHA-256 of that version's statement
 *
 * Messages describe the rule, never the value.
 */
export function checkConsentBlock(consent, { formVersion, statementHash: expectedHash }) {
  if (!isPlainObject(consent)) return "The record carries no consent.";
  for (const key of Object.keys(consent)) {
    if (!CONSENT_KEYS.includes(key)) return "The consent record has a property it should not have.";
  }
  for (const key of CONSENT_KEYS) {
    if (!Object.hasOwn(consent, key)) return `The consent record is missing ${key}.`;
  }
  if (consent.given !== true) return "Consent was not given.";
  if (consent.method !== CONSENT_METHOD.VERBAL) return "The consent method must be verbal.";
  if (consent.formVersion !== formVersion) {
    return "The consent was given for a different version of this form.";
  }
  if (typeof consent.statementHash !== "string" || !HASH_RE.test(consent.statementHash)) {
    return "The consent statement fingerprint is malformed.";
  }
  if (consent.statementHash !== expectedHash) {
    return "The consent was given to a different statement from this form version's.";
  }
  if (typeof consent.capturedBy !== "string" || !UUID_RE.test(consent.capturedBy)) {
    return "The consent record does not say who captured it.";
  }
  if (typeof consent.capturedAt !== "string" || !ISO_TIMESTAMP_RE.test(consent.capturedAt)) {
    return "The consent time must be written as YYYY-MM-DDTHH:MM:SS.sssZ.";
  }
  return null;
}

/**
 * Body of POST /api/records/:id/withdraw-consent: { reason }.
 * Returns { value: { reason } } trimmed, or { error: { message } }.
 */
export function validateWithdrawalInput(body) {
  const reason = body?.reason;
  if (typeof reason !== "string") return { error: { message: "A reason is required." } };
  const trimmed = reason.trim();
  const length = [...trimmed].length;
  if (length < WITHDRAWAL_REASON.min) {
    return { error: { message: `Give a reason of at least ${WITHDRAWAL_REASON.min} characters.` } };
  }
  if (length > WITHDRAWAL_REASON.max) {
    return { error: { message: `The reason must be at most ${WITHDRAWAL_REASON.max} characters.` } };
  }
  return { value: { reason: trimmed } };
}

/**
 * Whether a supervisor may withdraw consent for this record now.
 *
 * @param {object} args
 * @param {object} args.actor   { organizationId } from the verified token
 * @param {object|null} args.record  { organizationId, consentWithdrawnAt } as
 *        locked, or null when there is no such record
 * @returns {null | { status, reason, message }}  null: go ahead
 *
 * A deleted record may be withdrawn: a tombstone still holds the answers it was
 * deleted with, and erasing them is the point. Records with no consent block
 * (captured on a form that did not ask) may be too: the household's request to
 * be erased does not depend on whether the form asked first.
 */
export function withdrawalRefusal({ actor, record }) {
  if (!record || record.organizationId !== actor.organizationId) {
    return { status: 404, reason: "not_found", message: "Record not found." };
  }
  if (record.consentWithdrawnAt !== null && record.consentWithdrawnAt !== undefined) {
    return {
      status: 409,
      reason: "already_withdrawn",
      message: "Consent for this record has already been withdrawn and its answers erased.",
    };
  }
  return null;
}
