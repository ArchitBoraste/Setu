import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as device from "../src/masking/maskRules.js";
import * as server from "../../server/masking/maskRules.js";

// The server masks what supervisors see and export; a worker's phone masks
// what is on its screen with its own copy. The server is the boundary, but a
// phone that showed "S•••" where the supervisor's screen shows "Su•••" would
// teach everyone that masks mean nothing. The two copies are kept identical
// (byte for byte), and run over the same inputs here. The server's own test
// (server/test/maskRules.test.js) says what each rule should do.

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path) => readFileSync(resolve(HERE, path), "utf8").split("\r\n").join("\n");

const KINDS = Object.values(server.MASK_KIND);

const VALUES = [
  null,
  undefined,
  "",
  " ",
  "9876543210",
  "+91 98765-43210",
  "९८७६५४३२१०",
  "123",
  "Sunita Patil",
  "  sunita",
  "सुनीता पाटील",
  "😀 Ramesh",
  "S",
  "2026-12-10",
  "10/12/2026",
  "2026-13-45",
  42,
  9876543210,
  -0.0001,
  true,
  false,
  { lat: 18.520430, lng: 73.856743, accuracy: 12 },
  { lat: -0.004, lng: 0.006 },
  { lat: "18.5", lng: 73.8 },
  { lat: Number.NaN, lng: 1 },
  [1, 2],
  { nested: { a: 1 } },
];

const DEFINITIONS = [
  {
    formType: "household_survey",
    version: 1,
    matchFields: { phone: "phone" },
    fields: [
      { key: "householdName", type: "text", sensitive: true },
      { key: "phone", type: "text", sensitive: true },
      { key: "visitDate", type: "date", sensitive: true },
      { key: "gps", type: "location", sensitive: true },
      { key: "waterSource", type: "select", sensitive: true },
      { key: "hasToilet", type: "yesno", sensitive: true },
      { key: "memberCount", type: "number", sensitive: true },
      { key: "notes", type: "text" },
    ],
  },
  {
    formType: "household_survey",
    version: 2,
    matchPhoneField: "mobile",
    fields: [
      { key: "mobile", type: "number", sensitive: true },
      { key: "householdName", type: "text", sensitive: true },
      { key: "constructor", type: "mystery", sensitive: true },
    ],
  },
  { formType: "other", version: 1, fields: [{ key: "x", type: "text" }] },
];

const plain = (byForm) =>
  [...byForm].map(([formType, kinds]) => [formType, [...kinds]]);

describe("mask rules: the device copy is the server's", () => {
  test("the two files are identical", () => {
    assert.equal(
      read("../src/masking/maskRules.js"),
      read("../../server/masking/maskRules.js")
    );
  });

  test("the same constants", () => {
    assert.equal(device.MASK, server.MASK);
    assert.equal(device.MASKED_HEADER_SUFFIX, server.MASKED_HEADER_SUFFIX);
    assert.deepEqual(device.MASK_KIND, server.MASK_KIND);
    assert.deepEqual(device.ACCESS_REASON, server.ACCESS_REASON);
  });

  test("every kind masks every value the same way", () => {
    for (const kind of [...KINDS, "unknown"]) {
      for (const value of VALUES) {
        assert.deepEqual(
          device.maskValue(kind, value),
          server.maskValue(kind, value),
          `${kind} ${JSON.stringify(value)}`
        );
      }
    }
  });

  test("location parts round alike", () => {
    for (const part of ["lat", "lng", "accuracy", "other"]) {
      for (const value of VALUES) {
        assert.deepEqual(device.maskLocationPart(part, value), server.maskLocationPart(part, value));
      }
    }
  });

  test("the same fields are sensitive, with the same kinds", () => {
    assert.deepEqual(
      plain(device.sensitiveFieldsByForm(DEFINITIONS)),
      plain(server.sensitiveFieldsByForm(DEFINITIONS))
    );
  });

  test("a payload masks to the same answers and the same list", () => {
    const payload = {
      householdName: "Sunita Patil",
      phone: "+91 98765 43210",
      visitDate: "2026-12-10",
      gps: { lat: 18.52043, lng: 73.856743, accuracy: 8 },
      waterSource: "well",
      hasToilet: true,
      memberCount: 5,
      notes: "left at 4pm",
      mobile: 9123456789,
      constructor: "x",
    };
    const deviceKinds = device.sensitiveFieldsOf(device.sensitiveFieldsByForm(DEFINITIONS), "household_survey");
    const serverKinds = server.sensitiveFieldsOf(server.sensitiveFieldsByForm(DEFINITIONS), "household_survey");
    assert.deepEqual(device.maskPayload(payload, deviceKinds), server.maskPayload(payload, serverKinds));
    assert.equal(device.maskPayload(payload, deviceKinds).payload.notes, "left at 4pm");
  });

  test("reasons are judged alike", () => {
    for (const reason of [undefined, null, 7, "", "ab", "  ab  ", "abc", "कारण", "x".repeat(200), "x".repeat(201), "😀😀😀"]) {
      assert.equal(device.checkAccessReason(reason), server.checkAccessReason(reason), String(reason));
    }
  });
});
