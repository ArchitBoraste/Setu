import { createFakeServer, makeUser, resetPhone } from "./helpers/fakeSetu.js";
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db/index.js";
import { login, prepareUnlockedData } from "../src/auth/authService.js";
import { createRecord } from "../src/records/recordService.js";
import { runSync } from "../src/sync/syncEngine.js";
import { loadSyncFacts, readSyncHealth } from "../src/sync/syncHealth.js";
import { SYNC_STATE } from "../src/records/syncState.js";
import { SYNC_HEALTH } from "../src/sync/syncStatusRules.js";

// The banner's facts, read from a real (fake-indexeddb) phone, and the health
// a real sync leaves behind: counted from local timestamps, sent nowhere.

let server;
let user;

// Node has navigator.onLine undefined; the banner reads it as the browser does.
Object.defineProperty(globalThis.navigator, "onLine", { value: true, configurable: true });

beforeEach(async () => {
  await resetPhone();
  server = createFakeServer();
  user = makeUser();
  server.users.set(user.phone, user);
  await login(user.phone, user.password);
  await prepareUnlockedData();
});

const capture = (name) =>
  createRecord({ formType: "household_survey", formVersion: 1, payload: { head_name: name } });

describe("loadSyncFacts", () => {
  test("counts this user's unsent records and finds the oldest local edit", async () => {
    const first = await capture("Sunita Patil");
    await capture("Rekha Jadhav");
    await db.records.update(first.id, { localUpdatedAt: 1_000 });
    const facts = await loadSyncFacts(user.id);
    assert.equal(facts.pendingRecords, 2);
    assert.equal(facts.pendingPhotos, 0);
    assert.equal(facts.oldestUnsentAt, 1_000);
  });

  test("refused records are counted apart, and nothing unsent means no age", async () => {
    const { id } = await capture("Sunita Patil");
    await db.records.update(id, { syncState: SYNC_STATE.REJECTED });
    const facts = await loadSyncFacts(user.id);
    assert.equal(facts.pendingRecords, 0);
    assert.equal(facts.rejectedRecords, 1);
    assert.equal(facts.oldestUnsentAt, null);
  });
});

describe("recordSyncHealth after a real sync", () => {
  test("an unreachable server counts failures in a row; a good sync resets them", async () => {
    await capture("Sunita Patil");
    server.offline = true;
    await runSync();
    await runSync();
    let health = await readSyncHealth(user.id);
    assert.equal(health.lastState, SYNC_HEALTH.SERVER_UNREACHABLE);
    assert.equal(health.consecutiveFailures, 2);
    assert.equal(health.lastSuccessAt, null);

    server.offline = false;
    await runSync();
    health = await readSyncHealth(user.id);
    assert.equal(health.lastState, SYNC_HEALTH.OK);
    assert.equal(health.consecutiveFailures, 0);
    assert.ok(Number.isFinite(health.lastSuccessAt));
    assert.equal((await loadSyncFacts(user.id)).pendingRecords, 0);
  });

  test("the health holds a state name, counts and times, and no household data", async () => {
    await capture("Sunita Patil");
    await runSync();
    const row = await db.meta.get(`syncHealth:${user.id}`);
    assert.deepEqual(Object.keys(row.value).sort(), ["consecutiveFailures", "lastAttemptAt", "lastState", "lastSuccessAt"]);
    assert.ok(!JSON.stringify(row).includes("Sunita"));
  });
});
