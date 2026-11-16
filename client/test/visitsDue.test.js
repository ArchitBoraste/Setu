import { describe, test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import {
  UPCOMING_DAYS,
  VISIT_GROUP,
  VISIT_GROUPS,
  addDays,
  daysBetween,
  followUpFieldOf,
  isCalendarDate,
  localDateKey,
  relativeDay,
  visitGroup,
  visitsDue,
} from "../src/records/visitsDue.js";
import { EDIT_BLOCK } from "../src/records/scope.js";
import { HOUSEHOLD_SURVEY_V1 } from "../src/forms/builtinForms.js";

const TODAY = "2026-11-11";
const YESTERDAY = "2026-11-10";

const ORG = "org-1";
const WADGAON = "area-wadgaon";
const SHIRUR = "area-shirur";
const WORKER = { userId: "worker-a", organizationId: ORG, role: "field_worker", areaId: WADGAON };

const NEXT_VISIT = { key: "nextVisitDate", label: "Next visit date", type: "date", required: false };

// Catalog rows as forms/formStore.js holds them.
const V2 = {
  id: "hs-2",
  organizationId: ORG,
  formType: "household_survey",
  version: 2,
  title: "Household survey",
  fields: [...HOUSEHOLD_SURVEY_V1.fields, NEXT_VISIT],
  followUpField: null,
};
const V3 = { ...V2, id: "hs-3", version: 3, followUpField: "nextVisitDate" };
const CATALOG = [V2, V3];

let lastId = 0;
function record({ name = "Patil", due = TODAY, version = 3, ...rest } = {}) {
  lastId += 1;
  return {
    id: `r-${String(lastId).padStart(3, "0")}`,
    organizationId: ORG,
    areaId: WADGAON,
    createdBy: "worker-a",
    lastEditedBy: "worker-a",
    formType: "household_survey",
    formVersion: version,
    payload: { householdName: name, nextVisitDate: due },
    deletedAt: null,
    syncState: "synced",
    ...rest,
  };
}

const due = (records, today = TODAY) => visitsDue({ records, catalog: CATALOG, user: WORKER, today });
const titles = (result, group) => result.groups[group].map((item) => item.title);

describe("visitGroup: the boundaries", () => {
  test("yesterday is overdue, today is today", () => {
    assert.equal(visitGroup(YESTERDAY, TODAY), VISIT_GROUP.OVERDUE);
    assert.equal(visitGroup(TODAY, TODAY), VISIT_GROUP.TODAY);
  });

  test("tomorrow up to and including today + 7 is the next 7 days; + 8 is later", () => {
    assert.equal(visitGroup(addDays(TODAY, 1), TODAY), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(visitGroup(addDays(TODAY, 7), TODAY), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(visitGroup(addDays(TODAY, 8), TODAY), VISIT_GROUP.LATER);
    assert.equal(UPCOMING_DAYS, 7);
  });

  test("long overdue and far ahead are still placed", () => {
    assert.equal(visitGroup("2020-01-01", TODAY), VISIT_GROUP.OVERDUE);
    assert.equal(visitGroup("2030-01-01", TODAY), VISIT_GROUP.LATER);
  });

  test("the boundaries hold across a month, a year and a leap day", () => {
    assert.equal(visitGroup("2027-01-07", "2026-12-31"), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(visitGroup("2027-01-08", "2026-12-31"), VISIT_GROUP.LATER);
    assert.equal(visitGroup("2028-03-06", "2028-02-28"), VISIT_GROUP.NEXT_7_DAYS);
    assert.equal(visitGroup("2028-03-07", "2028-02-28"), VISIT_GROUP.LATER);
  });

  test("an invalid date is in no group, and neither is anything when today is invalid", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "11/11/2026", "2026-11-11T00:00", "", null, 20261111]) {
      assert.equal(visitGroup(bad, TODAY), null, String(bad));
    }
    assert.equal(visitGroup(TODAY, "not a day"), null);
  });
});

describe("calendar arithmetic", () => {
  test("addDays counts calendar days, across months, years and leap years", () => {
    assert.equal(addDays(TODAY, 7), "2026-11-18");
    assert.equal(addDays("2026-11-28", 7), "2026-12-05");
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2028-02-28", 1), "2028-02-29");
    assert.equal(addDays("2027-02-28", 1), "2027-03-01");
    assert.equal(addDays(TODAY, -1), YESTERDAY);
  });

  test("days across a daylight-saving change are still whole days", () => {
    // 2026-03-08 and 2026-11-01 are DST changes in the US; 2026-03-29 and
    // 2026-10-25 in Europe. None of them shifts a calendar date.
    assert.equal(addDays("2026-03-07", 2), "2026-03-09");
    assert.equal(addDays("2026-10-31", 2), "2026-11-02");
    assert.equal(daysBetween("2026-03-28", "2026-03-30"), 2);
    assert.equal(daysBetween("2026-10-24", "2026-10-26"), 2);
  });

  test("relative labels read the way a worker would say them", () => {
    assert.equal(relativeDay(TODAY, TODAY), "today");
    assert.equal(relativeDay(addDays(TODAY, 1), TODAY), "tomorrow");
    assert.equal(relativeDay(YESTERDAY, TODAY), "yesterday");
    assert.equal(relativeDay(addDays(TODAY, 3), TODAY), "in 3 days");
    assert.equal(relativeDay(addDays(TODAY, -5), TODAY), "5 days ago");
  });

  test("isCalendarDate refuses the impossible dates a pattern would let through", () => {
    assert.equal(isCalendarDate("2028-02-29"), true);
    assert.equal(isCalendarDate("2026-02-29"), false);
    assert.equal(isCalendarDate("2026-04-31"), false);
  });
});

describe("localDateKey: today is this phone's calendar day", () => {
  test("reads the device's local date, not the UTC one", () => {
    const at = new Date(2026, 10, 11, 0, 30); // 00:30 local on 11 November
    assert.equal(localDateKey(at), "2026-11-11");
    const late = new Date(2026, 10, 11, 23, 59);
    assert.equal(localDateKey(late), "2026-11-11");
  });

  test("the same instant is a different day in India and in California", () => {
    // 20:00 UTC on the 10th: already the 11th in Kolkata, still the 10th in
    // Los Angeles. Node applies TZ when it is assigned; restored afterwards.
    const saved = process.env.TZ;
    try {
      const instant = new Date(Date.UTC(2026, 10, 10, 20, 0));
      process.env.TZ = "Asia/Kolkata";
      assert.equal(localDateKey(instant), "2026-11-11");
      process.env.TZ = "America/Los_Angeles";
      assert.equal(localDateKey(instant), "2026-11-10");
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

describe("followUpFieldOf", () => {
  test("the date field the definition names", () => {
    assert.equal(followUpFieldOf(V3), NEXT_VISIT);
  });

  test("none for a version without one, or a definition that names something unusable", () => {
    assert.equal(followUpFieldOf(V2), null);
    assert.equal(followUpFieldOf(HOUSEHOLD_SURVEY_V1), null);
    assert.equal(followUpFieldOf(null), null);
    assert.equal(followUpFieldOf({ ...V3, followUpField: "missing" }), null);
    assert.equal(followUpFieldOf({ ...V3, followUpField: "householdName" }), null);
  });
});

describe("visitsDue", () => {
  test("groups records by follow-up date: past, today, +3 and +20", () => {
    const result = due([
      record({ name: "Shinde", due: addDays(TODAY, 20) }),
      record({ name: "Patil", due: YESTERDAY }),
      record({ name: "Jadhav", due: addDays(TODAY, 3) }),
      record({ name: "Kale", due: TODAY }),
    ]);
    assert.deepEqual(titles(result, VISIT_GROUP.OVERDUE), ["Patil"]);
    assert.deepEqual(titles(result, VISIT_GROUP.TODAY), ["Kale"]);
    assert.deepEqual(titles(result, VISIT_GROUP.NEXT_7_DAYS), ["Jadhav"]);
    assert.deepEqual(titles(result, VISIT_GROUP.LATER), ["Shinde"]);
    assert.deepEqual(result.counts, { overdue: 1, today: 1, next7Days: 1, later: 1 });
    assert.equal(result.dueNow, 2);
    assert.equal(result.total, 4);
  });

  test("each row carries the household name, the date and how far away it is", () => {
    const [item] = due([record({ name: "Patil", due: addDays(TODAY, 3) })]).groups[VISIT_GROUP.NEXT_7_DAYS];
    assert.equal(item.title, "Patil");
    assert.equal(item.dueDate, "2026-11-14");
    assert.equal(item.label, "in 3 days");
    assert.equal(item.locked, null);
  });

  test("sorted by date, earliest first, then by name", () => {
    const result = due([
      record({ name: "C", due: "2026-11-01" }),
      record({ name: "B", due: "2026-10-01" }),
      record({ name: "A", due: "2026-11-01" }),
    ]);
    assert.deepEqual(titles(result, VISIT_GROUP.OVERDUE), ["B", "A", "C"]);
  });

  test("records on an older form version with no follow-up date are not listed", () => {
    // The same key, answered — but version 2 never said it scheduled anything.
    const result = due([record({ version: 2, due: TODAY }), record({ version: 1, due: TODAY })]);
    assert.equal(result.total, 0);
  });

  test("a record whose version is not on this phone is not listed", () => {
    assert.equal(due([record({ version: 9, due: TODAY })]).total, 0);
  });

  test("an unanswered or invalid follow-up date is not listed", () => {
    const result = due([
      record({ due: null }),
      record({ due: "" }),
      record({ due: "2026-02-30" }),
      record({ due: "next week" }),
      record({ payload: { householdName: "No date key" } }),
    ]);
    assert.equal(result.total, 0);
  });

  test("deleted records are not listed, even while their deletion awaits a decision", () => {
    const result = due([
      record({ deletedAt: "2026-11-10 10:00:00.000000" }),
      record({ deletedAt: "2026-11-10 10:00:00.000000", syncState: "conflict" }),
    ]);
    assert.equal(result.total, 0);
  });

  test("only records the signed-in worker may see", () => {
    const result = due([
      record({ name: "Mine" }),
      record({ name: "Colleague's, same area", createdBy: "worker-b", lastEditedBy: "worker-b" }),
      record({ name: "Other area", areaId: SHIRUR }),
      record({ name: "Other org", organizationId: "org-2" }),
      record({ name: "Someone's unassigned", areaId: null, createdBy: "worker-b" }),
    ]);
    assert.deepEqual(titles(result, VISIT_GROUP.TODAY), ["Colleague's, same area", "Mine"]);
  });

  test("nobody signed in sees nothing", () => {
    assert.equal(visitsDue({ records: [record()], catalog: CATALOG, user: null, today: TODAY }).total, 0);
  });

  test("a locked record is still listed, with the reason it cannot be opened", () => {
    const result = due([
      record({ name: "Conflicted", syncState: "conflict" }),
      record({ name: "Colleague's unsent", syncState: "pending", lastEditedBy: "worker-b" }),
    ]);
    const locks = Object.fromEntries(result.groups[VISIT_GROUP.TODAY].map((item) => [item.title, item.locked]));
    assert.deepEqual(locks, {
      Conflicted: EDIT_BLOCK.CONFLICT,
      "Colleague's unsent": EDIT_BLOCK.OTHER_EDITOR,
    });
  });

  test("an empty device has every group, empty", () => {
    const result = due([]);
    assert.deepEqual(Object.keys(result.groups), VISIT_GROUPS.map((group) => group.id));
    assert.equal(result.dueNow, 0);
    assert.equal(result.total, 0);
  });

  test("tomorrow, today's 'next 7 days' row moves to today", () => {
    const rows = [record({ name: "Patil", due: addDays(TODAY, 1) })];
    assert.equal(due(rows).counts.today, 0);
    assert.equal(due(rows, addDays(TODAY, 1)).counts.today, 1);
    assert.equal(due(rows, addDays(TODAY, 2)).counts.overdue, 1);
  });
});
