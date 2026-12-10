import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MASK,
  MASK_KIND,
  isMaskedValue,
  maskPayload,
  maskValue,
  sensitiveFieldsOf,
} from "../masking/maskRules.js";
import {
  maskRecordForSync,
  maskResolutionForSync,
  maskedKeysOf,
  masksSyncFor,
  restoreMaskedAnswers,
  sensitiveFromDefinitions,
} from "../masking/syncMasking.js";
import { REJECT_REASON, validateEnvelope } from "../sync/pushRules.js";
import { definitionKey, validatePayload } from "../forms/formRules.js";

// A supervisor's or admin's phone is sent sensitive answers masked, and its
// pushes carry the masks back. These tests hold the two halves to one rule: a
// mask leaves the server only for those roles, and never comes back in as an
// answer.

const RECORD_ID = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const DEVICE = "0f8e5c1a-6b2d-4e7f-9a3c-5d1e2f3a4b5c";

const FIELDS = [
  { key: "householdName", label: "Name", type: "text", required: true, sensitive: true },
  { key: "mobile", label: "Mobile", type: "text", required: true, sensitive: true },
  { key: "birthDate", label: "Birth date", type: "date", required: false, sensitive: true },
  { key: "home", label: "Home", type: "location", required: false, sensitive: true },
  { key: "caste", label: "Caste", type: "select", required: false, options: ["A", "B"], sensitive: true },
  { key: "income", label: "Income", type: "number", required: false, sensitive: true },
  { key: "hasToilet", label: "Toilet", type: "yesno", required: false, sensitive: true },
  { key: "memberCount", label: "Members", type: "number", required: true },
  { key: "notes", label: "Notes", type: "text", required: false },
];

const PUBLISHED = {
  formType: "survey",
  version: 1,
  status: "published",
  fields: FIELDS,
  matchPhoneField: "mobile",
};

const DEFINITIONS = new Map([
  [definitionKey("survey", 1), PUBLISHED],
  // A draft marking another key: not sensitive until published.
  [
    definitionKey("survey", 2),
    {
      ...PUBLISHED,
      version: 2,
      status: "draft",
      fields: [...FIELDS, { key: "extra", label: "Extra", type: "text", sensitive: true }],
    },
  ],
]);

const BY_FORM = sensitiveFromDefinitions(DEFINITIONS);
const SENSITIVE = sensitiveFieldsOf(BY_FORM, "survey");

const STORED = {
  householdName: "Sunita Patil",
  mobile: "9876543210",
  birthDate: "1990-04-12",
  home: { lat: 18.520431, lng: 73.856744, accuracyM: 9, capturedAt: "2026-12-01T10:00:00.000Z" },
  caste: "B",
  income: 12000,
  hasToilet: true,
  memberCount: 5,
  notes: "left at 4pm",
};

// What a supervisor's phone holds after pulling STORED.
const HELD = maskPayload(STORED, SENSITIVE).payload;

function wireItem(payload, overrides = {}) {
  return {
    id: RECORD_ID,
    deviceId: DEVICE,
    formType: "survey",
    formVersion: 1,
    baseVersion: 3,
    deleted: false,
    payload,
    ...overrides,
  };
}

describe("which roles are sent masks", () => {
  test("supervisors and admins; never a field worker", () => {
    assert.equal(masksSyncFor({ role: "supervisor" }), true);
    assert.equal(masksSyncFor({ role: "admin" }), true);
    assert.equal(masksSyncFor({ role: "field_worker" }), false);
    assert.equal(masksSyncFor(null), false);
  });

  test("only published versions mark a key", () => {
    assert.ok(SENSITIVE.has("mobile"));
    assert.equal(SENSITIVE.get("mobile"), MASK_KIND.PHONE);
    assert.equal(SENSITIVE.has("extra"), false);
    assert.equal(SENSITIVE.has("memberCount"), false);
  });
});

describe("isMaskedValue: what maskValue writes, and nothing a worker answers", () => {
  test("every mask maskValue produces is recognised as one, of its own kind", () => {
    for (const [key, kind] of SENSITIVE) {
      const mask = maskValue(kind, STORED[key]);
      assert.equal(isMaskedValue(kind, mask), true, `${key}: ${mask}`);
    }
    assert.equal(isMaskedValue(MASK_KIND.PHONE, MASK), true);
    assert.equal(isMaskedValue(MASK_KIND.TEXT, "स•••"), true);
  });

  test("real answers are not masks", () => {
    const answers = [
      [MASK_KIND.TEXT, "Sunita"],
      [MASK_KIND.TEXT, "S••"],
      [MASK_KIND.TEXT, "Su•••"],
      [MASK_KIND.TEXT, "• bullet list"],
      [MASK_KIND.PHONE, "9876543210"],
      [MASK_KIND.PHONE, "•••32100"],
      [MASK_KIND.DATE, "2026-12-10"],
      [MASK_KIND.LOCATION, STORED.home],
      [MASK_KIND.NUMBER, 42],
      [MASK_KIND.CHOICE, "B"],
      [MASK_KIND.CHOICE, true],
      [MASK_KIND.TEXT, null],
    ];
    for (const [kind, value] of answers) {
      assert.equal(isMaskedValue(kind, value), false, `${kind} ${JSON.stringify(value)}`);
    }
  });

  test("another kind's partial mask is not this kind's", () => {
    assert.equal(isMaskedValue(MASK_KIND.TEXT, "•••3210"), false);
    assert.equal(isMaskedValue(MASK_KIND.CHOICE, "2026-••-••"), false);
  });

  test("masking a mask leaves it as it is", () => {
    const again = maskPayload(HELD, SENSITIVE);
    assert.deepEqual(again.payload, HELD);
    assert.equal(HELD.mobile, "•••3210");
  });
});

describe("the feeds a supervisor's phone is sent", () => {
  const ROW = {
    id: RECORD_ID,
    formType: "survey",
    formVersion: 1,
    payload: STORED,
    version: 4,
    deletedAt: null,
  };

  test("a pulled record: sensitive answers masked, the keys named, the rest whole", () => {
    const sent = maskRecordForSync(BY_FORM, ROW);
    assert.deepEqual(sent.payload, HELD);
    assert.equal(sent.payload.memberCount, 5);
    assert.equal(sent.payload.notes, "left at 4pm");
    assert.deepEqual(
      [...sent.maskedFields].sort(),
      ["birthDate", "caste", "hasToilet", "home", "householdName", "income", "mobile"]
    );
    // The input is not changed: a cached row must not become masked for
    // whoever reads it next.
    assert.equal(ROW.payload.mobile, "9876543210");
  });

  test("an unanswered sensitive field stays unanswered, and is not named", () => {
    const sent = maskRecordForSync(BY_FORM, { ...ROW, payload: { ...STORED, income: null } });
    assert.equal(sent.payload.income, null);
    assert.equal(sent.maskedFields.includes("income"), false);
  });

  test("a form type with nothing sensitive is sent as it is", () => {
    const sent = maskRecordForSync(BY_FORM, { ...ROW, formType: "other", payload: { a: "b" } });
    assert.deepEqual(sent.payload, { a: "b" });
    assert.deepEqual(sent.maskedFields, []);
  });

  test("a resolution: the record, the filed copy and the replaced copy are all masked", () => {
    const view = {
      conflictId: "c",
      submitted: { payload: STORED, formType: "survey", formVersion: 1 },
      superseded: { payload: STORED, formType: "survey", formVersion: 1, version: 3 },
      record: ROW,
    };
    const sent = maskResolutionForSync(BY_FORM, view);
    assert.deepEqual(sent.submitted.payload, HELD);
    assert.deepEqual(sent.superseded.payload, HELD);
    assert.deepEqual(sent.record.payload, HELD);
    assert.equal(sent.superseded.version, 3);
  });

  test("a resolution that replaced nothing keeps superseded null", () => {
    const sent = maskResolutionForSync(BY_FORM, {
      submitted: { payload: null, formType: "survey" },
      superseded: null,
      record: ROW,
    });
    assert.equal(sent.superseded, null);
    assert.equal(sent.submitted.payload, null);
  });
});

describe("a push holding masks: the envelope", () => {
  test("masked sensitive answers pass the envelope and are named; nothing is final yet", () => {
    const result = validateEnvelope(wireItem({ ...HELD, notes: "edited" }), DEFINITIONS, BY_FORM);
    assert.equal(result.error, undefined);
    assert.deepEqual(
      [...result.value.maskedKeys].sort(),
      ["birthDate", "caste", "hasToilet", "home", "householdName", "income", "mobile"]
    );
    // Not a payload the server may write until the answers are back.
    assert.equal(result.value.payloadText, null);
  });

  test("without the sensitive fields, the same masks are refused as answers", () => {
    const result = validateEnvelope(wireItem(HELD), DEFINITIONS);
    assert.ok(result.error);
  });

  test("a mask in a field that is not sensitive is refused as an answer", () => {
    const result = validateEnvelope(wireItem({ ...HELD, memberCount: MASK }), DEFINITIONS, BY_FORM);
    assert.ok(result.error);
  });

  test("everything that is not a mask is still checked", () => {
    const result = validateEnvelope(wireItem({ ...HELD, memberCount: "five" }), DEFINITIONS, BY_FORM);
    assert.ok(result.error);
  });

  test("a push with no masks is unchanged by any of this", () => {
    const result = validateEnvelope(wireItem(STORED), DEFINITIONS, BY_FORM);
    assert.deepEqual(result.value.maskedKeys, []);
    assert.equal(result.value.payloadText, JSON.stringify(STORED));
  });
});

describe("restoreMaskedAnswers: a mask is never written over an answer", () => {
  test("an edit from the current version: the stored answers go back, the edit stays", () => {
    const pushed = { ...HELD, notes: "moved to the new house" };
    const result = restoreMaskedAnswers(pushed, STORED, SENSITIVE);
    assert.deepEqual(result.payload, { ...STORED, notes: "moved to the new house" });
    assert.equal(result.restored.length, 7);
  });

  test("the restored payload is a valid one, and validates whole", () => {
    const result = restoreMaskedAnswers({ ...HELD, memberCount: 6 }, STORED, SENSITIVE);
    const checked = validatePayload(PUBLISHED, result.payload);
    assert.equal(checked.error, undefined);
    assert.ok(!checked.value.payloadText.includes("•"));
  });

  test("a mask of an older answer (a stale base) is read as unchanged too", () => {
    // The phone held version 3's mask; a worker has since changed the number.
    const current = { ...STORED, mobile: "9123400000" };
    const result = restoreMaskedAnswers(HELD, current, SENSITIVE);
    assert.equal(result.payload.mobile, "9123400000");
  });

  test("a key the server holds no answer for goes back to unanswered", () => {
    const { income, ...withoutIncome } = STORED;
    void income;
    const result = restoreMaskedAnswers(HELD, { ...withoutIncome, birthDate: null }, SENSITIVE);
    assert.equal(result.payload.income, null);
    assert.equal(result.payload.birthDate, null);
  });

  test("an answer that is not a mask is left as the phone sent it", () => {
    const pushed = { ...HELD, mobile: "9000000001" };
    const result = restoreMaskedAnswers(pushed, STORED, SENSITIVE);
    assert.equal(result.payload.mobile, "9000000001");
    assert.equal(result.restored.includes("mobile"), false);
  });

  test("an insert holding a mask is refused: there is nothing to put back", () => {
    const result = restoreMaskedAnswers(HELD, null, SENSITIVE);
    assert.ok(result.error);
    assert.equal(result.payload, undefined);
  });

  test("no masks: the same object comes back", () => {
    const result = restoreMaskedAnswers(STORED, STORED, SENSITIVE);
    assert.equal(result.payload, STORED);
    assert.deepEqual(result.restored, []);
  });

  test("maskedKeysOf ignores keys that are not sensitive", () => {
    assert.deepEqual(maskedKeysOf({ notes: MASK, mobile: "•••3210" }, SENSITIVE), ["mobile"]);
  });

  test("the reject reason is its own code", () => {
    assert.equal(REJECT_REASON.SENSITIVE_MASKED, "sensitive_masked");
  });
});

// The route, read as source: the pure rules above are worth nothing if the
// feeds do not call them for these roles.
describe("routes/sync.js wires the rules in", () => {
  const source = readFileSync(new URL("../routes/sync.js", import.meta.url), "utf8");

  test("the pull and the resolutions feed mask for supervisors and admins", () => {
    assert.match(source, /masksSyncFor\(req\.user\)[\s\S]*?maskRecordForSync\(sensitive, row\)/);
    assert.match(
      source,
      /masksSyncFor\(req\.user\)[\s\S]*?maskResolutionForSync\(sensitive, view\)/
    );
  });

  test("a push's conflict copy and accepted answers are masked for those roles", () => {
    assert.match(source, /server: toServerCopy\(actor, shared, stored\)/);
    assert.match(source, /maskedEcho\(actor, shared, incoming\.formType, incoming\.payload\)/);
    assert.match(source, /maskedEcho\(actor, shared, stored\.formType, stored\.payload\)/);
  });

  test("masks are put back after the lock and before the comparison", () => {
    const lock = source.search(/FOR UPDATE`,\s+\[incoming\.id\]/);
    const restore = source.indexOf("restoreMaskedAnswers(");
    const compare = source.indexOf("const verdict = classifyPush(");
    assert.ok(lock > 0 && restore > lock && compare > restore);
    assert.match(source, /REJECT_REASON\.SENSITIVE_MASKED/);
    assert.match(source, /validateEnvelope\(item, definitions, shared\.sensitive\)/);
  });
});
