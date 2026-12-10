import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as device from "../src/records/shortCode.js";
import * as server from "../../server/devices/shortCodeRules.js";
import { recordMatchesSearch } from "../src/records/recordSearch.js";

// The device formats the codes it hands out, and the server checks them on
// insert. A code one side writes and the other refuses would be renumbered on
// every sync, forever, so the two copies are run over the same values here.

const PREFIXES = ["K7QM", "A000", "ZZZZ", "Z9Z9", "0ABC", "K7Q", "K7QMX", "k7qm", "K7QO", "K7QI", "IL0U", "", null, 42];
const COUNTERS = [1, 42, 99999, 100000, 123456789, server.MAX_COUNTER, 0, -1, 1.5, server.MAX_COUNTER + 1, "42", null];
const CODES = [
  "K7QM-00001",
  "K7QM-00042",
  "K7QM-99999",
  "K7QM-100000",
  "ZZZZ-00007",
  "K7QM-000042",
  "K7QM-0042",
  "K7QM-42",
  "k7qm-00042",
  "K7QM00042",
  "K7QM-00000",
  "K7QO-00042",
  " K7QM-00042",
  "K7QM-00042 ",
  "K7QM-1000000000000000",
  "",
  null,
];

describe("short code parity: device and server agree", () => {
  test("the constants", () => {
    for (const name of [
      "CROCKFORD_ALPHABET",
      "PREFIX_LETTERS",
      "PREFIX_LENGTH",
      "COUNTER_MIN_DIGITS",
      "COUNTER_MAX_DIGITS",
      "MAX_COUNTER",
      "RESERVED_PREFIX",
    ]) {
      assert.equal(device[name], server[name], name);
    }
  });

  test("isPrefix and isAllocatablePrefix", () => {
    for (const prefix of PREFIXES) {
      assert.equal(device.isPrefix(prefix), server.isPrefix(prefix), String(prefix));
      assert.equal(device.isAllocatablePrefix(prefix), server.isAllocatablePrefix(prefix), String(prefix));
    }
  });

  test("formatShortCode", () => {
    for (const prefix of PREFIXES) {
      for (const counter of COUNTERS) {
        assert.equal(
          device.formatShortCode(prefix, counter),
          server.formatShortCode(prefix, counter),
          `${prefix} ${counter}`
        );
      }
    }
  });

  test("parseShortCode and isShortCode", () => {
    for (const code of CODES) {
      assert.deepEqual(device.parseShortCode(code), server.parseShortCode(code), String(code));
      assert.equal(device.isShortCode(code), server.isShortCode(code), String(code));
    }
  });

  test("every code the device formats, the server parses back", () => {
    for (const counter of [1, 9, 10, 99999, 100000, 1234567]) {
      const code = device.formatShortCode("K7QM", counter);
      assert.deepEqual(server.parseShortCode(code), { prefix: "K7QM", counter });
    }
  });
});

describe("readCodeQuery", () => {
  test("forgives case, spaces, a missing dash and look-alike letters", () => {
    for (const typed of ["K7QM-00042", "k7qm-00042", "k7qm 42", "K7QM42", " k7qm - 0042 "]) {
      assert.deepEqual(device.readCodeQuery(typed), {
        prefix: "K7QM",
        digits: typed.replace(/\D/g, "").slice(1),
      }, typed);
    }
    // O typed for 0, I and L for 1, in the prefix.
    assert.equal(device.readCodeQuery("AOIL-5").prefix, "A011");
  });

  test("a prefix alone is a query for every code of that install", () => {
    assert.deepEqual(device.readCodeQuery("K7QM"), { prefix: "K7QM", digits: "" });
    assert.deepEqual(device.readCodeQuery("k7qm-"), { prefix: "K7QM", digits: "" });
  });

  test("text that cannot be a code is null", () => {
    for (const typed of ["", "K7Q", "sunita", "K7QM-4x", "सुनीता", null]) {
      assert.equal(device.readCodeQuery(typed), null, String(typed));
    }
  });
});

describe("shortCodeMatches", () => {
  test("the number must be the code's number, not a part of it", () => {
    assert.equal(device.shortCodeMatches("K7QM-00042", "k7qm 42"), true);
    assert.equal(device.shortCodeMatches("K7QM-00042", "K7QM-00042"), true);
    assert.equal(device.shortCodeMatches("K7QM-00420", "k7qm 42"), false);
    assert.equal(device.shortCodeMatches("K7QM-00042", "A7QM-42"), false);
  });

  test("a prefix alone matches every code of that install", () => {
    assert.equal(device.shortCodeMatches("K7QM-00042", "k7qm"), true);
    assert.equal(device.shortCodeMatches("K7QM-123456", "K7QM-"), true);
  });

  test("a record without a code matches no code", () => {
    assert.equal(device.shortCodeMatches(null, "K7QM-42"), false);
  });
});

describe("recordMatchesSearch", () => {
  const definition = { fields: [{ key: "headName", type: "text" }] };
  const record = { shortCode: "K7QM-00042", payload: { headName: "Sunita Patil" } };

  test("by code, forgivingly, by part of a code, or by part of the name", () => {
    for (const typed of ["", "  ", "k7qm 42", "K7QM42", "00042", "QM-0004", "patil", "SUNITA P"]) {
      assert.equal(recordMatchesSearch(record, typed, definition), true, typed);
    }
    for (const typed of ["k7qm 43", "savita", "A7QM-42"]) {
      assert.equal(recordMatchesSearch(record, typed, definition), false, typed);
    }
  });

  test("Devanagari names, composed or not", () => {
    const hindi = { shortCode: null, payload: { headName: "सुनीता पाटील" } };
    assert.equal(recordMatchesSearch(hindi, "सुनी", definition), true);
    assert.equal(recordMatchesSearch(hindi, "पाटील".normalize("NFD"), definition), true);
  });

  test("a record still waiting for its code is found by name", () => {
    const waiting = { shortCode: null, payload: { headName: "Ramesh More" } };
    assert.equal(recordMatchesSearch(waiting, "ramesh", definition), true);
    assert.equal(recordMatchesSearch(waiting, "K7QM", definition), false);
  });
});
