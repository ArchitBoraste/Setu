import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  FIELD_TYPE_LABELS,
  newEditorField,
  toDefinitionField,
  toEditorField,
  toPreviewDefinition,
} from "../src/admin/formBuilder.js";
import {
  checkAnswers,
  emptyValues,
  formatValue,
  isPristine,
  summarise,
  toFormValues,
  toPayload,
} from "../src/forms/formRules.js";
import { MAX_PHOTOS_PER_FIELD, PHOTO_ID_RE } from "../src/photos/photoRules.js";
import { MASK_KIND, isMaskedValue, maskValue } from "../src/masking/maskRules.js";
import {
  ATTACHMENT_ID_RE,
  MAX_PHOTOS_PER_FIELD as SERVER_MAX_PHOTOS,
  validateDefinition,
} from "../../server/forms/formRules.js";

// The photo question: how the admin's builder writes it, how the capture form
// holds and checks its answer, and that the phone's limits are the server's.

const photo = { key: "house_photos", label: "House", type: "photo", maxCount: 2 };
const DEFINITION = {
  formType: "household_survey",
  version: 3,
  fields: [{ key: "head_name", label: "Head of household", type: "text", required: true }, photo],
};
const id = () => crypto.randomUUID();

describe("the form builder", () => {
  test("offers Photo as a field type", () => {
    assert.equal(FIELD_TYPE_LABELS.photo, "Photo");
  });

  test("a photo card opens with 1 photo allowed when the field does not say", () => {
    const card = toEditorField({ key: "house_photos", label: "House", type: "photo" }, new Map());
    assert.equal(card.maxCount, "1");
    assert.equal(newEditorField().maxCount, "", "a text card has no photo count");
  });

  test("maxCount is sent as a number, and only for a photo card", () => {
    const card = toEditorField(photo, new Map());
    assert.equal(card.maxCount, "2");
    assert.equal(toDefinitionField({ ...card, maxCount: " 3 " }).maxCount, 3);
    const text = toEditorField({ key: "notes", label: "Notes", type: "text" }, new Map());
    assert.equal("maxCount" in toDefinitionField({ ...text, maxCount: "3" }), false);
  });

  test("an empty count is left out (the server stores 1); a typo is sent as typed for the server to refuse", () => {
    const card = toEditorField(photo, new Map());
    assert.equal("maxCount" in toDefinitionField({ ...card, maxCount: "" }), false);
    assert.equal(toDefinitionField({ ...card, maxCount: "two" }).maxCount, "two");
  });

  test("the preview draws a photo question with its count", () => {
    const preview = toPreviewDefinition({ fields: [toEditorField(photo, new Map(), "u1")] });
    assert.equal(preview.fields[0].type, "photo");
    assert.equal(preview.fields[0].maxCount, 2);
  });

  test("the server accepts what the builder sends, and refuses a count outside 1 to 5", () => {
    const body = (maxCount) => ({
      formType: "household_survey",
      title: "Household survey",
      fields: [toDefinitionField({ ...toEditorField(photo, new Map()), maxCount: String(maxCount) })],
    });
    assert.equal(validateDefinition(body(2)).value.fields[0].maxCount, 2);
    for (const bad of [0, 6]) {
      assert.equal(validateDefinition(body(bad)).error.errors[0].prop, "maxCount");
    }
  });
});

describe("the capture form's photo answer", () => {
  test("an empty form holds \"\" for a photo question, and is pristine until a photo is taken", () => {
    const values = emptyValues(DEFINITION);
    assert.equal(values.house_photos, "");
    assert.equal(isPristine(values), true);
    assert.equal(isPristine({ ...values, house_photos: [id()] }), false);
  });

  test("a stored list opens as a copy; a mask stays the text it is", () => {
    const stored = { head_name: "Sunita", house_photos: [id(), id()] };
    const values = toFormValues(DEFINITION, stored);
    assert.deepEqual(values.house_photos, stored.house_photos);
    assert.notEqual(values.house_photos, stored.house_photos);
    assert.equal(toFormValues(DEFINITION, { house_photos: "2 photos •••" }).house_photos, "2 photos •••");
  });

  test("the payload holds the ids, or null for none", () => {
    const ids = [id()];
    assert.deepEqual(toPayload(DEFINITION, { head_name: "Sunita", house_photos: ids }).house_photos, ids);
    assert.equal(toPayload(DEFINITION, { head_name: "Sunita", house_photos: "" }).house_photos, null);
    assert.equal(toPayload(DEFINITION, { head_name: "Sunita", house_photos: [] }).house_photos, null);
  });

  test("checks: the count, a duplicate, a bad id, and a required photo not taken", () => {
    const [a, b, c] = [id(), id(), id()];
    const check = (house_photos, field = photo) =>
      checkAnswers({ fields: [field] }, { house_photos })[field.key] ?? null;
    assert.equal(check([a, b]), null);
    assert.match(check([a, b, c]), /At most 2 photos/);
    assert.match(check([a, a]), /same photo/);
    assert.match(check(["not-an-id"]), /again/);
    assert.match(check(null, { ...photo, required: true }), /Take a photo/);
    assert.equal(check(null), null);
  });

  test("a field with no count allows one photo; none allows more than the server's maximum", () => {
    const ids = Array.from({ length: 6 }, id);
    assert.match(checkAnswers({ fields: [{ ...photo, maxCount: undefined }] }, { house_photos: ids.slice(0, 2) }).house_photos, /At most 1 photo\./);
    assert.match(checkAnswers({ fields: [{ ...photo, maxCount: 99 }] }, { house_photos: ids }).house_photos, /At most 5 photos/);
  });

  test("read back as a count; the list's summary leaves photos out", () => {
    assert.equal(formatValue(photo, [id(), id()]), "2 photos");
    assert.equal(formatValue(photo, [id()]), "1 photo");
    assert.equal(formatValue(photo, null), "—");
    assert.equal(summarise({ head_name: "Sunita", house_photos: [id()] }, DEFINITION).includes("photo"), false);
  });
});

describe("masking a photo answer", () => {
  test("a supervisor sees how many, never which", () => {
    assert.equal(maskValue(MASK_KIND.PHOTO, [id(), id()]), "2 photos •••");
    assert.equal(maskValue(MASK_KIND.PHOTO, [id()]), "1 photo •••");
    assert.equal(isMaskedValue(MASK_KIND.PHOTO, "2 photos •••"), true);
    assert.equal(isMaskedValue(MASK_KIND.PHOTO, [id()]), false);
  });
});

describe("parity with the server", () => {
  test("the same photo id spelling and the same per-question maximum", () => {
    assert.equal(PHOTO_ID_RE.source, ATTACHMENT_ID_RE.source);
    assert.equal(MAX_PHOTOS_PER_FIELD, SERVER_MAX_PHOTOS);
  });
});
