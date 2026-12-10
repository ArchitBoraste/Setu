import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { SYNC_STATE } from "../src/records/syncState.js";
import {
  PULL_ACTION,
  classifyPulledRow,
  heldInWrongShape,
  maskRefetchNeeded,
} from "../src/sync/pullRules.js";
import { deviceSensitiveFields, maskHeldCopies } from "../src/masking/deviceMasking.js";
import {
  MASK,
  MASK_KIND,
  isMaskedValue,
  maskPayload,
  maskValue,
  sensitiveFieldsOf,
} from "../src/masking/maskRules.js";
import * as serverRules from "../../server/masking/maskRules.js";
import {
  lockedAnswers,
  lockedDisplay,
  withLockedAnswers,
  withoutLockedFields,
} from "../src/masking/lockedAnswers.js";

// A supervisor's or admin's phone is sent sensitive answers masked; a field
// worker's is sent them whole. These tests cover the device's half: which
// copy a row keeps, when the phone reads its scope again to swap one for the
// other, that rows already on a supervisor's phone are re-masked by their next
// sync, and that a masked answer can be neither edited nor saved as an answer.

const ORG = "11111111-1111-4111-8111-111111111111";
const AREA = "22222222-2222-4222-8222-222222222222";
const OTHER_AREA = "33333333-3333-4333-8333-333333333333";
const WORKER = { userId: "44444444-4444-4444-8444-444444444444", role: "field_worker", organizationId: ORG, areaId: AREA };
const SUPERVISOR = { userId: "55555555-5555-4555-8555-555555555555", role: "supervisor", organizationId: ORG, areaId: null };

const CATALOG = [
  {
    formType: "survey",
    version: 1,
    matchFields: { phone: "mobile" },
    fields: [
      { key: "householdName", label: "Name", type: "text", required: true, sensitive: true },
      { key: "mobile", label: "Mobile", type: "text", required: true, sensitive: true },
      { key: "income", label: "Income", type: "number", required: false, sensitive: true },
      { key: "memberCount", label: "Members", type: "number", required: true },
    ],
  },
];
const DEFINITION = CATALOG[0];
const BY_FORM = deviceSensitiveFields(CATALOG);
const KINDS = sensitiveFieldsOf(BY_FORM, "survey");

const WHOLE = Object.freeze({ householdName: "Sunita Patil", mobile: "9876543210", income: 12000, memberCount: 5 });
const MASKED = Object.freeze(maskPayload(WHOLE, KINDS).payload);
const MASKED_FIELDS = Object.freeze(["householdName", "income", "mobile"]);

let nextId = 0;
function row(overrides = {}) {
  nextId += 1;
  return {
    id: `r${nextId}`,
    organizationId: ORG,
    areaId: AREA,
    createdBy: WORKER.userId,
    formType: "survey",
    formVersion: 1,
    payload: WHOLE,
    maskedFields: [],
    version: 3,
    syncedVersion: 3,
    syncState: SYNC_STATE.SYNCED,
    serverConflict: null,
    resolvedNotice: null,
    deletedAt: null,
    ...overrides,
  };
}

// What a supervisor's pull sends for a row: its answers masked, the keys named.
function supervisorCopy(local, overrides = {}) {
  return {
    id: local.id,
    version: local.syncedVersion,
    deletedAt: null,
    formType: "survey",
    payload: MASKED,
    maskedFields: [...MASKED_FIELDS],
    ...overrides,
  };
}

// What a field worker's pull sends: whole, and no maskedFields at all.
function workerCopy(local, overrides = {}) {
  return { id: local.id, version: local.syncedVersion, deletedAt: null, formType: "survey", payload: WHOLE, ...overrides };
}

describe("the new mask rule is the same on the phone and the server", () => {
  test("isMaskedValue answers alike for every mask and every answer", () => {
    const values = [MASK, "•••3210", "S•••", "2026-••-••", "≈ 18.52, 73.86", "Sunita", 42, null, { lat: 1 }];
    for (const kind of [...Object.values(MASK_KIND), "unknown"]) {
      for (const value of values) {
        assert.equal(isMaskedValue(kind, value), serverRules.isMaskedValue(kind, value), `${kind} ${value}`);
      }
    }
  });

  test("every mask the phone makes is recognised as one", () => {
    for (const [key, kind] of KINDS) assert.equal(isMaskedValue(kind, maskValue(kind, WHOLE[key])), true, key);
  });
});

describe("classifyPulledRow: the same version in the other shape", () => {
  test("a supervisor's masked copy replaces a row held whole at the same version", () => {
    const local = row();
    assert.equal(classifyPulledRow(local, supervisorCopy(local)).action, PULL_ACTION.OVERWRITE);
  });

  test("a worker's whole copy replaces a row held masked at the same version", () => {
    const local = row({ payload: MASKED, maskedFields: [...MASKED_FIELDS] });
    assert.equal(classifyPulledRow(local, workerCopy(local)).action, PULL_ACTION.OVERWRITE);
  });

  test("the same shape at the same version is still skipped", () => {
    const whole = row();
    assert.equal(classifyPulledRow(whole, workerCopy(whole)).action, PULL_ACTION.SKIP);
    const masked = row({ payload: MASKED, maskedFields: ["mobile", "income", "householdName"] });
    assert.equal(classifyPulledRow(masked, supervisorCopy(masked)).action, PULL_ACTION.SKIP);
  });

  test("an older version is skipped whatever its shape", () => {
    const local = row({ syncedVersion: 4, version: 4 });
    assert.equal(classifyPulledRow(local, supervisorCopy(local, { version: 3 })).action, PULL_ACTION.SKIP);
  });

  test("unsent work is never re-masked or unmasked", () => {
    for (const syncState of [SYNC_STATE.PENDING, SYNC_STATE.REJECTED]) {
      const local = row({ syncState, version: 4 });
      assert.equal(classifyPulledRow(local, supervisorCopy(local)).action, PULL_ACTION.KEEP_LOCAL);
    }
    const locked = row({ syncState: SYNC_STATE.CONFLICT });
    assert.equal(classifyPulledRow(locked, supervisorCopy(locked)).action, PULL_ACTION.REFRESH_CONFLICT);
  });

  test("rows stored before masked pulls (no maskedFields) against an old server are skipped", () => {
    const local = row();
    delete local.maskedFields;
    assert.equal(classifyPulledRow(local, workerCopy(local)).action, PULL_ACTION.SKIP);
  });
});

describe("heldInWrongShape and maskRefetchNeeded", () => {
  test("a supervisor: a sensitive answer held whole is the wrong shape", () => {
    assert.equal(heldInWrongShape(row(), { organisationScope: true, sensitive: BY_FORM }), true);
    assert.equal(
      heldInWrongShape(row({ payload: MASKED, maskedFields: [...MASKED_FIELDS] }), {
        organisationScope: true,
        sensitive: BY_FORM,
      }),
      false
    );
  });

  test("a supervisor: unanswered sensitive fields and forms with none are fine", () => {
    const empty = row({ payload: { householdName: null, mobile: null, memberCount: 5 } });
    assert.equal(heldInWrongShape(empty, { organisationScope: true, sensitive: BY_FORM }), false);
    const other = row({ formType: "other", payload: { a: "b" } });
    assert.equal(heldInWrongShape(other, { organisationScope: true, sensitive: BY_FORM }), false);
  });

  test("a worker: any answer held as a mask is the wrong shape", () => {
    const masked = row({ payload: MASKED, maskedFields: [...MASKED_FIELDS] });
    assert.equal(heldInWrongShape(masked, { organisationScope: false, sensitive: BY_FORM }), true);
    assert.equal(heldInWrongShape(row(), { organisationScope: false, sensitive: BY_FORM }), false);
  });

  test("unsent rows never ask for a re-read: no pull would touch them", () => {
    const pending = row({ syncState: SYNC_STATE.PENDING });
    assert.equal(heldInWrongShape(pending, { organisationScope: true, sensitive: BY_FORM }), false);
  });

  test("a worker re-reads only for masked rows they may see", () => {
    const otherArea = row({ areaId: OTHER_AREA, payload: MASKED, maskedFields: [...MASKED_FIELDS] });
    assert.equal(maskRefetchNeeded([otherArea], WORKER, BY_FORM), false);
    const mine = row({ payload: MASKED, maskedFields: [...MASKED_FIELDS] });
    assert.equal(maskRefetchNeeded([otherArea, mine], WORKER, BY_FORM), true);
  });

  test("another organisation's rows on a shared phone are not this supervisor's concern", () => {
    assert.equal(maskRefetchNeeded([row({ organizationId: "other" })], SUPERVISOR, BY_FORM), false);
  });
});

// A supervisor's phone as it stands before this change, and its first sync
// after it: the same steps syncEngine takes (decide to re-read, classify every
// row the re-read sends, take the overwrites), over plain objects.
function syncOnce(device, user, copyFor) {
  if (!maskRefetchNeeded(device.values(), user, BY_FORM)) return false;
  for (const local of [...device.values()]) {
    const remote = copyFor(local);
    if (classifyPulledRow(local, remote).action !== PULL_ACTION.OVERWRITE) continue;
    device.set(local.id, {
      ...local,
      payload: remote.payload,
      maskedFields: Array.isArray(remote.maskedFields) ? remote.maskedFields : [],
    });
  }
  return true;
}

describe("rows already on a supervisor's phone are re-masked by their next sync", () => {
  test("every synced row loses its whole answers; unsent work is left alone", () => {
    const synced = [row(), row({ areaId: OTHER_AREA }), row({ createdBy: SUPERVISOR.userId })];
    const unsent = row({ syncState: SYNC_STATE.PENDING, version: 4, lastEditedBy: SUPERVISOR.userId });
    const device = new Map([...synced, unsent].map((r) => [r.id, r]));

    assert.equal(syncOnce(device, SUPERVISOR, (local) => supervisorCopy(local)), true);

    for (const r of synced) {
      const now = device.get(r.id);
      assert.deepEqual(now.payload, MASKED);
      assert.ok(!JSON.stringify(now.payload).includes("9876543210"));
      assert.deepEqual([...now.maskedFields].sort(), MASKED_FIELDS);
    }
    assert.deepEqual(device.get(unsent.id).payload, WHOLE);
    // And the next sync has nothing left to re-read.
    assert.equal(maskRefetchNeeded(device.values(), SUPERVISOR, BY_FORM), false);
  });

  test("then a worker on the same phone gets their area's answers back whole", () => {
    const mine = row({ payload: MASKED, maskedFields: [...MASKED_FIELDS] });
    const elsewhere = row({ areaId: OTHER_AREA, payload: MASKED, maskedFields: [...MASKED_FIELDS] });
    const device = new Map([mine, elsewhere].map((r) => [r.id, r]));

    // The worker's pull covers their area only.
    const pulled = syncOnce(device, WORKER, (local) =>
      local.areaId === AREA ? workerCopy(local) : { id: local.id, version: 0, deletedAt: null }
    );
    assert.equal(pulled, true);
    assert.deepEqual(device.get(mine.id).payload, WHOLE);
    assert.deepEqual(device.get(elsewhere.id).payload, MASKED);
    assert.equal(maskRefetchNeeded(device.values(), WORKER, BY_FORM), false);
  });
});

describe("maskHeldCopies: what a supervisor's phone keeps beside a row", () => {
  test("the server's conflict copy and a notice's copies are masked", () => {
    const local = row({
      serverConflict: { version: 4, payload: WHOLE },
      resolvedNotice: { resolution: "kept_server", discardedPayload: WHOLE, supersededPayload: null, noticedAt: 1 },
    });
    const patch = maskHeldCopies(local, BY_FORM);
    assert.deepEqual(patch.serverConflict.payload, MASKED);
    assert.equal(patch.serverConflict.version, 4);
    assert.deepEqual(patch.resolvedNotice.discardedPayload, MASKED);
    assert.equal(patch.resolvedNotice.supersededPayload, null);
    assert.equal(patch.payload, undefined);
  });

  test("copies already masked need nothing", () => {
    const local = row({ serverConflict: { version: 4, payload: MASKED } });
    assert.equal(maskHeldCopies(local, BY_FORM), null);
  });
});

describe("lockedAnswers: what an edit may not change", () => {
  const masked = row({ payload: MASKED, maskedFields: [...MASKED_FIELDS] });

  test("a supervisor editing a record on the server: every sensitive field is locked", () => {
    const locked = lockedAnswers({ definition: DEFINITION, record: masked, sensitive: KINDS, user: SUPERVISOR });
    assert.deepEqual([...locked.keys()].sort(), MASKED_FIELDS);
    assert.equal(locked.get("mobile"), "•••3210");
    // Even one this phone still holds whole, until its next sync.
    const whole = lockedAnswers({ definition: DEFINITION, record: row(), sensitive: KINDS, user: SUPERVISOR });
    assert.equal(whole.get("mobile"), "9876543210");
    assert.equal(lockedDisplay(KINDS.get("mobile"), whole.get("mobile")), "•••3210");
  });

  test("a supervisor's own capture not yet sent, and every new record, are answered normally", () => {
    const unsent = row({ syncedVersion: null, syncState: SYNC_STATE.PENDING });
    assert.equal(lockedAnswers({ definition: DEFINITION, record: unsent, sensitive: KINDS, user: SUPERVISOR }).size, 0);
    assert.equal(lockedAnswers({ definition: DEFINITION, record: null, sensitive: KINDS, user: SUPERVISOR }).size, 0);
  });

  test("a worker: only answers held as masks are locked", () => {
    assert.equal(lockedAnswers({ definition: DEFINITION, record: row(), sensitive: KINDS, user: WORKER }).size, 0);
    const locked = lockedAnswers({ definition: DEFINITION, record: masked, sensitive: KINDS, user: WORKER });
    assert.deepEqual([...locked.keys()].sort(), MASKED_FIELDS);
  });

  test("a save sends the masks back as held, and the phone's check skips them", () => {
    const locked = lockedAnswers({ definition: DEFINITION, record: masked, sensitive: KINDS, user: SUPERVISOR });
    // What toPayload makes of the form: a mask in a number input is NaN.
    const fromForm = { householdName: "S•••", mobile: "•••3210", income: Number.NaN, memberCount: 6 };
    const payload = withLockedAnswers(fromForm, locked);
    assert.deepEqual(payload, { ...MASKED, memberCount: 6 });
    const checked = withoutLockedFields(DEFINITION, locked);
    assert.deepEqual(checked.fields.map((f) => f.key), ["memberCount"]);
  });
});
