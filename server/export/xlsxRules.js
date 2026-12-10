// How a form's records become an Excel workbook: which cells are dates,
// numbers or text, how wide each column is, and what the Summary sheet says.
//
// Pure, like csvRules.js, and built ON csvRules.js: the columns are
// buildColumns' and each row starts as flattenRecord's cells, so a CSV and an
// .xlsx of the same form always have the same columns in the same order, with
// the same words in them. Only the TYPE of a cell differs, decided here.
// export/xlsxWriter.js hands these values to exceljs.
//
// NO FORMULA GUARD, and that is deliberate. csvRules.escapeCsvCell prefixes a
// typed "=1+1" with an apostrophe because a CSV cell has no type: the
// spreadsheet guesses, and a leading "=" makes it guess "formula". An .xlsx
// cell does have one. Every value below is a string, a number or a Date, and
// exceljs writes a string as a string cell (t="inlineStr"), which Excel shows
// as the text "=1+1" and never evaluates. A formula cell exists only if a
// value is an object with a `formula` key, which nothing here produces. Adding
// the apostrophe would put a visible ' in front of every such answer, because
// in a typed cell it is just another character. server/test/xlsxExport.test.js
// reads a written file back to prove it.

import { NO_AREA_NAME, isCalendarDate } from "../dashboard/dashboardRules.js";

/** Excel refuses to open a file with a longer cell. */
export const XLSX_MAX_CELL_TEXT = 32_767;
const TRUNCATED_MARK = " …[truncated]";

export const DATE_TIME_FORMAT = "yyyy-mm-dd hh:mm:ss";
export const DATE_FORMAT = "yyyy-mm-dd";

// The meta columns that hold instants (flattenRecord writes them as ISO 8601
// with APP_TIMEZONE's offset).
const TIME_COLUMNS = new Set(["createdAt", "updatedAt", "deletedAt"]);

const ZONED_ISO_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})[+-]\d{2}:\d{2}$/;

/**
 * "2026-11-16T18:42:07.123+05:30" -> a Date whose UTC fields read 18:42:07.123
 * on 16 November.
 *
 * Excel has no time zones: a date cell is a number of days, shown as it is.
 * exceljs turns a Date into that number from its UTC fields, so to show a
 * supervisor in Pune 18:42, the Date must say 18:42 in UTC. The wall clock is
 * taken from isoInZone's text, so the zone arithmetic stays in one place
 * (utils/zonedTime.js), and the Summary sheet names the zone.
 */
export function wallClockDate(iso) {
  const match = typeof iso === "string" ? ZONED_ISO_RE.exec(iso) : null;
  return match ? new Date(`${match[1]}Z`) : null;
}

/** "2026-11-18" -> midnight UTC that day, shown by Excel as 2026-11-18 whatever the laptop's zone. */
export function calendarDate(text) {
  return isCalendarDate(text) ? new Date(`${text}T00:00:00Z`) : null;
}

function text(value) {
  const string = String(value);
  return string.length > XLSX_MAX_CELL_TEXT
    ? string.slice(0, XLSX_MAX_CELL_TEXT - TRUNCATED_MARK.length) + TRUNCATED_MARK
    : string;
}

/**
 * One flattenRecord cell as an exceljs value, with the number format a date
 * needs.
 *
 *   times of the record        Date, yyyy-mm-dd hh:mm:ss, APP_TIMEZONE's wall clock
 *   date answers               Date, yyyy-mm-dd (CSV keeps them as text so a
 *                              locale cannot reread them; a typed cell with an
 *                              explicit format has no such risk)
 *   numbers                    number (answers, coordinates, form version)
 *   yes/no, select, text,      text, exactly as the CSV writes it
 *   review status, remarks
 *
 * null is an empty cell, as in the CSV: "nobody answered", not 0 or "No".
 *
 * @returns {{ value: string|number|Date|null, numFmt?: string }}
 */
export function xlsxCell(column, value) {
  if (value === null || value === undefined) return { value: null };

  if (typeof value === "number") {
    // NaN and Infinity cannot come from JSON; an empty cell is safer than a
    // number Excel would refuse.
    return { value: Number.isFinite(value) ? value : null };
  }

  if (column.source === "meta" && TIME_COLUMNS.has(column.name)) {
    const date = wallClockDate(value);
    if (date) return { value: date, numFmt: DATE_TIME_FORMAT };
  }

  if (column.source === "field" && column.type === "date") {
    const date = calendarDate(value);
    if (date) return { value: date, numFmt: DATE_FORMAT };
  }

  // Everything else is text, never an object: see the note at the top.
  return { value: text(value) };
}

/**
 * Characters wide. Enough for the usual value, not for the longest one: a
 * 40-character-wide remarks column is readable, a 400-character one is not.
 */
export function columnWidth(column) {
  let base;
  if (column.source === "meta") {
    base =
      {
        shortCode: 13,
        id: 38,
        areaName: 18,
        formVersion: 9,
        createdAt: 20,
        updatedAt: 20,
        deletedAt: 20,
        createdByName: 22,
        updatedByName: 22,
        reviewStatus: 16,
        reviewRemarks: 40,
      }[column.name] ?? 16;
  } else {
    base = { number: 12, date: 12, yesno: 8, location: 12, select: 18, text: 30, photo: 10 }[column.type] ?? 18;
  }
  // The header must fit, up to a point: field labels can be whole questions.
  return Math.max(base, Math.min(String(column.header ?? "").length + 2, 40));
}

// ---------------------------------------------------------------------------
// Summary sheet
// ---------------------------------------------------------------------------

/**
 * Counts the exported rows by area and review status, as they are written,
 * so the Summary describes exactly the rows in the file. Holds one small
 * entry per area, never a row.
 *
 * A deleted record is counted as deleted and has no review status, as in the
 * Records sheet (see flattenRecord).
 */
export function createSummaryCounter() {
  const byArea = new Map();
  return {
    add({ areaName, reviewStatus, deletedAtMs }) {
      const name = areaName ?? NO_AREA_NAME;
      if (!byArea.has(name)) {
        byArea.set(name, { records: 0, approved: 0, rejected: 0, pending: 0, deleted: 0 });
      }
      const entry = byArea.get(name);
      entry.records += 1;
      if (deletedAtMs !== null && deletedAtMs !== undefined) entry.deleted += 1;
      else if (reviewStatus === "approved" || reviewStatus === "rejected") entry[reviewStatus] += 1;
      else entry.pending += 1;
    },
    /** Areas by name, "No area" last; the counts are copies. */
    rows() {
      return [...byArea]
        .sort(([a], [b]) => {
          if (a === NO_AREA_NAME) return 1;
          if (b === NO_AREA_NAME) return -1;
          return a.localeCompare(b);
        })
        .map(([name, counts]) => ({ name, ...counts }));
    },
  };
}

/**
 * The Summary sheet, top to bottom: what was exported, when, and how the rows
 * divide by area and review status. Every number is a number cell computed
 * here, not a SUM formula: the file must say the same thing in a viewer that
 * does not calculate.
 *
 * @param {object} input
 * @param {string} input.formType
 * @param {string|null} input.formTitle  the latest published version's title
 * @param {boolean} input.includeDeleted
 * @param {string} input.generatedAt  ISO 8601 in timeZone, from the database clock
 * @param {string} input.timeZone
 * @param {Array<{ name, records, approved, rejected, pending, deleted }>} input.areaRows
 * @returns {Array<{ cells: Array<string|number|Date|null>, style?: "title"|"header"|"total"|"note", numFmt?: string }>}
 */
export function summaryRows({ formType, formTitle, includeDeleted, generatedAt, timeZone, areaRows }) {
  const totals = { records: 0, approved: 0, rejected: 0, pending: 0, deleted: 0 };
  for (const row of areaRows) for (const key of Object.keys(totals)) totals[key] += row[key];

  const countCells = (row) => [
    row.records,
    row.approved,
    row.rejected,
    row.pending,
    ...(includeDeleted ? [row.deleted] : []),
  ];

  return [
    { cells: ["Setu records export"], style: "title" },
    { cells: [] },
    { cells: ["Form", formTitle ? `${formTitle} (${formType})` : formType] },
    { cells: ["Deleted records", includeDeleted ? "Included" : "Not included"] },
    { cells: [`Generated at (${timeZone})`, wallClockDate(generatedAt)], numFmt: DATE_TIME_FORMAT },
    { cells: ["Times in this file are in", timeZone] },
    { cells: ["Rows exported", totals.records] },
    { cells: [] },
    {
      cells: ["Area", "Records", "Approved", "Rejected", "Awaiting review", ...(includeDeleted ? ["Deleted"] : [])],
      style: "header",
    },
    ...areaRows.map((row) => ({ cells: [row.name, ...countCells(row)] })),
    { cells: ["Total", ...countCells(totals)], style: "total" },
    { cells: [] },
    {
      cells: [
        "Review status is the latest review of the version each record holds now; a record edited since its review is awaiting review again. Deleted records have no review status.",
      ],
      style: "note",
    },
  ];
}
