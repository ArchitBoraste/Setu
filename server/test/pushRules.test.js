import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_FORM_VERSION,
  MAX_PAYLOAD_FIELDS,
  MAX_PAYLOAD_UTF8_BYTES,
  MAX_STRING_LENGTH,
  PUSH_OUTCOME,
  REJECT_REASON,
  RESOLVED_DEVICE_ID,
  RETRY_REASON,
  attachmentsVerdict,
  newAttachmentIds,
  canonicalJson,
  classifyPush,
  isShortCodeDuplicate,
  mayWrite,
  shortCodeVerdict,
  validateEnvelope,
} from "../sync/pushRules.js";
import { definitionKey } from "../forms/formRules.js";
import { HOUSEHOLD_SURVEY_V1 } from "../forms/householdSurveyV1.js";

const RECORD_ID = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const THIS_DEVICE = "0f8e5c1a-6b2d-4e7f-9a3c-5d1e2f3a4b5c";
const OTHER_DEVICE = "7c3a9e1f-2b4d-4c6e-8f0a-1b2c3d4e5f60";

const ANSWERS = {
  householdName: "Patil",
  memberCount: 5,
  childrenUnderFive: 1,
  visitDate: "2026-09-22",
  waterSource: "Handpump",
  notes: null,
};

function storedRow(overrides = {}) {
  return {
    version: 3,
    deviceId: THIS_DEVICE,
    formType: "household_survey",
    formVersion: 1,
    payload: ANSWERS,
    deleted: false,
    ...overrides,
  };
}

function incomingPush(overrides = {}) {
  return {
    deviceId: THIS_DEVICE,
    formType: "household_survey",
    formVersion: 1,
    payload: ANSWERS,
    deleted: false,
    ...overrides,
  };
}

function wireItem(overrides = {}) {
  return {
    id: RECORD_ID,
    deviceId: THIS_DEVICE,
    formType: "household_survey",
    formVersion: 1,
    baseVersion: 3,
    deleted: false,
    payload: { ...ANSWERS },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// classifyPush — the three-way comparison
// ---------------------------------------------------------------------------

describe("classifyPush: a record the server has never seen", () => {
  test("a household captured offline is inserted at version 1", () => {
    assert.deepEqual(classifyPush(null, null, incomingPush()), {
      outcome: PUSH_OUTCOME.INSERT,
      version: 1,
    });
  });

  test("a base of 0 on a missing record is the same insert as no base at all", () => {
    assert.deepEqual(classifyPush(0, null, incomingPush()), {
      outcome: PUSH_OUTCOME.INSERT,
      version: 1,
    });
  });

  test("a device claiming to have edited a record the server never had is rejected, not inserted", () => {
    assert.deepEqual(classifyPush(3, null, incomingPush()), {
      outcome: PUSH_OUTCOME.REJECT,
      reason: REJECT_REASON.UNKNOWN_RECORD,
    });
  });
});

describe("classifyPush: an edit made from the version the server holds", () => {
  test("an edit from the current version is accepted one version up, whichever phone sent it", () => {
    for (const deviceId of [THIS_DEVICE, OTHER_DEVICE]) {
      assert.deepEqual(
        classifyPush(3, storedRow({ deviceId: THIS_DEVICE }), incomingPush({ deviceId })),
        { outcome: PUSH_OUTCOME.ACCEPT, version: 4 }
      );
    }
  });

  test("a device claiming a version the server never issued is rejected and overwrites nothing", () => {
    assert.deepEqual(classifyPush(5, storedRow(), incomingPush()), {
      outcome: PUSH_OUTCOME.REJECT,
      reason: REJECT_REASON.VERSION_AHEAD,
    });
  });
});

describe("classifyPush: a push arriving behind the server (lost response vs. real collision)", () => {
  // Regression: a retry after a lost response used to be filed as a conflict
  // against the device's own earlier write.
  test("same device retrying an identical push is a replay, not a conflict", () => {
    const stored = storedRow({ version: 4 });
    // Several retries of one lost response must all land on the one version
    // that was written, never spend a new one each.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.deepEqual(classifyPush(3, stored, incomingPush()), {
        outcome: PUSH_OUTCOME.REPLAY,
        version: 4,
      });
    }
  });

  // Regression: see above — the other half of the same rule.
  test("same device sending different answers after its response was lost is accepted as its newer edit", () => {
    const edited = incomingPush({ payload: { ...ANSWERS, memberCount: 6 } });
    assert.deepEqual(classifyPush(3, storedRow({ version: 4 }), edited), {
      outcome: PUSH_OUTCOME.ACCEPT,
      version: 5,
    });
  });

  // Regression: see above — a collision with ANOTHER phone must still conflict.
  test("a different phone editing from an older version is a conflict, never an overwrite", () => {
    const stored = storedRow({ version: 4, deviceId: OTHER_DEVICE });
    assert.deepEqual(classifyPush(3, stored, incomingPush()), {
      outcome: PUSH_OUTCOME.CONFLICT,
      version: 4,
    });
  });

  test("same device deleting the record after its earlier response was lost is accepted, not replayed", () => {
    const deletion = incomingPush({ deleted: true });
    assert.deepEqual(classifyPush(3, storedRow({ version: 4 }), deletion), {
      outcome: PUSH_OUTCOME.ACCEPT,
      version: 5,
    });
  });

  test("same device re-sending the same answers under a different form is accepted, not replayed", () => {
    for (const changed of [{ formVersion: 2 }, { formType: "child_growth" }]) {
      assert.deepEqual(classifyPush(3, storedRow({ version: 4 }), incomingPush(changed)), {
        outcome: PUSH_OUTCOME.ACCEPT,
        version: 5,
      });
    }
  });

  test("a create whose response was lost is replayed at version 1 when retried", () => {
    const stored = storedRow({ version: 1 });
    assert.deepEqual(classifyPush(null, stored, incomingPush()), {
      outcome: PUSH_OUTCOME.REPLAY,
      version: 1,
    });
  });

  test("a create colliding with another phone's record of the same id is a conflict", () => {
    const stored = storedRow({ version: 1, deviceId: OTHER_DEVICE });
    assert.deepEqual(classifyPush(null, stored, incomingPush()), {
      outcome: PUSH_OUTCOME.CONFLICT,
      version: 1,
    });
  });

  // Regression: MySQL stores JSON with its own key order, so a byte-for-byte
  // comparison turned every retry into a fresh write.
  test("an identical retry is still a replay when the stored answers come back in a different key order", () => {
    // Keys ordered the way MySQL normalises them: by length, then by name.
    const asMysqlReturnsIt = {
      notes: null,
      memberCount: 5,
      visitDate: "2026-09-22",
      waterSource: "Handpump",
      householdName: "Patil",
      childrenUnderFive: 1,
    };
    assert.notEqual(JSON.stringify(asMysqlReturnsIt), JSON.stringify(ANSWERS));

    const stored = storedRow({ version: 4, payload: asMysqlReturnsIt });
    assert.deepEqual(classifyPush(3, stored, incomingPush()), {
      outcome: PUSH_OUTCOME.REPLAY,
      version: 4,
    });
  });

  test("a version a supervisor's resolution wrote is never mistaken for this phone's own echo", () => {
    const resolved = storedRow({ version: 4, deviceId: RESOLVED_DEVICE_ID });
    assert.deepEqual(classifyPush(3, resolved, incomingPush()), {
      outcome: PUSH_OUTCOME.CONFLICT,
      version: 4,
    });
    // Even a push that somehow got past validateEnvelope claiming the reserved
    // id: the echo rule itself refuses to match it.
    const claimingReserved = incomingPush({ deviceId: RESOLVED_DEVICE_ID });
    assert.deepEqual(classifyPush(3, resolved, claimingReserved), {
      outcome: PUSH_OUTCOME.CONFLICT,
      version: 4,
    });
  });
});

// ---------------------------------------------------------------------------
// canonicalJson — what "the same answers" means to the replay rule
// ---------------------------------------------------------------------------

describe("canonicalJson", () => {
  // Regression: see the key-order replay test above.
  test("the same answers compare equal regardless of JSON key order", () => {
    assert.equal(
      canonicalJson({ b: 1, a: "x", c: null }),
      canonicalJson({ c: null, a: "x", b: 1 })
    );
  });

  test("key order is ignored at every depth, not just the top", () => {
    assert.equal(
      canonicalJson({ outer: { z: 1, y: { q: 2, p: 3 } } }),
      canonicalJson({ outer: { y: { p: 3, q: 2 }, z: 1 } })
    );
  });

  test("a count of 5 and the text \"5\" are different answers", () => {
    assert.notEqual(canonicalJson({ memberCount: 5 }), canonicalJson({ memberCount: "5" }));
  });

  test("list order is kept, because a list's order is part of its data", () => {
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  });
});

// ---------------------------------------------------------------------------
// validateEnvelope — what the server accepts off the wire
// ---------------------------------------------------------------------------

// What the push route loads for the caller's organisation: every version of
// the form types the batch names, drafts included.
const DEFINITIONS = new Map([
  [
    definitionKey("household_survey", 1),
    { formType: "household_survey", version: 1, status: "published", fields: HOUSEHOLD_SURVEY_V1.fields },
  ],
  [
    definitionKey("household_survey", 2),
    { formType: "household_survey", version: 2, status: "draft", fields: HOUSEHOLD_SURVEY_V1.fields },
  ],
]);

const envelope = (item) => validateEnvelope(item, DEFINITIONS);

describe("validateEnvelope", () => {
  test("a well-formed push is accepted and carries only the fields the server trusts", () => {
    const result = envelope(
      wireItem({
        // Ownership and every timestamp come from the JWT and the server's
        // clock. A body naming them must not get them through.
        createdBy: OTHER_DEVICE,
        organizationId: OTHER_DEVICE,
        deletedAt: "2026-09-22 15:16:21.934000",
        updatedAt: "2099-01-01 00:00:00.000000",
      })
    );
    assert.equal(result.error, undefined);
    assert.deepEqual(Object.keys(result.value).sort(), [
      "baseVersion",
      // The consent block as sent (judged on insert only), and what the
      // version asks, from the server's own definition.
      "consent",
      "consentRequired",
      // The server's own definition, and which sensitive answers arrived as
      // masks: both derived here, neither read off the wire as such.
      "definition",
      "deleted",
      "deviceId",
      "formType",
      "formVersion",
      "id",
      "maskedKeys",
      "payload",
      "payloadText",
      "shortCode",
      "statementHash",
    ]);
    assert.equal(result.value.payloadText, JSON.stringify(result.value.payload));
  });

  test("a row that has never synced may omit its base version, which is read as null", () => {
    const withoutBase = wireItem();
    delete withoutBase.baseVersion;
    assert.equal(envelope(withoutBase).value.baseVersion, null);
    assert.equal(envelope(wireItem({ baseVersion: null })).value.baseVersion, null);
    assert.equal(envelope(wireItem({ baseVersion: 0 })).value.baseVersion, 0);
  });

  // Regression: the nil UUID matches the UUID shape, so a client claiming it
  // would be read as the author of a resolution and walk into the echo path.
  test("the reserved resolution device id is refused on the wire", () => {
    const result = envelope(wireItem({ deviceId: RESOLVED_DEVICE_ID }));
    assert.equal(result.error?.reason, REJECT_REASON.ENVELOPE);
    assert.match(result.error.message, /reserved/);
  });

  test("a push that is not a single record object is refused", () => {
    for (const item of [null, undefined, "record", 42, [wireItem()]]) {
      assert.equal(envelope(item).error?.reason, REJECT_REASON.ENVELOPE);
    }
  });

  test("a record id that is not a UUID is refused", () => {
    for (const id of [undefined, 17, "17", "not-a-uuid", `${RECORD_ID}x`]) {
      assert.equal(envelope(wireItem({ id })).error?.reason, REJECT_REASON.ENVELOPE);
    }
  });

  test("a device id that is not a UUID is refused", () => {
    for (const deviceId of [undefined, "", "phone-7", 7]) {
      assert.equal(
        envelope(wireItem({ deviceId })).error?.reason,
        REJECT_REASON.ENVELOPE
      );
    }
  });

  test("a form type carrying capitals, spaces, markup or too many characters is refused", () => {
    for (const formType of [
      undefined,
      "",
      "Household",
      "household survey",
      "<script>",
      "a".repeat(65),
    ]) {
      assert.equal(
        envelope(wireItem({ formType })).error?.reason,
        REJECT_REASON.ENVELOPE,
        `formType ${JSON.stringify(formType)}`
      );
    }
    // Well-formed, so it gets past the shape check to the definition lookup.
    assert.equal(
      envelope(wireItem({ formType: "a".repeat(64) })).error?.reason,
      REJECT_REASON.UNKNOWN_FORM
    );
  });

  test("a form version that is not a whole number from 1 to the ceiling is refused", () => {
    for (const formVersion of [undefined, 0, -1, 1.5, "1", MAX_FORM_VERSION + 1]) {
      assert.equal(
        envelope(wireItem({ formVersion })).error?.reason,
        REJECT_REASON.ENVELOPE,
        `formVersion ${JSON.stringify(formVersion)}`
      );
    }
    assert.equal(
      envelope(wireItem({ formVersion: MAX_FORM_VERSION })).error?.reason,
      REJECT_REASON.UNKNOWN_FORM
    );
  });

  // The policy reversed with form definitions: see the envelope note in
  // sync/pushRules.js. A phone only ever holds versions the server published.
  test("a form version the organisation never published is refused with a reason saying so", () => {
    const result = envelope(wireItem({ formVersion: 99 }));
    assert.equal(result.error?.reason, REJECT_REASON.UNKNOWN_FORM);
    assert.match(result.error.message, /household_survey version 99 is not published/);
  });

  test("a form type the organisation does not have is refused", () => {
    assert.equal(
      envelope(wireItem({ formType: "school_survey" })).error?.reason,
      REJECT_REASON.UNKNOWN_FORM
    );
  });

  test("a draft version is refused by name", () => {
    const result = envelope(wireItem({ formVersion: 2 }));
    assert.equal(result.error?.reason, REJECT_REASON.UNKNOWN_FORM);
    assert.match(result.error.message, /draft/);
  });

  test("the per-record size limits are the ones push has always enforced", () => {
    assert.equal(MAX_PAYLOAD_UTF8_BYTES, 256 * 1024);
    assert.equal(MAX_PAYLOAD_FIELDS, 200);
    assert.equal(MAX_STRING_LENGTH, 10_000);
  });

  test("with no definitions loaded at all, nothing is accepted", () => {
    assert.equal(validateEnvelope(wireItem(), new Map()).error?.reason, REJECT_REASON.UNKNOWN_FORM);
    assert.equal(validateEnvelope(wireItem(), undefined).error?.reason, REJECT_REASON.UNKNOWN_FORM);
  });

  test("answers are checked against the version claimed: an undeclared key is refused", () => {
    const result = envelope(wireItem({ payload: { ...ANSWERS, toiletAvailable: "yes" } }));
    assert.equal(result.error?.reason, REJECT_REASON.PAYLOAD);
    assert.match(result.error.message, /toiletAvailable/);
  });

  test("a negative, fractional or textual base version is refused", () => {
    for (const baseVersion of [-1, 1.5, "3"]) {
      assert.equal(
        envelope(wireItem({ baseVersion })).error?.reason,
        REJECT_REASON.ENVELOPE,
        `baseVersion ${JSON.stringify(baseVersion)}`
      );
    }
  });

  test("a deletion flag that is not a real boolean is refused", () => {
    for (const deleted of [undefined, null, 0, 1, "true", "2026-09-22 15:16:21.934000"]) {
      assert.equal(
        envelope(wireItem({ deleted })).error?.reason,
        REJECT_REASON.ENVELOPE,
        `deleted ${JSON.stringify(deleted)}`
      );
    }
  });

  test("malformed answers are refused with the payload reason, not the envelope one", () => {
    const result = envelope(wireItem({ payload: { ...ANSWERS, memberCount: "5" } }));
    assert.equal(result.error?.reason, REJECT_REASON.PAYLOAD);
  });
});

// ---------------------------------------------------------------------------
// mayWrite — who may change a row the server already holds
// ---------------------------------------------------------------------------

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
const WORKER_A = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
const WORKER_B = "6f5e4d3c-2b1a-4f9e-8d7c-5b4a3f2e1d0c";
const SUPERVISOR = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const WADGAON = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const SHIRUR = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";

// Built the way the route builds it: identity and role from the verified JWT,
// area from a fresh read of users.area_id.
function actor(overrides = {}) {
  return {
    id: WORKER_A,
    role: "field_worker",
    organizationId: ORG,
    areaId: WADGAON,
    ...overrides,
  };
}

function heldRow(overrides = {}) {
  return { organizationId: ORG, createdBy: WORKER_A, areaId: WADGAON, ...overrides };
}

describe("mayWrite: supervisors and admins", () => {
  test("a supervisor may change a record a field worker captured", () => {
    assert.equal(mayWrite(actor({ id: SUPERVISOR, role: "supervisor" }), heldRow()), true);
  });

  test("an admin may change a record a field worker captured", () => {
    assert.equal(mayWrite(actor({ id: SUPERVISOR, role: "admin" }), heldRow()), true);
  });

  test("a supervisor may not change another organisation's record", () => {
    const supervisor = actor({ id: SUPERVISOR, role: "supervisor" });
    assert.equal(mayWrite(supervisor, heldRow({ organizationId: OTHER_ORG })), false);
  });
});

describe("mayWrite: field workers share their area", () => {
  test("a worker may change a colleague's record in their own area", () => {
    assert.equal(mayWrite(actor({ id: WORKER_B }), heldRow()), true);
  });

  test("a worker may change their own record", () => {
    assert.equal(mayWrite(actor(), heldRow()), true);
  });

  test("a worker may not change a record in another area, even one they captured", () => {
    assert.equal(mayWrite(actor(), heldRow({ areaId: SHIRUR })), false);
  });

  test("a worker moved to another area loses write access to the old one on the next request", () => {
    // Same person, same token; only the area read from the database changed.
    assert.equal(mayWrite(actor({ areaId: SHIRUR }), heldRow()), false);
  });

  test("a record with no area may be changed by its creator and by no other worker", () => {
    const unassigned = heldRow({ areaId: null });
    assert.equal(mayWrite(actor(), unassigned), true);
    assert.equal(mayWrite(actor({ id: WORKER_B }), unassigned), false);
  });

  test("a worker with no area may change their own unassigned records and nothing in an area", () => {
    const unassignedWorker = actor({ areaId: null });
    assert.equal(mayWrite(unassignedWorker, heldRow({ areaId: null })), true);
    assert.equal(mayWrite(unassignedWorker, heldRow()), false);
  });

  test("a worker may not change another organisation's record", () => {
    assert.equal(mayWrite(actor(), heldRow({ organizationId: OTHER_ORG })), false);
  });

  test("a supervisor may change a record in any area, and one with no area", () => {
    const supervisor = actor({ id: SUPERVISOR, role: "supervisor", areaId: null });
    assert.equal(mayWrite(supervisor, heldRow({ areaId: SHIRUR })), true);
    assert.equal(mayWrite(supervisor, heldRow({ areaId: null })), true);
  });
});

// ---------------------------------------------------------------------------
// Short codes
// ---------------------------------------------------------------------------

describe("validateEnvelope: shortCode", () => {
  test("absent or null is a record with no code: an older build, accepted", () => {
    assert.equal(envelope(wireItem()).value.shortCode, null);
    assert.equal(envelope(wireItem({ shortCode: null })).value.shortCode, null);
  });

  test("a canonical code is carried through as it is", () => {
    assert.equal(envelope(wireItem({ shortCode: "K7QM-00042" })).value.shortCode, "K7QM-00042");
    assert.equal(envelope(wireItem({ shortCode: "K7QM-100000" })).value.shortCode, "K7QM-100000");
  });

  test("anything else is a malformed envelope, refused before any lookup", () => {
    for (const shortCode of [
      "k7qm-00042", // lower case: one spelling only
      "K7QM-0042", // under five digits
      "K7QM-000042", // padded past five
      "K7QM00042", // no dash
      "KIQM-00042", // I is not in the alphabet
      "K7QM-00000", // counters start at 1
      42,
      "",
    ]) {
      const result = envelope(wireItem({ shortCode }));
      assert.equal(result.error?.reason, REJECT_REASON.ENVELOPE, String(shortCode));
    }
  });
});

describe("shortCodeVerdict: a code is read only from the insert", () => {
  const base = { shortCode: "K7QM-00042", devicePrefix: "K7QM", holderId: null, recordId: RECORD_ID };

  test("no code: insert without one", () => {
    assert.equal(shortCodeVerdict({ ...base, shortCode: null }), null);
    assert.equal(shortCodeVerdict({ ...base, shortCode: undefined, devicePrefix: null }), null);
  });

  test("the install's own prefix and a code nobody holds: insert with it", () => {
    assert.equal(shortCodeVerdict(base), null);
  });

  test("a code another record already holds is short_code_conflict, the first holder keeps it", () => {
    const verdict = shortCodeVerdict({ ...base, holderId: "99999999-9999-4999-8999-999999999999" });
    assert.equal(verdict.outcome, PUSH_OUTCOME.REJECT);
    assert.equal(verdict.reason, REJECT_REASON.SHORT_CODE_CONFLICT);
    assert.equal(verdict.reason, "short_code_conflict");
    assert.match(verdict.message, /K7QM-00042/);
  });

  test("a prefix that is not this install's is short_code_conflict too: the remedy is the same", () => {
    assert.equal(
      shortCodeVerdict({ ...base, devicePrefix: "R2D2" }).reason,
      REJECT_REASON.SHORT_CODE_CONFLICT
    );
    // An install the server has no prefix for (its registration was lost).
    assert.equal(
      shortCodeVerdict({ ...base, devicePrefix: null }).reason,
      REJECT_REASON.SHORT_CODE_CONFLICT
    );
    // The reserved backfill prefix is never an install's.
    assert.equal(
      shortCodeVerdict({ ...base, shortCode: "ZZZZ-00001", devicePrefix: "K7QM" }).reason,
      REJECT_REASON.SHORT_CODE_CONFLICT
    );
  });

  test("the record itself holding the code is not a clash (a race re-read finds its own row)", () => {
    assert.equal(shortCodeVerdict({ ...base, holderId: RECORD_ID }), null);
  });
});

describe("isShortCodeDuplicate: which unique key a racing insert tripped", () => {
  test("the short-code key is a short_code_conflict", () => {
    assert.equal(
      isShortCodeDuplicate({
        code: "ER_DUP_ENTRY",
        sqlMessage: "Duplicate entry 'org-K7QM-00042' for key 'records.uq_records_org_short_code'",
      }),
      true
    );
  });

  test("the primary key is the id race, retried through the ladder as before", () => {
    assert.equal(
      isShortCodeDuplicate({
        code: "ER_DUP_ENTRY",
        sqlMessage: `Duplicate entry '${RECORD_ID}' for key 'records.PRIMARY'`,
      }),
      false
    );
    assert.equal(isShortCodeDuplicate({ code: "ER_LOCK_DEADLOCK" }), false);
    assert.equal(isShortCodeDuplicate(null), false);
  });
});

// ---------------------------------------------------------------------------
// Photos: a record is never accepted naming a photo the server does not hold
// ---------------------------------------------------------------------------

describe("attachmentsVerdict", () => {
  const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
  const WORKER = "4a5b6c7d-8e9f-4a0b-8c1d-2e3f4a5b6c7d";
  const COLLEAGUE = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";
  const A = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
  const B = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";
  const C = "7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c";
  const DEFINITION = {
    formType: "survey",
    version: 1,
    status: "published",
    fields: [
      { key: "house", label: "House", type: "photo", required: false, maxCount: 3 },
      { key: "card", label: "Card", type: "photo", required: false, maxCount: 1 },
      { key: "name", label: "Name", type: "text", required: false },
    ],
  };
  const actor = { id: WORKER, organizationId: ORG, role: "field_worker" };
  const incoming = (payload) => ({ id: RECORD_ID, definition: DEFINITION, payload });
  const row = (id, overrides = {}) => [
    id,
    { id, organizationId: ORG, uploadedBy: WORKER, recordId: RECORD_ID, fieldKey: "house", status: "complete", ...overrides },
  ];
  const verdict = (payload, rows, stored = null) =>
    attachmentsVerdict({ actor, incoming: incoming(payload), stored, rows: new Map(rows) });

  test("every photo complete and bound to this record and field: no objection", () => {
    assert.equal(verdict({ house: [A, B], card: null, name: "x" }, [row(A), row(B)]), null);
  });

  test("a record without photos is not looked at", () => {
    assert.equal(verdict({ house: null, card: null, name: "x" }, []), null);
    assert.equal(newAttachmentIds(DEFINITION, { house: null, name: "x" }, null).size, 0);
  });

  test("a photo the server never received, or one still uploading: RETRY naming each, never REJECT", () => {
    const result = verdict({ house: [A, B], card: [C] }, [row(A), row(C, { fieldKey: "card", status: "uploading" })]);
    assert.equal(result.outcome, PUSH_OUTCOME.RETRY);
    assert.equal(result.reason, RETRY_REASON.ATTACHMENTS_PENDING);
    assert.deepEqual(result.missing.sort(), [B, C].sort());
    assert.match(result.message, /2 photos have not finished uploading/);
  });

  test("someone else's upload, another organisation's, another record's or another field's: REJECT", () => {
    const cases = [
      { uploadedBy: COLLEAGUE },
      { organizationId: "9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0" },
      { recordId: OTHER_DEVICE },
      { fieldKey: "card" },
    ];
    for (const overrides of cases) {
      const result = verdict({ house: [A] }, [row(A, overrides)]);
      assert.equal(result.outcome, PUSH_OUTCOME.REJECT, JSON.stringify(overrides));
      assert.equal(result.reason, REJECT_REASON.INVALID_ATTACHMENT);
    }
  });

  test("a photo already on the stored record is kept as it is, whoever took it", () => {
    // A colleague's photo, already accepted: this push only adds C.
    const stored = { payload: { house: [A], card: null } };
    assert.deepEqual([...newAttachmentIds(DEFINITION, { house: [A, C] }, stored.payload)], [["house", [C]]]);
    assert.equal(verdict({ house: [A, C] }, [row(C)], stored), null);
    assert.equal(verdict({ house: [A] }, [], stored), null, "a replay or an edit of other answers names nothing new");
  });

  test("a photo moved from one field to another counts as new in the field it moved to", () => {
    const stored = { payload: { house: [A], card: null } };
    const result = verdict({ house: null, card: [A] }, [row(A)], stored);
    assert.equal(result.outcome, PUSH_OUTCOME.REJECT);
  });
});
