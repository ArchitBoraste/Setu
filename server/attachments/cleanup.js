import { ATTACHMENT_LIMITS } from "./attachmentRules.js";

// Uploads nobody finished, deleted after 24 hours: rows and files.
//
// A phone that started an upload and was then lost, reset, or simply never
// came back online leaves chunks on disk that nothing will ever assemble. The
// 24 hours are counted from init, not from the last chunk, so the rule is one
// indexed range read; a phone still uploading the same photo a day later finds
// it gone (404), starts it again, and loses nothing it still holds.
//
// Only 'uploading' rows. A complete photo is deleted only with its record
// (consent withdrawal, duplicate removal), never by age.
//
// Rows first, then files, each row deleted only if it is still incomplete: a
// complete that lands between the read and the delete keeps its photo.

const BATCH = 500;

/**
 * @param {object} deps
 * @param {object} deps.db     pool-shaped: query(sql, params)
 * @param {object} deps.store  createAttachmentStore(root)
 * @returns {Promise<number>}  how many uploads were deleted
 */
export async function sweepAbandonedUploads({ db, store, abandonAfterMs = ATTACHMENT_LIMITS.abandonAfterMs }) {
  let deleted = 0;
  for (;;) {
    const [rows] = await db.query(
      `SELECT id, organization_id AS organizationId, record_id AS recordId
         FROM attachments
        WHERE status = 'uploading' AND created_at < NOW(3) - INTERVAL ? SECOND
        ORDER BY created_at
        LIMIT ?`,
      [Math.floor(abandonAfterMs / 1000), BATCH]
    );
    if (rows.length === 0) return deleted;

    for (const row of rows) {
      const [result] = await db.query(`DELETE FROM attachments WHERE id = ? AND status = 'uploading'`, [row.id]);
      if (result.affectedRows !== 1) continue;
      await store.deleteAttachment(row);
      deleted += 1;
    }
    if (rows.length < BATCH) return deleted;
  }
}

/**
 * Runs the sweep now and then every hour, in this process. unref'd, so it
 * never keeps the server alive on its own; a failure is logged and the next
 * run tries again.
 */
export function startAttachmentSweeper({ db, store, everyMs = 60 * 60 * 1000 }) {
  const run = () =>
    sweepAbandonedUploads({ db, store })
      .then((count) => {
        if (count > 0) console.log(`[attachments] deleted ${count} upload(s) abandoned for 24 hours`);
      })
      .catch((error) => console.error("[attachments] sweep failed", error));
  void run();
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
