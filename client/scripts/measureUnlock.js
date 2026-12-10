// Unlock + decrypt time for a phone holding N sealed records, in Node.
//
//   node scripts/measureUnlock.js            (from client/)
//
// Runs the real modules (authService, db/sealed.js, the cipher) on
// fake-indexeddb, the same harness as the tests. Node's WebCrypto stands in
// for the browser's; fake-indexeddb is a JavaScript IndexedDB, slower than a
// browser's, so the "read rows" column overstates what a phone pays there,
// and the "decrypt" column is the one to read for the crypto cost.

import { createFakeServer, makeUser, resetPhone, ORG, AREA, SERVER_TIME } from "../test/helpers/fakeSetu.js";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { db } from "../src/db/index.js";
import { login, unlock, prepareUnlockedData } from "../src/auth/authService.js";
import { openRecords, sealRecord } from "../src/db/sealed.js";
import { currentSession, lockSession } from "../src/crypto/keySession.js";

const SIZES = [1_000, 10_000];

function record(i, userId) {
  return {
    id: crypto.randomUUID(),
    organizationId: ORG,
    createdBy: userId,
    createdByName: "Asha Kamble",
    updatedByName: "Asha Kamble",
    lastEditedBy: userId,
    areaId: AREA,
    deviceId: "d",
    formType: "household_survey",
    formVersion: 1,
    // About the size of a household survey answer set.
    payload: {
      head_name: `Sunita Patil ${i}`,
      phone: "9876543210",
      village: "वडगाव",
      members: 5,
      has_toilet: true,
      water_source: "tap",
      follow_up: "2026-12-24",
      location: { lat: 18.52, lng: 73.85, accuracy: 12 },
      notes: "Visited in the morning; next visit after harvest.",
    },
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
  };
}

const ms = (start) => Math.round(performance.now() - start);

const rows = [];
for (const n of SIZES) {
  await resetPhone();
  const server = createFakeServer();
  const user = makeUser();
  server.users.set(user.phone, user);
  await login(user.phone, user.password);

  let t = performance.now();
  const sealed = await Promise.all(Array.from({ length: n }, (_, i) => sealRecord(record(i, user.id))));
  const sealMs = ms(t);
  await db.records.bulkPut(sealed);
  await prepareUnlockedData(); // marks the (empty) migration done
  lockSession("measure");

  t = performance.now();
  await unlock(user.password);
  const unlockMs = ms(t);

  t = performance.now();
  const prepared = await prepareUnlockedData();
  const prepareMs = ms(t);

  // The decrypt alone: rows already in memory, cache emptied.
  const stored = await db.records.toArray();
  currentSession().cache.clear();
  t = performance.now();
  const opened = await openRecords(stored);
  const decryptMs = ms(t);
  if (opened.length !== n) throw new Error(`opened ${opened.length} of ${n}`);

  // Read back from the warm cache, as the list does.
  t = performance.now();
  await openRecords(stored);
  const cachedMs = ms(t);

  rows.push({ records: n, sealAll: sealMs, unlockPbkdf2: unlockMs, readAndDecrypt: prepareMs, decryptOnly: decryptMs, fromCache: cachedMs, warmed: prepared.records });
  lockSession("measure");
}

console.log(`Node ${process.version}, PBKDF2-SHA-256 600,000 iterations, AES-GCM-256, fake-indexeddb`);
console.table(rows);
