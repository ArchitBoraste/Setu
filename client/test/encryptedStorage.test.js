import { createFakeServer, dumpDatabase, makeUser, resetPhone } from "./helpers/fakeSetu.js";
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { db, getAuthRow } from "../src/db/index.js";
import {
  AuthError,
  login,
  logout,
  prepareUnlockedData,
  removeAccountFromDevice,
  unlock,
} from "../src/auth/authService.js";
import { createRecord, listRecords } from "../src/records/recordService.js";
import { runSync } from "../src/sync/syncEngine.js";
import { apiFetch } from "../src/lib/api.js";
import { LockedError, currentSession, isUnlocked, lockSession } from "../src/crypto/keySession.js";
import { isEnvelope } from "../src/crypto/cipher.js";

// The keys end to end, through the real modules and a real (fake-indexeddb)
// Dexie: sign-in, reload and Unlock, a password reset recovered with the
// server's recovery key, a deactivated user, a shared phone, and Remove
// account. The server is a fake behind fetch (helpers/fakeSetu.js).

let server;

beforeEach(async () => {
  await resetPhone();
  server = createFakeServer();
});

function register(user) {
  server.users.set(user.phone, user);
  return user;
}

const ANSWERS = { head_name: "Sunita Patil", phone: "9876543210", village: "वडगाव" };

async function capture(payload = ANSWERS) {
  return createRecord({ formType: "household_survey", formVersion: 1, payload });
}

describe("sign-in and Unlock", () => {
  test("an online sign-in unlocks, and stores the tokens sealed and no password hash", async () => {
    const worker = register(makeUser());
    const { mode } = await login(worker.phone, worker.password);
    assert.equal(mode, "online");
    assert.equal(isUnlocked(), true);

    const row = await getAuthRow();
    assert.ok(isEnvelope(row.accessToken) && isEnvelope(row.refreshToken));
    assert.equal(row.offlineHash, undefined);
    assert.ok(row.offlineVerifier && row.wrappedDek && row.kdf?.salt);
    assert.equal(JSON.stringify(row).includes("access-"), false);
    assert.equal(JSON.stringify(row).includes("refresh-"), false);

    const keyring = await db.keyring.get(worker.id);
    assert.equal(keyring.keyId, row.keyId);
    assert.ok(isEnvelope(keyring.recoveryWrapped));
  });

  test("after a reload nothing reaches the network until Unlock, and a wrong password is counted", async () => {
    const worker = register(makeUser());
    await login(worker.phone, worker.password);
    await capture();
    lockSession("restored"); // what a reload leaves: the stored rows, no key

    const before = server.calls.length;
    await assert.rejects(apiFetch("/api/forms"), LockedError);
    const summary = await runSync();
    assert.equal(summary.locked, true);
    assert.equal(server.calls.length, before, "no request while locked");
    await assert.rejects(listRecords(), LockedError);

    await assert.rejects(unlock("wrong horse"), AuthError);
    assert.equal(isUnlocked(), false);
    assert.equal((await getAuthRow()).failedAttempts, 1);

    await unlock(worker.password);
    assert.equal(isUnlocked(), true);
    assert.equal((await getAuthRow()).failedAttempts, 0);
    const [record] = await listRecords();
    assert.deepEqual(record.payload, ANSWERS);
  });

  test("sign-out drops the key and the tokens", async () => {
    const worker = register(makeUser());
    await login(worker.phone, worker.password);
    await logout();
    assert.equal(isUnlocked(), false);
    const row = await getAuthRow();
    assert.equal(row.accessToken, null);
    assert.equal(row.refreshToken, null);
    assert.ok(server.calls.some((call) => call.path === "/api/auth/logout" && call.body.refreshToken?.startsWith("refresh-")));
  });

  test("offline sign-in with the stored verifier unlocks the same key", async () => {
    const worker = register(makeUser());
    await login(worker.phone, worker.password);
    const keyId = currentSession().keyId;
    await capture();
    await logout();

    globalThis.fetch = async () => {
      throw new TypeError("offline");
    };
    const { mode } = await login(worker.phone, worker.password);
    assert.equal(mode, "offline");
    assert.equal(currentSession().keyId, keyId);
    assert.equal((await listRecords()).length, 1);
  });
});

describe("password reset and recovery", () => {
  test("after an admin reset, signing in online with the new password recovers the data; pending records survive and sync", async () => {
    const worker = register(makeUser());
    await login(worker.phone, worker.password);
    await capture();
    await capture({ ...ANSWERS, head_name: "Rekha Jadhav" });
    lockSession("idle");

    // The admin resets the password. The phone still has the unsynced records,
    // wrapped under a password the worker no longer uses.
    worker.password = "a brand new password";

    await login(worker.phone, worker.password);
    const records = await listRecords();
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((r) => r.payload.head_name).sort(), ["Rekha Jadhav", "Sunita Patil"]);
    assert.ok(records.every((r) => r.syncState === "pending"));

    // The new password now unlocks offline; the old one does not.
    lockSession("idle");
    await assert.rejects(unlock("correct horse"), AuthError);
    await unlock(worker.password);

    const summary = await runSync();
    assert.equal(summary.accepted, 2, JSON.stringify(summary));
    const pushed = server.calls.find((call) => call.path === "/api/sync/push");
    assert.deepEqual(pushed.body.records.map((r) => r.payload.head_name).sort(), ["Rekha Jadhav", "Sunita Patil"]);
    assert.ok((await listRecords()).every((r) => r.syncState === "synced"));
  });

  test("a deactivated user gets no recovery key, so a reset phone stays locked", async () => {
    const worker = register(makeUser());
    await login(worker.phone, worker.password);
    await capture();
    lockSession("idle");

    worker.password = "reset by admin";
    worker.active = false;

    await assert.rejects(login(worker.phone, worker.password), AuthError);
    assert.equal(isUnlocked(), false);
    await assert.rejects(unlock(worker.password), AuthError);
    assert.equal(isUnlocked(), false);

    const { records } = await dumpDatabase();
    assert.ok(isEnvelope(records[0].payload), "the record stays sealed");
  });
});

describe("shared phone", () => {
  test("per-user keys: the next user cannot open another's unsent record, which stays untouched; its owner gets it back", async () => {
    const asha = register(makeUser({ fullName: "Asha Kamble" }));
    const meena = register(makeUser({ fullName: "Meena Shinde" }));

    await login(asha.phone, asha.password);
    const mine = await capture();
    await logout();

    await login(meena.phone, meena.password);
    assert.deepEqual(await listRecords(), [], "Asha's unsent record is not Meena's to read");
    // Meena's sync leaves it alone: not pushed, not rewritten.
    // (shortCode aside: the install-wide counter numbers every unsent record
    // before a push, whoever captured it, as it always has.)
    const withoutCode = (row) => ({ ...row, shortCode: "(any)" });
    const stored = withoutCode(await db.records.get(mine.id));
    const summary = await runSync();
    assert.equal(summary.transportError, null, summary.transportError);
    assert.deepEqual(withoutCode(await db.records.get(mine.id)), stored);
    assert.equal(server.calls.filter((c) => c.path === "/api/sync/push").length, 0);
    // Asha's password wrapping went with her authCache row; her recovery
    // wrapping stayed.
    assert.equal((await getAuthRow()).userId, meena.id);
    assert.ok(await db.keyring.get(asha.id));
    await logout();

    await login(asha.phone, asha.password);
    const [back] = await listRecords();
    assert.equal(back.id, mine.id);
    assert.deepEqual(back.payload, ANSWERS);
  });
});

describe("Remove account", () => {
  test("wipes every wrapped key with the records, and locks", async () => {
    const worker = register(makeUser());
    await login(worker.phone, worker.password);
    await capture();
    await prepareUnlockedData();
    await removeAccountFromDevice();

    assert.equal(isUnlocked(), false);
    const dump = await dumpDatabase();
    for (const [name, rows] of Object.entries(dump)) assert.deepEqual(rows, [], `${name} is empty`);
  });
});
