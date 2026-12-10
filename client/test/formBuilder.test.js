import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  FIELD_TYPE_LABELS,
  fileServerErrors,
  moveField,
  newEditorField,
  publishedKeyTypes,
  removeField,
  replaceField,
  matchRolesFor,
  setFollowUp,
  setMatchField,
  suggestKey,
  toDefinitionBody,
  toDefinitionField,
  toEditor,
  toPreviewDefinition,
} from "../src/admin/formBuilder.js";
import { HOUSEHOLD_SURVEY_V1 } from "../src/forms/builtinForms.js";

const V1 = {
  id: "d1",
  formType: "household_survey",
  version: 1,
  status: "published",
  title: "Household survey",
  fields: HOUSEHOLD_SURVEY_V1.fields,
};
const V2 = {
  ...V1,
  id: "d2",
  version: 2,
  // memberCount removed in version 2.
  fields: HOUSEHOLD_SURVEY_V1.fields.filter((field) => field.key !== "memberCount"),
};
const DRAFT = { ...V2, id: "d3", version: 3, status: "draft" };

describe("publishedKeyTypes", () => {
  test("lists every key any published version used, removed ones included; drafts do not count", () => {
    const keys = publishedKeyTypes([V1, V2, DRAFT, { ...DRAFT, formType: "other" }], "household_survey");
    assert.deepEqual(keys.get("memberCount"), { type: "number", version: 1, sensitive: false });
    assert.deepEqual(keys.get("waterSource"), { type: "select", version: 2, sensitive: false });
    assert.equal(keys.size, HOUSEHOLD_SURVEY_V1.fields.length);
  });
});

describe("the editor and what is sent", () => {
  test("a copied draft round-trips to exactly the definition it came from", () => {
    const editor = toEditor({ ...DRAFT, fields: HOUSEHOLD_SURVEY_V1.fields }, publishedKeyTypes([V1], "household_survey"));
    const body = toDefinitionBody(editor);
    assert.equal(body.title, "Household survey");
    for (const [i, field] of HOUSEHOLD_SURVEY_V1.fields.entries()) {
      const sent = body.fields[i];
      // Every property of the original comes back with its value...
      for (const [prop, value] of Object.entries(field)) {
        assert.deepEqual(sent[prop], value, `${field.key}.${prop}`);
      }
      // ...and anything else is "not set" (null, or false for a flag), which
      // the server drops when it normalises.
      for (const [prop, value] of Object.entries(sent)) {
        if (!(prop in field)) assert.ok(value === null || value === false, `${field.key}.${prop}`);
      }
    }
  });

  test("copied fields are fixed; a new field is not", () => {
    const editor = toEditor(DRAFT, publishedKeyTypes([V1, V2], "household_survey"));
    assert.ok(editor.fields.every((field) => field.fixed));
    assert.equal(newEditorField().fixed, false);
  });

  test("only the properties of the chosen type are sent, whatever was typed before", () => {
    const field = {
      ...newEditorField(),
      key: "count",
      label: "Count",
      type: "select",
      min: "3",
      maxLength: "10",
      options: "A\n\n B \n",
    };
    assert.deepEqual(toDefinitionField(field), {
      key: "count",
      label: "Count",
      type: "select",
      required: false,
      options: ["A", "B"],
    });
  });

  test("numbers are sent as numbers, blanks as not set, and anything else as typed for the server to refuse", () => {
    const base = { ...newEditorField(), key: "n", label: "N", type: "number" };
    assert.deepEqual(toDefinitionField({ ...base, min: " 0 ", max: "" }).min, 0);
    assert.equal(toDefinitionField({ ...base, max: "" }).max, null);
    assert.equal(toDefinitionField({ ...base, max: "ten" }).max, "ten");
  });

  test("the preview is keyed by card, so two cards with one key are still two inputs", () => {
    const a = { ...newEditorField(), key: "same", label: "A" };
    const b = { ...newEditorField(), key: "same", label: "" };
    const preview = toPreviewDefinition({ title: "T", fields: [a, b] });
    assert.deepEqual(preview.fields.map((f) => f.key), [a.uid, b.uid]);
    assert.equal(preview.fields[1].label, "(no label yet)");
  });
});

describe("the location type in the builder", () => {
  test("is offered, and sends nothing beyond the common properties", () => {
    assert.equal(FIELD_TYPE_LABELS.location, "Location (GPS)");
    const field = { ...newEditorField(), key: "where", label: "Visit location", type: "location", required: true, maxLength: "5" };
    assert.deepEqual(toDefinitionField(field), {
      key: "where",
      label: "Visit location",
      type: "location",
      required: true,
    });
  });
});

describe("the follow-up date in the builder", () => {
  const NEXT = { key: "nextVisitDate", label: "Next visit date", type: "date", required: false };
  const draft = (followUpField) => ({
    ...DRAFT,
    fields: [...HOUSEHOLD_SURVEY_V1.fields, NEXT],
    followUpField,
  });
  const cardOf = (editor, key) => editor.fields.find((field) => field.key === key);

  test("a draft's follow-up date is held as its card, and sent as that card's key", () => {
    const editor = toEditor(draft("nextVisitDate"), new Map());
    assert.equal(editor.followUpUid, cardOf(editor, "nextVisitDate").uid);
    assert.equal(toDefinitionBody(editor).followUpField, "nextVisitDate");
  });

  test("a draft without one sends null", () => {
    const editor = toEditor(draft(null), new Map());
    assert.equal(editor.followUpUid, null);
    assert.equal(toDefinitionBody(editor).followUpField, null);
  });

  test("it follows its card while the card's key is still being edited", () => {
    const editor = toEditor(draft("nextVisitDate"), new Map());
    const card = cardOf(editor, "nextVisitDate");
    const renamed = replaceField(editor, { ...card, key: " followUpOn " });
    assert.equal(toDefinitionBody(renamed).followUpField, "followUpOn");
  });

  test("ticking another date moves it; unticking clears it; unticking another card changes nothing", () => {
    const editor = toEditor(draft("nextVisitDate"), new Map());
    const visit = cardOf(editor, "visitDate");
    const next = cardOf(editor, "nextVisitDate");
    const moved = setFollowUp(editor, visit.uid, true);
    assert.equal(toDefinitionBody(moved).followUpField, "visitDate");
    assert.equal(setFollowUp(moved, next.uid, false), moved);
    assert.equal(setFollowUp(moved, visit.uid, false).followUpUid, null);
  });

  test("retyping the follow-up card away from a date clears it; retyping another card does not", () => {
    const editor = toEditor(draft("nextVisitDate"), new Map());
    const next = cardOf(editor, "nextVisitDate");
    assert.equal(replaceField(editor, { ...next, type: "text" }).followUpUid, null);
    assert.equal(replaceField(editor, { ...next, label: "Come back on" }).followUpUid, next.uid);
    const notes = cardOf(editor, "notes");
    assert.equal(replaceField(editor, { ...notes, type: "date" }).followUpUid, next.uid);
  });

  test("removing the follow-up card clears it; removing another card does not", () => {
    const editor = toEditor(draft("nextVisitDate"), new Map());
    assert.equal(removeField(editor, cardOf(editor, "nextVisitDate").uid).followUpUid, null);
    const without = removeField(editor, cardOf(editor, "notes").uid);
    assert.equal(toDefinitionBody(without).followUpField, "nextVisitDate");
    assert.equal(without.fields.length, editor.fields.length - 1);
  });
});

describe("duplicate check fields in the builder", () => {
  const PHONE = { key: "phone", label: "Phone", type: "text", required: false };
  const HOME = { key: "home", label: "Home", type: "location", required: false };
  const draft = (matchFields) => ({
    ...DRAFT,
    fields: [...HOUSEHOLD_SURVEY_V1.fields, PHONE, HOME],
    matchFields,
  });
  const cardOf = (editor, key) => editor.fields.find((field) => field.key === key);
  const MARKED = { name: "householdName", phone: "phone", location: "home" };

  test("which card types may play which role", () => {
    assert.deepEqual(matchRolesFor("text"), ["name", "phone"]);
    assert.deepEqual(matchRolesFor("number"), ["phone"]);
    assert.deepEqual(matchRolesFor("location"), ["location"]);
    assert.deepEqual(matchRolesFor("date"), []);
  });

  test("held as cards, sent as keys; a draft without any sends nulls", () => {
    const editor = toEditor(draft(MARKED), new Map());
    assert.equal(editor.matchUids.phone, cardOf(editor, "phone").uid);
    assert.deepEqual(toDefinitionBody(editor).matchFields, MARKED);
    assert.deepEqual(toDefinitionBody(toEditor(draft(undefined), new Map())).matchFields, {
      name: null,
      phone: null,
      location: null,
    });
  });

  test("a renamed card keeps its role, sent under its new key", () => {
    const editor = toEditor(draft(MARKED), new Map());
    const renamed = replaceField(editor, { ...cardOf(editor, "phone"), key: " mobile " });
    assert.equal(toDefinitionBody(renamed).matchFields.phone, "mobile");
  });

  test("one card per role: ticking another card moves the role", () => {
    const editor = toEditor(draft(MARKED), new Map());
    const name = cardOf(editor, "householdName");
    const moved = setMatchField(editor, "phone", name.uid, true);
    // And one role per card: the name card became the phone, so no name.
    assert.deepEqual(toDefinitionBody(moved).matchFields, { name: null, phone: "householdName", location: "home" });
  });

  test("unticking clears the role; unticking another card changes nothing", () => {
    const editor = toEditor(draft(MARKED), new Map());
    assert.equal(setMatchField(editor, "phone", cardOf(editor, "home").uid, false), editor);
    assert.equal(setMatchField(editor, "phone", cardOf(editor, "phone").uid, false).matchUids.phone, null);
    assert.equal(setMatchField(editor, "nickname", cardOf(editor, "phone").uid, true), editor);
  });

  test("retyping a card to a type that cannot play its role clears it", () => {
    const editor = toEditor(draft(MARKED), new Map());
    const phone = cardOf(editor, "phone");
    assert.equal(replaceField(editor, { ...phone, type: "number" }).matchUids.phone, phone.uid);
    assert.equal(replaceField(editor, { ...phone, type: "date" }).matchUids.phone, null);
    const home = cardOf(editor, "home");
    assert.equal(replaceField(editor, { ...home, type: "text" }).matchUids.location, null);
  });

  test("removing a card clears its role", () => {
    const editor = toEditor(draft(MARKED), new Map());
    const without = removeField(editor, cardOf(editor, "home").uid);
    assert.deepEqual(toDefinitionBody(without).matchFields, { ...MARKED, location: null });
  });
});

describe("suggestKey", () => {
  test("turns a label into a camelCase key", () => {
    assert.equal(suggestKey("Follow-up needed"), "followUpNeeded");
    assert.equal(suggestKey("Next visit date"), "nextVisitDate");
    assert.equal(suggestKey("  ANC visits  "), "ancVisits");
  });

  test("starts with a letter and has no characters a key may not hold", () => {
    assert.equal(suggestKey("5 year plan"), "f5YearPlan");
    assert.equal(suggestKey("पाणी"), "");
    assert.match(suggestKey("Café (main)"), /^[a-z][A-Za-z0-9]*$/);
  });
});

describe("fileServerErrors and moveField", () => {
  test("an error stays on the card it was about, even after the card moves", () => {
    const sentUids = ["u1", "u2", "u3"];
    const filed = fileServerErrors(
      [
        { index: null, prop: "title", message: "Title is required." },
        { index: 2, prop: "label", message: "Label is required." },
      ],
      sentUids
    );
    assert.deepEqual(filed, { form: ["Title is required."], byUid: { u3: ["Label is required."] } });
  });

  test("moving past either end changes nothing", () => {
    const fields = ["a", "b", "c"];
    assert.deepEqual(moveField(fields, 0, -1), fields);
    assert.deepEqual(moveField(fields, 2, 1), fields);
    assert.deepEqual(moveField(fields, 0, 1), ["b", "a", "c"]);
  });
});

describe("consent and sensitive fields", () => {
  const STATEMENT = "आम्ही तुमच्या कुटुंबाविषयी काही प्रश्न विचारू.";

  test("a draft's consent settings round-trip to what is sent", () => {
    const editor = toEditor(
      { ...DRAFT, consent: { required: true, statement: STATEMENT } },
      publishedKeyTypes([V1, V2], "household_survey")
    );
    assert.deepEqual(editor.consent, { required: true, statement: STATEMENT });
    assert.deepEqual(toDefinitionBody(editor).consent, { required: true, statement: STATEMENT });
  });

  test("a draft from before consent asks nothing", () => {
    const editor = toEditor(DRAFT, publishedKeyTypes([V1, V2], "household_survey"));
    assert.deepEqual(toDefinitionBody(editor).consent, { required: false, statement: "" });
  });

  test("a ticked field is sent as sensitive; an unticked one says nothing", () => {
    const field = { ...newEditorField(), key: "phone", label: "Phone", type: "text", sensitive: true };
    assert.equal(toDefinitionField(field).sensitive, true);
    assert.equal("sensitive" in toDefinitionField({ ...field, sensitive: false }), false);
  });

  test("a key a published version marked sensitive stays marked", () => {
    const marked = {
      ...V2,
      id: "d4",
      version: 3,
      fields: V2.fields.map((f) => (f.key === "householdName" ? { ...f, sensitive: true } : f)),
    };
    const keyTypes = publishedKeyTypes([V1, V2, marked], "household_survey");
    assert.equal(keyTypes.get("householdName").sensitive, true);
    assert.equal(keyTypes.get("memberCount").sensitive, false);
    // A later draft copied without the flag still comes back marked.
    const editor = toEditor({ ...DRAFT, version: 4 }, keyTypes);
    const name = editor.fields.find((f) => f.key === "householdName");
    assert.equal(name.sensitive, true);
    assert.equal(toDefinitionBody(editor).fields.find((f) => f.key === "householdName").sensitive, true);
  });

  test("the preview never needs the flag", () => {
    const editor = toEditor(DRAFT, publishedKeyTypes([V1, V2], "household_survey"));
    assert.equal(toPreviewDefinition(editor).fields.length, editor.fields.length);
  });
});
