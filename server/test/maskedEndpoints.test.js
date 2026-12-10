import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { MASK_KIND, sensitiveFieldsByForm } from "../masking/maskRules.js";
import { toQueueItem as toReviewQueueItem, toRecordReviewView } from "../reviews/reviewViews.js";
import { toConflictView } from "../sync/conflictView.js";
import { toQueueItem as toDuplicateQueueItem } from "../duplicates/duplicateViews.js";
import { RESOLVED_DEVICE_ID } from "../sync/pushRules.js";

// Every supervisor and admin read API that returns payload values masks the
// sensitive ones. Two halves:
//
//   1. each response shape, built from a row holding real answers, carries no
//      sensitive answer and names the keys it hid;
//   2. an inventory of the route files: any that selects a payload column must
//      go through the masking module, or be one of the few listed exceptions
//      with the reason it may.
//
// The exports are covered in maskRules.test.js (buildColumns, flattenRecord)
// and their routes in sensitiveExport.test.js.

const SECRETS = ["Sunita Patil", "9876543210", "1984-03-21", "18.520431", "73.856743"];

const BY_FORM = sensitiveFieldsByForm([
  {
    formType: "survey",
    version: 1,
    matchPhoneField: "mobile",
    fields: [
      { key: "name", type: "text", sensitive: true },
      { key: "mobile", type: "text", sensitive: true },
      { key: "born", type: "date", sensitive: true },
      { key: "home", type: "location", sensitive: true },
      { key: "members", type: "number" },
    ],
  },
]);

const PAYLOAD = {
  name: "Sunita Patil",
  mobile: "9876543210",
  born: "1984-03-21",
  home: { lat: 18.520431, lng: 73.856743, accuracyM: 8, capturedAt: "2026-12-10T05:30:00.000Z" },
  members: 5,
};

const MASKED = {
  name: "S•••",
  mobile: "•••3210",
  born: "1984-••-••",
  home: "≈ 18.52, 73.86",
  members: 5,
};

const MASKED_FIELDS = ["name", "mobile", "born", "home"];

function assertNoSecrets(view) {
  const text = JSON.stringify(view);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `"${secret}" leaked`);
}

describe("GET /api/records/:id/review and GET /api/reviews", () => {
  test("the record view masks its payload", () => {
    const view = toRecordReviewView(
      { id: "r1", formType: "survey", formVersion: 1, payload: PAYLOAD, version: 3, hasOpenConflict: 0 },
      BY_FORM
    );
    assert.deepEqual(view.payload, MASKED);
    assert.deepEqual(view.maskedFields, MASKED_FIELDS);
    assertNoSecrets(view);
  });

  test("each queue item masks its payload", () => {
    const view = toReviewQueueItem(
      { id: "r1", formType: "survey", formVersion: 1, payload: PAYLOAD, version: 3, reviewId: null, lastReviewId: null },
      BY_FORM
    );
    assert.deepEqual(view.payload, MASKED);
    assert.deepEqual(view.maskedFields, MASKED_FIELDS);
    assertNoSecrets(view);
  });
});

describe("GET /api/conflicts", () => {
  const row = {
    id: "c1",
    recordId: "r1",
    status: "resolved",
    submittedFormType: "survey",
    submittedPayload: { ...PAYLOAD, mobile: "9000000001" },
    submittedDeleted: 0,
    supersededFormType: "survey",
    supersededPayload: PAYLOAD,
    currentFormType: "survey",
    currentPayload: PAYLOAD,
    currentDeviceId: RESOLVED_DEVICE_ID,
  };

  test("the pushed copy, the superseded copy and the record as it stands are all masked", () => {
    const view = toConflictView(row, BY_FORM);
    assert.deepEqual(view.submitted.payload, { ...MASKED, mobile: "•••0001" });
    assert.deepEqual(view.superseded.payload, MASKED);
    assert.deepEqual(view.current.payload, MASKED);
    for (const side of [view.submitted, view.superseded, view.current]) {
      assert.deepEqual(side.maskedFields, MASKED_FIELDS);
    }
    assertNoSecrets(view);
    assert.equal(JSON.stringify(view).includes("9000000001"), false);
  });

  test("which masked answers differ is said without the values", () => {
    assert.deepEqual(toConflictView(row, BY_FORM).sensitiveDiffers, ["mobile"]);
  });

  test("an open conflict has no superseded copy to mask", () => {
    const view = toConflictView({ ...row, status: "open", supersededPayload: null, supersededFormType: null }, BY_FORM);
    assert.equal(view.superseded, null);
  });
});

describe("GET /api/duplicates", () => {
  const side = (alias, payload) => ({
    [`${alias}Id`]: `${alias}-id`,
    [`${alias}FormType`]: "survey",
    [`${alias}FormVersion`]: 1,
    [`${alias}Payload`]: payload,
    [`${alias}HasOpenConflict`]: 0,
  });

  test("both households and a removed copy are masked; the reasons carry no answer", () => {
    const view = toDuplicateQueueItem(
      {
        id: "f1",
        status: "resolved",
        score: "0.950",
        reasons: ["same phone"],
        removedRecordId: "b-id",
        removedFormType: "survey",
        removedPayload: PAYLOAD,
        ...side("a", PAYLOAD),
        ...side("b", { ...PAYLOAD, name: "Sunita Patil " }),
      },
      BY_FORM
    );
    assert.deepEqual(view.record.payload, MASKED);
    assert.deepEqual(view.candidate.payload, MASKED);
    assert.deepEqual(view.removed.payload, MASKED);
    assert.deepEqual(view.record.maskedFields, MASKED_FIELDS);
    assert.deepEqual(view.removed.maskedFields, MASKED_FIELDS);
    assertNoSecrets(view);
  });
});

// ---------------------------------------------------------------------------
// The inventory
// ---------------------------------------------------------------------------

const ROUTES = new URL("../routes/", import.meta.url);

// Route files allowed to return payload values without masking them, and why.
// Adding one here is a decision about who sees households' answers: say so in
// CLAUDE.md as well.
const UNMASKED_ALLOWED = {
  // Reveal returns one value, after writing sensitive_access_log.
  "recordPrivacy.js": "reveal",
};

// Masks through the module, directly or through a view module that does.
const MASKS = [
  "../masking/sensitiveFields.js",
  "../reviews/reviewViews.js",
  "../sync/conflictView.js",
  "../duplicates/duplicateViews.js",
  // The sync feeds: masked for supervisors and admins, whole for a field
  // worker, who needs the answers at the household.
  "../masking/syncMasking.js",
];

describe("inventory: every route that reads a payload masks it", () => {
  const files = readdirSync(ROUTES).filter((name) => name.endsWith(".js"));

  test("the route files are where this test expects them", () => {
    assert.ok(files.includes("reviews.js") && files.includes("conflicts.js") && files.includes("export.js"));
  });

  for (const name of files) {
    const source = readFileSync(new URL(name, ROUTES), "utf8");
    // A payload column in SQL: payload, superseded_payload, removed_payload.
    const readsPayload = /\b(?:\w+\.)?(?:superseded_|removed_)?payload\b(?!Text)/.test(
      source.replace(/\/\/.*$/gm, "")
    ) && /SELECT[\s\S]*?\bpayload\b/.test(source);
    if (!readsPayload) continue;

    test(`${name} masks what it returns`, () => {
      if (UNMASKED_ALLOWED[name]) return;
      if (name === "export.js") {
        // The default exports mask through buildColumns({ sensitive }); only
        // the admin's logged sensitive export passes null.
        assert.match(source, /sensitive: mask \? context\.sensitive : null/);
        assert.match(source, /sendCsv\(req, res, \{ \.\.\.query, mask: true \}\)/);
        assert.match(source, /sendXlsx\(req, res, \{ \.\.\.query, mask: true \}\)/);
        return;
      }
      assert.ok(
        MASKS.some((module) => source.includes(`from "${module}"`)),
        `${name} selects a payload but imports nothing that masks it`
      );
    });
  }

  test("each view module masks through maskedPayload", () => {
    for (const path of ["../reviews/reviewViews.js", "../sync/conflictView.js", "../duplicates/duplicateViews.js"]) {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      assert.match(source, /maskedPayload\(/, path);
      // No payload leaves a view unmasked: every "payload:" property is a
      // masked one.
      for (const [line] of source.matchAll(/^\s*payload: .*$/gm)) {
        assert.match(line, /payload: \w+\.payload,/, `${path}: ${line.trim()}`);
      }
    }
  });

  test("dashboard and analytics return no per-record answers", () => {
    for (const path of ["../routes/dashboard.js", "../dashboard/analytics.js", "../dashboard/dashboardQueries.js"]) {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      // The one payload read is a follow-up date, counted per (area, day).
      for (const match of source.matchAll(/payload/g)) {
        const around = source.slice(Math.max(0, match.index - 200), match.index + 300);
        assert.match(around, /COUNT\(\*\)/, `${path} reads a payload outside an aggregate`);
      }
    }
  });
});

test("the phone mask is the one the masked views use for the duplicate-check phone", () => {
  assert.equal(BY_FORM.get("survey").get("mobile"), MASK_KIND.PHONE);
});
