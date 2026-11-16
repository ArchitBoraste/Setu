import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { UPCOMING_DAYS, addDays, visitGroup } from "../src/records/visitsDue.js";
import {
  UPCOMING_DAYS as SERVER_UPCOMING_DAYS,
  visitGroup as serverVisitGroup,
} from "../../server/dashboard/dashboardRules.js";

// The supervisor dashboard counts visits on the server; a worker's phone lists
// them here. If the two ever bucket one date differently, the dashboard says
// "3 overdue in Wadgaon" while every phone in Wadgaon shows 2, and nobody can
// tell which is right. The server keeps its own copy (it cannot import from the
// client bundle), so this holds the two to each other over every day in a
// range, from several "todays" chosen for their month, year and leap-day edges.

const TODAYS = ["2026-11-11", "2026-12-28", "2026-12-31", "2027-01-01", "2028-02-25", "2028-02-29", "2026-03-31"];

const NOT_DATES = [null, undefined, "", "null", "2026-02-30", "2026-13-01", "18/11/2026", "2026-11-18T00:00:00Z", 20261118];

describe("visit buckets: phone and dashboard agree", () => {
  test("the same window length", () => {
    assert.equal(SERVER_UPCOMING_DAYS, UPCOMING_DAYS);
  });

  for (const today of TODAYS) {
    test(`every day from today - 40 to today + 40, seen from ${today}`, () => {
      for (let offset = -40; offset <= 40; offset += 1) {
        const due = addDays(today, offset);
        assert.equal(serverVisitGroup(due, today), visitGroup(due, today), `${due} from ${today}`);
      }
    });
  }

  test("neither counts what is not a calendar date", () => {
    for (const bad of NOT_DATES) {
      assert.equal(serverVisitGroup(bad, "2026-11-11"), null, String(bad));
      assert.equal(visitGroup(bad, "2026-11-11"), null, String(bad));
    }
  });
});
