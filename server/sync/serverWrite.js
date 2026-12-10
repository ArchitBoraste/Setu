import { RESOLVED_DEVICE_ID } from "./pushRules.js";

/**
 * Writes a version of a record that no device made: a supervisor's decision,
 * taken on the server.
 *
 * Two decisions write this way: resolving a conflict (routes/conflicts.js) and
 * removing a duplicate household (routes/duplicates.js). One function, so the
 * two can never drift apart on the rules that keep every phone right about the
 * row afterwards. The caller holds the records row FOR UPDATE, has decided the
 * new content under that lock, and commits.
 *
 * The same write rules the push route follows, not a privileged shortcut past
 * them:
 *
 *   version + 1   a decision is a write to the row like any other, and a
 *                 device that does not see the version move has no way to know
 *                 its base is stale. The caller passes the new version.
 *
 *   updated_at    set EXPLICITLY, to the server's clock read once in the
 *                 caller's transaction, never left to the column's ON UPDATE
 *                 clause. MySQL does not fire that clause when an UPDATE writes
 *                 values identical to the ones stored, and a merge that happens
 *                 to reproduce the stored payload is exactly such a write — it
 *                 would keep its old updated_at, fall outside every later delta
 *                 window, and never reach another device again.
 *
 *   device_id     the reserved id. See RESOLVED_DEVICE_ID in pushRules.js: it
 *                 is what stops a device that never saw this decision from
 *                 pushing a stale base, being read as its own echo, and
 *                 overwriting a supervisor's judgement with nothing raised.
 *
 *   deleted_at    decided by the caller: a tombstone keeps the time it was
 *                 first raised, a restore clears it.
 *
 *   updated_by    the decider, from the verified token. The new version is
 *                 their decision, and every device's list says so — rather
 *                 than naming whichever worker's push happened to land last.
 *
 * short_code, area_id, created_by and created_at are never touched: a decision
 * about a record's content does not rename, move or re-attribute it.
 *
 * @param {object} conn  a connection inside the caller's transaction
 * @param {object} write
 * @param {string} write.recordId
 * @param {string} write.formType
 * @param {number} write.formVersion
 * @param {string} write.payloadText  the payload as JSON text
 * @param {number} write.version      the new version: the locked one + 1
 * @param {string} write.actorId      the verified caller
 * @param {string} write.serverNow    NOW(3), read once in the transaction
 * @param {string|null} write.deletedAt
 */
export async function writeServerVersion(conn, write) {
  await conn.query(
    `UPDATE records
        SET form_type = ?, form_version = ?, payload = CAST(? AS JSON),
            version = ?, device_id = ?, updated_by = ?, updated_at = ?,
            deleted_at = ?
      WHERE id = ?`,
    [
      write.formType,
      write.formVersion,
      write.payloadText,
      write.version,
      RESOLVED_DEVICE_ID,
      write.actorId,
      write.serverNow,
      write.deletedAt,
      write.recordId,
    ]
  );
}
