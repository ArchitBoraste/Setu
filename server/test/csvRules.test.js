import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CSV_BOM,
  CSV_EOL,
  buildColumns,
  csvRow,
  escapeCsvCell,
  exportFilename,
  flattenRecord,
  headerRow,
} from "../export/csvRules.js";

describe("escapeCsvCell — RFC 4180", () => {
  test("plain text and numbers pass through", () => {
    assert.equal(escapeCsvCell("Patil"), "Patil");
    assert.equal(escapeCsvCell(4), "4");
    assert.equal(escapeCsvCell(18.5204), "18.5204");
    assert.equal(escapeCsvCell(0), "0");
  });

  test("unanswered is an empty cell", () => {
    assert.equal(escapeCsvCell(null), "");
    assert.equal(escapeCsvCell(undefined), "");
  });

  test("commas, quotes and line breaks are quoted, quotes doubled", () => {
    assert.equal(escapeCsvCell("Piped, shared"), '"Piped, shared"');
    assert.equal(escapeCsvCell('the "big" house'), '"the ""big"" house"');
    assert.equal(escapeCsvCell("line one\nline two"), '"line one\nline two"');
    assert.equal(escapeCsvCell("line one\r\nline two"), '"line one\r\nline two"');
  });

  test("Marathi text is written as it is", () => {
    assert.equal(escapeCsvCell("पाणी विहिरीतून आणतात"), "पाणी विहिरीतून आणतात");
    assert.equal(escapeCsvCell("घर क्र. १२, वडगाव"), '"घर क्र. १२, वडगाव"');
    assert.equal(escapeCsvCell('"नळ" आहे'), '"""नळ"" आहे"');
  });

  test("not-finite numbers are empty rather than the word NaN", () => {
    assert.equal(escapeCsvCell(Number.NaN), "");
    assert.equal(escapeCsvCell(Infinity), "");
  });
});

describe("escapeCsvCell — formula injection guard", () => {
  test("=1+1 comes out as '=1+1", () => {
    assert.equal(escapeCsvCell("=1+1"), "'=1+1");
  });

  test("every listed leading character is guarded", () => {
    assert.equal(escapeCsvCell("+91 98765"), "'+91 98765");
    assert.equal(escapeCsvCell("-5 kg"), "'-5 kg");
    assert.equal(escapeCsvCell("@SUM(A1:A9)"), "'@SUM(A1:A9)");
    assert.equal(escapeCsvCell("\tindent"), "'\tindent");
    // CR also forces quoting, and the guard sits inside the quotes.
    assert.equal(escapeCsvCell("\r=1+1"), "\"'\r=1+1\"");
  });

  test("guarded and quoted together", () => {
    assert.equal(
      escapeCsvCell('=HYPERLINK("http://x","click")'),
      "\"'=HYPERLINK(\"\"http://x\"\",\"\"click\"\")\""
    );
    assert.equal(escapeCsvCell("=1+1, then more"), "\"'=1+1, then more\"");
  });

  test("Marathi starting with a formula character is guarded too", () => {
    assert.equal(escapeCsvCell("=पाणी"), "'=पाणी");
  });

  test("only the first character matters", () => {
    assert.equal(escapeCsvCell("a=1+1"), "a=1+1");
    assert.equal(escapeCsvCell(" =1+1"), " =1+1");
  });

  test("numbers are not guarded: a negative answer stays a number", () => {
    assert.equal(escapeCsvCell(-5), "-5");
    assert.equal(escapeCsvCell(-73.9857), "-73.9857");
    // The same characters as TEXT are guarded.
    assert.equal(escapeCsvCell("-5"), "'-5");
  });
});

describe("csvRow", () => {
  test("joins with commas and ends with CRLF", () => {
    assert.equal(csvRow(["a", 1, null, "b,c"]), 'a,1,,"b,c"\r\n');
    assert.equal(CSV_EOL, "\r\n");
    assert.equal(CSV_BOM, "﻿");
  });
});

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

const field = (key, label, type, extra = {}) => ({ key, label, type, required: false, ...extra });

const V1 = {
  version: 1,
  fields: [
    field("householdName", "Household name", "text"),
    field("memberCount", "Members in household", "number"),
    field("childrenUnderFive", "Children under five", "number"),
    field("notes", "Notes", "text"),
  ],
};
const V2 = {
  version: 2,
  fields: [...V1.fields, field("hasToilet", "Has a toilet", "yesno")],
};
// v3 renames two labels, drops childrenUnderFive, adds a location and a date.
const V3 = {
  version: 3,
  fields: [
    field("householdName", "Household name", "text"),
    field("homeLocation", "Home location", "location"),
    field("memberCount", "Household members", "number"),
    field("hasToilet", "Has a toilet", "yesno"),
    field("nextVisitDate", "Next visit", "date"),
    field("notes", "Notes / टिप्पणी", "text"),
  ],
};

const META = [
  "Short code",
  "Record ID",
  "Area",
  "Form version",
  "Created at",
  "Last changed at",
  "Created by",
  "Last changed by",
  "Review status",
  "Review remarks",
];

describe("buildColumns", () => {
  test("record columns, then the latest version's fields, then dropped keys", () => {
    // Given out of order on purpose: the order is the versions', not the input's.
    const headers = buildColumns([V2, V3, V1]).map((c) => c.header);
    assert.deepEqual(headers, [
      ...META,
      "Household name",
      "Home location latitude",
      "Home location longitude",
      "Home location accuracy (m)",
      "Household members", // v3's label, not v1's
      "Has a toilet",
      "Next visit",
      "Notes / टिप्पणी",
      "Children under five", // dropped in v3, label from v2 (the latest that had it)
    ]);
  });

  test("a dropped key takes its label from the newest version that still had it", () => {
    const renamedThenDropped = [
      { version: 1, fields: [field("a", "A (v1)", "text"), field("b", "B", "text")] },
      { version: 2, fields: [field("a", "A (v2)", "text"), field("b", "B", "text")] },
      { version: 3, fields: [field("b", "B", "text")] },
    ];
    const headers = buildColumns(renamedThenDropped).map((c) => c.header);
    assert.deepEqual(headers.slice(META.length), ["B", "A (v2)"]);
  });

  test("Deleted at is a column only when deleted records are included", () => {
    const headers = buildColumns([V1], { includeDeleted: true }).map((c) => c.header);
    assert.deepEqual(headers.slice(0, 11), [
      "Short code",
      "Record ID",
      "Area",
      "Form version",
      "Created at",
      "Last changed at",
      "Deleted at",
      "Created by",
      "Last changed by",
      "Review status",
      "Review remarks",
    ]);
    assert.equal(buildColumns([V1]).some((c) => c.header === "Deleted at"), false);
  });

  test("a location field is three columns of one key", () => {
    const location = buildColumns([V3]).filter((c) => c.key === "homeLocation");
    assert.deepEqual(
      location.map((c) => [c.part, c.header]),
      [
        ["lat", "Home location latitude"],
        ["lng", "Home location longitude"],
        ["accuracyM", "Home location accuracy (m)"],
      ]
    );
  });

  test("the header row is escaped like any other: labels were typed by someone", () => {
    const columns = buildColumns([{ version: 1, fields: [field("x", "=cmd", "text"), field("y", "a, b", "text")] }]);
    assert.equal(
      headerRow(columns),
      `${META.join(",")},'=cmd,"a, b"\r\n`
    );
  });
});

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const KOLKATA = { timeZone: "Asia/Kolkata" };
const COLUMNS = buildColumns([V1, V2, V3]);
const cellsByHeader = (record, columns = COLUMNS) =>
  Object.fromEntries(flattenRecord(record, columns, KOLKATA).map((v, i) => [columns[i].header, v]));

const BASE = {
  shortCode: "K7QM-00042",
  id: "0b6f3c1e-8a3d-4c55-9d2e-7c1b2a3f4e5d",
  areaName: "Wadgaon",
  createdAtMs: Date.parse("2026-11-10T04:30:00.000Z"),
  updatedAtMs: Date.parse("2026-11-16T13:12:07.123Z"),
  deletedAtMs: null,
  createdByName: "Field Worker A",
  updatedByName: "Field Worker B",
  reviewStatus: "pending",
  reviewRemarks: null,
};

describe("flattenRecord", () => {
  test("a v3 record: location in three numbers, Yes/No, a date as text", () => {
    const cells = cellsByHeader({
      ...BASE,
      formVersion: 3,
      payload: {
        householdName: "Patil",
        homeLocation: { lat: 18.5204, lng: 73.8567, accuracyM: 12.5, capturedAt: "2026-11-16T05:00:00.000Z" },
        memberCount: 5,
        hasToilet: true,
        nextVisitDate: "2026-11-19",
        notes: "पाणी विहिरीतून",
      },
    });
    assert.deepEqual(cells, {
      "Short code": "K7QM-00042",
      "Record ID": BASE.id,
      Area: "Wadgaon",
      "Form version": 3,
      "Created at": "2026-11-10T10:00:00.000+05:30",
      "Last changed at": "2026-11-16T18:42:07.123+05:30",
      "Created by": "Field Worker A",
      "Last changed by": "Field Worker B",
      "Review status": "Pending review",
      "Review remarks": null,
      "Household name": "Patil",
      "Home location latitude": 18.5204,
      "Home location longitude": 73.8567,
      "Home location accuracy (m)": 12.5,
      "Household members": 5,
      "Has a toilet": "Yes",
      "Next visit": "2026-11-19",
      "Notes / टिप्पणी": "पाणी विहिरीतून",
      "Children under five": null,
    });
  });

  test("a v1 record fills its own keys and leaves later ones empty", () => {
    const cells = cellsByHeader({
      ...BASE,
      formVersion: 1,
      payload: { householdName: "Shinde", memberCount: 3, childrenUnderFive: 1, notes: null },
    });
    assert.equal(cells["Children under five"], 1);
    assert.equal(cells["Household members"], 3);
    assert.equal(cells["Home location latitude"], null);
    assert.equal(cells["Has a toilet"], null);
    assert.equal(cells["Notes / टिप्पणी"], null);
  });

  test("No is No, and unanswered is empty, not No", () => {
    assert.equal(cellsByHeader({ ...BASE, formVersion: 2, payload: { hasToilet: false } })["Has a toilet"], "No");
    assert.equal(cellsByHeader({ ...BASE, formVersion: 2, payload: { hasToilet: null } })["Has a toilet"], null);
    assert.equal(cellsByHeader({ ...BASE, formVersion: 2, payload: {} })["Has a toilet"], null);
  });

  test("no area and a last editor not recorded are empty cells", () => {
    const cells = cellsByHeader({ ...BASE, areaName: null, updatedByName: null, formVersion: 1, payload: {} });
    assert.equal(cells.Area, null);
    assert.equal(cells["Last changed by"], null);
  });

  test("Deleted at is filled for a tombstone", () => {
    const columns = buildColumns([V1], { includeDeleted: true });
    const cells = cellsByHeader(
      { ...BASE, formVersion: 1, deletedAtMs: Date.parse("2026-11-16T00:00:00.000Z"), payload: {} },
      columns
    );
    assert.equal(cells["Deleted at"], "2026-11-16T05:30:00.000+05:30");
  });

  test("an answer of the wrong shape is written as text, not dropped", () => {
    const cells = cellsByHeader({
      ...BASE,
      formVersion: 3,
      payload: { memberCount: "five", hasToilet: "maybe", homeLocation: "near the temple" },
    });
    assert.equal(cells["Household members"], "five");
    assert.equal(cells["Has a toilet"], "maybe");
    // Once, under latitude — not repeated across all three columns.
    assert.equal(cells["Home location latitude"], "near the temple");
    assert.equal(cells["Home location longitude"], null);
    assert.equal(cells["Home location accuracy (m)"], null);
  });

  test("end to end: one row, escaped, with the injection value guarded", () => {
    const columns = buildColumns([{ version: 1, fields: [field("notes", "Notes", "text")] }]);
    const row = csvRow(
      flattenRecord({ ...BASE, formVersion: 1, payload: { notes: "=1+1" } }, columns, KOLKATA)
    );
    assert.equal(
      row,
      `K7QM-00042,${BASE.id},Wadgaon,1,2026-11-10T10:00:00.000+05:30,2026-11-16T18:42:07.123+05:30,` +
        `Field Worker A,Field Worker B,Pending review,,'=1+1\r\n`
    );
  });
});

// ---------------------------------------------------------------------------
// Review columns
// ---------------------------------------------------------------------------

describe("flattenRecord — review status and remarks", () => {
  test("each status is written in the words the app's badges use", () => {
    for (const [status, label] of [
      ["pending", "Pending review"],
      ["approved", "Approved"],
      ["rejected", "Rejected"],
    ]) {
      const cells = cellsByHeader({ ...BASE, formVersion: 1, reviewStatus: status, payload: {} });
      assert.equal(cells["Review status"], label);
    }
  });

  test("a rejection's remarks are written as typed, Devanagari and line breaks included", () => {
    const remarks = "सदस्य संख्या तपासा.\nCheck the member count.";
    const cells = cellsByHeader({
      ...BASE,
      formVersion: 1,
      reviewStatus: "rejected",
      reviewRemarks: remarks,
      payload: {},
    });
    assert.equal(cells["Review remarks"], remarks);
  });

  test("an approval without remarks is an empty cell, not an empty string", () => {
    const cells = cellsByHeader({
      ...BASE,
      formVersion: 1,
      reviewStatus: "approved",
      reviewRemarks: null,
      payload: {},
    });
    assert.equal(cells["Review remarks"], null);
  });

  // Remarks are typed by a supervisor, which makes them exactly as dangerous as
  // an answer typed by a worker once a spreadsheet opens them.
  test("remarks that start like a formula are guarded in the written row", () => {
    const columns = buildColumns([{ version: 1, fields: [] }]);
    for (const remarks of ['=HYPERLINK("http://x","fix")', "+1", "-2", "@SUM(A1)", "\tTAB", "\rCR"]) {
      const row = csvRow(
        flattenRecord(
          { ...BASE, formVersion: 1, reviewStatus: "rejected", reviewRemarks: remarks, payload: {} },
          columns,
          KOLKATA
        )
      );
      const cell = escapeCsvCell(remarks);
      // Guarded: the apostrophe comes first, inside the quotes when quoted.
      assert.ok(cell.startsWith("'") || cell.startsWith(`"'`), `${JSON.stringify(remarks)} -> ${cell}`);
      assert.ok(row.endsWith(`,Rejected,${cell}\r\n`), row);
    }
  });

  test("a deleted record carries no review status or remarks", () => {
    const columns = buildColumns([V1], { includeDeleted: true });
    const cells = cellsByHeader(
      {
        ...BASE,
        formVersion: 1,
        deletedAtMs: Date.parse("2026-11-16T00:00:00.000Z"),
        reviewStatus: "rejected",
        reviewRemarks: "Wrong household",
        payload: {},
      },
      columns
    );
    assert.equal(cells["Review status"], null);
    assert.equal(cells["Review remarks"], null);
  });
});

describe("exportFilename", () => {
  test("setu-<formType>-<date>.csv", () => {
    assert.equal(exportFilename("household_survey", "2026-11-16"), "setu-household_survey-2026-11-16.csv");
  });
});

describe("short code column", () => {
  test("is the first column of every export", () => {
    assert.equal(buildColumns([V1])[0].header, "Short code");
    assert.equal(buildColumns([V1], { includeDeleted: true })[0].header, "Short code");
  });

  test("a code is written as it is: it starts with a letter, so the formula guard never fires", () => {
    const columns = buildColumns([V1]);
    const row = flattenRecord({ ...BASE, formVersion: 1, payload: {} }, columns, KOLKATA);
    assert.equal(row[0], "K7QM-00042");
    assert.equal(escapeCsvCell(row[0]), "K7QM-00042");
    assert.equal(escapeCsvCell("ZZZZ-100000"), "ZZZZ-100000");
  });

  test("a record with no code (an older build's) is an empty cell, not a made-up one", () => {
    const columns = buildColumns([V1]);
    const row = flattenRecord({ ...BASE, shortCode: null, formVersion: 1, payload: {} }, columns, KOLKATA);
    assert.equal(row[0], null);
    const missing = { ...BASE, formVersion: 1, payload: {} };
    delete missing.shortCode;
    assert.equal(flattenRecord(missing, columns, KOLKATA)[0], null);
  });
});


describe("photo fields in the export", () => {
  const P = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
  const Q = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";
  const PHOTO_FORM = { version: 1, fields: [field("house", "House", "photo", { maxCount: 3 }), field("card", "Card", "photo", { sensitive: true })] };

  test("a photo column holds how many photos were taken, never ids or image data", () => {
    const columns = buildColumns([PHOTO_FORM]);
    const headers = columns.map((c) => c.header);
    assert.ok(headers.includes("House (photos)"));
    const cells = cellsByHeader({ ...BASE, formVersion: 1, payload: { house: [P, Q], card: null } }, columns);
    assert.equal(cells["House (photos)"], 2);
    assert.equal(cells["Card (photos)"], null);
    const line = csvRow(flattenRecord({ ...BASE, formVersion: 1, payload: { house: [P, Q], card: [P] } }, columns, KOLKATA));
    assert.equal(line.includes(P), false);
  });

  test("a sensitive photo column is still a count, unmasked: a number of photos says nothing about the household", () => {
    const columns = buildColumns([PHOTO_FORM], { sensitive: new Map([["card", "photo"]]) });
    const card = columns.find((c) => c.key === "card");
    assert.equal(card.header, "Card (photos)");
    const cells = cellsByHeader({ ...BASE, formVersion: 1, payload: { house: null, card: [P] } }, columns);
    assert.equal(cells["Card (photos)"], 1);
  });
});
