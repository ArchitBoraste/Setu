import express from "express";
import { PassThrough, pipeline } from "node:stream";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { requireAuth, requireLiveRole, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { FORM_TYPE_RE } from "../forms/formRules.js";
import { calendarDateIn, epochMsFromUnixSeconds, isoInZone } from "../utils/zonedTime.js";
import { CURRENT_REVIEW_JOIN, REVIEW_STATUS_SQL } from "../reviews/reviewSql.js";
import {
  CSV_BOM,
  buildColumns,
  csvRow,
  exportFilename,
  flattenRecord,
  headerRow,
} from "../export/csvRules.js";
import { createRecordsWorkbook } from "../export/xlsxWriter.js";
import { sensitiveFieldsByForm, sensitiveFieldsOf } from "../masking/maskRules.js";
import { parseSensitiveExportBody, sensitiveExportLogger } from "../export/sensitiveExport.js";

// One form's records as a file for a supervisor's spreadsheet: CSV, or Excel.
//
// Supervisors and admins only, re-checked in the database on every request,
// like the dashboard: this hands over the organisation's household answers in
// one file, which is exactly what a demoted or deactivated account must lose at
// once. It widens nothing — a supervisor already pulls the whole organisation
// onto their phone — but a file leaves the app's control entirely once saved,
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
//
// The two formats share everything up to the bytes: the query string, the
// snapshot, the columns (csvRules.buildColumns), the pages and each row's
// cells (csvRules.flattenRecord). Only the writer differs.
//
// MASKED BY DEFAULT. GET /records.csv and /records.xlsx mask every field a
// form marks sensitive, and say so in the column header (csvRules.buildColumns).
// The full answers come only from POST /sensitive/records.csv and .xlsx: admins
// only, with a reason, and a sensitive_access_log row written before the first
// byte of the file. A supervisor who needs one household's number reveals that
// one answer, logged, instead of exporting the register.
//
// WITHDRAWN RECORDS ARE NEVER EXPORTED, deleted rows included or not: their
// answers are already erased, and a row saying a household once existed is
// itself what the household asked to have removed.

const router = express.Router();

router.use(
  requireAuth,
  requireRole("supervisor", "admin"),
  requireLiveRole("supervisor", "admin")
);

const PAGE_SIZE = 500;

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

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
         r.short_code   AS shortCode,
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
     AND r.consent_withdrawn_at IS NULL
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
function logExport(req, { format, formType, includeDeleted, sensitive, rows, outcome }) {
  console.log(
    `[export] user=${req.user.id} formType=${formType} includeDeleted=${includeDeleted} ` +
      `sensitive=${sensitive} rows=${rows} outcome=${outcome} format=${format}`
  );
}

/** ?formType=household_survey[&includeDeleted=1|0], the same for both formats. */
function parseExportQuery(query) {
  const { formType, includeDeleted } = query;
  if (typeof formType !== "string" || !FORM_TYPE_RE.test(formType)) {
    return { error: "formType must be a form type such as household_survey." };
  }
  // Only "1" and "0" (or absent). A typo such as includeDeleted=yes would
  // otherwise quietly produce a file without the deleted rows its reader
  // believes it has.
  if (includeDeleted !== undefined && includeDeleted !== "0" && includeDeleted !== "1") {
    return { error: "includeDeleted must be 1 or 0." };
  }
  return { formType, includeDeleted: includeDeleted === "1" };
}

/**
 * Inside the export's snapshot: the form's published versions and the
 * database's clock. null when no version is published — the same answer for a
 * form that exists only in another organisation as for one that exists nowhere.
 */
async function readExportContext(conn, { organizationId, formType }) {
  const [definitions] = await conn.query(
    `SELECT form_type AS formType, version, title, fields,
            match_phone_field AS matchPhoneField
       FROM form_definitions
      WHERE organization_id = ? AND form_type = ? AND status = 'published'`,
    [organizationId, formType]
  );
  if (definitions.length === 0) return null;

  // The file is named for APP_TIMEZONE's today by the database's clock, the
  // same clock and zone the dashboard uses.
  const [[clock]] = await conn.query(`SELECT UNIX_TIMESTAMP(NOW(3)) AS nowEpoch`);
  const nowMs = epochMsFromUnixSeconds(clock.nowEpoch);
  const latest = definitions.reduce((a, b) => (b.version > a.version ? b : a));

  return {
    definitions,
    // Read in the export's own snapshot, from the same rows as the columns.
    sensitive: sensitiveFieldsOf(sensitiveFieldsByForm(definitions), formType),
    formTitle: latest.title ?? null,
    nowMs,
    today: calendarDateIn(nowMs, config.appTimeZone),
  };
}

/**
 * The export's records, a page at a time, shaped for csvRules.flattenRecord.
 * Each page is asked for only when the caller comes back for it, so a caller
 * that waits for the socket between pages paces the database by the download.
 * `stopped` is checked before every read: a client that has gone costs no
 * further query.
 */
async function* recordPages(conn, { organizationId, formType, includeDeleted, stopped }) {
  let cursor = { updatedAt: EPOCH_CURSOR, id: "" };
  for (;;) {
    if (stopped()) return;
    const [page] = await conn.query(PAGE_SQL, [
      organizationId,
      formType,
      includeDeleted ? 1 : 0,
      cursor.updatedAt,
      cursor.updatedAt,
      cursor.id,
      PAGE_SIZE,
    ]);
    if (page.length === 0) return;

    yield page.map((row) => ({
      shortCode: row.shortCode,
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
    }));

    const last = page[page.length - 1];
    cursor = { updatedAt: last.cursorUpdatedAt, id: last.id };
    if (page.length < PAGE_SIZE) return;
  }
}

async function sendCsv(req, res, { formType, includeDeleted, mask, beforeStream = null }) {
  const log = (rows, outcome) =>
    logExport(req, { format: "csv", formType, includeDeleted, sensitive: !mask, rows, outcome });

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
      const context = await readExportContext(conn, { organizationId: req.user.organizationId, formType });
      if (!context) {
        await conn.rollback();
        return res.status(404).json({ error: `No published form called "${formType}".` });
      }

      const columns = buildColumns(context.definitions, {
        includeDeleted,
        sensitive: mask ? context.sensitive : null,
      });
      // The sensitive export's log row, before anything is sent: if it cannot
      // be written, the request fails and no file starts.
      if (beforeStream) await beforeStream();

      res.status(200);
      res.set({
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${exportFilename(formType, context.today)}"`,
        // Stops a browser from second-guessing text/csv into something it
        // renders. The /api prefix already sets Cache-Control: no-store.
        "X-Content-Type-Options": "nosniff",
      });
      started = true;
      res.write(CSV_BOM + headerRow(columns));

      for await (const page of recordPages(conn, {
        organizationId: req.user.organizationId,
        formType,
        includeDeleted,
        stopped: () => clientGone,
      })) {
        if (clientGone) break;

        let chunk = "";
        for (const record of page) {
          chunk += csvRow(flattenRecord(record, columns, { timeZone: config.appTimeZone }));
        }
        rows += page.length;

        if (!res.write(chunk)) await writable(res);
      }

      await conn.commit();
    } catch (error) {
      await conn.rollback().catch(() => {});
      throw error;
    }
  } catch (error) {
    if (started) {
      log(rows, "failed");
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
    log(rows, "aborted");
    return;
  }
  res.end();
  log(rows, "completed");
}

// The same rows as /records.csv, as an Excel workbook with a Summary sheet.
// See export/xlsxRules.js for the cell types and why no formula guard is
// needed, and export/xlsxWriter.js for the streaming writer.
//
// PACED LIKE THE CSV, with one more stage in between. exceljs turns each row
// into XML and hands it to a zip compressor, whose output is piped to the
// socket; neither stage waits on the socket by itself. So after every page the
// route waits until the socket has drained before asking MySQL for the next:
// at most about a page is ever held between the database and the client.
//
// The DB connection is released before the workbook is finished: the Summary
// is counted from the rows as they were written, so the zip's last stage needs
// nothing more from the database.
async function sendXlsx(req, res, { formType, includeDeleted, mask, beforeStream = null }) {
  const log = (rows, outcome) =>
    logExport(req, { format: "xlsx", formType, includeDeleted, sensitive: !mask, rows, outcome });

  const conn = await pool.getConnection();
  let rows = 0;
  let started = false;
  let clientGone = false;
  let book = null;
  let context = null;
  let delivered = null;
  res.on("close", () => {
    if (!res.writableFinished) clientGone = true;
  });

  try {
    await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    try {
      context = await readExportContext(conn, { organizationId: req.user.organizationId, formType });
      if (!context) {
        await conn.rollback();
        return res.status(404).json({ error: `No published form called "${formType}".` });
      }

      const columns = buildColumns(context.definitions, {
        includeDeleted,
        sensitive: mask ? context.sensitive : null,
      });
      // The sensitive export's log row, before anything is sent: if it cannot
      // be written, the request fails and no file starts.
      if (beforeStream) await beforeStream();

      res.status(200);
      res.set({
        "Content-Type": XLSX_CONTENT_TYPE,
        "Content-Disposition": `attachment; filename="${exportFilename(formType, context.today, "xlsx")}"`,
        "X-Content-Type-Options": "nosniff",
      });
      started = true;

      // pipeline, not zip.pipe(res): if the client leaves, pipeline destroys
      // both ends and reports it once, instead of the zip writing into a dead
      // socket and raising an error event nobody listens for.
      const out = new PassThrough();
      delivered = new Promise((resolve, reject) => {
        pipeline(out, res, (error) => (error ? reject(error) : resolve()));
      });
      // Awaited below; this only stops an early exit from leaving it unobserved.
      delivered.catch(() => {});

      book = createRecordsWorkbook(out, { columns, timeZone: config.appTimeZone });

      for await (const page of recordPages(conn, {
        organizationId: req.user.organizationId,
        formType,
        includeDeleted,
        stopped: () => clientGone,
      })) {
        if (clientGone) break;
        book.addRecords(page);
        rows += page.length;
        if (res.writableNeedDrain) await writable(res);
      }

      await conn.commit();
    } catch (error) {
      await conn.rollback().catch(() => {});
      throw error;
    }
  } catch (error) {
    if (started) {
      log(rows, "failed");
      // As for the CSV: a truncated zip must fail as a download, not arrive
      // looking whole (Excel would call it corrupt, or worse, open it).
      console.error(`[error] ${req.method} ${req.originalUrl}`, error);
      res.destroy();
      return;
    }
    throw error;
  } finally {
    conn.release();
  }

  if (clientGone) {
    log(rows, "aborted");
    return;
  }

  try {
    // The race: if the client goes while the zip is being finished, the
    // workbook's own promise never settles (its stream will not finish), but
    // `delivered` rejects at once.
    await Promise.race([
      book.finish({
        formType,
        formTitle: context.formTitle,
        includeDeleted,
        generatedAt: isoInZone(context.nowMs, config.appTimeZone),
      }),
      delivered,
    ]);
    await delivered;
  } catch (error) {
    if (clientGone) {
      log(rows, "aborted");
      return;
    }
    log(rows, "failed");
    console.error(`[error] ${req.method} ${req.originalUrl}`, error);
    res.destroy();
    return;
  }
  log(rows, "completed");
}

// The masked exports. Supervisors and admins (router.use above).
router.get(
  "/records.csv",
  asyncHandler(async (req, res) => {
    const query = parseExportQuery(req.query);
    if (query.error) return res.status(400).json({ error: query.error });
    await sendCsv(req, res, { ...query, mask: true });
  })
);

router.get(
  "/records.xlsx",
  asyncHandler(async (req, res) => {
    const query = parseExportQuery(req.query);
    if (query.error) return res.status(400).json({ error: query.error });
    await sendXlsx(req, res, { ...query, mask: true });
  })
);

// "Export with sensitive fields": admins only, on top of the router's own
// check, from the token and again from the database. Logged before the file
// starts (export/sensitiveExport.js), in the table the access-log screen reads.
const requireAdmin = [requireRole("admin"), requireLiveRole("admin")];

router.post(
  "/sensitive/records.csv",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseSensitiveExportBody(req.body);
    if (body.error) return res.status(400).json({ error: body.error });
    const { formType, includeDeleted } = body;
    await sendCsv(req, res, {
      formType,
      includeDeleted,
      mask: false,
      beforeStream: sensitiveExportLogger(pool, req, body),
    });
  })
);

router.post(
  "/sensitive/records.xlsx",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = parseSensitiveExportBody(req.body);
    if (body.error) return res.status(400).json({ error: body.error });
    const { formType, includeDeleted } = body;
    await sendXlsx(req, res, {
      formType,
      includeDeleted,
      mask: false,
      beforeStream: sensitiveExportLogger(pool, req, body),
    });
  })
);

export default router;
