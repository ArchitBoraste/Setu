import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_LOCAL_MATCHES,
  describeDuplicate,
  findLikelyDuplicates,
} from "../src/duplicates/localDuplicates.js";

const FIELDS = [
  { key: "headName", label: "Head of household", type: "text", required: true },
  { key: "phone", label: "Phone", type: "text" },
  { key: "home", label: "Home", type: "location" },
];
const V2 = {
  formType: "household_survey",
  version: 2,
  fields: FIELDS,
  matchFields: { name: "headName", phone: "phone", location: "home" },
};
// The same fields, before anyone marked them for the duplicate check.
const V1 = {
  formType: "household_survey",
  version: 1,
  fields: FIELDS,
  matchFields: { name: null, phone: null, location: null },
};
const CATALOG = [V1, V2];

const at = (lat, lng) => ({ lat, lng, accuracyM: 10 });
let nextId = 0;
const record = (payload, overrides = {}) => ({
  id: `r${(nextId += 1)}`,
  formType: "household_survey",
  formVersion: 2,
  shortCode: `K7QM-${String(nextId).padStart(5, "0")}`,
  deletedAt: null,
  payload,
  ...overrides,
});

describe("findLikelyDuplicates", () => {
  test("the same phone, typed in Devanagari digits, is found", () => {
    const existing = record({ headName: "Sunita Patil", phone: "९८७६५४३२१०", home: null });
    const matches = findLikelyDuplicates({
      payload: { headName: "S. Patil", phone: "+91 98765 43210", home: null },
      definition: V2,
      records: [existing],
      catalog: CATALOG,
    });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].record, existing);
    assert.deepEqual(matches[0].reasons, ["same phone"]);
  });

  test("a similar name a few metres away is found, with the distance", () => {
    const existing = record({ headName: "Sunita Patil", phone: "", home: at(18.5204, 73.8567) });
    const [match] = findLikelyDuplicates({
      payload: { headName: "sunita paatil", phone: "", home: at(18.52043, 73.8567) },
      definition: V2,
      records: [existing],
      catalog: CATALOG,
    });
    assert.ok(match.distanceM > 2 && match.distanceM < 5, String(match.distanceM));
    assert.match(match.reasons[0], /^name \d+% similar, \d+ m apart$/);
  });

  test("deleted records and neighbours are not duplicates", () => {
    const deleted = record({ headName: "Sunita Patil", phone: "9876543210", home: null }, {
      deletedAt: "2026-12-01 10:00:00.000",
    });
    const neighbour = record({ headName: "Ramesh More", phone: "9123456780", home: at(18.5204, 73.8567) });
    const matches = findLikelyDuplicates({
      payload: { headName: "Sunita Patil", phone: "9876543210", home: at(18.5204, 73.8567) },
      definition: V2,
      records: [deleted, neighbour],
      catalog: CATALOG,
    });
    assert.deepEqual(matches, []);
  });

  test("each record is read through its own form version's fields", () => {
    // Captured on version 1, when no field was marked: never matched, even
    // though its phone is the same number.
    const old = record({ headName: "Sunita Patil", phone: "9876543210", home: null }, { formVersion: 1 });
    // A version this phone does not have: nothing to read it by.
    const unknown = record({ headName: "Sunita Patil", phone: "9876543210", home: null }, { formVersion: 9 });
    const matches = findLikelyDuplicates({
      payload: { headName: "Sunita Patil", phone: "9876543210", home: null },
      definition: V2,
      records: [old, unknown],
      catalog: CATALOG,
    });
    assert.deepEqual(matches, []);
  });

  test("a form with no marked fields never asks", () => {
    const existing = record({ headName: "Sunita Patil", phone: "9876543210", home: null });
    const matches = findLikelyDuplicates({
      payload: { headName: "Sunita Patil", phone: "9876543210", home: null },
      definition: V1,
      records: [existing],
      catalog: CATALOG,
    });
    assert.deepEqual(matches, []);
  });

  test("at most MAX_LOCAL_MATCHES, best first", () => {
    const sharedPhone = Array.from({ length: 5 }, () =>
      record({ headName: "Someone Else", phone: "9876543210", home: null })
    );
    const both = record({ headName: "Sunita Patil", phone: "9876543210", home: at(18.5204, 73.8567) });
    const matches = findLikelyDuplicates({
      payload: { headName: "Sunita Patil", phone: "9876543210", home: at(18.5204, 73.8567) },
      definition: V2,
      records: [...sharedPhone, both],
      catalog: CATALOG,
    });
    assert.equal(matches.length, MAX_LOCAL_MATCHES);
    assert.equal(matches[0].record, both);
    assert.equal(matches[0].reasons.length, 2);
  });
});

describe("describeDuplicate", () => {
  test("the code, the name and how far away", () => {
    const existing = record({ headName: "Sunita Patil" }, { shortCode: "K7QM-00042" });
    assert.equal(
      describeDuplicate({ record: existing, distanceM: 29.6 }, V2),
      "Possible duplicate of K7QM-00042 (Sunita Patil, 30 m away)"
    );
  });

  test("no location, or no code yet", () => {
    const existing = record({ headName: "Sunita Patil" }, { shortCode: null });
    assert.equal(
      describeDuplicate({ record: existing, distanceM: null }, V2),
      "Possible duplicate of Sunita Patil"
    );
  });
});
