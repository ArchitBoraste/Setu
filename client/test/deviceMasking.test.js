import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { deviceSensitiveFields, maskedRecordView } from "../src/masking/deviceMasking.js";

// On a worker's phone, sensitive answers are hidden on screen until tapped.
// Not a boundary — the phone holds the answers — but every copy the list can
// draw must be masked, or the one left out is the one on screen.

const CATALOG = [
  {
    formType: "household_survey",
    version: 1,
    matchFields: { phone: "phone" },
    fields: [
      { key: "householdName", type: "text", sensitive: true },
      { key: "phone", type: "text", sensitive: true },
      { key: "village", type: "text" },
    ],
  },
];

const RECORD = Object.freeze({
  id: "r1",
  formType: "household_survey",
  formVersion: 1,
  payload: Object.freeze({ householdName: "Sunita Patil", phone: "9876543210", village: "Wai" }),
  serverConflict: Object.freeze({ version: 3, payload: { householdName: "Sunita P", phone: "9876500000" } }),
  resolvedNotice: Object.freeze({
    resolution: "kept_server",
    discardedPayload: { householdName: "S Patil", phone: "9000000001" },
    supersededPayload: { householdName: "Sunita", phone: "9000000002" },
  }),
});

describe("maskedRecordView", () => {
  const byForm = deviceSensitiveFields(CATALOG);

  test("every copy is masked, and nothing else changes", () => {
    const { record, hidden } = maskedRecordView(RECORD, byForm);
    assert.equal(hidden, true);
    assert.deepEqual(record.payload, { householdName: "S•••", phone: "•••3210", village: "Wai" });
    assert.deepEqual(record.serverConflict.payload, { householdName: "S•••", phone: "•••0000" });
    assert.equal(record.resolvedNotice.discardedPayload.phone, "•••0001");
    assert.equal(record.resolvedNotice.supersededPayload.householdName, "S•••");
    assert.equal(record.resolvedNotice.resolution, "kept_server");
    assert.doesNotMatch(JSON.stringify(record), /Sunita|Patil|9876543210/);
  });

  test("the stored record is never changed", () => {
    maskedRecordView(RECORD, byForm);
    assert.equal(RECORD.payload.householdName, "Sunita Patil");
  });

  test("a form with nothing sensitive shows the record as it is", () => {
    const other = { ...RECORD, formType: "other" };
    assert.deepEqual(maskedRecordView(other, byForm), { record: other, hidden: false });
  });

  test("no sensitive answer filled in: nothing to show", () => {
    const empty = { ...RECORD, payload: { village: "Wai" }, serverConflict: null, resolvedNotice: null };
    assert.equal(maskedRecordView(empty, byForm).hidden, false);
  });
});
