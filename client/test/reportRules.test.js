import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_AREAS_VALUE,
  DEFAULT_PRESET,
  MAX_RANGE_DAYS,
  NO_AREA_VALUE,
  analyticsQuery,
  areaValueOf,
  checkRange,
  cssString,
  labelledDayIndices,
  longDay,
  perDaySummary,
  presetRange,
  rangeDays,
  rangeLabel,
  reportAreaRows,
  reportTitle,
  reviewRows,
  shortDay,
  summaryFor,
} from "../src/dashboard/reporting/reportRules.js";
import {
  MAX_RANGE_DAYS as SERVER_MAX_RANGE_DAYS,
  NO_AREA_PARAM as SERVER_NO_AREA_PARAM,
  parseAnalyticsQuery,
} from "../../server/dashboard/analyticsRules.js";

const TODAY = "2026-12-09";
const WADGAON = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const SHIRUR = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";

describe("presetRange — ending on the server's today", () => {
  test("the default is the last 30 days, today included", () => {
    assert.equal(DEFAULT_PRESET, "30d");
    const range = presetRange("30d", TODAY);
    assert.deepEqual(range, { from: "2026-11-10", to: TODAY });
    assert.equal(rangeDays(range.from, range.to), 30);
  });

  test("7 and 90 days, across a year end", () => {
    assert.deepEqual(presetRange("7d", "2027-01-03"), { from: "2026-12-28", to: "2027-01-03" });
    assert.equal(rangeDays(...Object.values(presetRange("90d", "2027-01-03"))), 90);
  });

  test("this month starts on the 1st", () => {
    assert.deepEqual(presetRange("month", TODAY), { from: "2026-12-01", to: TODAY });
    assert.deepEqual(presetRange("month", "2028-02-29"), { from: "2028-02-01", to: "2028-02-29" });
  });

  test("custom, unknown, or no today: no range", () => {
    assert.equal(presetRange("custom", TODAY), null);
    assert.equal(presetRange("1y", TODAY), null);
    assert.equal(presetRange("30d", undefined), null);
  });
});

describe("checkRange — the client says what the server would refuse", () => {
  test("acceptable ranges", () => {
    assert.equal(checkRange("2026-12-09", "2026-12-09"), null);
    assert.equal(checkRange("2028-01-01", "2028-12-31"), null); // 366
  });

  test("refusals, in words", () => {
    assert.match(checkRange("", TODAY), /start and an end/);
    assert.match(checkRange("2026-12-10", TODAY), /on or before/);
    assert.match(checkRange("2026-01-01", "2027-01-02"), /366/);
    assert.match(checkRange("0002-01-01", TODAY), /between/); // a year half typed
  });

  // Each pair is put to both sides. If they ever disagree, a supervisor sees
  // a range the inputs accept answered with a 400, or the reverse.
  const pairs = [
    ["2026-12-09", "2026-12-09"],
    ["2026-11-10", "2026-12-09"],
    ["2028-01-01", "2028-12-31"],
    ["2026-01-01", "2027-01-01"],
    ["2026-01-01", "2027-01-02"],
    ["2026-12-10", "2026-12-09"],
    ["2026-02-30", "2026-03-01"],
    ["1999-12-31", "2000-01-01"],
    ["2000-01-01", "2000-01-01"],
    ["2099-12-31", "2099-12-31"],
    ["2099-12-31", "2100-01-01"],
    ["", "2026-12-09"],
    ["2026-12-01", "2026-12-1"],
  ];
  for (const [from, to] of pairs) {
    test(`client and server agree on ${from || "(empty)"} … ${to}`, () => {
      const server = parseAnalyticsQuery({ from, to });
      assert.equal(checkRange(from, to) === null, server.ok);
    });
  }

  test("the same limits and the same 'no area' word", () => {
    assert.equal(MAX_RANGE_DAYS, SERVER_MAX_RANGE_DAYS);
    assert.equal(NO_AREA_VALUE, SERVER_NO_AREA_PARAM);
  });
});

describe("analyticsQuery", () => {
  test("all areas leaves areaId out", () => {
    assert.equal(analyticsQuery({ from: "2026-11-10", to: TODAY, areaValue: ALL_AREAS_VALUE }), "from=2026-11-10&to=2026-12-09");
  });

  test("an area, and no area", () => {
    assert.equal(
      analyticsQuery({ from: "2026-11-10", to: TODAY, areaValue: WADGAON }),
      `from=2026-11-10&to=2026-12-09&areaId=${WADGAON}`
    );
    assert.equal(areaValueOf(null), "none");
    assert.equal(areaValueOf(WADGAON), WADGAON);
    // What the client builds, the server accepts.
    const params = Object.fromEntries(new URLSearchParams(analyticsQuery({ from: "2026-11-10", to: TODAY, areaValue: areaValueOf(null) })));
    assert.deepEqual(parseAnalyticsQuery(params).value.area, { all: false, id: null });
  });
});

describe("words", () => {
  test("days are sliced, never moved into the browser's zone", () => {
    assert.equal(shortDay("2026-12-03"), "3 Dec");
    assert.equal(longDay("2027-01-01"), "1 Jan 2027");
    assert.equal(shortDay("2026-02-30"), "");
    assert.equal(rangeLabel("2026-11-10", TODAY), "10 Nov 2026 – 9 Dec 2026 (30 days)");
    assert.equal(rangeLabel(TODAY, TODAY), "9 Dec 2026 – 9 Dec 2026 (1 day)");
  });

  test("the line labels its busiest and its last day only", () => {
    const days = [
      { date: "2026-12-01", count: 1 },
      { date: "2026-12-02", count: 5 },
      { date: "2026-12-03", count: 2 },
    ];
    assert.deepEqual(labelledDayIndices(days), [1, 2]);
    assert.deepEqual(labelledDayIndices([{ date: "2026-12-01", count: 0 }]), []);
    assert.deepEqual(labelledDayIndices([...days.slice(0, 1), { date: "2026-12-02", count: 9 }]), [1]);
    assert.match(perDaySummary(days), /8 records .* busiest day 2 Dec 2026 with 5/);
    assert.match(perDaySummary([{ date: "2026-12-01", count: 0 }]), /No records captured/);
  });

  test("the report's title is a safe file name, Devanagari kept", () => {
    assert.equal(reportTitle("2026-11-10", TODAY, null), "Setu report 2026-11-10 to 2026-12-09 All areas");
    assert.equal(
      reportTitle("2026-11-10", TODAY, { areaId: WADGAON, name: "वडगाव/../\"x\"" }),
      "Setu report 2026-11-10 to 2026-12-09 वडगावx"
    );
  });

  test("text for a CSS content string cannot close the string", () => {
    assert.equal(cssString('Wadgaon "east"'), 'Wadgaon \\"east\\"');
    assert.equal(cssString("a\\b"), "a\\\\b");
    assert.equal(cssString("line\r\nbreak"), "line break");
    assert.equal(cssString("वडगाव"), "वडगाव");
  });
});

describe("report tables", () => {
  const areaRow = (areaId, name, extra = {}) => ({
    areaId,
    name,
    households: 10,
    createdLast7Days: 1,
    changedLast7Days: 2,
    openConflicts: 0,
    visits: { overdue: 1, today: 0, next7Days: 2, later: 0 },
    reviews: { pending: 4, approved: 5, rejected: 1 },
    ...extra,
  });
  const dashboard = {
    totals: {
      households: 20,
      createdLast7Days: 2,
      changedLast7Days: 4,
      visits: { overdue: 2, today: 0, next7Days: 4, later: 0 },
      reviews: { pending: 8, approved: 10, rejected: 2 },
    },
    conflicts: { open: 3 },
    areas: [areaRow(SHIRUR, "Shirur"), areaRow(WADGAON, "Wadgaon", { openConflicts: 3 })],
  };

  test("summary: the totals for all areas, the area's row for one", () => {
    assert.equal(summaryFor(dashboard, null).households, 20);
    assert.equal(summaryFor(dashboard, null).openConflicts, 3);
    assert.equal(summaryFor(dashboard, { areaId: WADGAON, name: "Wadgaon" }).openConflicts, 3);
    assert.equal(summaryFor(dashboard, { areaId: null, name: "No area" }), null);
  });

  test("area rows: captured beside now, in the dashboard's order, unknown areas kept", () => {
    const rows = reportAreaRows(dashboard.areas, [
      { areaId: WADGAON, name: "Wadgaon", count: 7 },
      { areaId: SHIRUR, name: "Shirur", count: 0 },
      { areaId: null, name: "No area", count: 1 },
    ]);
    assert.deepEqual(rows.map((r) => [r.name, r.captured, r.now?.households ?? null]), [
      ["Shirur", 0, 10],
      ["Wadgaon", 7, 10],
      ["No area", 1, null],
    ]);
  });

  test("area rows: with an area filter only that area is captured, so only it is listed", () => {
    const rows = reportAreaRows(dashboard.areas, [{ areaId: WADGAON, name: "Wadgaon", count: 7 }]);
    assert.deepEqual(rows.map((r) => r.name), ["Wadgaon"]);
  });

  test("review rows: counts and whole-number shares", () => {
    assert.deepEqual(
      reviewRows({ approved: 1, rejected: 1, pending: 1 }).map((r) => `${r.label}:${r.count}:${r.percent}`),
      ["Approved:1:33", "Rejected:1:33", "Awaiting review:1:33"]
    );
    assert.ok(reviewRows({ approved: 0, rejected: 0, pending: 0 }).every((r) => r.percent === 0));
  });
});
