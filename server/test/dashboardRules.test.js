import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  NO_AREA_NAME,
  UPCOMING_DAYS,
  VISIT_GROUP,
  addDays,
  ageSeconds,
  assembleAreas,
  bucketVisits,
  emptyReviewCounts,
  emptyVisitCounts,
  followUpGroups,
  isCalendarDate,
  jsonPathForKey,
  visitGroup,
} from "../dashboard/dashboardRules.js";

// The same literals as client/test/visitsDue.test.js, so a reader can hold the
// two suites side by side. client/test/visitBucketsParity.test.js compares the
// two implementations directly.
const TODAY = "2026-11-11";
const YESTERDAY = "2026-11-10";

const WADGAON = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const SHIRUR = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";

describe("visitGroup — the client's boundaries", () => {
  test("yesterday is overdue", () => {
    assert.equal(visitGroup(YESTERDAY, TODAY), VISIT_GROUP.OVERDUE);
    assert.equal(visitGroup("2025-01-01", TODAY), VISIT_GROUP.OVERDUE);
  });

  test("today is today", () => {
    assert.equal(visitGroup(TODAY, TODAY), VISIT_GROUP.TODAY);
  });

  test("tomorrow through today + 7 is the next 7 days", () => {
    assert.equal(visitGroup(addDays(TODAY, 1), TODAY), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(visitGroup(addDays(TODAY, UPCOMING_DAYS), TODAY), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(addDays(TODAY, UPCOMING_DAYS), "2026-11-18");
  });

  test("today + 8 is later", () => {
    assert.equal(visitGroup(addDays(TODAY, UPCOMING_DAYS + 1), TODAY), VISIT_GROUP.LATER);
    assert.equal(visitGroup("2026-11-19", TODAY), VISIT_GROUP.LATER);
  });

  test("month and year ends are crossed as calendar days", () => {
    assert.equal(visitGroup("2027-01-07", "2026-12-31"), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(visitGroup("2027-01-08", "2026-12-31"), VISIT_GROUP.LATER);
    assert.equal(visitGroup("2028-03-07", "2028-02-29"), VISIT_GROUP.NEXT_7_DAYS);
  });

  test("anything that is not a calendar date is no visit at all", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "null", // JSON null read back through JSON_UNQUOTE
      "2026-02-30",
      "2026-13-01",
      "18/11/2026",
      "2026-11-18T00:00:00Z",
      " 2026-11-18",
      20261118,
      { date: TODAY },
    ]) {
      assert.equal(visitGroup(bad, TODAY), null, JSON.stringify(bad));
    }
  });

  test("an invalid today decides nothing", () => {
    assert.equal(visitGroup(TODAY, "2026-02-30"), null);
    assert.equal(visitGroup(TODAY, null), null);
  });

  test("isCalendarDate round-trips rather than trusting the pattern", () => {
    assert.equal(isCalendarDate("2028-02-29"), true);
    assert.equal(isCalendarDate("2026-02-29"), false);
  });
});

describe("jsonPathForKey", () => {
  test("quotes the key as a member name", () => {
    assert.equal(jsonPathForKey("nextVisitDate"), '$."nextVisitDate"');
    assert.equal(jsonPathForKey("visit_date_2"), '$."visit_date_2"');
  });

  test("refuses anything a published definition could not have held", () => {
    for (const bad of ['a"b', "a.b", "$.x", "Visit", "1abc", "", "a b", null, 7, "__proto__"]) {
      assert.throws(() => jsonPathForKey(bad), /Not a form field key/, String(bad));
    }
  });
});

describe("followUpGroups", () => {
  const date = (key) => ({ key, label: key, type: "date", required: false });
  const text = (key) => ({ key, label: key, type: "text", required: false });

  test("groups versions by the key they schedule with", () => {
    const groups = followUpGroups([
      { id: "v1", followUpField: null, fields: [date("visitDate")] },
      { id: "v2", followUpField: "visitDate", fields: [date("visitDate")] },
      { id: "v3", followUpField: "nextVisitDate", fields: [date("visitDate"), date("nextVisitDate")] },
      { id: "v4", followUpField: "nextVisitDate", fields: [date("nextVisitDate")] },
    ]);
    assert.deepEqual([...groups], [
      ["visitDate", ["v2"]],
      ["nextVisitDate", ["v3", "v4"]],
    ]);
  });

  test("a version whose follow-up is missing or not a date contributes nothing", () => {
    const groups = followUpGroups([
      { id: "missing", followUpField: "nextVisitDate", fields: [date("visitDate")] },
      { id: "text", followUpField: "notes", fields: [text("notes")] },
      { id: "badKey", followUpField: 'x"y', fields: [date('x"y')] },
      { id: "noFields", followUpField: "visitDate" },
    ]);
    assert.equal(groups.size, 0);
  });

  test("no definitions, no groups", () => {
    assert.equal(followUpGroups([]).size, 0);
    assert.equal(followUpGroups(undefined).size, 0);
  });
});

describe("bucketVisits", () => {
  test("counts each (area, date) row into that area's groups", () => {
    const visits = bucketVisits(
      [
        { areaId: WADGAON, dueDate: YESTERDAY, count: 2 },
        { areaId: WADGAON, dueDate: TODAY, count: 1 },
        { areaId: WADGAON, dueDate: "2026-11-14", count: "3" }, // COUNT as text
        { areaId: WADGAON, dueDate: "2026-12-01", count: 1 },
        { areaId: SHIRUR, dueDate: TODAY, count: 4 },
        { areaId: null, dueDate: "2026-11-01", count: 1 },
      ],
      TODAY
    );
    assert.deepEqual(visits.get(WADGAON), { overdue: 2, today: 1, next7Days: 3, later: 1 });
    assert.deepEqual(visits.get(SHIRUR), { overdue: 0, today: 4, next7Days: 0, later: 0 });
    assert.deepEqual(visits.get(null), { overdue: 1, today: 0, next7Days: 0, later: 0 });
  });

  test("unanswered and malformed dates are skipped, not counted as overdue", () => {
    const visits = bucketVisits(
      [
        { areaId: WADGAON, dueDate: null, count: 5 },
        { areaId: WADGAON, dueDate: "null", count: 1 },
        { areaId: WADGAON, dueDate: "2026-02-30", count: 1 },
      ],
      TODAY
    );
    assert.equal(visits.has(WADGAON), false);
  });
});

describe("assembleAreas", () => {
  const areas = [
    { id: SHIRUR, name: "Shirur" },
    { id: WADGAON, name: "Wadgaon" },
  ];

  test("every area is listed, an empty one with zeros", () => {
    const { rows } = assembleAreas({
      areas,
      recordCounts: [{ areaId: WADGAON, households: "3", createdLast7Days: "1", changedLast7Days: "2" }],
      conflictCounts: [],
      visits: new Map(),
    });
    assert.deepEqual(
      rows.map((r) => [r.name, r.households, r.createdLast7Days, r.changedLast7Days, r.openConflicts]),
      [
        ["Shirur", 0, 0, 0, 0],
        ["Wadgaon", 3, 1, 2, 0],
      ]
    );
    assert.deepEqual(rows[0].visits, emptyVisitCounts());
  });

  test("'No area' appears only when something is filed there", () => {
    const quiet = assembleAreas({
      areas,
      recordCounts: [{ areaId: null, households: 0, createdLast7Days: 0, changedLast7Days: 0 }],
      conflictCounts: [],
      visits: new Map(),
    });
    assert.equal(quiet.rows.length, 2);

    const busy = assembleAreas({
      areas,
      recordCounts: [{ areaId: null, households: 2, createdLast7Days: 0, changedLast7Days: 0 }],
      conflictCounts: [{ areaId: null, openConflicts: 1 }],
      visits: new Map(),
    });
    assert.equal(busy.rows.length, 3);
    assert.deepEqual(
      { areaId: busy.rows[2].areaId, name: busy.rows[2].name, households: busy.rows[2].households, open: busy.rows[2].openConflicts },
      { areaId: null, name: NO_AREA_NAME, households: 2, open: 1 }
    );
  });

  test("'No area' holding only a recent deletion is still shown, as changed", () => {
    const { rows } = assembleAreas({
      areas: [],
      recordCounts: [{ areaId: null, households: 0, createdLast7Days: 0, changedLast7Days: 1 }],
      conflictCounts: [],
      visits: new Map(),
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].changedLast7Days, 1);
  });

  test("totals are the sum of the rows, visits included", () => {
    const { totals } = assembleAreas({
      areas,
      recordCounts: [
        { areaId: WADGAON, households: 5, createdLast7Days: 2, changedLast7Days: 3 },
        { areaId: SHIRUR, households: 2, createdLast7Days: 1, changedLast7Days: 1 },
        { areaId: null, households: 1, createdLast7Days: 0, changedLast7Days: 0 },
      ],
      conflictCounts: [
        { areaId: WADGAON, openConflicts: 1 },
        { areaId: SHIRUR, openConflicts: 2 },
      ],
      visits: new Map([
        [WADGAON, { overdue: 1, today: 1, next7Days: 1, later: 1 }],
        [SHIRUR, { overdue: 2, today: 0, next7Days: 0, later: 0 }],
      ]),
    });
    assert.deepEqual(totals, {
      households: 8,
      createdLast7Days: 3,
      changedLast7Days: 4,
      openConflicts: 3,
      visits: { overdue: 3, today: 1, next7Days: 1, later: 1 },
      // No review counts given: every row's are zero, and so is the total.
      reviews: emptyReviewCounts(),
    });
  });

  test("review counts land on their area and sum into the totals", () => {
    const { rows, totals } = assembleAreas({
      areas,
      recordCounts: [
        { areaId: WADGAON, households: 5, createdLast7Days: 0, changedLast7Days: 0 },
        { areaId: null, households: 2, createdLast7Days: 0, changedLast7Days: 0 },
      ],
      conflictCounts: [],
      visits: new Map(),
      // As MySQL's SUM returns them: decimal strings, or NULL for a group with
      // no rows of that status.
      reviewCounts: [
        { areaId: WADGAON, pending: "2", approved: "2", rejected: "1" },
        { areaId: null, pending: "1", approved: null, rejected: "1" },
      ],
    });
    const byName = Object.fromEntries(rows.map((row) => [row.name, row.reviews]));
    assert.deepEqual(byName, {
      Shirur: { pending: 0, approved: 0, rejected: 0 },
      Wadgaon: { pending: 2, approved: 2, rejected: 1 },
      [NO_AREA_NAME]: { pending: 1, approved: 0, rejected: 1 },
    });
    assert.deepEqual(totals.reviews, { pending: 3, approved: 2, rejected: 2 });
  });
});

describe("ageSeconds", () => {
  test("whole seconds, rounded down", () => {
    assert.equal(ageSeconds(1_000, 62_999), 61);
  });

  test("never negative", () => {
    assert.equal(ageSeconds(5_000, 4_000), 0);
  });

  test("nothing to measure", () => {
    assert.equal(ageSeconds(null, 1_000), null);
    assert.equal(ageSeconds(1_000, null), null);
  });
});
