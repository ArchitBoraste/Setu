import { createFakeServer, ORG, AREA, SERVER_TIME, resetPhone } from "./helpers/fakeSetu.js";
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { db, getAuthRow } from "../src/db/index.js";
import { prepareUnlockedData, unlock } from "../src/auth/authService.js";
import { listRecords } from "../src/records/recordService.js";
import { openRecord, sealPlaintextRows } from "../src/db/sealed.js";
import { isEnvelope } from "../src/crypto/cipher.js";
import { currentSession } from "../src/crypto/keySession.js";

// A phone upgraded from before encrypted storage: plaintext rows, a bcrypt
// offline hash, plaintext tokens and a live session. The Dexie upgrade cannot
// encrypt (no key), so the first unlock does, in batches, resuming after an
// interruption.

const ME = "44444444-4444-4444-8444-444444444444";
const COLLEAGUE = "66666666-6666-4666-8666-666666666666";
const PASSWORD = "correct horse";

function legacyRecord(i, overrides = {}) {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    organizationId: ORG,
    createdBy: ME,
    createdByName: "Asha Kamble",
    updatedByName: "Asha Kamble",
    lastEditedBy: ME,
    areaId: AREA,
    deviceId: "d",
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: `Sunita Patil ${i}`, phone: "9876543210" },
    maskedFields: [],
    consent: null,
    version: 1,
    createdAt: i,
    localUpdatedAt: i,
    serverUpdatedAt: SERVER_TIME,
    syncedVersion: 1,
    shortCode: `K7QM-${String(i).padStart(5, "0")}`,
    serverConflict: null,
    resolvedNotice: null,
    deletedAt: null,
    syncState: "synced",
    ...overrides,
  };
}

beforeEach(async () => {
  await resetPhone();
  createFakeServer();
  await db.authCache.add({
    userId: ME,
    phone: "9800000001",
    fullName: "Asha Kamble",
    role: "field_worker",
    organizationId: ORG,
    areaId: AREA,
    areaName: "Wadgaon",
    offlineHash: bcrypt.hashSync(PASSWORD, 4),
    accessToken: "legacy-access-token",
    refreshToken: "legacy-refresh-token",
    cachedAt: Date.now(),
    failedAttempts: 0,
    lockedUntil: 0,
    sessionActive: true,
  });
  const rows = [];
  for (let i = 1; i <= 7; i += 1) rows.push(legacyRecord(i));
  // A colleague's unsent edit on this shared phone: not mine to seal.
  rows.push(legacyRecord(8, { lastEditedBy: COLLEAGUE, syncState: "pending", payload: { head_name: "Colleague's work" } }));
  await db.records.bulkAdd(rows);
  await db.reviews.add({
    recordId: rows[0].id,
    reviewId: "r1",
    recordVersion: 1,
    decision: "rejected",
    remarks: "फोन नंबर तपासा",
    reviewedById: "s",
    reviewedByName: "Supervisor Patil",
    reviewedAt: SERVER_TIME,
  });
});

describe("sealing a phone from before encryption", () => {
  test("the first unlock checks the old bcrypt hash, makes a key, and replaces the hash and plain tokens", async () => {
    await unlock(PASSWORD);
    const row = await getAuthRow();
    assert.equal(row.offlineHash, undefined);
    assert.ok(row.offlineVerifier && row.wrappedDek);
    assert.ok(isEnvelope(row.accessToken) && isEnvelope(row.refreshToken));
    assert.equal((await db.keyring.get(ME)).recoveryWrapped, null, "added at the next online sign-in");
  });

  test("batches with progress in meta: an interrupted pass resumes, and reads accept both shapes meanwhile", async () => {
    await unlock(PASSWORD);
    const keyId = currentSession().keyId;

    let batches = 0;
    await assert.rejects(
      sealPlaintextRows({
        batchSize: 3,
        onProgress: () => {
          batches += 1;
          throw new Error("tab closed");
        },
      }),
      /tab closed/
    );
    assert.equal(batches, 1);
    const progress = (await db.meta.get(`sealMigration:${keyId}`)).value;
    assert.equal(progress.done, false);
    assert.equal(progress.recordsAfter, legacyRecord(3).id);

    const halfway = await db.records.toArray();
    assert.equal(halfway.filter((r) => isEnvelope(r.payload)).length, 3);
    // Both shapes read the same.
    const listed = await listRecords();
    assert.equal(listed.length, 8);
    assert.ok(listed.every((r) => typeof r.payload.head_name === "string"));

    const result = await prepareUnlockedData();
    assert.equal(result.done, true);
    assert.equal((await db.meta.get(`sealMigration:${keyId}`)).value.done, true);

    const after = await db.records.toArray();
    for (const row of after) {
      if (row.lastEditedBy === COLLEAGUE) {
        assert.equal(row.payload.head_name, "Colleague's work", "another user's unsent work is left for them");
        assert.equal(row.sealedWith, undefined);
      } else {
        assert.ok(isEnvelope(row.payload) && isEnvelope(row.createdByName), row.id);
        assert.equal(row.sealedWith, keyId);
      }
    }
    const [review] = await db.reviews.toArray();
    assert.ok(isEnvelope(review.remarks) && isEnvelope(review.reviewedByName));
  });

  test("after the pass, a plaintext row this user could have sealed is logged as a bug", async () => {
    await unlock(PASSWORD);
    await prepareUnlockedData();

    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(" "));
    try {
      // The colleague's row is expected plaintext: not logged.
      await openRecord(await db.records.get(legacyRecord(8).id));
      assert.equal(logged.length, 0);

      // Something writes around the sealing layer.
      await db.records.put(legacyRecord(99));
      const opened = await openRecord(await db.records.get(legacyRecord(99).id));
      assert.equal(opened.payload.head_name, "Sunita Patil 99", "still read");
      assert.equal(logged.length, 1);
      assert.match(logged[0], /plaintext records row after migration/);
    } finally {
      console.error = original;
    }
  });

  test("a finished pass is not run again", async () => {
    await unlock(PASSWORD);
    await prepareUnlockedData();
    const again = await sealPlaintextRows();
    assert.deepEqual(again, { sealed: 0, done: true });
  });
});
