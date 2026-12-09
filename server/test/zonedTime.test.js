import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ANALYTICS_UTC_OFFSET,
  DEFAULT_APP_TIMEZONE,
  calendarDateIn,
  epochMsFromUnixSeconds,
  formatUtcOffset,
  isValidTimeZone,
  isoInZone,
  parseUtcOffset,
} from "../utils/zonedTime.js";

const KOLKATA = "Asia/Kolkata";
const at = (iso) => Date.parse(iso);

describe("calendarDateIn", () => {
  test("India's midnight is 18:30 UTC the evening before", () => {
    // 23:59:59.999 IST on the 16th, then 00:00 IST on the 17th.
    assert.equal(calendarDateIn(at("2026-11-16T18:29:59.999Z"), KOLKATA), "2026-11-16");
    assert.equal(calendarDateIn(at("2026-11-16T18:30:00.000Z"), KOLKATA), "2026-11-17");
  });

  test("the same instant is a different day in another zone", () => {
    const instant = at("2026-11-16T20:00:00.000Z");
    assert.equal(calendarDateIn(instant, KOLKATA), "2026-11-17");
    assert.equal(calendarDateIn(instant, "UTC"), "2026-11-16");
    assert.equal(calendarDateIn(instant, "America/Los_Angeles"), "2026-11-16");
  });

  test("months and years roll over", () => {
    assert.equal(calendarDateIn(at("2026-12-31T18:30:00.000Z"), KOLKATA), "2027-01-01");
    assert.equal(calendarDateIn(at("2028-02-28T18:30:00.000Z"), KOLKATA), "2028-02-29");
  });

  test("midnight is hour 00 of the new day, never hour 24 of the old one", () => {
    assert.equal(calendarDateIn(at("2026-11-17T00:00:00.000Z"), "UTC"), "2026-11-17");
  });
});

describe("isoInZone", () => {
  test("India: +05:30 with milliseconds", () => {
    assert.equal(isoInZone(at("2026-11-16T13:12:07.123Z"), KOLKATA), "2026-11-16T18:42:07.123+05:30");
  });

  test("UTC is written +00:00", () => {
    assert.equal(isoInZone(at("2026-11-16T13:12:07.005Z"), "UTC"), "2026-11-16T13:12:07.005+00:00");
  });

  test("a quarter-hour offset", () => {
    assert.equal(isoInZone(at("2026-11-16T00:00:00.000Z"), "Asia/Kathmandu"), "2026-11-16T05:45:00.000+05:45");
  });

  test("the offset follows daylight saving per instant", () => {
    assert.equal(isoInZone(at("2026-07-01T12:00:00.000Z"), "America/New_York"), "2026-07-01T08:00:00.000-04:00");
    assert.equal(isoInZone(at("2026-12-01T12:00:00.000Z"), "America/New_York"), "2026-12-01T07:00:00.000-05:00");
  });

  test("round-trips to the same instant", () => {
    for (const iso of ["2026-11-16T18:29:59.999Z", "2026-03-08T07:30:00.250Z", "1999-12-31T23:59:59.000Z"]) {
      for (const zone of [KOLKATA, "UTC", "America/New_York", "Asia/Kathmandu"]) {
        assert.equal(Date.parse(isoInZone(at(iso), zone)), at(iso), `${iso} in ${zone}`);
      }
    }
  });
});

describe("isValidTimeZone", () => {
  test("knows IANA names, including the default", () => {
    assert.equal(isValidTimeZone(DEFAULT_APP_TIMEZONE), true);
    assert.equal(isValidTimeZone("UTC"), true);
    assert.equal(isValidTimeZone("America/New_York"), true);
  });

  test("refuses typos and non-strings", () => {
    assert.equal(isValidTimeZone("Asia/Kolkatta"), false);
    assert.equal(isValidTimeZone(""), false);
    assert.equal(isValidTimeZone("   "), false);
    assert.equal(isValidTimeZone(null), false);
    assert.equal(isValidTimeZone(330), false);
  });
});

describe("parseUtcOffset / formatUtcOffset", () => {
  test("India's default and other whole offsets", () => {
    assert.equal(DEFAULT_ANALYTICS_UTC_OFFSET, "+05:30");
    assert.equal(parseUtcOffset("+05:30"), 330);
    assert.equal(parseUtcOffset("+05:45"), 345); // Nepal
    assert.equal(parseUtcOffset("-03:00"), -180);
    assert.equal(parseUtcOffset("+14:00"), 840);
  });

  test("zero is zero whichever sign it is written with", () => {
    assert.equal(parseUtcOffset("+00:00"), 0);
    assert.ok(Object.is(parseUtcOffset("-00:00"), 0));
  });

  test("anything not written ±HH:MM, or beyond ±14:00, is refused", () => {
    for (const bad of ["05:30", "+5:30", "+0530", "IST", "Asia/Kolkata", "+05:60", "+14:30", "-15:00", "", " +05:30", null, undefined, 330]) {
      assert.equal(parseUtcOffset(bad), null, JSON.stringify(bad));
    }
  });

  test("format is the inverse of parse", () => {
    for (const text of ["+05:30", "+05:45", "-03:00", "+00:00", "+14:00", "-09:30"]) {
      assert.equal(formatUtcOffset(parseUtcOffset(text)), text);
    }
  });

  test("agrees with what isoInZone measures for India", () => {
    const offset = isoInZone(at("2026-11-16T13:12:07.123Z"), KOLKATA).slice(-6);
    assert.equal(offset, formatUtcOffset(parseUtcOffset(DEFAULT_ANALYTICS_UTC_OFFSET)));
  });
});

describe("epochMsFromUnixSeconds", () => {
  test("reads mysql2's DECIMAL text exactly", () => {
    assert.equal(epochMsFromUnixSeconds("1763297520.123"), 1763297520123);
    assert.equal(epochMsFromUnixSeconds("1763297520.001"), 1763297520001);
    assert.equal(epochMsFromUnixSeconds("1763297520.000"), 1763297520000);
  });

  test("accepts numbers too", () => {
    assert.equal(epochMsFromUnixSeconds(1763297520.5), 1763297520500);
  });

  test("NULL stays null, garbage becomes null", () => {
    assert.equal(epochMsFromUnixSeconds(null), null);
    assert.equal(epochMsFromUnixSeconds(undefined), null);
    assert.equal(epochMsFromUnixSeconds("not a number"), null);
  });
});
