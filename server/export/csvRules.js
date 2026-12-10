// How a form's records become a CSV file.
//
// Pure, like the other *Rules.js files: no Express, no MySQL. routes/export.js
// reads pages of rows and writes what these functions return. A wrong answer
// here does not throw — it opens in Excel with a column shifted, a Marathi note
// turned to mojibake, or a cell that runs a formula on a supervisor's laptop —
// so each of those is tested with literals.
//
// THE FILE IS FOR A PERSON WITH A SPREADSHEET, which decides its shape:
//
//   UTF-8 with a byte-order mark. Excel opens a BOM-less CSV in the machine's
//   ANSI code page, and every Devanagari answer becomes question marks. The BOM
//   is the one signal Excel reliably reads.
//   CRLF between rows, and RFC 4180 quoting: a field holding a comma, a double
//   quote or a line break is wrapped in quotes, with quotes doubled. Line breaks
//   inside a quoted multiline answer are kept as the worker typed them.
//   One column per field KEY, across every version of the form. A key keeps its
//   type for ever (checkKeyStability in forms/formRules.js), so a column means
//   one thing all the way down even when the records span versions.

import { isoInZone } from "../utils/zonedTime.js";
import {
  MASKED_HEADER_SUFFIX,
  MASK_KIND,
  maskLocationPart,
  maskValue,
} from "../masking/maskRules.js";

export const CSV_BOM = "﻿";
export const CSV_EOL = "\r\n";

// A cell starting with one of these is read as a formula by Excel, LibreOffice
// and Google Sheets — "=HYPERLINK(...)" in a household's notes would become a
// live link, and older Excel would run "=cmd|..." as a command. Tab and CR are
// on the list because some spreadsheets strip leading whitespace before
// deciding.
const FORMULA_START_RE = /^[=+\-@\t\r]/;
const NEEDS_QUOTES_RE = /[",\r\n]/;

/**
 * One cell, guarded and quoted.
 *
 * TEXT is guarded: a leading ' makes every spreadsheet show the cell as text,
 * and the apostrophe itself is not displayed in Excel. That applies to every
 * string — answers, names, area names, field labels — because all of them were
 * typed by somebody.
 *
 * NUMBERS ARE NOT, and that is deliberate. A number this module was handed as
 * a JavaScript number (a number answer, a coordinate, an accuracy) is printed
 * with String(), whose output is only digits, ".", "-", "e" and "+": it cannot
 * carry a formula. Guarding it would turn every negative answer and every
 * western-hemisphere longitude into text a spreadsheet will not sum or sort.
 *
 * null and undefined are an empty cell: "nobody answered", not "0" or "No".
 */
export function escapeCsvCell(value) {
  if (value === null || value === undefined) return "";

  let text;
  if (typeof value === "number") {
    // NaN and Infinity cannot come from JSON, so either means a bug upstream;
    // an empty cell is safer than the word "NaN" in a column of numbers.
    if (!Number.isFinite(value)) return "";
    text = String(value);
  } else {
    text = String(value);
    if (FORMULA_START_RE.test(text)) text = `'${text}`;
  }

  return NEEDS_QUOTES_RE.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A whole row, CRLF-terminated. */
export function csvRow(cells) {
  return cells.map(escapeCsvCell).join(",") + CSV_EOL;
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

// The record's own columns, before any field. `source: "meta"` columns are
// read from the row by name; see flattenRecord.
//
// The short code first: it is what a supervisor reads off a household card or
// hears over the phone, and what they will look for in the sheet. The UUID
// stays beside it, the one name every record is sure to have. A code always
// starts with a letter (shortCodeRules.js), so the guard below never touches
// one and a spreadsheet never reads one as a date.
const META_COLUMNS = [
  { header: "Short code", name: "shortCode" },
  { header: "Record ID", name: "id" },
  { header: "Area", name: "areaName" },
  { header: "Form version", name: "formVersion" },
  { header: "Created at", name: "createdAt" },
  { header: "Last changed at", name: "updatedAt" },
];

const DELETED_COLUMN = { header: "Deleted at", name: "deletedAt" };

const ACTOR_COLUMNS = [
  { header: "Created by", name: "createdByName" },
  { header: "Last changed by", name: "updatedByName" },
];

// The supervisor's review of the version each row holds — the rule in
// reviews/reviewRules.js, read through reviews/reviewSql.js like the queue and
// the dashboard. Headers in the file's own style; the remarks are typed text
// and go through the same formula guard as every other string.
const REVIEW_COLUMNS = [
  { header: "Review status", name: "reviewStatus" },
  { header: "Review remarks", name: "reviewRemarks" },
];

// Words for a spreadsheet reader, matching what the app's badges say.
export const REVIEW_STATUS_LABEL = Object.freeze({
  pending: "Pending review",
  approved: "Approved",
  rejected: "Rejected",
});

// A location answer is { lat, lng, accuracyM, capturedAt }. Three columns, so
// each is a number a spreadsheet or a GIS tool can use as it is. capturedAt is
// left out: it is the phone's clock, not the server's, and the record's own
// times are already in the file.
const LOCATION_PARTS = [
  { part: "lat", suffix: "latitude" },
  { part: "lng", suffix: "longitude" },
  { part: "accuracyM", suffix: "accuracy (m)" },
];

/**
 * The columns of an export, in order.
 *
 * Fields are listed from the LATEST version first, in its order, and each takes
 * its label from the latest version that has it — what a supervisor sees on
 * today's form. Keys that later versions dropped follow, in the order of the
 * newest version that still had them, so old answers are never lost from the
 * file, only moved to the end.
 *
 * "Deleted at" is added only when deleted records are included: without them
 * every cell in it would be empty, and with them it is the only way to tell a
 * tombstone from a live row.
 *
 * SENSITIVE FIELDS ARE MASKED unless `sensitive` is null. A masked column's
 * header ends " (masked)", so nobody reads "•••3210" as a broken number, and
 * its cells are written as maskValue writes them (masking/maskRules.js): the
 * same masks every supervisor screen shows. A masked non-location column is
 * typed "text", so the Excel writer never tries to read "2026-••-••" as a
 * date. A location keeps its three columns, latitude and longitude rounded to
 * two decimals and accuracy empty. Only the admin's logged sensitive export
 * passes sensitive: null.
 *
 * @param {Array<{ version, fields }>} definitions  every published version of one form
 * @param {{ includeDeleted?: boolean, sensitive?: Map|null }} options
 *        sensitive: key -> mask kind (masking/maskRules.js), the fields to mask
 * @returns {Array<{ header, source: "meta", name } |
 *                 { header, source: "field", key, type, part?, maskKind? }>}
 */
export function buildColumns(definitions, { includeDeleted = false, sensitive = null } = {}) {
  const columns = [
    ...META_COLUMNS,
    ...(includeDeleted ? [DELETED_COLUMN] : []),
    ...ACTOR_COLUMNS,
    ...REVIEW_COLUMNS,
  ].map((column) => ({ ...column, source: "meta" }));

  const newestFirst = [...(definitions ?? [])].sort((a, b) => b.version - a.version);
  const seen = new Set();

  for (const definition of newestFirst) {
    for (const field of definition.fields ?? []) {
      if (!field || typeof field.key !== "string" || seen.has(field.key)) continue;
      seen.add(field.key);

      const maskKind = sensitive?.get(field.key) ?? null;
      const masked = maskKind === null ? "" : MASKED_HEADER_SUFFIX;

      if (field.type === "photo") {
        // How many photos, never the images and never their ids: an id is a
        // way to ask for the image, and a file the app no longer controls
        // must not carry one. A count says nothing about the household, so the
        // column is the same masked or not.
        columns.push({ header: `${field.label} (photos)`, source: "field", key: field.key, type: "photo" });
      } else if (field.type === "location") {
        for (const { part, suffix } of LOCATION_PARTS) {
          columns.push({
            header: `${field.label} ${suffix}${masked}`,
            source: "field",
            key: field.key,
            type: field.type,
            part,
            ...(maskKind === null ? {} : { maskKind: MASK_KIND.LOCATION }),
          });
        }
      } else if (maskKind !== null) {
        columns.push({ header: `${field.label}${masked}`, source: "field", key: field.key, type: "text", maskKind });
      } else {
        columns.push({ header: field.label, source: "field", key: field.key, type: field.type });
      }
    }
  }

  return columns;
}

export function headerRow(columns) {
  return csvRow(columns.map((column) => column.header));
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/**
 * One answer as the cell shows it. Every published payload was validated
 * against its version, so the type checks below are for robustness, not
 * expected paths: an answer of the wrong shape is written out as text rather
 * than dropped, because a silently empty cell would hide that the data is odd.
 */
function fieldCell(column, payload) {
  const value = payload?.[column.key];
  if (value === null || value === undefined) return null;

  // Before anything that could write the value out as text: a photo answer is
  // written as its count and nothing else, whatever shape it has.
  if (column.type === "photo") return Array.isArray(value) ? value.length : null;

  if (column.maskKind) {
    return column.maskKind === MASK_KIND.LOCATION
      ? maskLocationPart(column.part, value)
      : maskValue(column.maskKind, value);
  }

  switch (column.type) {
    case "yesno":
      if (value === true) return "Yes";
      if (value === false) return "No";
      break;
    case "location": {
      if (typeof value !== "object" || Array.isArray(value)) {
        // Odd shape: written once, under latitude, rather than three times.
        if (column.part !== "lat") return null;
        break;
      }
      const part = value[column.part];
      return typeof part === "number" ? part : null;
    }
    case "number":
      if (typeof value === "number") return value;
      break;
    default:
      // text, date ("YYYY-MM-DD", kept as text so no spreadsheet reinterprets
      // it through a locale), select (the option's text).
      if (typeof value === "string") return value;
  }

  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/**
 * One record as the cells of a row, in column order, before escaping.
 *
 * Times arrive as epoch milliseconds (MySQL's UNIX_TIMESTAMP of the server's
 * own columns) and are written as ISO 8601 in `timeZone` with its offset.
 *
 * The review columns are left empty on a deleted record. Deletion is itself a
 * new version nobody reviewed, so the rule would call almost every tombstone
 * "Pending review" — and a deleted household is never in the queue, so that
 * would be a promise nobody keeps.
 *
 * @param {object} record  { shortCode, id, areaName, formVersion, createdAtMs, updatedAtMs,
 *                           deletedAtMs, createdByName, updatedByName,
 *                           reviewStatus, reviewRemarks, payload }
 */
export function flattenRecord(record, columns, { timeZone }) {
  const time = (ms) => (ms === null || ms === undefined ? null : isoInZone(ms, timeZone));
  const live = record.deletedAtMs === null || record.deletedAtMs === undefined;
  const meta = {
    // Empty for a record an older build inserted, until migration 010 runs
    // again.
    shortCode: record.shortCode ?? null,
    id: record.id,
    // Empty for a record with no area, and for "not recorded" last editors
    // (records from before migration 004): an empty cell, not a made-up name.
    areaName: record.areaName ?? null,
    formVersion: record.formVersion,
    createdAt: time(record.createdAtMs),
    updatedAt: time(record.updatedAtMs),
    deletedAt: time(record.deletedAtMs),
    createdByName: record.createdByName ?? null,
    updatedByName: record.updatedByName ?? null,
    reviewStatus: live ? (REVIEW_STATUS_LABEL[record.reviewStatus] ?? null) : null,
    // Null for an approval given without remarks: an empty cell, not "".
    reviewRemarks: live ? (record.reviewRemarks ?? null) : null,
  };

  return columns.map((column) =>
    column.source === "meta" ? meta[column.name] : fieldCell(column, record.payload)
  );
}

/**
 * "setu-household_survey-2026-11-16.csv", or .xlsx. The form type has already
 * passed FORM_TYPE_RE ([a-z0-9_]), so it is safe inside a quoted header value
 * as it is.
 */
export function exportFilename(formType, today, extension = "csv") {
  return `setu-${formType}-${today}.${extension}`;
}
