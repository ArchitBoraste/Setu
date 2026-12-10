import crypto from "crypto";
import { retryAfterSeconds } from "../utils/loginLimiter.js";
import { FIELD_KEY_RE } from "../forms/formRules.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { MASK_KIND, checkAccessReason, sensitiveFieldsOf } from "./maskRules.js";
import { GRANT_TTL_MS, issueGrant } from "../attachments/revealGrants.js";
import { loadSensitiveFields } from "./sensitiveFields.js";
import { tooManyRevealsMessage } from "./revealLimits.js";

// POST /api/records/:id/reveal { field, reason } — one masked answer, in full.
//
// Mounted by routes/recordPrivacy.js behind requireAuth, requireRole and
// requireLiveRole (supervisor, admin). The handler takes its database and its
// limiter as arguments, so it is tested without either
// (server/test/reveal.test.js).
//
// ORDER: validate (free) -> rate limit (counted) -> read the record -> refuse
// or log -> answer. The sensitive_access_log row is written before the value
// is sent: if the insert fails the request fails, and there is no order of
// events in which a value leaves without its row.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The record and the server's clock in one read, so the log row and the
// answer carry the same instant without a second round trip.
const REVEAL_SQL = `
  SELECT id,
         form_type AS formType,
         payload,
         DATE_FORMAT(consent_withdrawn_at, '${SERVER_TIME_FORMAT}') AS consentWithdrawnAt,
         DATE_FORMAT(NOW(3), '${SERVER_TIME_FORMAT}') AS serverNow
    FROM records
   WHERE id = ? AND organization_id = ?`;

/**
 * Checks what can be checked without the database or the limiter: a malformed
 * request costs nothing and counts against nothing.
 */
export function validateRevealInput(params, body) {
  if (!UUID_RE.test(String(params?.id ?? ""))) {
    return { error: "record id must be a UUID" };
  }
  const field = body?.field;
  if (typeof field !== "string" || !FIELD_KEY_RE.test(field)) {
    return { error: "field must be a field key" };
  }
  const reasonProblem = checkAccessReason(body?.reason);
  if (reasonProblem) return { error: reasonProblem };
  return { value: { recordId: params.id, field, reason: body.reason.trim() } };
}

/**
 * @param {object} deps
 * @param {object} deps.db       pool-shaped: query(sql, params)
 * @param {object} deps.limiter  createRevealLimiter(), one per process
 * @param {Buffer} [deps.grantKey]  signs photo reveal grants (config.attachments)
 * @param {Function} [deps.now]     ms clock, for grants
 */
export function createRevealHandler({ db, limiter, grantKey = null, now = () => Date.now() }) {
  return async function reveal(req, res) {
    const input = validateRevealInput(req.params, req.body);
    if (input.error) return res.status(400).json({ error: input.error });
    const { recordId, field, reason } = input.value;

    // Counted before the database is asked anything: see beginReveal.
    const gate = limiter.begin(req.user.id);
    if (!gate.allowed) {
      res.set("Retry-After", String(retryAfterSeconds(gate.retryAfterMs)));
      return res
        .status(429)
        .json({ error: tooManyRevealsMessage(gate.retryAfterMs), reason: "rate_limited" });
    }

    let record;
    let byForm;
    try {
      [[record]] = await db.query(REVEAL_SQL, [recordId, req.user.organizationId]);
      byForm = record ? await loadSensitiveFields(db, req.user.organizationId) : null;
    } catch (err) {
      // Broke before anything was decided: it must not use up the account's
      // reveals, or an outage would lock out every supervisor who retried.
      limiter.release(gate.attempt);
      throw err;
    }

    // One answer for missing and for another organisation's.
    if (!record) return res.status(404).json({ error: "Record not found." });
    if (record.consentWithdrawnAt !== null && record.consentWithdrawnAt !== undefined) {
      return res.status(409).json({
        error: "Consent for this record was withdrawn and its answers erased.",
        reason: "consent_withdrawn",
      });
    }
    // Only a masked answer is revealed this way. Anything else was never
    // hidden, and letting this route read it would make the log say "reveal"
    // about something that needed none.
    if (!sensitiveFieldsOf(byForm, record.formType).has(field)) {
      return res.status(400).json({ error: "That field is not marked sensitive.", reason: "not_sensitive" });
    }
    const value = record.payload?.[field];
    if (value === null || value === undefined) {
      return res.status(404).json({ error: "This record has no answer for that field." });
    }

    // Logged first. If this insert fails, the request fails and nothing is
    // sent; there is no order in which a value leaves without its row.
    await db.query(
      `INSERT INTO sensitive_access_log
         (id, organization_id, user_id, action, record_id, field_key, form_type, reason, accessed_at)
       VALUES (?, ?, ?, 'reveal', ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        req.user.organizationId,
        req.user.id,
        recordId,
        field,
        record.formType,
        reason,
        record.serverNow,
      ]
    );

    // A photo answer is a list of attachment ids, and the image routes refuse
    // a sensitive photo to this role without proof of a reveal. So beside each
    // id goes a short-lived grant for this user and that photo — issued here,
    // after the log row, like the value itself.
    const kind = sensitiveFieldsOf(byForm, record.formType).get(field);
    if (kind === MASK_KIND.PHOTO && Array.isArray(value) && grantKey) {
      const issuedAt = now();
      const grants = Object.fromEntries(
        value.map((attachmentId) => [
          attachmentId,
          issueGrant({ key: grantKey, userId: req.user.id, attachmentId, now: issuedAt }),
        ])
      );
      return res.json({ recordId, field, value, grants, grantTtlMs: GRANT_TTL_MS, revealedAt: record.serverNow });
    }

    res.json({ recordId, field, value, revealedAt: record.serverNow });
  };
}
