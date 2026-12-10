import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  DUPLICATE_REFUSAL,
  FLAG_STATUS,
  MAX_FLAGS_PER_WRITE,
  pairKey,
  parseFlagStatus,
  planDismiss,
  planFlags,
  planRemoval,
  validateRemoveInput,
} from "../duplicates/duplicateRules.js";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const match = (id, score = 0.9, reasons = ["same phone"]) => ({ id, score, reasons });

describe("pairKey", () => {
  test("one key per unordered pair", () => {
    assert.equal(pairKey(A, B), pairKey(B, A));
    assert.notEqual(pairKey(A, B), pairKey(A, C));
  });
});

describe("planFlags: no flag for a pair that already has one, in either direction", () => {
  test("new pairs are flagged, best first, with the score to three places", () => {
    const flags = planFlags({
      recordId: A,
      matches: [match(B, 0.9), match(C, 0.7, ["name 92% similar, 30 m apart"])],
      existingPairs: new Set(),
    });
    assert.deepEqual(flags, [
      { recordId: A, candidateId: B, score: 0.9, reasons: ["same phone"] },
      { recordId: A, candidateId: C, score: 0.7, reasons: ["name 92% similar, 30 m apart"] },
    ]);
  });

  test("A~B already flagged: writing A again does not flag it twice", () => {
    const flags = planFlags({
      recordId: A,
      matches: [match(B)],
      existingPairs: new Set([pairKey(A, B)]),
    });
    assert.deepEqual(flags, []);
  });

  test("A~B already flagged: writing B, which finds A, does not flag B~A", () => {
    const flags = planFlags({
      recordId: B,
      matches: [match(A), match(C)],
      // As the route builds it, from the stored (record_id, candidate_id).
      existingPairs: new Set([pairKey(A, B)]),
    });
    assert.deepEqual(flags.map((f) => f.candidateId), [C]);
  });

  test("a dismissed pair is in existingPairs like any other, so it is never flagged again", () => {
    // The status is not consulted: the existence of the pair is the rule.
    const flags = planFlags({ recordId: B, matches: [match(A)], existingPairs: new Set([pairKey(B, A)]) });
    assert.deepEqual(flags, []);
  });

  test("the record itself and repeated candidates are skipped", () => {
    const flags = planFlags({
      recordId: A,
      matches: [match(A), match(B), match(B)],
      existingPairs: new Set(),
    });
    assert.deepEqual(flags.map((f) => f.candidateId), [B]);
  });

  test("at most MAX_FLAGS_PER_WRITE flags from one write", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      match(`${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`)
    );
    const flags = planFlags({ recordId: A, matches: many, existingPairs: new Set() });
    assert.equal(flags.length, MAX_FLAGS_PER_WRITE);
  });

  test("does not change the set it was given", () => {
    const existing = new Set([pairKey(A, C)]);
    planFlags({ recordId: A, matches: [match(B)], existingPairs: existing });
    assert.deepEqual([...existing], [pairKey(A, C)]);
  });
});

describe("parseFlagStatus", () => {
  test("open by default, the three statuses, nothing else", () => {
    assert.equal(parseFlagStatus(undefined), FLAG_STATUS.OPEN);
    for (const status of ["open", "dismissed", "resolved"]) assert.equal(parseFlagStatus(status), status);
    assert.equal(parseFlagStatus("all"), null);
    assert.equal(parseFlagStatus(""), null);
  });
});

const actor = { id: "supervisor", organizationId: ORG };
const openFlag = { organizationId: ORG, status: "open", recordId: A, candidateId: B };

describe("planDismiss", () => {
  test("an open flag of the caller's organisation is dismissed", () => {
    assert.deepEqual(planDismiss({ actor, flag: openFlag }), { value: { status: "dismissed" } });
  });

  test("404 for a missing flag and for another organisation's, alike", () => {
    assert.equal(planDismiss({ actor, flag: null }).error.status, 404);
    assert.equal(planDismiss({ actor, flag: { ...openFlag, organizationId: OTHER_ORG } }).error.status, 404);
  });

  test("409 when someone already decided it", () => {
    const refused = planDismiss({ actor, flag: { ...openFlag, status: "resolved" } });
    assert.equal(refused.error.status, 409);
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.ALREADY_DECIDED);
  });
});

describe("validateRemoveInput", () => {
  test("the record and both versions compared", () => {
    assert.deepEqual(validateRemoveInput({ recordId: A, version: 3, otherVersion: 1 }), {
      value: { recordId: A, version: 3, otherVersion: 1 },
    });
  });

  test("versions must be the numbers the screen was given", () => {
    for (const body of [
      { recordId: A, version: "3", otherVersion: 1 },
      { recordId: A, version: 3 },
      { recordId: A, version: 0, otherVersion: 1 },
      { recordId: A, version: 1.5, otherVersion: 1 },
    ]) {
      assert.equal(validateRemoveInput(body).error.reason, DUPLICATE_REFUSAL.INVALID_VERSION);
    }
    assert.equal(validateRemoveInput({}).error.reason, DUPLICATE_REFUSAL.NOT_IN_PAIR);
    assert.equal(validateRemoveInput(null).error.status, 400);
  });
});

describe("planRemoval: refusals", () => {
  const record = (id, overrides = {}) => ({
    id,
    organizationId: ORG,
    version: 2,
    deletedAt: null,
    formType: "household_survey",
    formVersion: 2,
    payload: {},
    ...overrides,
  });
  const plan = (overrides = {}) =>
    planRemoval({
      actor,
      flag: openFlag,
      input: { recordId: A, version: 2, otherVersion: 2 },
      removeRecord: record(A),
      keepRecord: record(B),
      hasOpenConflict: false,
      ...overrides,
    });

  test("allowed: the tombstone is the locked version + 1", () => {
    const result = plan();
    assert.equal(result.error, undefined);
    assert.equal(result.value.version, 3);
    assert.equal(result.value.remove.id, A);
    assert.equal(result.value.keep.id, B);
  });

  test("either record of the pair may be the one removed", () => {
    const result = plan({
      input: { recordId: B, version: 2, otherVersion: 2 },
      removeRecord: record(B),
      keepRecord: record(A),
    });
    assert.equal(result.value.remove.id, B);
  });

  test("404 for a missing or foreign flag", () => {
    assert.equal(plan({ flag: null }).error.status, 404);
    assert.equal(plan({ flag: { ...openFlag, organizationId: OTHER_ORG } }).error.status, 404);
  });

  test("409 already_decided once the flag is not open", () => {
    for (const status of ["dismissed", "resolved"]) {
      const refused = plan({ flag: { ...openFlag, status } });
      assert.equal(refused.error.status, 409);
      assert.equal(refused.error.reason, DUPLICATE_REFUSAL.ALREADY_DECIDED);
    }
  });

  test("400 for a record that is not one of the pair", () => {
    const refused = plan({ input: { recordId: D, version: 2, otherVersion: 2 } });
    assert.equal(refused.error.status, 400);
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.NOT_IN_PAIR);
  });

  test("409 deleted: the record to remove is already gone", () => {
    const refused = plan({ removeRecord: record(A, { deletedAt: "2026-12-01 10:00:00.000000" }) });
    assert.equal(refused.error.status, 409);
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.DELETED);
  });

  test("409 other_deleted: removing this too would leave the household with no record", () => {
    const refused = plan({ keepRecord: record(B, { deletedAt: "2026-12-01 10:00:00.000000" }) });
    assert.equal(refused.error.status, 409);
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.OTHER_DELETED);
  });

  test("409 open_conflict: resolve the dispute first", () => {
    const refused = plan({ hasOpenConflict: true });
    assert.equal(refused.error.status, 409);
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.OPEN_CONFLICT);
  });

  test("409 stale_version when the record to remove changed since the queue loaded", () => {
    const refused = plan({ removeRecord: record(A, { version: 3 }) });
    assert.equal(refused.error.status, 409);
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.STALE_VERSION);
    assert.equal(refused.error.currentVersion, 3);
    assert.equal(refused.error.otherCurrentVersion, 2);
  });

  test("409 stale_version when the record to KEEP changed: the comparison is stale too", () => {
    const refused = plan({ keepRecord: record(B, { version: 5 }) });
    assert.equal(refused.error.reason, DUPLICATE_REFUSAL.STALE_VERSION);
    assert.equal(refused.error.otherCurrentVersion, 5);
  });

  test("deleted outranks a conflict, which outranks a stale version", () => {
    assert.equal(
      plan({
        removeRecord: record(A, { deletedAt: "2026-12-01 10:00:00.000000", version: 9 }),
        hasOpenConflict: true,
      }).error.reason,
      DUPLICATE_REFUSAL.DELETED
    );
    assert.equal(
      plan({ removeRecord: record(A, { version: 9 }), hasOpenConflict: true }).error.reason,
      DUPLICATE_REFUSAL.OPEN_CONFLICT
    );
  });
});
