import { createFakeServer, dumpDatabase, makeUser, remoteRecord, resetPhone, SERVER_TIME } from "./helpers/fakeSetu.js";
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { db } from "../src/db/index.js";
import { login, logout, prepareUnlockedData } from "../src/auth/authService.js";
import {
  createRecord,
  listRecords,
  reviewsFor,
  softDeleteRecord,
  updateRecord,
} from "../src/records/recordService.js";
import { runSync } from "../src/sync/syncEngine.js";
import { PLAIN_FIELDS, SEALED_FIELDS } from "../src/db/sealed.js";
import { isBinaryEnvelope, isEnvelope } from "../src/crypto/cipher.js";
import { cachePhoto, localPhotoBytes, savePhoto } from "../src/photos/photoStore.js";
import { PHOTO_MARKER, binariesIn, containsBytes, fakeCompressed, fakeImageBytes } from "./helpers/fakePhotos.js";
import { getCachedUser } from "../src/auth/authService.js";
import { buildMarkers } from "../src/maps/markerRules.js";
import { deviceSensitiveFields } from "../src/masking/deviceMasking.js";
import { downloadPack } from "../src/maps/packStore.js";
import { saveAreaDirectory } from "../src/maps/packCache.js";
import { fakeScope } from "./helpers/fakeCaches.js";

// NO PLAINTEXT AT REST. Every flow that writes household data — capture, edit,
// delete, a push answered with a conflict, a pulled record, a pulled conflict
// copy, a review, a shared phone changing hands, a supervisor's masked echo,
// a consent purge — runs through the real modules into a real (fake-indexeddb)
// Dexie. Then every table is dumped and searched for strings no stored byte
// may contain.

const SECRETS = [
  "Sunita Patil",
  "9876543210",
  "वडगाव", // Devanagari: the village
  "फोन नंबर तपासा", // Devanagari: a supervisor's remark
  "Rekha Jadhav",
  "Meena Shinde", // a staff name on pulled rows
  "Supervisor Pawar",
  "access-", // token prefixes from the fake server
  "refresh-",
];

let server;
let asha;
let meena;
let pulledConflict;
let dump;
// Photos: one that went up with its record, one still waiting on the phone,
// and a viewed copy from a record whose household then withdrew consent.
let syncedPhoto;
let unsentPhoto;
let withdrawnPhoto;

before(async () => {
  await resetPhone();
  server = createFakeServer();
  asha = makeUser({ fullName: "Asha Kamble" });
  meena = makeUser({ fullName: "Kavita More" });
  for (const user of [asha, meena]) server.users.set(user.phone, user);

  // --- Asha: capture, edit, delete, conflict, pull, review --------------
  await login(asha.phone, asha.password);
  await prepareUnlockedData();

  const kept = await createRecord({
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Sunita Patil", phone: "9876543210", village: "वडगाव" },
  });
  const edited = await createRecord({
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Rekha J", phone: "9876543210", village: "वडगाव" },
  });
  await updateRecord(edited.id, { head_name: "Rekha Jadhav", phone: "9876543210", village: "वडगाव" });
  const deleted = await createRecord({
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Sunita Patil (duplicate)", phone: "9876543210", village: "वडगाव" },
  });
  await softDeleteRecord(deleted.id);
  const photographedId = crypto.randomUUID();
  syncedPhoto = await savePhoto({ recordId: photographedId, fieldKey: "house_photos", compressed: fakeCompressed({ tag: "synced" }) });
  await createRecord({
    id: photographedId,
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Sunita Patil", house_photos: [syncedPhoto] },
  });

  // The server refuses one push with a conflict, answering its own copy.
  server.conflictIds.add(kept.id);
  server.conflictCopies.set(
    kept.id,
    remoteRecord({ id: kept.id, payload: { head_name: "Sunita Patil", phone: "9876543210", village: "वडगाव", members: 6 } })
  );
  // Records another worker captured, and a review of one with a Devanagari remark.
  const pulled = remoteRecord();
  pulledConflict = remoteRecord({ createdByName: "Meena Shinde" });
  server.pullRecords = [pulled];
  server.reviews = [
    {
      recordId: pulled.id,
      reviewId: "rev-1",
      recordVersion: 1,
      decision: "rejected",
      remarks: "फोन नंबर तपासा",
      reviewedById: "s1",
      reviewedByName: "Supervisor Pawar",
      reviewedAt: SERVER_TIME,
    },
  ];
  const first = await runSync();
  assert.equal(first.transportError, null, first.transportError);
  assert.equal(first.conflicts, 1);
  assert.equal(first.received, 1);
  assert.equal(first.reviewsReceived, 1);
  assert.equal(first.photosUploaded, 1);

  // A conflict copy refreshed by a pull: the server's newer version of a row
  // this phone holds in conflict.
  server.pullRecords = [{ ...server.conflictCopies.get(kept.id), version: 2 }];
  await runSync();
  await logout();

  // --- Kavita, same area, same phone: the shared-phone handover ----------
  await login(meena.phone, meena.password);
  await prepareUnlockedData();
  server.pullRecords = [pulled, pulledConflict];
  const handover = await runSync();
  assert.equal(handover.transportError, null, handover.transportError);
  await logout();

  // --- Consent withdrawn for one record: purged, sealed or not ----------
  await login(asha.phone, asha.password);
  await prepareUnlockedData();
  // Her copy of `pulled` is sealed for Kavita now, so her sync re-reads the
  // whole scope (keyRefetchNeeded): the server answers every record in it.
  server.pullRecords = [
    pulled,
    { ...pulledConflict, version: 2, payload: {}, deletedAt: SERVER_TIME, consentWithdrawnAt: SERVER_TIME },
  ];
  withdrawnPhoto = crypto.randomUUID();
  await cachePhoto({
    id: withdrawnPhoto,
    recordId: pulledConflict.id,
    fieldKey: "house_photos",
    variant: "thumb",
    bytes: fakeImageBytes(800, "withdrawn"),
    mime: "image/jpeg",
  });
  const purge = await runSync();
  assert.equal(purge.purged, 1, JSON.stringify(purge));

  // Taken after the last sync: waits on the phone, sealed.
  const laterId = crypto.randomUUID();
  unsentPhoto = await savePhoto({ recordId: laterId, fieldKey: "house_photos", compressed: fakeCompressed({ tag: "unsent" }) });
  await createRecord({
    id: laterId,
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Sunita Patil", house_photos: [unsentPhoto] },
  });

  dump = await dumpDatabase();
});

describe("no plaintext at rest", () => {
  test("no known household string, staff name or token appears in any table", () => {
    const text = JSON.stringify(dump);
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, `"${secret}" found at rest`);
    // The password and the recovery key never reach the phone's storage either.
    assert.equal(text.includes(asha.password), false);
    assert.equal(text.includes(asha.recoveryKey), false);
  });

  test("every field of every stored record and review is either sealed or on the plaintext list", () => {
    for (const table of ["records", "reviews"]) {
      const allowed = new Set([...SEALED_FIELDS[table], ...PLAIN_FIELDS[table]]);
      assert.ok(dump[table].length > 0, `${table} has rows`);
      for (const row of dump[table]) {
        for (const [field, value] of Object.entries(row)) {
          assert.ok(allowed.has(field), `${table}.${field} is on neither list`);
          if (SEALED_FIELDS[table].includes(field) && value !== null) {
            assert.ok(isEnvelope(value), `${table}.${field} is stored sealed`);
          }
        }
      }
    }
  });

  test("the authCache row keeps only non-secret metadata in plaintext", () => {
    const [row] = dump.authCache;
    assert.ok(isEnvelope(row.accessToken) && isEnvelope(row.refreshToken));
    assert.deepEqual(
      Object.keys(row).sort(),
      [
        "accessToken",
        "areaId",
        "areaName",
        "cachedAt",
        "failedAttempts",
        "fullName",
        "kdf",
        "keyId",
        "lockedUntil",
        "offlineVerifier",
        "organizationId",
        "phone",
        "refreshToken",
        "role",
        "sessionActive",
        "userId",
        "wrappedDek",
      ]
    );
  });

  test("and the app still reads everything back after all that", async () => {
    const records = await listRecords();
    const names = records.map((r) => r.payload.head_name).sort();
    assert.ok(names.includes("Rekha Jadhav"));
    assert.ok(names.includes("Sunita Patil"));
    const conflicted = records.find((r) => r.syncState === "conflict");
    assert.equal(conflicted.serverConflict.payload.members, 6);
    const reviews = await reviewsFor(records);
    assert.ok([...reviews.values()].some((review) => review.remarks === "फोन नंबर तपासा"));
  });

  test("each handover re-read the incoming user's whole scope, without the device-id exclusion", () => {
    const pulls = server.calls.filter((call) => call.path === "/api/sync/pull");
    // Kavita's first pull, and Asha's after her return: no since, no deviceId.
    const fullReads = pulls.filter((call) => !call.query.since && !call.query.deviceId);
    assert.ok(pulls.length >= 4);
    assert.ok(fullReads.length >= 2);
    // Every row now on the phone except Asha's own unsent work and conflict is
    // sealed with the key of whoever synced it last; none is lost.
    assert.ok(dump.records.every((row) => typeof row.sealedWith === "string"));
  });

  test("the consent purge deleted the withdrawn record from the phone", async () => {
    assert.equal(await db.records.get(pulledConflict.id), undefined);
  });

  test("no photo byte is stored in the clear: every binary value in every table is searched", () => {
    const marker = new TextEncoder().encode(PHOTO_MARKER);
    // The search finds the marker in a plaintext photo, so "not found" means something.
    assert.equal(containsBytes(fakeImageBytes(200), marker), true);
    const binaries = binariesIn(dump);
    assert.ok(binaries.length >= 4, "the photo files are in the dump");
    for (const bytes of binaries) assert.equal(containsBytes(bytes, marker), false, "photo bytes found at rest");
    assert.equal(JSON.stringify(dump).includes(PHOTO_MARKER), false);
  });

  test("photo metadata is all on the plaintext list; photo files are binary envelopes", () => {
    assert.ok(dump.attachments.length >= 2);
    for (const table of ["attachments", "attachmentBytes"]) {
      const allowed = new Set([...(SEALED_FIELDS[table] ?? []), ...PLAIN_FIELDS[table]]);
      for (const row of dump[table]) {
        for (const field of Object.keys(row)) assert.ok(allowed.has(field), `${table}.${field} is on neither list`);
      }
    }
    for (const row of dump.attachmentBytes) {
      assert.ok(isBinaryEnvelope(row.bytes), `${row.id} ${row.variant} is sealed`);
      assert.equal(typeof row.sealedWith, "string");
    }
  });

  test("the photos open again: the synced one kept as a copy, the unsent one whole", async () => {
    assert.deepEqual(await localPhotoBytes(unsentPhoto, "full"), fakeCompressed({ tag: "unsent" }).full.bytes);
    assert.deepEqual(await localPhotoBytes(syncedPhoto, "thumb"), fakeCompressed({ tag: "synced" }).thumb.bytes);
    assert.equal((await db.attachments.get(syncedPhoto)).state, "cached");
    assert.equal((await db.attachments.get(unsentPhoto)).state, "pending");
  });

  test("the consent purge deleted the withdrawn record's photo, metadata and bytes", async () => {
    assert.equal(await db.attachments.get(withdrawnPhoto), undefined);
    assert.equal(await db.attachmentBytes.where("id").equals(withdrawnPhoto).count(), 0);
  });
});

describe("supervisor masked echo", () => {
  test("the masked payload a push answer carries is stored sealed", async () => {
    await resetPhone();
    server = createFakeServer();
    const supervisor = makeUser({ role: "supervisor", areaId: null, areaName: null });
    server.users.set(supervisor.phone, supervisor);
    await login(supervisor.phone, supervisor.password);

    const record = await createRecord({
      formType: "household_survey",
      formVersion: 1,
      payload: { head_name: "Sunita Patil", phone: "9876543210" },
    });
    // The server answers with the masked echo (server/masking/syncMasking.js).
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (path, init) => {
      const response = await realFetch(path, init);
      if (!String(path).startsWith("/api/sync/push")) return response;
      const body = await response.json();
      body.results = body.results.map((r) => ({ ...r, payload: { head_name: "S•••", phone: "••••••3210" }, maskedFields: ["head_name", "phone"] }));
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    await runSync();
    globalThis.fetch = realFetch;

    const stored = await db.records.get(record.id);
    assert.deepEqual(stored.maskedFields, ["head_name", "phone"]);
    assert.ok(isEnvelope(stored.payload));
    const [opened] = await listRecords();
    assert.deepEqual(opened.payload, { head_name: "S•••", phone: "••••••3210" });
    assert.equal(JSON.stringify(await dumpDatabase()).includes("Sunita Patil"), false);
  });
});

describe("the map writes no coordinates anywhere", () => {
  // A household's location is an answer like any other: sealed in IndexedDB,
  // opened into memory, drawn by Leaflet, and written nowhere else. The map's
  // own storage (Cache Storage: the pack, its metadata, the area list) holds
  // public map data and area names only.
  test("after markers are built and a pack and the area list are stored", async () => {
    await resetPhone();
    server = createFakeServer();
    const worker = makeUser({ fullName: "Asha Kamble" });
    server.users.set(worker.phone, worker);
    await login(worker.phone, worker.password);
    await prepareUnlockedData();

    const location = { lat: 18.4642137, lng: 73.8213459, accuracyM: 8, capturedAt: "2026-12-01T10:00:00.000Z" };
    await createRecord({
      formType: "household_survey",
      formVersion: 2,
      payload: { head_name: "Sunita Patil", householdLocation: location, nextVisit: "2026-12-12" },
    });

    const catalog = [
      {
        formType: "household_survey",
        version: 2,
        fields: [
          { key: "head_name", label: "Head", type: "text" },
          { key: "householdLocation", label: "Location", type: "location" },
          { key: "nextVisit", label: "Next visit", type: "date" },
        ],
        followUpField: "nextVisit",
      },
    ];
    const user = await getCachedUser();
    const { markers } = buildMarkers({
      records: await listRecords(),
      catalog,
      user,
      today: "2026-12-11",
      sensitive: deviceSensitiveFields(catalog),
    });
    assert.equal(markers.length, 1, "the marker is built from the opened record");
    assert.equal(markers[0].lat, location.lat);

    const scope = fakeScope();
    const bbox = { west: 73.8, south: 18.44, east: 73.88, north: 18.49 };
    await saveAreaDirectory(
      { organizationId: user.organizationId, areas: [{ areaId: user.areaId, areaName: "वडगाव", bbox, pack: null }] },
      scope
    );
    const pack = new Uint8Array(4096);
    pack.set(new TextEncoder().encode("PMTiles"), 0);
    pack[7] = 3;
    await downloadPack({
      area: { areaId: user.areaId, areaName: "वडगाव", bbox, pack: { bytes: pack.length, version: "v1", bounds: bbox } },
      scope,
      fetchPack: async () => new Response(pack, { headers: { "Content-Length": String(pack.length), ETag: '"v1"' } }),
    });

    const coordinates = ["18.4642", "73.8213", "4642137", "8213459"];
    const stored = JSON.stringify(await dumpDatabase());
    for (const text of [...coordinates, "Sunita Patil"]) {
      assert.equal(stored.includes(text), false, `"${text}" found in IndexedDB`);
    }
    const cached = scope.caches.everything();
    assert.ok(cached.length >= 3, "pack, metadata and area list stored");
    for (const { href, bytes } of cached) {
      const text = `${href}\n${new TextDecoder().decode(bytes)}`;
      for (const coordinate of coordinates) {
        assert.equal(text.includes(coordinate), false, `"${coordinate}" found in ${href}`);
      }
      assert.equal(text.includes("Sunita Patil"), false, href);
    }
  });
});
