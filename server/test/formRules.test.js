import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import {
  DEFINITION_ERROR,
  LOCATION_KEYS,
  MAX_LOCATION_ACCURACY_M,
  MAX_PAYLOAD_FIELDS,
  MAX_PAYLOAD_UTF8_BYTES,
  MAX_STRING_LENGTH,
  PAYLOAD_ERROR,
  checkKeyStability,
  planPublish,
  validateDefinition,
  validatePayload,
} from "../forms/formRules.js";
import { HOUSEHOLD_SURVEY_V1 } from "../forms/householdSurveyV1.js";

// A definition as the push route hands it to validatePayload: a database row.
function definition(fields, { formType = "test_form", version = 1 } = {}) {
  return { formType, version, status: "published", fields };
}

const V1 = definition(HOUSEHOLD_SURVEY_V1.fields, {
  formType: HOUSEHOLD_SURVEY_V1.formType,
  version: 1,
});

const ANSWERS = {
  householdName: "Patil",
  memberCount: 5,
  childrenUnderFive: 1,
  visitDate: "2026-09-22",
  waterSource: "Handpump",
  notes: null,
};

const survey = (payload) => validatePayload(V1, payload);

// One field of each type, every rule switched on, for the per-type tests.
const EVERY_RULE = definition([
  { key: "name", label: "Name", type: "text", required: true, maxLength: 10 },
  { key: "age", label: "Age", type: "number", required: true, min: 0, max: 120, integer: true },
  { key: "weight", label: "Weight", type: "number", required: false, min: 0.5 },
  { key: "seenOn", label: "Seen on", type: "date", required: true },
  { key: "colour", label: "Colour", type: "select", required: true, options: ["Red", "Blue"] },
  { key: "followUp", label: "Follow-up needed", type: "yesno", required: true },
]);

const VALID = { name: "Asha", age: 30, weight: 52.5, seenOn: "2026-11-10", colour: "Red", followUp: false };

const check = (overrides) => validatePayload(EVERY_RULE, { ...VALID, ...overrides });
const refusedFor = (result, field) => {
  assert.equal(result.error?.reason, PAYLOAD_ERROR.INVALID, JSON.stringify(result));
  assert.equal(result.error.field, field);
};

// ---------------------------------------------------------------------------
// validateDefinition
// ---------------------------------------------------------------------------

describe("validateDefinition", () => {
  test("version 1 of the household survey is a valid definition, unchanged by normalising", () => {
    const result = validateDefinition({
      title: HOUSEHOLD_SURVEY_V1.title,
      fields: HOUSEHOLD_SURVEY_V1.fields,
    });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.value.fields, HOUSEHOLD_SURVEY_V1.fields);
  });

  test("labels, title and options are trimmed; unset optional properties are left out", () => {
    const { value } = validateDefinition({
      title: "  Survey  ",
      fields: [
        { key: "a", label: "  A  ", type: "text", required: false, maxLength: null, multiline: false },
        { key: "b", label: "B", type: "select", options: [" Yes ", "No"] },
        { key: "c", label: "C", type: "number", min: null, max: 5, integer: false },
      ],
    });
    assert.equal(value.title, "Survey");
    assert.deepEqual(value.fields, [
      { key: "a", label: "A", type: "text", required: false },
      { key: "b", label: "B", type: "select", required: false, options: ["Yes", "No"] },
      { key: "c", label: "C", type: "number", required: false, max: 5 },
    ]);
  });

  test("a form with no fields, or no title, is refused", () => {
    for (const def of [{ title: "T", fields: [] }, { title: "T" }, { title: "", fields: [{ key: "a", label: "A", type: "text" }] }]) {
      assert.equal(validateDefinition(def).error?.reason, DEFINITION_ERROR, JSON.stringify(def));
    }
    assert.equal(validateDefinition(null).error?.reason, DEFINITION_ERROR);
  });

  test("a key used twice is reported on the second field, naming the first", () => {
    const { error } = validateDefinition({
      title: "T",
      fields: [
        { key: "a", label: "A", type: "text" },
        { key: "b", label: "B", type: "text" },
        { key: "a", label: "Again", type: "number" },
      ],
    });
    assert.equal(error.errors.length, 1);
    assert.deepEqual(
      { index: error.errors[0].index, prop: error.errors[0].prop },
      { index: 2, prop: "key" }
    );
    assert.match(error.errors[0].message, /field 1/);
  });

  test("an empty or whitespace label is refused", () => {
    for (const label of ["", "   ", undefined, 7]) {
      const { error } = validateDefinition({ title: "T", fields: [{ key: "a", label, type: "text" }] });
      assert.equal(error.errors[0].prop, "label", JSON.stringify(label));
    }
  });

  test("keys must be identifiers that start with a lowercase letter", () => {
    for (const key of ["", "Name", "1st", "has space", "a-b", "__proto__", "a".repeat(65), 5]) {
      const { error } = validateDefinition({ title: "T", fields: [{ key, label: "L", type: "text" }] });
      assert.equal(error?.errors[0].prop, "key", JSON.stringify(key));
    }
    for (const key of ["a", "householdName", "q_1"]) {
      assert.equal(
        validateDefinition({ title: "T", fields: [{ key, label: "L", type: "text" }] }).error,
        undefined,
        key
      );
    }
  });

  test("an unknown type is refused", () => {
    const { error } = validateDefinition({ title: "T", fields: [{ key: "a", label: "A", type: "signature" }] });
    assert.equal(error.errors[0].prop, "type");
  });

  test("required must be a real boolean", () => {
    const { error } = validateDefinition({
      title: "T",
      fields: [{ key: "a", label: "A", type: "text", required: "yes" }],
    });
    assert.equal(error.errors[0].prop, "required");
  });

  test("a property that belongs to another type is refused, not silently dropped", () => {
    const { error } = validateDefinition({
      title: "T",
      fields: [
        { key: "a", label: "A", type: "text", min: 3 },
        { key: "b", label: "B", type: "yesno", options: ["Y", "N"] },
      ],
    });
    assert.deepEqual(
      error.errors.map((e) => [e.index, e.prop]),
      [
        [0, "min"],
        [1, "options"],
      ]
    );
  });

  test("number bounds must be numbers, and the minimum not above the maximum", () => {
    const bad = (field) =>
      validateDefinition({ title: "T", fields: [{ key: "n", label: "N", type: "number", ...field }] })
        .error?.errors[0].prop;
    assert.equal(bad({ min: "0" }), "min");
    assert.equal(bad({ max: Number.NaN }), "max");
    assert.equal(bad({ min: 5, max: 1 }), "max");
    assert.equal(bad({ integer: "true" }), "integer");
    assert.equal(bad({ min: 1, max: 1 }), undefined);
  });

  test("a choice field needs at least one distinct, non-empty option", () => {
    const bad = (options) =>
      validateDefinition({ title: "T", fields: [{ key: "s", label: "S", type: "select", options }] })
        .error?.errors[0].prop;
    assert.equal(bad(undefined), "options");
    assert.equal(bad([]), "options");
    assert.equal(bad(["A", " "]), "options");
    assert.equal(bad(["A", " A "]), "options");
    assert.equal(bad(["A", 3]), "options");
    assert.equal(bad(["A", "B"]), undefined);
  });

  test("a text field's maximum length is a whole number within the server's limit", () => {
    const bad = (maxLength) =>
      validateDefinition({ title: "T", fields: [{ key: "t", label: "T", type: "text", maxLength }] })
        .error?.errors[0].prop;
    for (const maxLength of [0, -1, 2.5, "10", MAX_STRING_LENGTH + 1]) {
      assert.equal(bad(maxLength), "maxLength", String(maxLength));
    }
    assert.equal(bad(MAX_STRING_LENGTH), undefined);
  });

  test("every problem is reported at once, each with the position of its field", () => {
    const { error } = validateDefinition({
      title: "",
      fields: [
        { key: "ok", label: "Fine", type: "text" },
        { key: "a", label: "", type: "text" },
        { key: "b", label: "B", type: "select", options: [] },
      ],
    });
    assert.deepEqual(
      error.errors.map((e) => [e.index, e.prop]),
      [
        [null, "title"],
        [1, "label"],
        [2, "options"],
      ]
    );
    assert.match(error.message, /3 problems/);
  });

  test("more fields than a payload may carry is refused", () => {
    const fields = Array.from({ length: MAX_PAYLOAD_FIELDS + 1 }, (_, i) => ({
      key: `q${i}`,
      label: `Q${i}`,
      type: "text",
    }));
    assert.equal(validateDefinition({ title: "T", fields }).error?.errors[0].prop, "fields");
  });

  test("a location field is a type of its own, with no type-specific properties", () => {
    const { value } = validateDefinition({
      title: "T",
      fields: [{ key: "visitLocation", label: " Visit location ", type: "location", required: true }],
    });
    assert.deepEqual(value.fields, [
      { key: "visitLocation", label: "Visit location", type: "location", required: true },
    ]);

    const { error } = validateDefinition({
      title: "T",
      fields: [{ key: "where", label: "Where", type: "location", maxLength: 10, options: ["A"] }],
    });
    assert.deepEqual(
      error.errors.map((e) => [e.index, e.prop]),
      [
        [0, "maxLength"],
        [0, "options"],
      ]
    );
  });
});

describe("validateDefinition: the follow-up date", () => {
  const FIELDS = [
    { key: "householdName", label: "Household name", type: "text" },
    { key: "visitDate", label: "Visit date", type: "date" },
    { key: "nextVisitDate", label: "Next visit date", type: "date" },
  ];
  const withFollowUp = (followUpField, fields = FIELDS) =>
    validateDefinition({ title: "T", fields, followUpField });

  test("absent or null means the form has none, and comes back as null", () => {
    assert.equal(validateDefinition({ title: "T", fields: FIELDS }).value.followUpField, null);
    assert.equal(withFollowUp(null).value.followUpField, null);
  });

  test("any one date field of the same version may be chosen", () => {
    assert.equal(withFollowUp("nextVisitDate").value.followUpField, "nextVisitDate");
    assert.equal(withFollowUp("visitDate").value.followUpField, "visitDate");
  });

  test("a field of any other type is refused on that field's card", () => {
    const { error } = withFollowUp("householdName");
    assert.equal(error.reason, DEFINITION_ERROR);
    assert.deepEqual(
      error.errors.map((e) => [e.index, e.key, e.prop]),
      [[0, "householdName", "followUpField"]]
    );
    for (const type of ["number", "select", "yesno", "location"]) {
      const fields = [{ key: "q", label: "Q", type, ...(type === "select" ? { options: ["A"] } : {}) }];
      assert.equal(withFollowUp("q", fields).error?.errors[0].prop, "followUpField", type);
    }
  });

  test("a key that names no field of this version is refused at the top of the form", () => {
    const { error } = withFollowUp("dueDate");
    assert.deepEqual(
      error.errors.map((e) => [e.index, e.prop]),
      [[null, "followUpField"]]
    );
    assert.match(error.message, /"dueDate"/);
  });

  test("anything but a key is refused", () => {
    for (const followUpField of [2, true, ["nextVisitDate"], { key: "nextVisitDate" }, ""]) {
      assert.equal(
        withFollowUp(followUpField).error?.errors[0].prop,
        "followUpField",
        JSON.stringify(followUpField)
      );
    }
  });

  test("its problem is listed with every other problem, not instead of them", () => {
    const { error } = validateDefinition({
      title: "",
      fields: FIELDS,
      followUpField: "householdName",
    });
    assert.deepEqual(
      error.errors.map((e) => e.prop),
      ["title", "followUpField"]
    );
  });
});

// ---------------------------------------------------------------------------
// Key stability across versions
// ---------------------------------------------------------------------------

describe("checkKeyStability", () => {
  const v1 = { version: 1, fields: [{ key: "water", type: "select" }, { key: "count", type: "number" }] };
  const v2 = { version: 2, fields: [{ key: "water", type: "select" }] }; // count removed

  test("keys that keep their type, and brand-new keys, pass", () => {
    assert.deepEqual(
      checkKeyStability([v1, v2], [
        { key: "water", type: "select" },
        { key: "visited", type: "yesno" },
      ]),
      []
    );
  });

  test("a key may never change type from one version to the next", () => {
    const errors = checkKeyStability([v1], [{ key: "other", type: "text" }, { key: "water", type: "text" }]);
    assert.equal(errors.length, 1);
    assert.deepEqual([errors[0].index, errors[0].key, errors[0].prop], [1, "water", "type"]);
    assert.match(errors[0].message, /select field in version 1/);
  });

  test("a key removed in a later version may not come back with a different type", () => {
    const errors = checkKeyStability([v1, v2], [{ key: "count", type: "text" }]);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /number field in version 1/);
  });

  test("a key removed in a later version may come back with its old type", () => {
    assert.deepEqual(checkKeyStability([v1, v2], [{ key: "count", type: "number" }]), []);
  });
});

describe("validateDefinition: the duplicate check fields", () => {
  const FIELDS = [
    { key: "head", label: "Head of household", type: "text" },
    { key: "mobile", label: "Mobile", type: "text" },
    { key: "landline", label: "Landline", type: "number" },
    { key: "home", label: "Home", type: "location" },
    { key: "visitDate", label: "Visit date", type: "date" },
    { key: "water", label: "Water", type: "select", options: ["Piped", "Well"] },
  ];
  const withMatch = (matchFields, fields = FIELDS) =>
    validateDefinition({ title: "T", fields, matchFields });
  const props = (result) => result.error?.errors.map((e) => [e.index, e.prop]);

  test("absent or null means none marked: every role null", () => {
    const none = { name: null, phone: null, location: null };
    assert.deepEqual(validateDefinition({ title: "T", fields: FIELDS }).value.matchFields, none);
    assert.deepEqual(withMatch(null).value.matchFields, none);
    assert.deepEqual(withMatch({}).value.matchFields, none);
  });

  test("a text name, a text or number phone, a location location", () => {
    assert.deepEqual(withMatch({ name: "head", phone: "mobile", location: "home" }).value.matchFields, {
      name: "head",
      phone: "mobile",
      location: "home",
    });
    assert.equal(withMatch({ phone: "landline" }).value.matchFields.phone, "landline");
  });

  test("a field of the wrong type is refused on its card", () => {
    assert.deepEqual(props(withMatch({ name: "visitDate" })), [[4, "matchFields.name"]]);
    assert.deepEqual(props(withMatch({ phone: "water" })), [[5, "matchFields.phone"]]);
    assert.deepEqual(props(withMatch({ location: "head" })), [[0, "matchFields.location"]]);
    assert.deepEqual(props(withMatch({ name: "landline" })), [[2, "matchFields.name"]]);
  });

  test("a key that names no field is refused at the top of the form", () => {
    assert.deepEqual(props(withMatch({ name: "nobody" })), [[null, "matchFields.name"]]);
  });

  test("one field plays one role", () => {
    const result = withMatch({ name: "mobile", phone: "mobile" });
    assert.deepEqual(props(result), [[1, "matchFields.phone"]]);
    assert.match(result.error.errors[0].message, /already the household name/);
  });

  test("anything but an object of the three roles is refused", () => {
    assert.deepEqual(props(withMatch("head")), [[null, "matchFields"]]);
    assert.deepEqual(props(withMatch({ email: "mobile" })), [[null, "matchFields"]]);
    assert.deepEqual(props(withMatch({ name: 3 })), [[null, "matchFields.name"]]);
  });
});

describe("planPublish", () => {
  const draft = { title: "Survey", fields: [{ key: "a", label: "A", type: "text" }] };

  test("the duplicate check fields are published with the fields, and re-checked against them", () => {
    const marked = { ...draft, matchFields: { name: "a", phone: null, location: null } };
    assert.deepEqual(planPublish({ draft: marked, published: [] }).value.matchFields, {
      name: "a",
      phone: null,
      location: null,
    });
    const retyped = { ...marked, fields: [{ key: "a", label: "A", type: "date" }] };
    assert.equal(
      planPublish({ draft: retyped, published: [] }).error?.errors[0].prop,
      "matchFields.name"
    );
  });

  test("the first version of a form is 1, and each next one is one above the latest", () => {
    assert.equal(planPublish({ draft, published: [] }).value.version, 1);
    assert.equal(
      planPublish({
        draft,
        published: [
          { version: 2, fields: [] },
          { version: 1, fields: [] },
        ],
      }).value.version,
      3
    );
  });

  test("the follow-up date is published with the fields, and re-checked against them", () => {
    const dated = {
      title: "Survey",
      fields: [{ key: "next", label: "Next visit", type: "date" }],
      followUpField: "next",
    };
    assert.equal(planPublish({ draft: dated, published: [] }).value.followUpField, "next");
    assert.equal(planPublish({ draft, published: [] }).value.followUpField, null);
    const retyped = { ...dated, fields: [{ key: "next", label: "Next visit", type: "text" }] };
    assert.equal(
      planPublish({ draft: retyped, published: [] }).error?.errors[0].prop,
      "followUpField"
    );
  });

  test("a draft that breaks a rule, or changes a key's type, is not published", () => {
    assert.equal(
      planPublish({ draft: { title: "S", fields: [] }, published: [] }).error?.reason,
      DEFINITION_ERROR
    );
    const changed = planPublish({
      draft,
      published: [{ version: 1, fields: [{ key: "a", type: "number" }] }],
    });
    assert.equal(changed.error?.reason, DEFINITION_ERROR);
    assert.equal(changed.error.errors[0].prop, "type");
  });
});

// ---------------------------------------------------------------------------
// validatePayload
// ---------------------------------------------------------------------------

describe("validatePayload: household survey version 1", () => {
  test("valid answers come back with the exact text that will be stored", () => {
    const result = survey(ANSWERS);
    assert.equal(result.error, undefined);
    assert.equal(result.value.payload, ANSWERS);
    assert.equal(result.value.payloadText, JSON.stringify(ANSWERS));
  });

  test("nothing is required: all-null and empty answers are accepted", () => {
    const allNull = Object.fromEntries(Object.keys(ANSWERS).map((key) => [key, null]));
    assert.equal(survey(allNull).error, undefined);
    assert.equal(survey({}).error, undefined);
  });

  test("a count that arrives as text is refused, naming the field but not the answer", () => {
    const result = survey({ ...ANSWERS, memberCount: "five people" });
    refusedFor(result, "memberCount");
    assert.doesNotMatch(result.error.message, /five people/);
  });

  test("counts are whole numbers from 0, as the capture screen enforced", () => {
    refusedFor(survey({ ...ANSWERS, memberCount: -1 }), "memberCount");
    refusedFor(survey({ ...ANSWERS, childrenUnderFive: 1.5 }), "childrenUnderFive");
    assert.equal(survey({ ...ANSWERS, memberCount: 0 }).error, undefined);
  });

  test("a water source outside version 1's list is refused", () => {
    refusedFor(survey({ ...ANSWERS, waterSource: "Borewell" }), "waterSource");
    refusedFor(survey({ ...ANSWERS, waterSource: "handpump" }), "waterSource");
  });

  test("a field version 1 does not declare is refused", () => {
    const result = survey({ ...ANSWERS, toiletAvailable: "yes" });
    refusedFor(result, "toiletAvailable");
    assert.match(result.error.message, /household_survey version 1/);
  });

  test("a key that names something on Object.prototype is not mistaken for a field", () => {
    refusedFor(survey(JSON.parse('{"constructor": "x"}')), "constructor");
  });

  test("answers that are not a single object are refused", () => {
    for (const payload of [null, undefined, [], "answers", 5]) {
      assert.equal(survey(payload).error?.reason, PAYLOAD_ERROR.INVALID);
    }
  });
});

describe("validatePayload: every type and rule", () => {
  test("a complete, valid set of answers is accepted", () => {
    assert.equal(check({}).error, undefined);
  });

  test("required: a missing key, a null and a blank text are all unanswered", () => {
    const missing = { ...VALID };
    delete missing.name;
    refusedFor(validatePayload(EVERY_RULE, missing), "name");
    refusedFor(check({ name: null }), "name");
    refusedFor(check({ name: "   " }), "name");
    refusedFor(check({ followUp: null }), "followUp");
  });

  test("required yes/no: false is an answer, not a missing one", () => {
    assert.equal(check({ followUp: false }).error, undefined);
    assert.equal(check({ followUp: true }).error, undefined);
  });

  test("optional fields may be null or absent", () => {
    assert.equal(check({ weight: null }).error, undefined);
    const withoutWeight = { ...VALID };
    delete withoutWeight.weight;
    assert.equal(validatePayload(EVERY_RULE, withoutWeight).error, undefined);
  });

  test("text: must be a string within the field's maximum length", () => {
    refusedFor(check({ name: 42 }), "name");
    refusedFor(check({ name: "a".repeat(11) }), "name");
    assert.equal(check({ name: "a".repeat(10) }).error, undefined);
  });

  test("text without its own maximum is held to the server's string limit", () => {
    const def = definition([{ key: "notes", label: "Notes", type: "text", required: false }]);
    assert.equal(validatePayload(def, { notes: "a".repeat(MAX_STRING_LENGTH) }).error, undefined);
    refusedFor(validatePayload(def, { notes: "a".repeat(MAX_STRING_LENGTH + 1) }), "notes");
  });

  test("text that merely looks like an impossible date is still text", () => {
    const def = definition([{ key: "notes", label: "Notes", type: "text", required: false }]);
    assert.equal(validatePayload(def, { notes: "2026-02-30" }).error, undefined);
  });

  test("number: must be a finite JSON number", () => {
    for (const age of ["30", true, Number.NaN, Number.POSITIVE_INFINITY]) {
      refusedFor(check({ age }), "age");
    }
  });

  test("number: whole numbers only when the field says so", () => {
    refusedFor(check({ age: 30.5 }), "age");
    assert.equal(check({ weight: 52.25 }).error, undefined);
  });

  test("number: the minimum and maximum are inclusive", () => {
    assert.equal(check({ age: 0 }).error, undefined);
    assert.equal(check({ age: 120 }).error, undefined);
    refusedFor(check({ age: -1 }), "age");
    refusedFor(check({ age: 121 }), "age");
    refusedFor(check({ weight: 0.4 }), "weight");
  });

  test("date: a real calendar date written YYYY-MM-DD, and nothing else", () => {
    for (const seenOn of [
      "22/09/2026",
      "09/22/2026",
      "yesterday",
      "5",
      "2026-02-30",
      "2026-13-01",
      "2026-09-22T10:00",
      20260922,
    ]) {
      refusedFor(check({ seenOn }), "seenOn");
    }
    assert.equal(check({ seenOn: "2028-02-29" }).error, undefined);
    refusedFor(check({ seenOn: "2026-02-29" }), "seenOn");
  });

  test("select: one of this version's options, exactly", () => {
    refusedFor(check({ colour: "Green" }), "colour");
    refusedFor(check({ colour: "red" }), "colour");
    refusedFor(check({ colour: ["Red"] }), "colour");
    assert.equal(check({ colour: "Blue" }).error, undefined);
  });

  test("select: an answer is judged by the version that offered it", () => {
    const v2 = definition([{ key: "colour", label: "Colour", type: "select", options: ["Blue"] }], {
      version: 2,
    });
    const v1 = definition([{ key: "colour", label: "Colour", type: "select", options: ["Red", "Blue"] }]);
    assert.equal(validatePayload(v1, { colour: "Red" }).error, undefined);
    refusedFor(validatePayload(v2, { colour: "Red" }), "colour");
  });

  test("yes/no: a real boolean, not text or a number", () => {
    for (const followUp of ["yes", "true", 1, 0]) {
      refusedFor(check({ followUp }), "followUp");
    }
  });

  test("objects and lists are refused in every type", () => {
    for (const key of ["name", "age", "seenOn", "colour", "followUp"]) {
      refusedFor(check({ [key]: { nested: 1 } }), key);
      refusedFor(check({ [key]: [1] }), key);
    }
  });
});

describe("validatePayload: location", () => {
  const FORM = definition([
    { key: "householdName", label: "Household name", type: "text", required: false },
    { key: "visitLocation", label: "Visit location", type: "location", required: true },
    { key: "waterPoint", label: "Water point", type: "location", required: false },
  ]);
  const PUNE = { lat: 18.520431, lng: 73.856743, accuracyM: 12, capturedAt: "2026-11-11T05:42:10.123Z" };
  const at = (overrides) => ({ ...PUNE, ...overrides });
  const answer = (visitLocation, rest = {}) =>
    validatePayload(FORM, { householdName: "Patil", visitLocation, ...rest });

  test("a fix from the phone is accepted and stored exactly as sent", () => {
    const result = answer(PUNE);
    assert.equal(result.error, undefined);
    assert.equal(result.value.payloadText, JSON.stringify({ householdName: "Patil", visitLocation: PUNE }));
  });

  test("the four property names are the ones the phone writes", () => {
    assert.deepEqual([...LOCATION_KEYS], ["lat", "lng", "accuracyM", "capturedAt"]);
  });

  test("a required location must be captured; an optional one may be null or absent", () => {
    refusedFor(answer(null), "visitLocation");
    refusedFor(validatePayload(FORM, { householdName: "Patil" }), "visitLocation");
    assert.equal(answer(PUNE, { waterPoint: null }).error, undefined);
  });

  test("latitude runs from -90 to 90 inclusive", () => {
    for (const lat of [-90, 0, 90]) assert.equal(answer(at({ lat })).error, undefined, String(lat));
    for (const lat of [-90.000001, 90.5, 180]) refusedFor(answer(at({ lat })), "visitLocation");
  });

  test("longitude runs from -180 to 180 inclusive", () => {
    for (const lng of [-180, 180]) assert.equal(answer(at({ lng })).error, undefined, String(lng));
    for (const lng of [-180.1, 180.000001, 360]) refusedFor(answer(at({ lng })), "visitLocation");
  });

  test("accuracy is metres from 0 up to the sanity bound, inclusive", () => {
    for (const accuracyM of [0, 4.5, MAX_LOCATION_ACCURACY_M]) {
      assert.equal(answer(at({ accuracyM })).error, undefined, String(accuracyM));
    }
    for (const accuracyM of [-1, -0.1, MAX_LOCATION_ACCURACY_M + 1]) {
      refusedFor(answer(at({ accuracyM })), "visitLocation");
    }
  });

  test("every coordinate must be a finite JSON number", () => {
    for (const bad of ["18.52", null, true, Number.NaN, Number.POSITIVE_INFINITY, [18.52]]) {
      refusedFor(answer(at({ lat: bad })), "visitLocation");
      refusedFor(answer(at({ lng: bad })), "visitLocation");
      refusedFor(answer(at({ accuracyM: bad })), "visitLocation");
    }
  });

  test("capturedAt is a real instant written exactly as toISOString() writes it", () => {
    assert.equal(answer(at({ capturedAt: new Date(0).toISOString() })).error, undefined);
    for (const capturedAt of [
      "2026-11-11",
      "2026-11-11T05:42:10Z",
      "2026-11-11T05:42:10.123",
      "2026-11-11T11:12:10.123+05:30",
      "2026-11-11 05:42:10.123000",
      "2026-02-30T05:42:10.123Z",
      "2026-11-11T25:00:00.000Z",
      "yesterday",
      1_794_384_130_123,
      null,
    ]) {
      refusedFor(answer(at({ capturedAt })), "visitLocation");
    }
  });

  test("exactly the four properties: none missing, none extra", () => {
    for (const key of LOCATION_KEYS) {
      const missing = { ...PUNE };
      delete missing[key];
      const result = answer(missing);
      refusedFor(result, "visitLocation");
      assert.match(result.error.message, new RegExp(`missing ${key}`));
    }
    const extra = answer(at({ address: "Near the temple" }));
    refusedFor(extra, "visitLocation");
    assert.match(extra.error.message, /"address"/);
    // A key on Object.prototype is not mistaken for one of the four.
    refusedFor(answer(JSON.parse(`{"lat":1,"lng":1,"accuracyM":1,"capturedAt":"${PUNE.capturedAt}","constructor":1}`)), "visitLocation");
  });

  test("anything that is not a single object is refused", () => {
    for (const bad of ["18.52,73.85", 18.52, true, [18.52, 73.85], [PUNE]]) {
      refusedFor(answer(bad), "visitLocation");
    }
  });

  test("a refusal names the field and the rule, never the coordinates", () => {
    const result = answer(at({ lat: 91.123456 }));
    refusedFor(result, "visitLocation");
    assert.match(result.error.message, /"visitLocation" latitude/);
    assert.doesNotMatch(result.error.message, /91\.12|73\.85/);
  });

  test("a location answer is refused by every other type", () => {
    for (const key of ["name", "age", "seenOn", "colour", "followUp"]) {
      refusedFor(check({ [key]: PUNE }), key);
    }
  });
});

// ---------------------------------------------------------------------------
// The size limits, kept from the push route. Devanagari is the case that
// matters: one UTF-16 unit, three UTF-8 bytes.
// ---------------------------------------------------------------------------

const DEVANAGARI_KA = "क";
const utf8Bytes = (payload) => Buffer.byteLength(JSON.stringify(payload), "utf8");

// A definition declaring every key of these answers as optional text, so only
// the size rules are under test.
function textFormFor(answers) {
  return definition(
    Object.keys(answers).map((key) => ({ key, label: key, type: "text", required: false }))
  );
}

/**
 * Answers whose stored JSON text is exactly `bytes` long in UTF-8: Devanagari
 * fields as long as a field may be, then an ASCII field topping it up.
 */
function devanagariAnswersOf(bytes) {
  const answers = { pad: "" };
  for (let i = 0; ; i += 1) {
    const key = `q${i}`;
    answers[key] = "";
    const room = Math.floor((bytes - utf8Bytes(answers)) / 3);
    if (room <= 0) {
      delete answers[key];
      break;
    }
    answers[key] = DEVANAGARI_KA.repeat(Math.min(room, MAX_STRING_LENGTH));
  }
  answers.pad = "a".repeat(bytes - utf8Bytes(answers));
  assert.equal(utf8Bytes(answers), bytes);
  return answers;
}

describe("validatePayload: size limits", () => {
  test("more keys than the limit is refused as too large, before anything else", () => {
    const keys = Object.fromEntries(
      Array.from({ length: MAX_PAYLOAD_FIELDS + 1 }, (_, i) => [`q${i}`, "a"])
    );
    assert.equal(validatePayload(V1, keys).error?.reason, PAYLOAD_ERROR.TOO_LARGE);
  });

  test("a 65,536-character Devanagari payload, about 196 KB, is accepted", () => {
    const fields = Math.ceil(65_536 / MAX_STRING_LENGTH);
    const answers = Object.fromEntries(
      Array.from({ length: fields }, (_, i) => [
        `q${i}`,
        DEVANAGARI_KA.repeat(Math.min(MAX_STRING_LENGTH, 65_536 - i * MAX_STRING_LENGTH)),
      ])
    );
    assert.ok(utf8Bytes(answers) > 196_000);
    assert.equal(validatePayload(textFormFor(answers), answers).error, undefined);
  });

  test("Devanagari answers exactly at the byte limit are accepted", () => {
    const answers = devanagariAnswersOf(MAX_PAYLOAD_UTF8_BYTES);
    assert.equal(validatePayload(textFormFor(answers), answers).error, undefined);
  });

  test("Devanagari answers one byte over the limit are refused, though far under it in characters", () => {
    const answers = devanagariAnswersOf(MAX_PAYLOAD_UTF8_BYTES + 1);
    assert.ok(JSON.stringify(answers).length < MAX_PAYLOAD_UTF8_BYTES / 2);
    const result = validatePayload(textFormFor(answers), answers);
    assert.equal(result.error?.reason, PAYLOAD_ERROR.TOO_LARGE);
    assert.match(result.error.message, /bytes/);
  });
});

// ---------------------------------------------------------------------------
// The seeded copy in migration 006 is the same definition as the module the
// seed script and the client's fallback are held to.
// ---------------------------------------------------------------------------

describe("household_survey version 1 seed", () => {
  test("migration 006 seeds exactly the fields in forms/householdSurveyV1.js", () => {
    const sql = readFileSync(
      new URL("../db/migrations/006_form_definitions.sql", import.meta.url),
      "utf8"
    );
    const seeded = /-- form-definition:household_survey:1[\s\S]*?CAST\('(\[.*?\])' AS JSON\)/.exec(sql);
    assert.ok(seeded, "seed statement not found in 006");
    assert.deepEqual(JSON.parse(seeded[1]), HOUSEHOLD_SURVEY_V1.fields);
    assert.match(sql, /'household_survey', 1, 'Household survey'/);
  });
});

// ---------------------------------------------------------------------------
// Photo fields
// ---------------------------------------------------------------------------

describe("photo fields", () => {
  const PHOTO_A = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
  const PHOTO_B = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";
  const PHOTO_C = "7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c";
  const PHOTOS = definition([
    { key: "house", label: "House", type: "photo", required: true, maxCount: 2 },
    { key: "card", label: "Ration card", type: "photo", required: false, maxCount: 1, sensitive: true },
  ]);

  test("maxCount is 1 to 5 and defaults to 1; it may be sensitive", () => {
    const { value, error } = validateDefinition({
      title: "Photos",
      fields: [
        { key: "a", label: "A", type: "photo" },
        { key: "b", label: "B", type: "photo", maxCount: 5, sensitive: true },
      ],
    });
    assert.equal(error, undefined);
    assert.equal(value.fields[0].maxCount, 1);
    assert.equal(value.fields[1].maxCount, 5);
    assert.equal(value.fields[1].sensitive, true);
    for (const maxCount of [0, 6, 2.5, "2"]) {
      const refused = validateDefinition({ title: "P", fields: [{ key: "a", label: "A", type: "photo", maxCount }] });
      assert.ok(refused.error, `maxCount ${JSON.stringify(maxCount)}`);
    }
  });

  test("an answer is a list of distinct lower-case photo ids, at most maxCount", () => {
    assert.equal(validatePayload(PHOTOS, { house: [PHOTO_A, PHOTO_B], card: null }).error, undefined);
    assert.equal(validatePayload(PHOTOS, { house: [PHOTO_A], card: [PHOTO_C] }).error, undefined);
    const refused = (payload, field) => refusedFor(validatePayload(PHOTOS, payload), field);
    refused({ house: [PHOTO_A, PHOTO_B, PHOTO_C], card: null }, "house");
    refused({ house: [PHOTO_A, PHOTO_A], card: null }, "house");
    refused({ house: [PHOTO_A.toUpperCase()], card: null }, "house");
    refused({ house: ["../../etc/passwd"], card: null }, "house");
    refused({ house: PHOTO_A, card: null }, "house");
    refused({ house: [], card: null }, "house");
    refused({ house: [PHOTO_A], card: [{ bytes: "..." }] }, "card");
  });

  test("a required photo field needs at least one photo", () => {
    const result = validatePayload(PHOTOS, { house: null, card: null });
    assert.ok(result.error);
  });
});
