import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  VERDICT,
  auditObservedOrder,
  contentKey,
  decide,
  predictSerialized,
} from "../lib/oracle.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const NIL = "00000000-0000-0000-0000-000000000000";
const R = "33333333-3333-4333-8333-333333333333";

const content = (notes) =>
  contentKey({ formType: "household_survey", formVersion: 1, deleted: false, payload: { notes } });

describe("decide (the push rule, from its specification)", () => {
  test("a new record with no base is inserted at version 1", () => {
    assert.deepEqual(decide(null, { deviceId: A, baseVersion: null, content: content("x") }), {
      verdict: VERDICT.INSERT,
      version: 1,
    });
  });

  test("a base the server never issued is rejected", () => {
    assert.equal(decide(null, { deviceId: A, baseVersion: 2, content: content("x") }).verdict, VERDICT.REJECT);
    const state = { version: 2, writer: A, content: content("x") };
    assert.equal(decide(state, { deviceId: A, baseVersion: 3, content: content("y") }).verdict, VERDICT.REJECT);
  });

  test("a current base is accepted as the next version", () => {
    const state = { version: 2, writer: A, content: content("x") };
    assert.deepEqual(decide(state, { deviceId: B, baseVersion: 2, content: content("y") }), {
      verdict: VERDICT.ACCEPT,
      version: 3,
    });
  });

  test("a stale base from another device is a conflict at the stored version", () => {
    const state = { version: 3, writer: A, content: content("x") };
    assert.deepEqual(decide(state, { deviceId: B, baseVersion: 2, content: content("y") }), {
      verdict: VERDICT.CONFLICT,
      version: 3,
    });
  });

  test("a stale base from the last writer is its own echo: replay if identical, accept if not", () => {
    const state = { version: 3, writer: A, content: content("x") };
    assert.deepEqual(decide(state, { deviceId: A, baseVersion: 2, content: content("x") }), {
      verdict: VERDICT.REPLAY,
      version: 3,
    });
    assert.deepEqual(decide(state, { deviceId: A, baseVersion: 2, content: content("z") }), {
      verdict: VERDICT.ACCEPT,
      version: 4,
    });
  });

  test("a version written by a resolution is never anyone's echo", () => {
    const state = { version: 3, writer: NIL, content: content("x") };
    assert.equal(decide(state, { deviceId: NIL, baseVersion: 2, content: content("x") }).verdict, VERDICT.CONFLICT);
  });

  test("content compares answers regardless of key order", () => {
    const one = contentKey({ formType: "f", formVersion: 1, deleted: false, payload: { a: 1, b: 2 } });
    const two = contentKey({ formType: "f", formVersion: 1, deleted: false, payload: { b: 2, a: 1 } });
    assert.equal(one, two);
    assert.notEqual(one, contentKey({ formType: "f", formVersion: 1, deleted: true, payload: { a: 1, b: 2 } }));
  });
});

// Two devices edit the same record from version 1. A's push lands first.
function scenario({ secondAnsweredAs }) {
  return [
    { recordId: R, deviceId: A, baseVersion: null, content: content("v1"), result: { status: "accepted", version: 1 } },
    { recordId: R, deviceId: A, baseVersion: 1, content: content("a"), result: { status: "accepted", version: 2 } },
    {
      recordId: R,
      deviceId: B,
      baseVersion: 1,
      content: content("b"),
      result:
        secondAnsweredAs === "conflict"
          ? { status: "conflict", server: { version: 2 } }
          : { status: "accepted", version: 2 },
    },
  ];
}

describe("predictSerialized", () => {
  test("predicts the conflict and agrees with a correct server", () => {
    const out = predictSerialized(scenario({ secondAnsweredAs: "conflict" }));
    assert.equal(out.expectedConflicts, 1);
    assert.equal(out.mismatches.length, 0);
  });

  test("catches a server that accepted a stale write (a lost update)", () => {
    const out = predictSerialized(scenario({ secondAnsweredAs: "accepted" }));
    assert.equal(out.expectedConflicts, 1);
    assert.equal(out.mismatches.length, 1);
  });
});

describe("auditObservedOrder", () => {
  test("recovers the per-record order from reported versions, whatever order answers arrived in", () => {
    const pushes = scenario({ secondAnsweredAs: "conflict" }).reverse();
    const out = auditObservedOrder(pushes);
    assert.equal(out.expectedConflicts, 1);
    assert.equal(out.mismatches.length, 0);
    assert.equal(out.unplaceable.length, 0);
  });

  test("two writes claiming the same version cannot both be placed", () => {
    const out = auditObservedOrder(scenario({ secondAnsweredAs: "accepted" }));
    assert.ok(out.unplaceable.length + out.mismatches.length > 0);
  });
});
