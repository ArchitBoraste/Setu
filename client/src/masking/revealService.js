import { apiFetch } from "../lib/api.js";

// Online-only, like every supervisor surface it serves: a reveal is a decision
// to see one household's sensitive answer, and the server is the only place
// that both holds the value and writes down who asked and why
// (server/masking/reveal.js). Never retried: a second press is a person
// deciding to look again, and is logged again.

/**
 * One sensitive answer of a record, as the server holds it NOW.
 *
 * @param {string} recordId
 * @param {string} field   the field's key
 * @param {string} reason  3–200 characters, stored in the access log
 * @returns {Promise<{ recordId, field, value, revealedAt, grants? }>} grants,
 *   for a photo answer: id -> a short-lived token the image routes accept
 *   (X-Reveal-Grant) as proof of this logged reveal
 */
export function revealField(recordId, field, reason) {
  return apiFetch(`/api/records/${encodeURIComponent(recordId)}/reveal`, {
    method: "POST",
    body: { field, reason },
  });
}

/**
 * Withdraws a household's consent: the server erases the record's answers
 * everywhere it keeps them, in one transaction, and every phone deletes its
 * copy at its next sync. Cannot be undone.
 */
export function withdrawConsent(recordId, reason) {
  return apiFetch(`/api/records/${encodeURIComponent(recordId)}/withdraw-consent`, {
    method: "POST",
    body: { reason },
  });
}
