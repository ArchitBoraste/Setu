import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MASK,
  MASK_KIND,
  checkAccessReason,
  maskKindOf,
  maskLocationPart,
  maskPayload,
  maskValue,
  sensitiveFieldsByForm,
  sensitiveFieldsOf,
} from "../masking/maskRules.js";
import {
  fillSensitiveAnswers,
  loadSensitiveFields,
  maskedPayload,
  sensitiveDifferences,
} from "../masking/sensitiveFields.js";
import { buildColumns, flattenRecord } from "../export/csvRules.js";

// The rules each kind is masked by. The client's copy is held to the same
// answers by client/test/maskRulesParity.test.js.

describe("maskValue", () => {
  test("phone: the last four digits", () => {
    assert.equal(maskValue(MASK_KIND.PHONE, "9876543210"), "•••3210");
    assert.equal(maskValue(MASK_KIND.PHONE, "+91 98765 43210"), "•••3210");
    assert.equal(maskValue(MASK_KIND.PHONE, 9876543210), "•••3210");
    // Devanagari digits keep their own script.
    assert.equal(maskValue(MASK_KIND.PHONE, "९८७६५४३२१०"), "•••३२१०");
    // Four digits or fewer: nothing shown.
    assert.equal(maskValue(MASK_KIND.PHONE, "3210"), MASK);
    assert.equal(maskValue(MASK_KIND.PHONE, "call me"), MASK);
  });

  test("text: the first character", () => {
    assert.equal(maskValue(MASK_KIND.TEXT, "Sunita Patil"), "S•••");
    assert.equal(maskValue(MASK_KIND.TEXT, "  Sunita"), "S•••");
    // A whole grapheme's first code point, never half a surrogate pair.
    assert.equal(maskValue(MASK_KIND.TEXT, "सुनीता"), "स•••");
    assert.equal(maskValue(MASK_KIND.TEXT, "😀 smile"), "😀•••");
    assert.equal(maskValue(MASK_KIND.TEXT, "S"), MASK);
    assert.equal(maskValue(MASK_KIND.TEXT, 42), MASK);
  });

  test("date: the year only", () => {
    assert.equal(maskValue(MASK_KIND.DATE, "1984-03-21"), "1984-••-••");
    assert.equal(maskValue(MASK_KIND.DATE, "21/03/1984"), MASK);
  });

  test("location: rounded to two decimals, about a kilometre", () => {
    const fix = { lat: 18.520431, lng: 73.856743, accuracyM: 8, capturedAt: "2026-12-10T05:30:00.000Z" };
    assert.equal(maskValue(MASK_KIND.LOCATION, fix), "≈ 18.52, 73.86");
    assert.equal(maskValue(MASK_KIND.LOCATION, { lat: -0.004, lng: 0.005 }), "≈ 0.00, 0.01");
    assert.equal(maskValue(MASK_KIND.LOCATION, "18.52,73.86"), MASK);
    assert.equal(maskLocationPart("lat", fix), 18.52);
    assert.equal(maskLocationPart("lng", fix), 73.86);
    assert.equal(maskLocationPart("accuracyM", fix), null);
  });

  test("select, yes/no and number: nothing shown", () => {
    assert.equal(maskValue(MASK_KIND.CHOICE, "Handpump"), MASK);
    assert.equal(maskValue(MASK_KIND.CHOICE, false), MASK);
    assert.equal(maskValue(MASK_KIND.NUMBER, 5), MASK);
  });

  test("an unanswered field stays null; an unknown kind is masked whole", () => {
    for (const kind of Object.values(MASK_KIND)) {
      assert.equal(maskValue(kind, null), null);
      assert.equal(maskValue(kind, undefined), null);
    }
    assert.equal(maskValue("something new", "secret"), MASK);
  });
});

describe("maskKindOf and sensitiveFieldsByForm", () => {
  const v1 = {
    formType: "survey",
    version: 1,
    fields: [
      { key: "name", type: "text", sensitive: true },
      { key: "mobile", type: "text", sensitive: true },
      { key: "born", type: "date", sensitive: true },
      { key: "home", type: "location", sensitive: true },
      { key: "water", type: "select", sensitive: true },
      { key: "visited", type: "yesno", sensitive: true },
      { key: "members", type: "number", sensitive: true },
      { key: "notes", type: "text" },
    ],
    matchPhoneField: "mobile",
  };

  test("each type gets its kind; the duplicate-check phone field gets the phone mask", () => {
    const fields = sensitiveFieldsOf(sensitiveFieldsByForm([v1]), "survey");
    assert.deepEqual(Object.fromEntries(fields), {
      name: MASK_KIND.TEXT,
      mobile: MASK_KIND.PHONE,
      born: MASK_KIND.DATE,
      home: MASK_KIND.LOCATION,
      water: MASK_KIND.CHOICE,
      visited: MASK_KIND.CHOICE,
      members: MASK_KIND.NUMBER,
    });
    assert.equal(maskKindOf({ key: "x", type: "photo" }, new Set()), MASK_KIND.PHOTO);
    // A type this module does not know is masked whole.
    assert.equal(maskKindOf({ key: "x", type: "signature" }, new Set()), MASK_KIND.CHOICE);
  });

  test("a key sensitive in any version is masked on every record of the form", () => {
    const v2 = { formType: "survey", version: 2, fields: [{ key: "notes", type: "text", sensitive: true }] };
    const fields = sensitiveFieldsOf(sensitiveFieldsByForm([v2, v1]), "survey");
    assert.equal(fields.get("notes"), MASK_KIND.TEXT);
    assert.equal(fields.get("name"), MASK_KIND.TEXT);
  });

  test("the API's matchFields shape names the phone too; other forms are untouched", () => {
    const api = { ...v1, matchPhoneField: undefined, matchFields: { phone: "mobile" } };
    const byForm = sensitiveFieldsByForm([api, { formType: "other", version: 1, fields: [{ key: "a", type: "text" }] }]);
    assert.equal(sensitiveFieldsOf(byForm, "survey").get("mobile"), MASK_KIND.PHONE);
    assert.equal(sensitiveFieldsOf(byForm, "other").size, 0);
    assert.equal(sensitiveFieldsOf(byForm, "missing").size, 0);
  });

  test("a key such as constructor is looked up in a Map, never on a prototype", () => {
    const byForm = sensitiveFieldsByForm([{ formType: "survey", version: 1, fields: [{ key: "constructor", type: "text", sensitive: true }] }]);
    assert.equal(sensitiveFieldsOf(byForm, "survey").get("constructor"), MASK_KIND.TEXT);
    assert.equal(sensitiveFieldsOf(byForm, "toString").size, 0);
  });
});

describe("maskPayload", () => {
  const sensitive = new Map([
    ["name", MASK_KIND.TEXT],
    ["mobile", MASK_KIND.PHONE],
    ["born", MASK_KIND.DATE],
  ]);

  test("masks sensitive answers, names them, and leaves the rest and the input alone", () => {
    const payload = { name: "Sunita Patil", mobile: "9876543210", born: null, members: 5 };
    const result = maskPayload(payload, sensitive);
    assert.deepEqual(result, {
      payload: { name: "S•••", mobile: "•••3210", born: null, members: 5 },
      // An unanswered field was not hidden, so it is not offered for reveal.
      maskedFields: ["name", "mobile"],
    });
    assert.equal(payload.name, "Sunita Patil");
  });

  test("nothing sensitive, or no payload, passes through", () => {
    assert.deepEqual(maskPayload({ a: 1 }, new Map()), { payload: { a: 1 }, maskedFields: [] });
    assert.deepEqual(maskedPayload(new Map(), "survey", null), { payload: null, maskedFields: [] });
  });
});

describe("checkAccessReason", () => {
  test("trimmed, 3 to 200 code points", () => {
    assert.equal(checkAccessReason("Calling to fix a visit date"), null);
    assert.equal(checkAccessReason("अ".repeat(200)), null);
    for (const reason of [undefined, null, 5, "", "  ab  ", "x".repeat(201)]) {
      assert.ok(checkAccessReason(reason), JSON.stringify(reason));
    }
  });
});

describe("loadSensitiveFields", () => {
  test("reads the organisation's published versions, with the phone role", async () => {
    const calls = [];
    const conn = {
      async query(sql, params) {
        calls.push({ sql, params });
        return [[{ formType: "survey", version: 1, fields: [{ key: "mobile", type: "text", sensitive: true }], matchPhoneField: "mobile" }]];
      },
    };
    const byForm = await loadSensitiveFields(conn, "org-1");
    assert.equal(sensitiveFieldsOf(byForm, "survey").get("mobile"), MASK_KIND.PHONE);
    assert.deepEqual(calls[0].params, ["org-1"]);
    assert.match(calls[0].sql, /status = 'published'/);
  });
});

describe("fillSensitiveAnswers: a merge never writes a mask back", () => {
  const sensitive = new Map([["mobile", MASK_KIND.PHONE], ["name", MASK_KIND.TEXT]]);
  const worker = { mobile: "9000000001", name: "Sunita Patil", members: 6 };
  const server = { mobile: "9876543210", name: "Sunita Patel", members: 5 };

  test("each sensitive answer comes from the side picked, whatever the request carried", () => {
    const merged = { mobile: "•••0001", name: "S•••", members: 6 };
    assert.deepEqual(fillSensitiveAnswers(merged, { sensitive, picks: { mobile: "worker", name: "server" }, worker, server }), {
      mobile: "9000000001",
      name: "Sunita Patel",
      members: 6,
    });
  });

  test("no pick, or anything but worker, keeps the server's answer", () => {
    const merged = { mobile: "anything", name: "anything" };
    assert.deepEqual(fillSensitiveAnswers(merged, { sensitive, picks: { mobile: "evil" }, worker, server }), {
      mobile: "9876543210",
      name: "Sunita Patel",
    });
    assert.deepEqual(fillSensitiveAnswers(merged, { sensitive, picks: undefined, worker, server }), {
      mobile: "9876543210",
      name: "Sunita Patel",
    });
  });

  test("a side with no answer drops the key; a non-object merge is left for validation", () => {
    assert.deepEqual(fillSensitiveAnswers({ mobile: "x" }, { sensitive, picks: { mobile: "worker" }, worker: {}, server }), {
      name: "Sunita Patel",
    });
    assert.equal(fillSensitiveAnswers("nope", { sensitive, picks: {}, worker, server }), "nope");
  });

  test("sensitiveDifferences says which masked answers really differ, and nothing else", () => {
    // Both end 3210: the masks look alike, the answers do not.
    const a = { mobile: "9876543210", name: "Sunita" };
    const b = { mobile: "9123453210", name: "Sunita" };
    assert.deepEqual(sensitiveDifferences(sensitive, a, b), ["mobile"]);
    assert.deepEqual(sensitiveDifferences(new Map(), a, b), []);
  });
});

describe("export columns: masked by default", () => {
  const definitions = [
    {
      version: 1,
      fields: [
        { key: "name", label: "Name", type: "text", sensitive: true },
        { key: "mobile", label: "Mobile", type: "text", sensitive: true },
        { key: "born", label: "Date of birth", type: "date", sensitive: true },
        { key: "home", label: "Home", type: "location", sensitive: true },
        { key: "members", label: "Members", type: "number" },
      ],
    },
  ];
  const sensitive = new Map([
    ["name", MASK_KIND.TEXT],
    ["mobile", MASK_KIND.PHONE],
    ["born", MASK_KIND.DATE],
    ["home", MASK_KIND.LOCATION],
  ]);
  const record = {
    shortCode: "K7QM-00042",
    id: "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a",
    formVersion: 1,
    createdAtMs: Date.parse("2026-12-10T05:30:00Z"),
    updatedAtMs: Date.parse("2026-12-10T05:30:00Z"),
    deletedAtMs: null,
    payload: {
      name: "Sunita Patil",
      mobile: "9876543210",
      born: "1984-03-21",
      home: { lat: 18.520431, lng: 73.856743, accuracyM: 8, capturedAt: "2026-12-10T05:30:00.000Z" },
      members: 5,
    },
  };

  test("masked columns say so in the header, and their cells are masks", () => {
    const columns = buildColumns(definitions, { sensitive });
    const fieldHeaders = columns.filter((c) => c.source === "field").map((c) => c.header);
    assert.deepEqual(fieldHeaders, [
      "Name (masked)",
      "Mobile (masked)",
      "Date of birth (masked)",
      "Home latitude (masked)",
      "Home longitude (masked)",
      "Home accuracy (m) (masked)",
      "Members",
    ]);
    const cells = flattenRecord(record, columns, { timeZone: "Asia/Kolkata" }).slice(-7);
    assert.deepEqual(cells, ["S•••", "•••3210", "1984-••-••", 18.52, 73.86, null, 5]);
    // A masked date column is typed text, so Excel never parses "1984-••-••".
    assert.equal(columns.find((c) => c.key === "born").type, "text");
    const all = JSON.stringify(flattenRecord(record, columns, { timeZone: "Asia/Kolkata" }));
    for (const secret of ["Sunita", "9876543210", "1984-03-21", "18.520431"]) {
      assert.equal(all.includes(secret), false, secret);
    }
  });

  test("sensitive: null is the admin's full export, with the plain headers", () => {
    const columns = buildColumns(definitions, { sensitive: null });
    assert.equal(columns.some((c) => c.header.endsWith("(masked)")), false);
    const cells = flattenRecord(record, columns, { timeZone: "Asia/Kolkata" }).slice(-7);
    assert.deepEqual(cells, ["Sunita Patil", "9876543210", "1984-03-21", 18.520431, 73.856743, 8, 5]);
  });
});
