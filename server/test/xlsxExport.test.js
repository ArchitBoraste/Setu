import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import ExcelJS from "exceljs";
import { buildColumns } from "../export/csvRules.js";
import { createRecordsWorkbook } from "../export/xlsxWriter.js";
import {
  DATE_FORMAT,
  DATE_TIME_FORMAT,
  XLSX_MAX_CELL_TEXT,
  calendarDate,
  columnWidth,
  createSummaryCounter,
  summaryRows,
  wallClockDate,
  xlsxCell,
} from "../export/xlsxRules.js";

// Writes a workbook from fixture rows through the same function the route
// uses, reads it back with exceljs's ordinary reader, and checks what a
// supervisor opening the file would see.

const KOLKATA = "Asia/Kolkata";
const at = (iso) => Date.parse(iso);

const DEFINITIONS = [
  {
    version: 1,
    title: "Household survey",
    fields: [
      { key: "headName", label: "Head of household", type: "text" },
      { key: "members", label: "Members", type: "number" },
      { key: "hasToilet", label: "Has toilet", type: "yesno" },
      { key: "nextVisit", label: "Next visit", type: "date" },
      { key: "water", label: "Water source", type: "select" },
      { key: "home", label: "Home", type: "location" },
      { key: "notes", label: "टिपा", type: "text" },
    ],
  },
];

const RECORDS = [
  {
    shortCode: "K7QM-00042",
    id: "0f1e2d3c-4b5a-4687-9a0b-1c2d3e4f5a6b",
    areaName: "वडगाव",
    formVersion: 1,
    createdAtMs: at("2026-12-09T13:12:07.123Z"), // 18:42:07.123 IST
    updatedAtMs: at("2026-12-09T18:30:00.000Z"), // 00:00 IST on the 10th
    deletedAtMs: null,
    createdByName: "सुनीता पाटील",
    updatedByName: "Ravi Kulkarni",
    reviewStatus: "rejected",
    reviewRemarks: "=1+1",
    payload: {
      headName: "=1+1",
      members: 4,
      hasToilet: false,
      nextVisit: "2026-12-18",
      water: "विहीर",
      home: { lat: 18.5204, lng: -73.8567, accuracyM: 12, capturedAt: "2026-12-09T13:00:00.000Z" },
      notes: "पाणी विहिरीतून आणतात; क्षत्रिय, ज्ञान, श्री",
    },
  },
  {
    id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    areaName: null,
    formVersion: 1,
    createdAtMs: at("2026-12-01T05:00:00.000Z"),
    updatedAtMs: at("2026-12-02T05:00:00.000Z"),
    deletedAtMs: at("2026-12-03T05:00:00.000Z"),
    createdByName: "Ravi Kulkarni",
    updatedByName: null,
    reviewStatus: "pending",
    reviewRemarks: null,
    payload: { headName: "+91 98765 43210", members: -1, hasToilet: true, nextVisit: "not a date" },
  },
  {
    id: "2b3c4d5e-6f70-4b8c-9d0e-1f2a3b4c5d6e",
    areaName: "वडगाव",
    formVersion: 1,
    createdAtMs: at("2026-12-05T05:00:00.000Z"),
    updatedAtMs: at("2026-12-05T05:00:00.000Z"),
    deletedAtMs: null,
    createdByName: "सुनीता पाटील",
    updatedByName: "सुनीता पाटील",
    reviewStatus: "approved",
    reviewRemarks: null,
    payload: { headName: "@SUM(A1:A9)", members: 2 },
  },
];

async function writeWorkbook({ includeDeleted = true, records = RECORDS } = {}) {
  const columns = buildColumns(DEFINITIONS, { includeDeleted });
  const out = new PassThrough();
  const chunks = [];
  out.on("data", (chunk) => chunks.push(chunk));
  const ended = new Promise((resolve) => out.on("end", resolve));

  const book = createRecordsWorkbook(out, { columns, timeZone: KOLKATA });
  // Two "pages", as the route would hand them over.
  book.addRecords(records.slice(0, 1));
  book.addRecords(records.slice(1));
  await book.finish({
    formType: "household_survey",
    formTitle: "Household survey",
    includeDeleted,
    generatedAt: "2026-12-09T18:42:00.000+05:30",
  });
  await ended;

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.concat(chunks));
  return { workbook, columns, rowCount: book.rowCount };
}

const headerIndex = (sheet, header) => {
  const values = sheet.getRow(1).values; // 1-based, values[0] is empty
  const index = values.indexOf(header);
  assert.ok(index > 0, `no column "${header}"`);
  return index;
};

describe("xlsx export — the Records sheet", () => {
  test("two sheets, Records then Summary", async () => {
    const { workbook } = await writeWorkbook();
    assert.deepEqual(workbook.worksheets.map((s) => s.name), ["Records", "Summary"]);
  });

  test("the same headers as the CSV, bold, frozen, with an autofilter over every row", async () => {
    const { workbook, columns } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    assert.deepEqual(sheet.getRow(1).values.slice(1), columns.map((c) => c.header));
    assert.equal(sheet.getRow(1).getCell(1).font?.bold, true);
    assert.equal(sheet.views[0].state, "frozen");
    assert.equal(sheet.views[0].ySplit, 1);
    assert.equal(sheet.rowCount, 1 + RECORDS.length);

    const filter = sheet.autoFilter;
    const ref = typeof filter === "string" ? filter : `${filter.from}:${filter.to}`;
    assert.match(ref, /^A1:[A-Z]+4$/);
  });

  test("the short code is the first column, a text cell, empty for a record without one", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    assert.equal(headerIndex(sheet, "Short code"), 1);
    assert.equal(sheet.getRow(2).getCell(1).value, "K7QM-00042");
    assert.equal(sheet.getRow(2).getCell(1).type, ExcelJS.ValueType.String);
    assert.equal(sheet.getRow(3).getCell(1).value, null);
  });

  test("columns have widths for what they hold", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    assert.equal(sheet.getColumn(headerIndex(sheet, "Short code")).width, 13);
    assert.equal(sheet.getColumn(headerIndex(sheet, "Record ID")).width, 38);
    assert.ok(sheet.getColumn(headerIndex(sheet, "Review remarks")).width >= 40);
  });

  test("the record's times are real dates showing the IST wall clock", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    const created = sheet.getRow(2).getCell(headerIndex(sheet, "Created at"));
    assert.equal(created.type, ExcelJS.ValueType.Date);
    assert.equal(created.numFmt, DATE_TIME_FORMAT);
    // 13:12:07.123 UTC is 18:42:07.123 in India; Excel shows the Date's UTC fields.
    assert.equal(created.value.toISOString(), "2026-12-09T18:42:07.123Z");

    // An instant just after IST midnight lands on the next day.
    const updated = sheet.getRow(2).getCell(headerIndex(sheet, "Last changed at"));
    assert.equal(updated.value.toISOString(), "2026-12-10T00:00:00.000Z");
  });

  test("numbers are numbers, negative ones included", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    const members = headerIndex(sheet, "Members");
    assert.equal(sheet.getRow(2).getCell(members).value, 4);
    assert.equal(sheet.getRow(2).getCell(members).type, ExcelJS.ValueType.Number);
    assert.equal(sheet.getRow(3).getCell(members).value, -1);
    assert.equal(sheet.getRow(2).getCell(headerIndex(sheet, "Home longitude")).value, -73.8567);
    assert.equal(sheet.getRow(2).getCell(headerIndex(sheet, "Form version")).value, 1);
  });

  test("yes/no is text, as in the CSV", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    const toilet = headerIndex(sheet, "Has toilet");
    assert.equal(sheet.getRow(2).getCell(toilet).value, "No");
    assert.equal(sheet.getRow(3).getCell(toilet).value, "Yes");
    assert.equal(sheet.getRow(2).getCell(toilet).type, ExcelJS.ValueType.String);
  });

  test("a date answer is a date; one that is not a date stays text", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    const visit = headerIndex(sheet, "Next visit");
    const good = sheet.getRow(2).getCell(visit);
    assert.equal(good.type, ExcelJS.ValueType.Date);
    assert.equal(good.numFmt, DATE_FORMAT);
    assert.equal(good.value.toISOString(), "2026-12-18T00:00:00.000Z");
    assert.equal(sheet.getRow(3).getCell(visit).value, "not a date");
  });

  test('"=1+1" typed by a person stays the text =1+1, never a formula, and without the CSV\'s apostrophe', async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    for (const header of ["Head of household", "Review remarks"]) {
      const cell = sheet.getRow(2).getCell(headerIndex(sheet, header));
      assert.equal(cell.type, ExcelJS.ValueType.String, header);
      assert.equal(cell.value, "=1+1", header);
      assert.equal(cell.formula, undefined, header);
    }
    const head = headerIndex(sheet, "Head of household");
    assert.equal(sheet.getRow(3).getCell(head).value, "+91 98765 43210");
    assert.equal(sheet.getRow(3).getCell(head).type, ExcelJS.ValueType.String);
    assert.equal(sheet.getRow(4).getCell(head).value, "@SUM(A1:A9)");
    assert.equal(sheet.getRow(4).getCell(head).type, ExcelJS.ValueType.String);
  });

  test("control: this read-back does see a real formula, so the test above is not vacuous", async () => {
    const out = new PassThrough();
    const chunks = [];
    out.on("data", (chunk) => chunks.push(chunk));
    const ended = new Promise((resolve) => out.on("end", resolve));
    const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useSharedStrings: false });
    const sheet = writer.addWorksheet("S");
    sheet.addRow([{ formula: "1+1", result: 2 }]).commit();
    sheet.commit();
    await writer.commit();
    await ended;

    const read = new ExcelJS.Workbook();
    await read.xlsx.load(Buffer.concat(chunks));
    const cell = read.getWorksheet("S").getRow(1).getCell(1);
    assert.equal(cell.type, ExcelJS.ValueType.Formula);
    assert.equal(cell.formula, "1+1");
  });

  test("a control character in an answer is dropped, not written into XML Excel would refuse", async () => {
    const records = [{ ...RECORDS[2], payload: { headName: "Patil\u0007\u0000 house" } }];
    const { workbook } = await writeWorkbook({ records });
    const sheet = workbook.getWorksheet("Records");
    assert.equal(sheet.getRow(2).getCell(headerIndex(sheet, "Head of household")).value, "Patil house");
  });

  test("Devanagari comes back exactly as written, in headers, names and answers", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    const row = sheet.getRow(2);
    assert.equal(row.getCell(headerIndex(sheet, "Area")).value, "वडगाव");
    assert.equal(row.getCell(headerIndex(sheet, "Created by")).value, "सुनीता पाटील");
    assert.equal(row.getCell(headerIndex(sheet, "Water source")).value, "विहीर");
    assert.equal(row.getCell(headerIndex(sheet, "टिपा")).value, "पाणी विहिरीतून आणतात; क्षत्रिय, ज्ञान, श्री");
  });

  test("review columns: status words as on the badges, empty on a deleted record", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    const status = headerIndex(sheet, "Review status");
    assert.equal(sheet.getRow(2).getCell(status).value, "Rejected");
    assert.equal(sheet.getRow(3).getCell(status).value, null); // deleted
    assert.equal(sheet.getRow(4).getCell(status).value, "Approved");
    assert.equal(sheet.getRow(3).getCell(headerIndex(sheet, "Deleted at")).type, ExcelJS.ValueType.Date);
  });

  test("unanswered is an empty cell, not 0 or No", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Records");
    assert.equal(sheet.getRow(4).getCell(headerIndex(sheet, "Has toilet")).value, null);
    assert.equal(sheet.getRow(3).getCell(headerIndex(sheet, "Area")).value, null);
  });

  test("an empty export is a header row and a Summary of zeros", async () => {
    const { workbook, rowCount } = await writeWorkbook({ records: [] });
    assert.equal(rowCount, 0);
    assert.equal(workbook.getWorksheet("Records").rowCount, 1);
    const summary = workbook.getWorksheet("Summary");
    const rowsExported = summary.getRow(7);
    assert.equal(rowsExported.getCell(1).value, "Rows exported");
    assert.equal(rowsExported.getCell(2).value, 0);
  });
});

describe("xlsx export — the Summary sheet", () => {
  const findRow = (sheet, first) => {
    let found = null;
    sheet.eachRow((row) => {
      if (row.getCell(1).value === first) found = row;
    });
    assert.ok(found, `no row starting "${first}"`);
    return found;
  };

  test("filters, generated time in IST, and counts per area and review status", async () => {
    const { workbook } = await writeWorkbook();
    const sheet = workbook.getWorksheet("Summary");

    assert.equal(sheet.getRow(1).getCell(1).value, "Setu records export");
    assert.equal(sheet.getRow(1).getCell(1).font?.bold, true);
    assert.equal(findRow(sheet, "Form").getCell(2).value, "Household survey (household_survey)");
    assert.equal(findRow(sheet, "Deleted records").getCell(2).value, "Included");

    const generated = findRow(sheet, `Generated at (${KOLKATA})`).getCell(2);
    assert.equal(generated.type, ExcelJS.ValueType.Date);
    assert.equal(generated.value.toISOString(), "2026-12-09T18:42:00.000Z");
    assert.equal(findRow(sheet, "Times in this file are in").getCell(2).value, KOLKATA);
    assert.equal(findRow(sheet, "Rows exported").getCell(2).value, 3);

    assert.deepEqual(findRow(sheet, "Area").values.slice(1), [
      "Area",
      "Records",
      "Approved",
      "Rejected",
      "Awaiting review",
      "Deleted",
    ]);
    // वडगाव: one rejected, one approved. No area: one deleted, listed last.
    assert.deepEqual(findRow(sheet, "वडगाव").values.slice(1), ["वडगाव", 2, 1, 1, 0, 0]);
    assert.deepEqual(findRow(sheet, "No area").values.slice(1), ["No area", 1, 0, 0, 0, 1]);
    const total = findRow(sheet, "Total");
    assert.deepEqual(total.values.slice(1), ["Total", 3, 1, 1, 0, 1]);
    assert.equal(total.getCell(2).type, ExcelJS.ValueType.Number); // a number, not a SUM formula
    assert.equal(total.getCell(1).font?.bold, true);
  });

  test("without deleted records there is no Deleted column", async () => {
    const live = RECORDS.filter((r) => r.deletedAtMs === null);
    const { workbook } = await writeWorkbook({ includeDeleted: false, records: live });
    const sheet = workbook.getWorksheet("Summary");
    assert.equal(findRow(sheet, "Deleted records").getCell(2).value, "Not included");
    assert.deepEqual(findRow(sheet, "Area").values.slice(1), ["Area", "Records", "Approved", "Rejected", "Awaiting review"]);
    assert.deepEqual(findRow(sheet, "Total").values.slice(1), ["Total", 2, 1, 1, 0]);
  });
});

describe("xlsxRules", () => {
  const meta = (name) => ({ source: "meta", name, header: name });
  const field = (type, header = "Q") => ({ source: "field", key: "k", type, header });

  test("wallClockDate keeps the zone's wall clock, and refuses anything else", () => {
    assert.equal(wallClockDate("2026-11-16T18:42:07.123+05:30").toISOString(), "2026-11-16T18:42:07.123Z");
    assert.equal(wallClockDate("2026-11-16T18:42:07.123Z"), null);
    assert.equal(wallClockDate("2026-11-16"), null);
    assert.equal(wallClockDate(null), null);
  });

  test("calendarDate is midnight UTC of a real date only", () => {
    assert.equal(calendarDate("2028-02-29").toISOString(), "2028-02-29T00:00:00.000Z");
    assert.equal(calendarDate("2026-02-29"), null);
  });

  test("xlsxCell: no object ever comes out, so no formula can", () => {
    for (const value of ["=1+1", "=HYPERLINK(\"http://x\")", "+1", "-1", "@x", "\t=1", 1, -1.5, null]) {
      const { value: out } = xlsxCell(field("text"), value);
      assert.ok(out === null || typeof out === "string" || typeof out === "number", String(value));
    }
    assert.deepEqual(xlsxCell(field("text"), "=1+1"), { value: "=1+1" });
  });

  test("xlsxCell: not-finite numbers are empty", () => {
    assert.deepEqual(xlsxCell(field("number"), Number.NaN), { value: null });
    assert.deepEqual(xlsxCell(field("number"), Infinity), { value: null });
  });

  test("xlsxCell: text longer than Excel allows is cut, and says so", () => {
    const { value } = xlsxCell(field("text"), "क".repeat(40_000));
    assert.equal(value.length, XLSX_MAX_CELL_TEXT);
    assert.ok(value.endsWith("[truncated]"));
  });

  test("xlsxCell: times and dates get their formats", () => {
    assert.equal(xlsxCell(meta("createdAt"), "2026-12-09T18:42:07.123+05:30").numFmt, DATE_TIME_FORMAT);
    assert.equal(xlsxCell(field("date"), "2026-12-18").numFmt, DATE_FORMAT);
    // Text that only looks like a date in a text field stays text.
    assert.deepEqual(xlsxCell(field("text"), "2026-12-18"), { value: "2026-12-18" });
  });

  test("columnWidth: a long label widens its column, up to 40", () => {
    assert.equal(columnWidth(field("yesno", "OK")), 8);
    assert.equal(columnWidth(field("yesno", "Does the household have a working toilet")), 40);
  });

  test("the summary counter and rows agree on totals", () => {
    const counter = createSummaryCounter();
    for (const record of RECORDS) counter.add(record);
    const rows = summaryRows({
      formType: "household_survey",
      formTitle: null,
      includeDeleted: true,
      generatedAt: "2026-12-09T18:42:00.000+05:30",
      timeZone: KOLKATA,
      areaRows: counter.rows(),
    });
    assert.equal(rows.find((r) => r.cells[0] === "Form").cells[1], "household_survey");
    assert.deepEqual(rows.find((r) => r.cells[0] === "Total").cells, ["Total", 3, 1, 1, 0, 1]);
  });
});
