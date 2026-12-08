import express from "express";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { requireAuth, requireLiveRole, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { FORM_TYPE_RE } from "../forms/formRules.js";
import { calendarDateIn, epochMsFromUnixSeconds } from "../utils/zonedTime.js";
import { CURRENT_REVIEW_JOIN, REVIEW_STATUS_SQL } from "../reviews/reviewSql.js";
import {
  CSV_BOM,
  buildColumns,
  csvRow,
  exportFilename,
  flattenRecord,
  headerRow,
} from "../export/csvRules.js";

// One form's records as a CSV file, for a supervisor's spreadsheet.
//
// Supervisors and admins only, re-checked in the database on every request,
// like the dashboard: this hands over the organisation's household answers in
// one file, which is exactly what a demoted or deactivated account must lose at
// once. It widens nothing — a supervisor already pulls the whole organisation
// onto their phone — but a CSV leaves the app's control entirely once saved,
// so where it goes after that is the supervisor's responsibility.
//
// Online-only and read-only. Nothing a field worker does passes through here.
//
// STREAMED, in keyset pages, so an organisation's whole register is never held
// in memory: each page is read, written to the socket, and dropped before the
// next is asked for. The socket's backpressure paces the reads, so a slow
// download does not make the server buffer the file.
//
// ONE SNAPSHOT for the whole file. Pages are ordered by (updated_at, id), and a
// record edited while the export runs would otherwise move behind the cursor
// and be written twice, once as it was and once as it is. With a consistent
// snapshot every page reads the database as it stood when the export began:
// no duplicates, no skips. The cost is one pooled connection held until the
// last page is written — see the known gap noted in CLAUDE.md.

const router = express.Router();

router.use(
  requireAuth,
  requireRole("supervisor", "admin"),
  requireLiveRole("supervisor", "admin")
);

const PAGE_SIZE = 500;

// Sorts before every value DATE_FORMAT can produce, so the first page uses the
// same query as every other (the conflict queue does the same).
const EPOCH_CURSOR = "1970-01-01 00:00:00.000000";

// (updated_at, id), not updated_at alone: one batch push writes many rows in
// the same millisecond, and a page boundary inside a tied group would skip or
// repeat rows. idx_records_org_updated serves the order; form_type and
// deleted_at are filtered as rows are read.
//
// The cursor's updated_at is DATE_FORMAT text, compared back as text MySQL
// converts to DATETIME(3) — exact, unlike a JavaScript Date. The timestamps
// written to the file come as UNIX_TIMESTAMP instead: instants, formatted in
// APP_TIMEZONE by csvRules.
//
// Never SELECT *: password_hash is one join away on both user joins.
const PAGE_SQL = `
  SELECT r.id,
         ar.name        AS areaName,
         r.form_version AS formVersion,
         UNIX_TIMESTAMP(r.created_at) AS createdAtEpoch,
         UNIX_TIMESTAMP(r.updated_at) AS updatedAtEpoch,
         UNIX_TIMESTAMP(r.deleted_at) AS deletedAtEpoch,
         cu.full_name   AS createdByName,
         uu.full_name   AS updatedByName,
         ${REVIEW_STATUS_SQL} AS reviewStatus,
         rv.remarks     AS reviewRemarks,
         r.payload,
         DATE_FORMAT(r.updated_at, '${SERVER_TIME_FORMAT}') AS cursorUpdatedAt
    FROM records r
    JOIN users cu      ON cu.id = r.created_by
    LEFT JOIN users uu ON uu.id = r.updated_by
    LEFT JOIN areas ar ON ar.id = r.area_id
    ${CURRENT_REVIEW_JOIN}
   WHERE r.organization_id = ?
     AND r.form_type = ?
     AND (? = 1 OR r.deleted_at IS NULL)
     AND (r.updated_at > ? OR (r.updated_at = ? AND r.id > ?))
   ORDER BY r.updated_at ASC, r.id ASC
   LIMIT ?`;

/**
 * Resolves when the socket can take more, or when the client has gone. Waiting
 * on "drain" alone would hang for ever on a closed connection, holding the
 * pooled connection and the snapshot with it.
 */
function writable(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}

// One line per export, whatever its outcome. Who, which form, how many rows —
// never a value from a record, so the log does not become a copy of the data.
function logExport(req, { formType, includeDeleted, rows, outcome }) {
  console.log(
    `[export] user=${req.user.id} formType=${formType} includeDeleted=${includeDeleted} ` +
      `rows=${rows} outcome=${outcome}`
  );
}

router.get(
  "/records.csv",
  asyncHandler(async (req, res) => {
    const { formType, includeDeleted: includeDeletedParam } = req.query;
    if (typeof formType !== "string" || !FORM_TYPE_RE.test(formType)) {
      return res.status(400).json({ error: "formType must be a form type such as household_survey." });
    }
    // Only "1" and "0" (or absent). A typo such as includeDeleted=yes would
    // otherwise quietly produce a file without the deleted rows its reader
    // believes it has.
    if (includeDeletedParam !== undefined && includeDeletedParam !== "0" && includeDeletedParam !== "1") {
      return res.status(400).json({ error: "includeDeleted must be 1 or 0." });
    }
    const includeDeleted = includeDeletedParam === "1";

    const conn = await pool.getConnection();
    let rows = 0;
    let started = false;
    let clientGone = false;
    res.on("close", () => {
      if (!res.writableFinished) clientGone = true;
    });

    try {
      await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
      try {
        const [definitions] = await conn.query(
          `SELECT version, fields
             FROM form_definitions
            WHERE organization_id = ? AND form_type = ? AND status = 'published'`,
          [req.user.organizationId, formType]
        );
        if (definitions.length === 0) {
          await conn.rollback();
          // The same answer for a form that exists only in another
          // organisation as for one that exists nowhere.
          return res.status(404).json({ error: `No published form called "${formType}".` });
        }

        // The file is named for APP_TIMEZONE's today by the database's clock,
        // the same clock and zone the dashboard uses.
        const [[clock]] = await conn.query(`SELECT UNIX_TIMESTAMP(NOW(3)) AS nowEpoch`);
        const today = calendarDateIn(epochMsFromUnixSeconds(clock.nowEpoch), config.appTimeZone);

        const columns = buildColumns(definitions, { includeDeleted });

        res.status(200);
        res.set({
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${exportFilename(formType, today)}"`,
          // Stops a browser from second-guessing text/csv into something it
          // renders. The /api prefix already sets Cache-Control: no-store.
          "X-Content-Type-Options": "nosniff",
        });
        started = true;
        res.write(CSV_BOM + headerRow(columns));

        let cursor = { updatedAt: EPOCH_CURSOR, id: "" };
        for (;;) {
          if (clientGone) break;

          const [page] = await conn.query(PAGE_SQL, [
            req.user.organizationId,
            formType,
            includeDeleted ? 1 : 0,
            cursor.updatedAt,
            cursor.updatedAt,
            cursor.id,
            PAGE_SIZE,
          ]);
          if (page.length === 0) break;

          let chunk = "";
          for (const row of page) {
            chunk += csvRow(
              flattenRecord(
                {
                  id: row.id,
                  areaName: row.areaName,
                  formVersion: row.formVersion,
                  createdAtMs: epochMsFromUnixSeconds(row.createdAtEpoch),
                  updatedAtMs: epochMsFromUnixSeconds(row.updatedAtEpoch),
                  deletedAtMs: epochMsFromUnixSeconds(row.deletedAtEpoch),
                  createdByName: row.createdByName,
                  updatedByName: row.updatedByName,
                  reviewStatus: row.reviewStatus,
                  reviewRemarks: row.reviewRemarks,
                  payload: row.payload,
                },
                columns,
                { timeZone: config.appTimeZone }
              )
            );
          }
          rows += page.length;

          const last = page[page.length - 1];
          cursor = { updatedAt: last.cursorUpdatedAt, id: last.id };

          if (!res.write(chunk)) await writable(res);
          if (page.length < PAGE_SIZE) break;
        }

        await conn.commit();
      } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
      }
    } catch (error) {
      if (started) {
        logExport(req, { formType, includeDeleted, rows, outcome: "failed" });
        // The header is gone, so no error status can follow. Destroying the
        // socket ends the chunked body without its terminator, which every
        // HTTP client reports as a failed download — the alternative, ending
        // normally, would hand the supervisor a truncated file that looks
        // complete. No error argument: it would be re-emitted on the socket,
        // and it is logged here instead.
        console.error(`[error] ${req.method} ${req.originalUrl}`, error);
        res.destroy();
        return;
      }
      throw error;
    } finally {
      conn.release();
    }

    if (clientGone) {
      logExport(req, { formType, includeDeleted, rows, outcome: "aborted" });
      return;
    }
    res.end();
    logExport(req, { formType, includeDeleted, rows, outcome: "completed" });
  })
);

export default router;
