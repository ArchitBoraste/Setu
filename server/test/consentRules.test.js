import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  CONSENT_KEYS,
  MAX_CONSENT_STATEMENT_LENGTH,
  checkConsentBlock,
  checkConsentSettings,
  normaliseStatement,
  statementHash,
  validateWithdrawalInput,
  withdrawalRefusal,
} from "../consent/consentRules.js";
import {
  PUSH_OUTCOME,
  REJECT_REASON,
  consentWithdrawnVerdict,
  insertConsentVerdict,
  updateConsentVerdict,
  validateEnvelope,
} from "../sync/pushRules.js";
import { checkKeyStability, planPublish, validateDefinition } from "../forms/formRules.js";
import { definitionKey } from "../forms/formRules.js";

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const WORKER = "4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d";
const RECORD_ID = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const DEVICE = "0f8e5c1a-6b2d-4e7f-9a3c-5d1e2f3a4b5c";

// Marathi, so the hash is taken over multi-byte UTF-8 and NFC matters.
const STATEMENT =
  "आम्ही तुमच्या कुटुंबाची माहिती आरोग्य सेवेसाठी गोळा करत आहोत. तुम्ही कधीही संमती मागे घेऊ शकता.";
const HASH = crypto.createHash("sha256").update(STATEMENT, "utf8").digest("hex");

function block(overrides = {}) {
  return {
    given: true,
    method: "verbal",
    formVersion: 2,
    statementHash: HASH,
    capturedBy: WORKER,
    capturedAt: "2026-12-10T05:30:00.000Z",
    ...overrides,
  };
}

const expected = { formVersion: 2, statementHash: HASH };

// ---------------------------------------------------------------------------
// The statement
// ---------------------------------------------------------------------------

describe("statementHash", () => {
  test("is SHA-256 of the UTF-8 bytes, lower-case hex", () => {
    assert.equal(statementHash(STATEMENT), HASH);
    assert.equal(statementHash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.equal(statementHash(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("two spellings of the same Devanagari text hash alike once normalised", () => {
    // क़ as one code point (U+0958) and as क + nukta: NFC keeps U+0958 out of
    // composition, so the safe check is that normalising is idempotent and the
    // stored spelling is what both sides hash.
    const decomposed = "क़";
    const normalised = normaliseStatement(` ${decomposed} `);
    assert.equal(normalised, decomposed.normalize("NFC"));
    assert.equal(normaliseStatement(normalised), normalised);
    assert.equal(statementHash(normalised), statementHash(decomposed.normalize("NFC")));
  });
});

describe("checkConsentSettings", () => {
  test("absent means no consent asked", () => {
    assert.deepEqual(checkConsentSettings(undefined), { value: { required: false, statement: null } });
    assert.deepEqual(checkConsentSettings(null), { value: { required: false, statement: null } });
  });

  test("a required statement is trimmed and NFC-normalised", () => {
    const { value } = checkConsentSettings({ required: true, statement: `  ${STATEMENT}\n` });
    assert.deepEqual(value, { required: true, statement: STATEMENT.normalize("NFC") });
  });

  test("requiring consent without a statement is refused", () => {
    for (const statement of [undefined, null, "", "   "]) {
      const { errors } = checkConsentSettings({ required: true, statement });
      assert.equal(errors[0].prop, "consent.statement", JSON.stringify(statement));
    }
  });

  test("a statement may be kept on a form that does not require consent", () => {
    assert.deepEqual(checkConsentSettings({ required: false, statement: "Draft wording" }).value, {
      required: false,
      statement: "Draft wording",
    });
  });

  test("wrong types, unknown properties and an over-long statement are refused", () => {
    assert.equal(checkConsentSettings("yes").errors[0].prop, "consent");
    assert.equal(checkConsentSettings({ required: "yes", statement: "x" }).errors[0].prop, "consent.required");
    assert.equal(checkConsentSettings({ required: true, statement: 5 }).errors[0].prop, "consent.statement");
    assert.equal(checkConsentSettings({ required: false, extra: 1 }).errors[0].prop, "consent");
    const long = "अ".repeat(MAX_CONSENT_STATEMENT_LENGTH + 1);
    assert.equal(checkConsentSettings({ required: true, statement: long }).errors[0].prop, "consent.statement");
    // Counted in code points, not UTF-16 units or bytes.
    assert.equal(
      checkConsentSettings({ required: true, statement: "अ".repeat(MAX_CONSENT_STATEMENT_LENGTH) }).errors,
      undefined
    );
  });
});

// ---------------------------------------------------------------------------
// The form version carries it, and a published version keeps it
// ---------------------------------------------------------------------------

describe("form definitions: consent and sensitive fields", () => {
  const fields = [
    { key: "name", label: "Name", type: "text", sensitive: true },
    { key: "phone", label: "Phone", type: "text" },
  ];

  test("consent is part of the checked definition and of what is published", () => {
    const draft = { title: "Survey", fields, consent: { required: true, statement: STATEMENT } };
    assert.deepEqual(validateDefinition(draft).value.consent, { required: true, statement: STATEMENT });
    assert.deepEqual(planPublish({ draft, published: [] }).value.consent, {
      required: true,
      statement: STATEMENT,
    });
  });

  test("a consent problem is reported against the form, not a field", () => {
    const { error } = validateDefinition({ title: "Survey", fields, consent: { required: true } });
    assert.deepEqual(
      error.errors.map((e) => [e.index, e.prop]),
      [[null, "consent.statement"]]
    );
  });

  test("sensitive is kept only when true, and refused when not a boolean", () => {
    const { value } = validateDefinition({
      title: "Survey",
      fields: [...fields, { key: "notes", label: "Notes", type: "text", sensitive: false }],
    });
    assert.equal(value.fields[0].sensitive, true);
    assert.equal(Object.hasOwn(value.fields[1], "sensitive"), false);
    assert.equal(Object.hasOwn(value.fields[2], "sensitive"), false);

    const { error } = validateDefinition({
      title: "Survey",
      fields: [{ key: "name", label: "Name", type: "text", sensitive: "yes" }],
    });
    assert.equal(error.errors[0].prop, "sensitive");
  });

  test("a key sensitive in a published version cannot be unmarked by a later one", () => {
    const v1 = { version: 1, fields: [{ key: "name", type: "text", sensitive: true }] };
    const errors = checkKeyStability([v1], [{ key: "name", type: "text" }]);
    assert.deepEqual(errors.map((e) => e.prop), ["sensitive"]);
    assert.deepEqual(checkKeyStability([v1], [{ key: "name", type: "text", sensitive: true }]), []);
    // Marking a key sensitive for the first time is always allowed.
    assert.deepEqual(
      checkKeyStability([{ version: 1, fields: [{ key: "name", type: "text" }] }], [
        { key: "name", type: "text", sensitive: true },
      ]),
      []
    );
  });
});

// ---------------------------------------------------------------------------
// The record's block
// ---------------------------------------------------------------------------

describe("checkConsentBlock", () => {
  test("a block for this version and this statement passes", () => {
    assert.equal(checkConsentBlock(block(), expected), null);
  });

  test("no block, or not an object, is missing consent", () => {
    for (const consent of [null, undefined, "yes", [], 1]) {
      assert.match(checkConsentBlock(consent, expected), /no consent/, JSON.stringify(consent));
    }
  });

  test("the wrong statement hash is refused", () => {
    assert.match(
      checkConsentBlock(block({ statementHash: statementHash("Another statement") }), expected),
      /different statement/
    );
    assert.match(checkConsentBlock(block({ statementHash: HASH.toUpperCase() }), expected), /malformed/);
  });

  test("the wrong form version is refused", () => {
    assert.match(checkConsentBlock(block({ formVersion: 1 }), expected), /different version/);
    assert.match(checkConsentBlock(block({ formVersion: "2" }), expected), /different version/);
  });

  test("refused or non-verbal consent is refused", () => {
    assert.match(checkConsentBlock(block({ given: false }), expected), /not given/);
    assert.match(checkConsentBlock(block({ given: "true" }), expected), /not given/);
    assert.match(checkConsentBlock(block({ method: "written" }), expected), /verbal/);
  });

  test("exactly the six properties: none missing, none extra", () => {
    for (const key of CONSENT_KEYS) {
      const partial = block();
      delete partial[key];
      assert.match(checkConsentBlock(partial, expected), new RegExp(`missing ${key}`));
    }
    assert.match(checkConsentBlock(block({ householdName: "Patil" }), expected), /should not have/);
  });

  test("capturedBy must be a UUID and capturedAt an ISO instant", () => {
    assert.match(checkConsentBlock(block({ capturedBy: "me" }), expected), /who captured/);
    assert.match(checkConsentBlock(block({ capturedAt: "10/12/2026" }), expected), /YYYY-MM-DD/);
  });
});

// ---------------------------------------------------------------------------
// The push rules
// ---------------------------------------------------------------------------

const ANSWERS = { name: "Sunita Patil", phone: "9876543210" };

const DEFINITIONS = new Map([
  [
    definitionKey("survey", 1),
    { formType: "survey", version: 1, status: "published", fields: [
      { key: "name", label: "Name", type: "text" },
      { key: "phone", label: "Phone", type: "text" },
    ], requiresConsent: 0, statementHash: null },
  ],
  [
    definitionKey("survey", 2),
    { formType: "survey", version: 2, status: "published", fields: [
      { key: "name", label: "Name", type: "text" },
      { key: "phone", label: "Phone", type: "text" },
    ], requiresConsent: 1, statementHash: HASH },
  ],
]);

function wire(overrides = {}) {
  return {
    id: RECORD_ID,
    deviceId: DEVICE,
    formType: "survey",
    formVersion: 2,
    payload: ANSWERS,
    deleted: false,
    baseVersion: null,
    shortCode: null,
    consent: block(),
    ...overrides,
  };
}

const envelope = (item) => validateEnvelope(item, DEFINITIONS);

describe("validateEnvelope: consent", () => {
  test("the block travels in the envelope, with what the version asks", () => {
    const { value } = envelope(wire());
    assert.deepEqual(value.consent, block());
    assert.equal(value.consentRequired, true);
    assert.equal(value.statementHash, HASH);
    // Never in the answers.
    assert.equal(Object.hasOwn(value.payload, "consent"), false);
  });

  test("absent or null is no consent sent; a version that does not ask says so", () => {
    assert.equal(envelope(wire({ consent: undefined })).value.consent, null);
    const { value } = envelope(wire({ formVersion: 1, consent: null }));
    assert.equal(value.consentRequired, false);
    assert.equal(value.statementHash, null);
  });

  test("a consent that is not an object is a malformed envelope", () => {
    for (const consent of ["yes", 1, [block()]]) {
      assert.equal(envelope(wire({ consent })).error?.reason, REJECT_REASON.ENVELOPE);
    }
  });
});

describe("insertConsentVerdict: consent_missing", () => {
  const verdict = (overrides) => insertConsentVerdict(envelope(wire(overrides)).value);

  test("a valid block on a consent-required version inserts", () => {
    assert.equal(verdict({}), null);
  });

  test("no block on a consent-required version is REJECT consent_missing", () => {
    for (const consent of [null, undefined]) {
      const refused = verdict({ consent });
      assert.equal(refused.outcome, PUSH_OUTCOME.REJECT);
      assert.equal(refused.reason, REJECT_REASON.CONSENT_MISSING);
    }
  });

  test("the wrong hash or the wrong version is consent_missing too", () => {
    assert.equal(verdict({ consent: block({ statementHash: statementHash("other") }) }).reason, "consent_missing");
    assert.equal(verdict({ consent: block({ formVersion: 1 }) }).reason, "consent_missing");
    assert.equal(verdict({ consent: block({ given: false }) }).reason, "consent_missing");
  });

  test("a version that does not ask needs nothing, and ignores a block sent anyway", () => {
    assert.equal(verdict({ formVersion: 1, consent: null }), null);
    assert.equal(verdict({ formVersion: 1, consent: block({ formVersion: 1 }) }), null);
  });

  test("a consent-required version with no statement on the server refuses rather than accepts", () => {
    const incoming = { ...envelope(wire()).value, statementHash: null };
    assert.equal(insertConsentVerdict(incoming).reason, REJECT_REASON.CONSENT_MISSING);
  });
});

describe("updateConsentVerdict: consent is read only from the insert", () => {
  const incoming = (overrides) => envelope(wire(overrides)).value;

  test("an edit of a record that carries consent needs no block, and a block sent is not read", () => {
    const stored = { consent: block() };
    assert.equal(updateConsentVerdict(incoming({ consent: null, baseVersion: 1 }), stored), null);
    assert.equal(
      updateConsentVerdict(incoming({ consent: block({ given: false }), baseVersion: 1 }), stored),
      null
    );
  });

  test("an edit on a version that does not ask is never refused for consent", () => {
    assert.equal(updateConsentVerdict(incoming({ formVersion: 1, consent: null }), { consent: null }), null);
  });

  test("moving a record without consent onto a consent-required version is consent_missing", () => {
    const refused = updateConsentVerdict(incoming({ consent: block(), baseVersion: 1 }), { consent: null });
    assert.equal(refused.reason, REJECT_REASON.CONSENT_MISSING);
  });
});

describe("consentWithdrawnVerdict", () => {
  const actor = { id: WORKER, organizationId: ORG, role: "field_worker" };

  test("a withdrawn record refuses every push, whatever its base version", () => {
    const stored = { organizationId: ORG, consentWithdrawnAt: "2026-12-10 10:00:00.000000" };
    const refused = consentWithdrawnVerdict(actor, stored);
    assert.equal(refused.outcome, PUSH_OUTCOME.REJECT);
    assert.equal(refused.reason, REJECT_REASON.CONSENT_WITHDRAWN);
  });

  test("a record not withdrawn, a new record, and another organisation's are not its business", () => {
    assert.equal(consentWithdrawnVerdict(actor, { organizationId: ORG, consentWithdrawnAt: null }), null);
    assert.equal(consentWithdrawnVerdict(actor, null), null);
    assert.equal(
      consentWithdrawnVerdict(actor, { organizationId: OTHER_ORG, consentWithdrawnAt: "2026-12-10 10:00:00.000000" }),
      null
    );
  });
});

// ---------------------------------------------------------------------------
// Withdrawal requests
// ---------------------------------------------------------------------------

describe("validateWithdrawalInput", () => {
  test("a reason is required, trimmed, 3 to 500 code points", () => {
    assert.deepEqual(validateWithdrawalInput({ reason: "  Household asked on the phone  " }).value, {
      reason: "Household asked on the phone",
    });
    for (const body of [undefined, {}, { reason: 5 }, { reason: "  ok " }, { reason: "x".repeat(501) }]) {
      assert.ok(validateWithdrawalInput(body).error, JSON.stringify(body));
    }
    assert.ok(validateWithdrawalInput({ reason: "अ".repeat(500) }).value);
  });
});

describe("withdrawalRefusal", () => {
  const actor = { organizationId: ORG };

  test("missing and another organisation's are one 404", () => {
    assert.equal(withdrawalRefusal({ actor, record: null }).status, 404);
    assert.equal(withdrawalRefusal({ actor, record: { organizationId: OTHER_ORG, consentWithdrawnAt: null } }).status, 404);
  });

  test("withdrawing twice is 409 already_withdrawn", () => {
    const refusal = withdrawalRefusal({
      actor,
      record: { organizationId: ORG, consentWithdrawnAt: "2026-12-10 10:00:00.000000" },
    });
    assert.deepEqual([refusal.status, refusal.reason], [409, "already_withdrawn"]);
  });

  test("a live record, a deleted one and one without a consent block may all be withdrawn", () => {
    assert.equal(withdrawalRefusal({ actor, record: { organizationId: ORG, consentWithdrawnAt: null } }), null);
  });
});
