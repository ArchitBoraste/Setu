import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONSENT_WITHDRAWN_REASON,
  isWithdrawnPushResult,
  purgeWithdrawn,
} from "../src/records/consentPurge.js";

// A household withdrew consent. Whichever way the phone hears of it — a push
// refused consent_withdrawn, the withdrawn tombstone in the pull, a resolution
// of the conflict the withdrawal closed — the record and its review leave the
// phone, unsent edits included. There is no IndexedDB under Node, so the store
// is a fake holding both tables; the decisions are in pullRules.test.js, and
// the wiring into the sync engine is checked against its source below.

const WITHDRAWN = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const KEPT = "7c3a9e1f-2b4d-4c6e-8f0a-1b2c3d4e5f60";

function fakeStore() {
  const records = new Map([
    [
      WITHDRAWN,
      {
        id: WITHDRAWN,
        syncState: "pending",
        payload: { householdName: "Sunita Patil", phone: "9876543210" },
        serverConflict: { payload: { householdName: "Sunita" } },
        resolvedNotice: { discardedPayload: { householdName: "S. Patil" } },
      },
    ],
    [KEPT, { id: KEPT, syncState: "synced", payload: { householdName: "Kamble" } }],
  ]);
  const reviews = new Map([
    [WITHDRAWN, { recordId: WITHDRAWN, remarks: "phone number wrong" }],
    [KEPT, { recordId: KEPT, remarks: "ok" }],
  ]);
  // Photos by id: one taken here and not uploaded, one viewed copy, and one
  // of another record.
  const photos = new Map([
    ["p-pending", { recordId: WITHDRAWN, state: "pending" }],
    ["p-cached", { recordId: WITHDRAWN, state: "cached" }],
    ["p-kept", { recordId: KEPT, state: "cached" }],
  ]);
  return {
    records,
    reviews,
    photos,
    deletePhotos: async (recordId) => {
      for (const [id, photo] of photos) if (photo.recordId === recordId) photos.delete(id);
    },
    deleteRecord: async (id) => {
      records.delete(id);
    },
    deleteReview: async (id) => {
      reviews.delete(id);
    },
  };
}

describe("purgeWithdrawn", () => {
  test("the record goes with its unsent edit, its conflict and notice copies, and its review", async () => {
    const store = fakeStore();
    assert.equal(await purgeWithdrawn(store, [WITHDRAWN]), 1);
    assert.equal(store.records.has(WITHDRAWN), false);
    assert.equal(store.reviews.has(WITHDRAWN), false);
    assert.deepEqual([...store.photos.keys()], ["p-kept"], "its photos, uploaded or not, go too");
    // Nothing of it survives anywhere in what the phone keeps.
    assert.doesNotMatch(
      JSON.stringify([...store.records.values(), ...store.reviews.values()]),
      /Patil|9876543210|phone number wrong/
    );
  });

  test("other records are untouched", async () => {
    const store = fakeStore();
    await purgeWithdrawn(store, [WITHDRAWN]);
    assert.deepEqual(store.records.get(KEPT).payload, { householdName: "Kamble" });
    assert.equal(store.reviews.get(KEPT).remarks, "ok");
  });

  test("an id given twice is purged once; an id not held is harmless", async () => {
    const store = fakeStore();
    assert.equal(await purgeWithdrawn(store, [WITHDRAWN, WITHDRAWN]), 1);
    assert.equal(await purgeWithdrawn(store, [WITHDRAWN]), 1);
    assert.equal(store.records.size, 1);
  });
});

describe("isWithdrawnPushResult", () => {
  test("only a rejection for consent_withdrawn", () => {
    assert.equal(CONSENT_WITHDRAWN_REASON, "consent_withdrawn");
    assert.equal(isWithdrawnPushResult({ status: "rejected", reason: "consent_withdrawn" }), true);
    assert.equal(isWithdrawnPushResult({ status: "rejected", reason: "consent_missing" }), false);
    assert.equal(isWithdrawnPushResult({ status: "rejected", reason: "forbidden" }), false);
    assert.equal(isWithdrawnPushResult({ status: "conflict", reason: "consent_withdrawn" }), false);
    assert.equal(isWithdrawnPushResult({ status: "failed" }), false);
    assert.equal(isWithdrawnPushResult(null), false);
  });
});

// The sync engine pulls in Dexie, the auth cache and the network, so its
// wiring is checked against its source, as the server checks route guards.
describe("the sync engine purges on all three paths", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, "../src/sync/syncEngine.js"), "utf8");
  const body = (name) => {
    const start = source.indexOf(`async function ${name}(`);
    assert.ok(start >= 0, `${name} not found`);
    const next = source.indexOf("\nasync function ", start + 1);
    const nextPlain = source.indexOf("\nfunction ", start + 1);
    const end = Math.min(...[next, nextPlain].filter((i) => i > 0), source.length);
    return source.slice(start, end);
  };

  for (const [name, decision] of [
    ["applyResults", /isWithdrawnPushResult\(result\)/],
    ["applyPulledPage", /action === PULL_ACTION\.PURGE/],
    ["applyResolutions", /RESOLUTION_ACTION\.PURGE/],
  ]) {
    test(`${name}: decides, purges, and holds the reviews table in its transaction`, () => {
      const text = body(name);
      assert.match(text, decision);
      assert.match(text, /purgeWithdrawn\(dexieWithdrawnStore\(\)/);
      assert.match(text, /db\.transaction\("rw", db\.records, db\.reviews, db\.attachments, db\.attachmentBytes,/);
      assert.match(text, /summary\.purged \+=/);
    });
  }

  test("a push refused consent_withdrawn is purged before any other rejection handling", () => {
    const text = body("applyResults");
    assert.ok(
      text.indexOf("isWithdrawnPushResult(result)") < text.indexOf("PUSH_STATUS.REJECTED"),
      "the purge must come first"
    );
  });

  test("the consent block is sent only while the server has confirmed no version", () => {
    assert.match(source, /consent: row\.syncedVersion == null \? \(row\.consent \?\? null\) : null/);
  });
});
