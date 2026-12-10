import crypto from "crypto";
import { writeServerVersion } from "../sync/serverWrite.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { REDACTED_REMARKS, validateWithdrawalInput, withdrawalRefusal } from "./consentRules.js";

// WITHDRAWING CONSENT ERASES THE RECORD.
//
// Under the DPDP Act a household may withdraw the consent it gave, and the
// answers collected on that consent must go. Hiding them is not enough, and
// neither is a tombstone that still carries them: every copy the server keeps
// is emptied, in one transaction, so there is no moment at which the record is
// marked withdrawn while some table still holds what was said at the door.
//
// WHAT IS SCRUBBED (WITHDRAWAL_SCRUB below, and server/test/withdrawConsent
// .test.js holds every JSON and free-text column in schema.sql to it):
//   records              payload -> {}, as a new version written through
//                        serverWrite.js: version + 1, device_id the nil UUID,
//                        updated_by the supervisor, deleted_at kept or set.
//                        consent_withdrawn_at is set, which is what every phone
//                        that pulls the tombstone reads as "delete your copy".
//   record_conflicts     payload (the pushed copy) and superseded_payload (what
//                        a resolution replaced) -> {}. Open conflicts are
//                        closed as kept_server: the record they were about is
//                        gone, and a phone purges on hearing the resolution.
//   duplicate_flags      removed_payload -> {} where THIS record was the one
//                        removed, and reasons -> ["[redacted]"] on every flag
//                        it is part of (a distance from a neighbour's household
//                        is a location by another name).
//   record_match_keys    normalised name and phone and the coordinates -> NULL,
//                        and record_version moved to the withdrawn version.
//                        Not deleted: duplicate detection runs after a push has
//                        answered, and a late one for an earlier version would
//                        re-insert a deleted row. Its version guard refuses to
//                        overwrite a newer row, so a blank row at the new
//                        version stays blank.
//   record_reviews       remarks -> "[redacted]". A reviewer may have written
//                        the household's details there; the decision and when
//                        it was made stay.
//   attachments          every row naming the record DELETED, and the
//                        record's folder under ATTACHMENT_DIR deleted with it
//                        (photos, thumbnails, unfinished uploads). A photo is
//                        not synced, so no tombstone is needed: a phone learns
//                        of the withdrawal from the record and purges its own
//                        photo copies with it (client/src/records/consentPurge.js).
//
// WHAT IS KEPT, ON PURPOSE:
//   records.consent      the block the record was captured with (method,
//                        version, statement hash, worker, time): the proof that
//                        consent was given, which is needed after it is
//                        withdrawn. It holds no answer.
//   records.short_code   a name on a card in the household's hands; erasing it
//                        would only make a later question about it unanswerable.
//   consent_events       the "given" and "withdrawn" events, with the
//                        withdrawing supervisor's reason.
//   sensitive_access_log who revealed what, when and why: an audit of access,
//                        holding field keys, never values.
//   duplicate_flags      the OTHER household's removed_payload, where that one
//                        was removed as a duplicate of this. It is theirs.
//
// Supervisors and admins only, online only (requireLiveRole), reason required.
// The record is locked first, as push, conflict resolve and duplicate removal
// lock it, so a push in flight either lands before (and is erased with the
// rest) or after (and is refused consent_withdrawn).

export const WITHDRAWAL_SCRUB = Object.freeze({
  scrubbed: Object.freeze([
    "records.payload",
    "record_conflicts.payload",
    "record_conflicts.superseded_payload",
    "duplicate_flags.removed_payload",
    "duplicate_flags.reasons",
    "record_match_keys.name_norm",
    "record_match_keys.phone_norm",
    "record_match_keys.lat",
    "record_match_keys.lng",
    "record_reviews.remarks",
  ]),
  kept: Object.freeze({
    "records.consent": "proof that consent was given; holds no answer",
    "consent_events.reason": "the withdrawing supervisor's own reason",
    "sensitive_access_log.reason": "an audit of access; field keys, never values",
    "form_definitions.fields": "the questions, not anyone's answers",
    "form_definitions.consent_statement": "the statement read out, not anyone's answer",
  }),
});

const LOCK_SQL = `
  SELECT id,
         organization_id AS organizationId,
         area_id         AS areaId,
         form_type       AS formType,
         form_version    AS formVersion,
         version,
         DATE_FORMAT(deleted_at, '${SERVER_TIME_FORMAT}') AS deletedAt,
         DATE_FORMAT(consent_withdrawn_at, '${SERVER_TIME_FORMAT}') AS consentWithdrawnAt
    FROM records
   WHERE id = ?
   FOR UPDATE`;

const EMPTY_PAYLOAD = "{}";

/**
 * Withdraws consent for one record and erases its answers, in one transaction.
 *
 * @param {object} conn    a pooled connection, not in a transaction
 * @param {object} args
 * @param {object} args.actor     { id, organizationId } from the verified token
 * @param {string} args.recordId
 * @param {string} args.reason    validated and trimmed (validateWithdrawalInput)
 * @param {object} args.store     the photo store: deleteRecordFiles(orgId, recordId)
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function withdrawConsent(conn, { actor, recordId, reason, store }) {
  // Required, not defaulted: a withdrawal that forgot the photos would erase
  // the answers and leave the pictures of the household on disk.
  if (typeof store?.deleteRecordFiles !== "function") throw new Error("withdrawConsent needs the photo store");
  await conn.beginTransaction();
  try {
    const [[record]] = await conn.query(LOCK_SQL, [recordId]);
    const refusal = withdrawalRefusal({ actor, record: record ?? null });
    if (refusal) {
      await conn.rollback();
      return { status: refusal.status, body: { error: refusal.message, reason: refusal.reason } };
    }

    // Read once, so the tombstone, the withdrawal time, the closed conflicts
    // and the event all carry the same instant.
    const [[{ serverNow }]] = await conn.query(
      `SELECT DATE_FORMAT(NOW(3), '${SERVER_TIME_FORMAT}') AS serverNow`
    );
    const version = record.version + 1;

    // A tombstone keeps the time it was first deleted, as a resolution's does.
    await writeServerVersion(conn, {
      recordId,
      formType: record.formType,
      formVersion: record.formVersion,
      payloadText: EMPTY_PAYLOAD,
      version,
      actorId: actor.id,
      serverNow,
      deletedAt: record.deletedAt ?? serverNow,
    });
    await conn.query(`UPDATE records SET consent_withdrawn_at = ? WHERE id = ?`, [serverNow, recordId]);

    // Open conflicts first, while they can still be told apart from resolved
    // ones: closed as kept_server, because nothing anyone pushed survives.
    const [closed] = await conn.query(
      `UPDATE record_conflicts
          SET status = 'resolved', resolution = 'kept_server',
              resolved_by = ?, resolved_at = ?
        WHERE record_id = ? AND status = 'open'`,
      [actor.id, serverNow, recordId]
    );
    await conn.query(
      `UPDATE record_conflicts
          SET payload = CAST(? AS JSON),
              superseded_payload = IF(superseded_payload IS NULL, NULL, CAST(? AS JSON))
        WHERE record_id = ?`,
      [EMPTY_PAYLOAD, EMPTY_PAYLOAD, recordId]
    );

    await conn.query(
      `UPDATE duplicate_flags
          SET removed_payload = CAST(? AS JSON)
        WHERE removed_record_id = ? AND removed_payload IS NOT NULL`,
      [EMPTY_PAYLOAD, recordId]
    );
    await conn.query(
      `UPDATE duplicate_flags
          SET reasons = JSON_ARRAY(?)
        WHERE record_id = ? OR candidate_id = ?`,
      [REDACTED_REMARKS, recordId, recordId]
    );

    // A blank row at the new version, inserted if the record never had one,
    // so a late detection for an earlier version cannot bring keys back. See
    // storeKeys in duplicates/duplicateDetection.js for the version guard.
    await conn.query(
      `INSERT INTO record_match_keys
         (record_id, organization_id, area_id, record_version, live,
          name_norm, phone_norm, lat, lng)
       VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, NULL)
       ON DUPLICATE KEY UPDATE
         live = 0, name_norm = NULL, phone_norm = NULL, lat = NULL, lng = NULL,
         record_version = GREATEST(record_version, ?)`,
      [recordId, record.organizationId, record.areaId ?? null, version, version]
    );

    await conn.query(
      `UPDATE record_reviews SET remarks = ? WHERE record_id = ? AND remarks IS NOT NULL`,
      [REDACTED_REMARKS, recordId]
    );

    await conn.query(
      `INSERT INTO consent_events
         (id, organization_id, record_id, event, actor_id, method,
          form_version, statement_hash, reason, occurred_at)
       VALUES (?, ?, ?, 'withdrawn', ?, NULL, ?, NULL, ?, ?)`,
      [crypto.randomUUID(), record.organizationId, recordId, actor.id, record.formVersion, reason, serverNow]
    );

    // The photos: rows, then the record's folder on disk — finished photos
    // and half-finished uploads alike. The files go BEFORE the commit, not
    // after: if deleting them fails, the withdrawal fails and is tried again,
    // rather than succeeding with the household's photos still on disk. A
    // commit that then fails leaves rows naming files that are already gone,
    // and the retried withdrawal deletes those rows. A late upload for this
    // record is refused at init (410), and one already mid-chunk finds its
    // row gone (404).
    const [photos] = await conn.query(
      `DELETE FROM attachments WHERE record_id = ? AND organization_id = ?`,
      [recordId, record.organizationId]
    );
    await store.deleteRecordFiles(record.organizationId, recordId);

    await conn.commit();
    return {
      status: 200,
      body: {
        recordId,
        version,
        consentWithdrawnAt: serverNow,
        conflictsClosed: closed?.affectedRows ?? 0,
        photosDeleted: photos?.affectedRows ?? 0,
      },
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/records/:id/withdraw-consent { reason }, mounted by
 * routes/recordPrivacy.js behind the supervisor checks. Takes its database as
 * an argument, so it is tested without one.
 *
 * @param {object} deps
 * @param {object} deps.db     pool-shaped: getConnection()
 * @param {object} deps.store  the photo store (attachments/attachmentStore.js)
 */
export function createWithdrawHandler({ db, store }) {
  return async function withdraw(req, res) {
    const { id } = req.params;
    if (!UUID_RE.test(String(id ?? ""))) return res.status(400).json({ error: "record id must be a UUID" });
    const input = validateWithdrawalInput(req.body);
    if (input.error) return res.status(400).json({ error: input.error.message });

    const conn = await db.getConnection();
    try {
      const result = await withdrawConsent(conn, {
        actor: { id: req.user.id, organizationId: req.user.organizationId },
        recordId: id,
        reason: input.value.reason,
        store,
      });
      if (result.status === 200) {
        // Who erased which record, never what it held.
        console.log(
          `[consent] ${req.user.id} withdrew consent for record ${result.body.recordId} ` +
            `(${result.body.conflictsClosed} open conflict(s) closed)`
        );
      }
      res.status(result.status).json(result.body);
    } finally {
      conn.release();
    }
  };
}
