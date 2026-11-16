import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { differingFields, samePayload, unionFields } from "../src/lib/payload.js";

describe("samePayload", () => {
  // Regression: the server hands payloads back in MySQL's key order, not the
  // order they were captured in.
  test("the same answers are the same regardless of JSON key order", () => {
    assert.ok(
      samePayload(
        { householdName: "Patil", memberCount: 5, visitDate: "2026-09-22" },
        { visitDate: "2026-09-22", memberCount: 5, householdName: "Patil" }
      )
    );
  });

  test("a field missing from an older form revision and a field left unanswered agree", () => {
    assert.ok(samePayload({ householdName: "Patil" }, { householdName: "Patil", notes: null }));
  });

  test("a count of zero and an unanswered count are different answers", () => {
    assert.equal(samePayload({ childrenUnderFive: 0 }, { childrenUnderFive: null }), false);
    assert.equal(samePayload({ childrenUnderFive: 0 }, {}), false);
  });

  test("a count of 5 and the text \"5\" are different answers", () => {
    assert.equal(samePayload({ memberCount: 5 }, { memberCount: "5" }), false);
  });

  test("a record with no answers at all matches one whose answers are all unanswered", () => {
    for (const empty of [null, undefined, {}]) {
      assert.ok(samePayload(empty, { notes: null }));
      assert.equal(samePayload(empty, { notes: "seen" }), false);
    }
  });
});

describe("locations", () => {
  const FIX = { lat: 18.520431, lng: 73.856743, accuracyM: 12, capturedAt: "2026-11-11T05:42:10.123Z" };

  // Regression guard: `!==` compares objects by identity, so without a
  // by-value comparison every location would be "changed" after a pull.
  test("the same location in another object, in MySQL's key order, is the same answer", () => {
    const fromServer = JSON.parse(
      '{"lat": 18.520431, "lng": 73.856743, "accuracyM": 12, "capturedAt": "2026-11-11T05:42:10.123Z"}'
    );
    const reordered = { lat: FIX.lat, lng: FIX.lng, accuracyM: FIX.accuracyM, capturedAt: FIX.capturedAt };
    assert.ok(samePayload({ where: FIX }, { where: fromServer }));
    assert.ok(samePayload({ where: FIX }, { where: { capturedAt: FIX.capturedAt, ...reordered } }));
  });

  test("a location that moved, or was re-captured, differs", () => {
    assert.deepEqual([...differingFields({ where: FIX, n: 1 }, { where: { ...FIX, lat: 18.5205 }, n: 1 })], ["where"]);
    assert.equal(samePayload({ where: FIX }, { where: { ...FIX, accuracyM: 13 } }), false);
    assert.equal(
      samePayload({ where: FIX }, { where: { ...FIX, capturedAt: "2026-11-11T05:43:10.123Z" } }),
      false
    );
  });

  test("a location and no location differ; two uncaptured ones agree", () => {
    assert.equal(samePayload({ where: FIX }, { where: null }), false);
    assert.equal(samePayload({ where: FIX }, {}), false);
    assert.ok(samePayload({ where: null }, {}));
  });

  test("anything nested deeper is reported as different, never hidden", () => {
    assert.equal(samePayload({ a: { b: { c: 1 } } }, { a: { b: { c: 1 } } }), false);
  });
});

describe("differingFields", () => {
  test("only the fields the two versions disagree about are reported, from either side", () => {
    const server = { householdName: "Patil", memberCount: 5, waterSource: "well" };
    const worker = { householdName: "Patil", memberCount: 6, notes: "new baby" };
    assert.deepEqual(
      [...differingFields(server, worker)].sort(),
      ["memberCount", "notes", "waterSource"]
    );
  });

  test("identical answers report no differences", () => {
    assert.equal(differingFields({ a: 1, b: "x" }, { b: "x", a: 1 }).size, 0);
  });
});

describe("unionFields", () => {
  test("every field either version names is listed once, in the order first seen", () => {
    assert.deepEqual(
      unionFields({ householdName: "Patil", memberCount: 5 }, { memberCount: 6, notes: null }),
      ["householdName", "memberCount", "notes"]
    );
  });

  test("a missing version contributes no fields", () => {
    assert.deepEqual(unionFields(null, { a: 1 }, undefined), ["a"]);
  });

  test("three versions side by side are all included", () => {
    assert.deepEqual(unionFields({ a: 1 }, { b: 2 }, { c: 3, a: 4 }), ["a", "b", "c"]);
  });
});
