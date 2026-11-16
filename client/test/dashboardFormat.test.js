import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  barPercent,
  filenameFromDisposition,
  formatAge,
  zonedShort,
} from "../src/dashboard/dashboardFormat.js";

describe("zonedShort", () => {
  test("keeps the server's wall time, drops seconds and offset", () => {
    assert.equal(zonedShort("2026-11-16T18:42:07.123+05:30"), "2026-11-16 18:42");
  });

  test("nothing to show", () => {
    assert.equal(zonedShort(null), null);
    assert.equal(zonedShort("2026-11-16"), null);
  });
});

describe("formatAge", () => {
  test("from seconds to days", () => {
    assert.equal(formatAge(0), "just now");
    assert.equal(formatAge(59), "just now");
    assert.equal(formatAge(60), "1 min");
    assert.equal(formatAge(3599), "59 min");
    assert.equal(formatAge(3600), "1 h");
    assert.equal(formatAge(86_399), "23 h");
    assert.equal(formatAge(86_400), "1 day");
    assert.equal(formatAge(86_400 + 4 * 3600), "1 day 4 h");
    assert.equal(formatAge(3 * 86_400), "3 days");
    assert.equal(formatAge(9 * 86_400 + 5 * 3600), "9 days");
  });

  test("nothing to measure", () => {
    assert.equal(formatAge(null), null);
    assert.equal(formatAge(-1), null);
  });
});

describe("barPercent", () => {
  test("scaled to the largest, capped at 100", () => {
    assert.equal(barPercent(5, 10), 50);
    assert.equal(barPercent(10, 10), 100);
    assert.equal(barPercent(11, 10), 100);
  });

  test("an empty column draws no bars", () => {
    assert.equal(barPercent(0, 0), 0);
    assert.equal(barPercent(3, 0), 0);
    assert.equal(barPercent(0, 10), 0);
  });
});

describe("filenameFromDisposition", () => {
  test("reads the server's header", () => {
    assert.equal(
      filenameFromDisposition('attachment; filename="setu-household_survey-2026-11-16.csv"', "x.csv"),
      "setu-household_survey-2026-11-16.csv"
    );
    assert.equal(filenameFromDisposition("attachment; filename=plain.csv", "x.csv"), "plain.csv");
  });

  test("never trusts a path in it", () => {
    assert.equal(filenameFromDisposition('attachment; filename="../../evil.csv"', "x.csv"), "x.csv");
    assert.equal(filenameFromDisposition('attachment; filename="a/b.csv"', "x.csv"), "a_b.csv");
  });

  test("falls back when there is none", () => {
    assert.equal(filenameFromDisposition(null, "x.csv"), "x.csv");
    assert.equal(filenameFromDisposition("attachment", "x.csv"), "x.csv");
  });
});
