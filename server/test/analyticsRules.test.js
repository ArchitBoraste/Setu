import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_AREAS,
  MAX_RANGE_DAYS,
  NO_AREA_PARAM,
  areaBreakdown,
  assembleAnalytics,
  dayCount,
  dayKeyFromDayNumber,
  dayKeyOf,
  dayNumberOf,
  parseAnalyticsQuery,
  rangeBounds,
  zeroFillDays,
} from "../dashboard/analyticsRules.js";
import { NO_AREA_NAME, addDays } from "../dashboard/dashboardRules.js";
import { calendarDateIn } from "../utils/zonedTime.js";

const IST = 330; // +05:30, in minutes
const at = (iso) => Date.parse(iso);
const seconds = (iso) => Date.parse(iso) / 1000;

const WADGAON = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const SHIRUR = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";
const AREAS = [
  { id: SHIRUR, name: "Shirur" },
  { id: WADGAON, name: "Wadgaon" },
];

// The day number the SQL computes for a stored instant:
//   (FLOOR(UNIX_TIMESTAMP(created_at)) + offsetSeconds) DIV 86400
const dayRow = (date, count) => ({ dayNumber: dayNumberOf(seconds(`${date}T06:00:00Z`), IST), count });

// ---------------------------------------------------------------------------

describe("parseAnalyticsQuery — what is accepted", () => {
  test("a range and no area is every area", () => {
    assert.deepEqual(parseAnalyticsQuery({ from: "2026-11-10", to: "2026-12-09" }), {
      ok: true,
      value: { from: "2026-11-10", to: "2026-12-09", area: ALL_AREAS },
    });
  });

  test("a single day is a range", () => {
    assert.equal(parseAnalyticsQuery({ from: "2026-12-09", to: "2026-12-09" }).ok, true);
  });

  test("an area id, case-folded to how ids are stored", () => {
    const parsed = parseAnalyticsQuery({ from: "2026-12-01", to: "2026-12-09", areaId: WADGAON.toUpperCase() });
    assert.deepEqual(parsed.value.area, { all: false, id: WADGAON });
  });

  test(`areaId=${NO_AREA_PARAM} asks for records with no area`, () => {
    const parsed = parseAnalyticsQuery({ from: "2026-12-01", to: "2026-12-09", areaId: NO_AREA_PARAM });
    assert.deepEqual(parsed.value.area, { all: false, id: null });
  });

  test("366 days is the most, and a leap year fits exactly", () => {
    assert.equal(MAX_RANGE_DAYS, 366);
    assert.equal(dayCount("2028-01-01", "2028-12-31"), 366);
    assert.equal(parseAnalyticsQuery({ from: "2028-01-01", to: "2028-12-31" }).ok, true);
    assert.equal(parseAnalyticsQuery({ from: "2026-01-01", to: "2027-01-01" }).ok, true); // 366
  });
});

describe("parseAnalyticsQuery — what is refused", () => {
  const refused = (query) => {
    const parsed = parseAnalyticsQuery(query);
    assert.equal(parsed.ok, false, JSON.stringify(query));
    assert.equal(typeof parsed.error, "string");
    return parsed.error;
  };

  test("either date missing", () => {
    refused({});
    refused({ from: "2026-12-01" });
    refused({ to: "2026-12-01" });
    refused(undefined);
  });

  test("anything that is not a calendar date", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "01/12/2026", "2026-12-1", "2026-12-01T00:00", "", "today"]) {
      refused({ from: bad, to: "2026-12-09" });
      refused({ from: "2026-12-01", to: bad });
    }
  });

  test("a repeated parameter, which Express hands over as an array", () => {
    refused({ from: ["2026-12-01", "2026-12-02"], to: "2026-12-09" });
    refused({ from: "2026-12-01", to: "2026-12-09", areaId: [WADGAON, SHIRUR] });
  });

  test("from after to", () => {
    assert.match(refused({ from: "2026-12-10", to: "2026-12-09" }), /on or before/);
  });

  test("367 days", () => {
    assert.equal(dayCount("2026-01-01", "2027-01-02"), 367);
    assert.match(refused({ from: "2026-01-01", to: "2027-01-02" }), /366/);
  });

  test("years nobody captured anything in", () => {
    refused({ from: "1969-12-31", to: "1970-01-01" });
    refused({ from: "2099-12-31", to: "2100-01-01" });
  });

  test("an area id that is not a UUID", () => {
    for (const bad of ["", "all", "NONE", "123", `${WADGAON}x`, "' OR 1=1 --"]) {
      refused({ from: "2026-12-01", to: "2026-12-09", areaId: bad });
    }
  });
});

// ---------------------------------------------------------------------------

describe("days in +05:30", () => {
  test("India's midnight is 18:30 UTC the evening before", () => {
    assert.equal(dayKeyOf(at("2026-11-16T18:29:59.999Z"), IST), "2026-11-16");
    assert.equal(dayKeyOf(at("2026-11-16T18:30:00.000Z"), IST), "2026-11-17");
  });

  test("months and years roll over at IST midnight, not UTC midnight", () => {
    assert.equal(dayKeyOf(at("2026-11-30T18:29:59.999Z"), IST), "2026-11-30");
    assert.equal(dayKeyOf(at("2026-11-30T18:30:00.000Z"), IST), "2026-12-01");
    assert.equal(dayKeyOf(at("2026-12-31T18:29:59.999Z"), IST), "2026-12-31");
    assert.equal(dayKeyOf(at("2026-12-31T18:30:00.000Z"), IST), "2027-01-01");
    // 02:00 on 1 January in India is still 31 December in UTC.
    assert.equal(dayKeyOf(at("2026-12-31T20:30:00.000Z"), IST), "2027-01-01");
    assert.equal(dayKeyOf(at("2028-02-28T18:30:00.000Z"), IST), "2028-02-29");
  });

  test("the last millisecond before midnight stays on its day (the SQL drops ms before dividing)", () => {
    // FLOOR((x + o) / 86400) on a DECIMAL would round 23:59:59.999 up to the
    // next day; the integer form cannot.
    const lastMs = seconds("2026-11-16T18:29:59.999Z");
    assert.equal(dayNumberOf(lastMs, IST) + 1, dayNumberOf(seconds("2026-11-16T18:30:00.000Z"), IST));
  });

  test("agrees with Intl's Asia/Kolkata at every 37 minutes across a year end", () => {
    for (let ms = at("2026-12-29T00:00:00Z"); ms < at("2027-01-03T00:00:00Z"); ms += 37 * 60_000) {
      assert.equal(dayKeyOf(ms, IST), calendarDateIn(ms, "Asia/Kolkata"), new Date(ms).toISOString());
    }
  });

  test("day numbers and day keys are inverses", () => {
    assert.equal(dayKeyFromDayNumber(0), "1970-01-01");
    for (const key of ["2026-11-30", "2026-12-01", "2026-12-31", "2027-01-01", "2028-02-29"]) {
      assert.equal(dayKeyFromDayNumber(dayNumberOf(seconds(`${key}T00:00:00Z`), 0)), key);
    }
  });

  test("rangeBounds is IST midnight to IST midnight, half-open", () => {
    assert.deepEqual(rangeBounds("2026-11-01", "2026-11-30", IST), {
      startEpochSeconds: seconds("2026-10-31T18:30:00Z"),
      endEpochSeconds: seconds("2026-11-30T18:30:00Z"),
    });
    // A single day is 86 400 seconds wide.
    const { startEpochSeconds, endEpochSeconds } = rangeBounds("2026-12-31", "2026-12-31", IST);
    assert.equal(endEpochSeconds - startEpochSeconds, 86_400);
    assert.equal(startEpochSeconds, seconds("2026-12-30T18:30:00Z"));
  });

  test("every instant inside the bounds is filed on a day inside the range", () => {
    const { startEpochSeconds, endEpochSeconds } = rangeBounds("2026-12-30", "2027-01-02", IST);
    assert.equal(dayKeyOf(startEpochSeconds * 1000, IST), "2026-12-30");
    assert.equal(dayKeyOf(endEpochSeconds * 1000 - 1, IST), "2027-01-02");
    assert.equal(dayKeyOf(endEpochSeconds * 1000, IST), "2027-01-03"); // excluded by `<`
  });
});

// ---------------------------------------------------------------------------

describe("zeroFillDays", () => {
  test("crosses a month end with every day present", () => {
    const days = zeroFillDays([dayRow("2026-11-29", 3), dayRow("2026-12-02", "5")], "2026-11-28", "2026-12-03");
    assert.deepEqual(days, [
      { date: "2026-11-28", count: 0 },
      { date: "2026-11-29", count: 3 },
      { date: "2026-11-30", count: 0 },
      { date: "2026-12-01", count: 0 },
      { date: "2026-12-02", count: 5 }, // SUM/COUNT text from mysql2 becomes a number
      { date: "2026-12-03", count: 0 },
    ]);
  });

  test("crosses a year end", () => {
    const days = zeroFillDays([dayRow("2027-01-01", 7)], "2026-12-30", "2027-01-02");
    assert.deepEqual(
      days.map((d) => `${d.date}:${d.count}`),
      ["2026-12-30:0", "2026-12-31:0", "2027-01-01:7", "2027-01-02:0"]
    );
  });

  test("crosses 29 February", () => {
    const days = zeroFillDays([], "2028-02-27", "2028-03-01");
    assert.deepEqual(days.map((d) => d.date), ["2028-02-27", "2028-02-28", "2028-02-29", "2028-03-01"]);
  });

  test("nothing captured is every day at zero, not an empty chart", () => {
    const days = zeroFillDays([], "2026-11-10", "2026-12-09");
    assert.equal(days.length, 30);
    assert.ok(days.every((d) => d.count === 0));
    assert.deepEqual(zeroFillDays(undefined, "2026-12-09", "2026-12-09"), [{ date: "2026-12-09", count: 0 }]);
  });

  test("a row for a day outside the range is dropped", () => {
    const days = zeroFillDays([dayRow("2026-12-10", 4), dayRow("2026-12-08", 1)], "2026-12-09", "2026-12-09");
    assert.deepEqual(days, [{ date: "2026-12-09", count: 0 }]);
  });

  test("a whole year is 366 entries in a leap year", () => {
    const days = zeroFillDays([], "2028-01-01", "2028-12-31");
    assert.equal(days.length, 366);
    assert.equal(days.at(-1).date, "2028-12-31");
    assert.equal(addDays(days[0].date, 365), days.at(-1).date);
  });
});

// ---------------------------------------------------------------------------

describe("areaBreakdown", () => {
  const rows = [
    { areaId: WADGAON, records: 4, pending: "2", approved: "1", rejected: "1" },
    { areaId: null, records: 1, pending: "1", approved: "0", rejected: "0" },
  ];

  test("every area, in the order given, with zeros, then No area when it holds something", () => {
    assert.deepEqual(areaBreakdown(AREAS, rows, ALL_AREAS), [
      { areaId: SHIRUR, name: "Shirur", count: 0, reviews: { pending: 0, approved: 0, rejected: 0 } },
      { areaId: WADGAON, name: "Wadgaon", count: 4, reviews: { pending: 2, approved: 1, rejected: 1 } },
      { areaId: null, name: NO_AREA_NAME, count: 1, reviews: { pending: 1, approved: 0, rejected: 0 } },
    ]);
  });

  test("No area is left out when empty", () => {
    assert.deepEqual(areaBreakdown(AREAS, rows.slice(0, 1), ALL_AREAS).map((r) => r.name), ["Shirur", "Wadgaon"]);
  });

  test("a chosen area alone, even at zero", () => {
    assert.deepEqual(areaBreakdown(AREAS, [], { all: false, id: SHIRUR }), [
      { areaId: SHIRUR, name: "Shirur", count: 0, reviews: { pending: 0, approved: 0, rejected: 0 } },
    ]);
    assert.deepEqual(areaBreakdown(AREAS, [], { all: false, id: null }).map((r) => r.name), [NO_AREA_NAME]);
  });
});

describe("assembleAnalytics", () => {
  const base = {
    range: { from: "2026-12-01", to: "2026-12-09" },
    area: ALL_AREAS,
    areas: AREAS,
    dayRows: [dayRow("2026-12-03", 3), dayRow("2026-12-09", 2)],
    areaRows: [
      { areaId: WADGAON, records: 4, pending: 2, approved: 1, rejected: 1 },
      { areaId: SHIRUR, records: 1, pending: 0, approved: 1, rejected: 0 },
    ],
    // Seen from 2026-12-09: overdue, today, next 7 days, later, and garbage.
    visitRows: [
      { areaId: WADGAON, dueDate: "2026-12-01", count: 2 },
      { areaId: SHIRUR, dueDate: "2026-12-09", count: "1" },
      { areaId: WADGAON, dueDate: "2026-12-16", count: 3 },
      { areaId: WADGAON, dueDate: "2026-12-17", count: 9 },
      { areaId: WADGAON, dueDate: "null", count: 4 },
    ],
    today: "2026-12-09",
    openConflicts: "2",
  };

  test("the response's shape and totals", () => {
    const result = assembleAnalytics(base);
    assert.deepEqual(result.range, { from: "2026-12-01", to: "2026-12-09", days: 9 });
    assert.equal(result.area, null);
    assert.equal(result.captured.perDay.length, 9);
    assert.equal(result.captured.perDay.find((d) => d.date === "2026-12-03").count, 3);
    assert.equal(result.captured.total, 5);
    assert.deepEqual(result.captured.reviewStatus, { pending: 2, approved: 2, rejected: 1 });
    assert.deepEqual(result.visitsDue, { overdue: 2, today: 1, next7Days: 3 });
    assert.equal(result.openConflicts, 2);
  });

  test("the review totals add up to the records captured", () => {
    const { captured } = assembleAnalytics(base);
    const { pending, approved, rejected } = captured.reviewStatus;
    assert.equal(pending + approved + rejected, captured.total);
  });

  test("names the chosen area", () => {
    assert.deepEqual(assembleAnalytics({ ...base, area: { all: false, id: WADGAON } }).area, {
      areaId: WADGAON,
      name: "Wadgaon",
    });
    assert.deepEqual(assembleAnalytics({ ...base, area: { all: false, id: null } }).area, {
      areaId: null,
      name: NO_AREA_NAME,
    });
  });

  test("nothing at all is a full set of zeros", () => {
    const result = assembleAnalytics({ ...base, dayRows: [], areaRows: [], visitRows: [], openConflicts: undefined });
    assert.equal(result.captured.total, 0);
    assert.equal(result.captured.perDay.length, 9);
    assert.deepEqual(result.captured.reviewStatus, { pending: 0, approved: 0, rejected: 0 });
    assert.deepEqual(result.visitsDue, { overdue: 0, today: 0, next7Days: 0 });
    assert.equal(result.openConflicts, 0);
  });
});
