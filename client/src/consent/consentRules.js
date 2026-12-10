import { sha256Hex } from "../lib/sha256.js";

// The phone's half of consent: whether a form version asks for it, the block a
// new record carries when the household agreed, and the same check the server
// applies to that block. Mirrors server/consent/consentRules.js;
// client/test/consentParity.test.js holds the two to the same answers.
//
// Offline, like everything on the capture path: the statement and its version
// came down with the form, the hash is computed here, and the block is saved in
// IndexedDB with the record. Nothing waits for the network.

export const CONSENT_METHOD = Object.freeze({ VERBAL: "verbal" });

export const CONSENT_KEYS = Object.freeze([
  "given",
  "method",
  "formVersion",
  "statementHash",
  "capturedBy",
  "capturedAt",
]);

// How long a supervisor's reason for a withdrawal may be, in code points.
// The server's WITHDRAWAL_REASON; the parity test holds them equal.
export const WITHDRAWAL_REASON = Object.freeze({ min: 3, max: 500 });

/** Why a withdrawal reason is not acceptable, or null. The server checks again. */
export function withdrawalReasonProblem(reason) {
  const length = [...String(reason ?? "").trim()].length;
  if (length < WITHDRAWAL_REASON.min) {
    return `Give a reason of at least ${WITHDRAWAL_REASON.min} characters.`;
  }
  if (length > WITHDRAWAL_REASON.max) {
    return `The reason must be at most ${WITHDRAWAL_REASON.max} characters.`;
  }
  return null;
}

const HASH_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** SHA-256 of the statement's UTF-8 bytes, lower-case hex: the server's hash. */
export function statementHash(statement) {
  return sha256Hex(String(statement));
}

/**
 * Whether this form version asks the household for consent before capture.
 * A version stored before consent existed has no settings and asks nothing.
 */
export function consentRequired(definition) {
  return (
    definition?.consent?.required === true &&
    typeof definition.consent.statement === "string" &&
    definition.consent.statement !== ""
  );
}

/**
 * The block a new record carries when the household agreed.
 *
 * @param {object} args
 * @param {object} args.definition  the form version the record is captured on
 * @param {string} args.userId      the worker capturing it
 * @param {Date}   [args.now]       the phone's clock: informational only
 */
export function buildConsentBlock({ definition, userId, now = new Date() }) {
  return {
    given: true,
    method: CONSENT_METHOD.VERBAL,
    formVersion: definition.version,
    statementHash: statementHash(definition.consent.statement),
    capturedBy: userId,
    capturedAt: now.toISOString(),
  };
}

/**
 * Why this block does not show consent for this record, or null. The server's
 * check, word for word, so a record the phone thinks is fine is one the server
 * accepts.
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
 * Whether a record as the server sent it has had consent withdrawn — its
 * answers erased on the server, and to be erased here. See
 * records/consentPurge.js.
 */
export function isWithdrawn(remote) {
  return typeof remote?.consentWithdrawnAt === "string" && remote.consentWithdrawnAt !== "";
}
