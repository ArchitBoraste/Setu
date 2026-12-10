import { createFakeServer, makeUser, resetPhone } from "./helpers/fakeSetu.js";
import { fakeCompressed } from "./helpers/fakePhotos.js";
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { db } from "../src/db/index.js";
import { login, prepareUnlockedData } from "../src/auth/authService.js";
import { createRecord, listRecords } from "../src/records/recordService.js";
import { runSync } from "../src/sync/syncEngine.js";
import { PHOTO_STATE, savePhoto } from "../src/photos/photoStore.js";

// Photos go up before the record that names them, a record never goes before
// its photos are complete, an interrupted upload resumes from the server's
// count, and a push answered "retry" (the server lacks a photo the phone
// thought it had sent) uploads it again and sends the record again, in the
// same sync. All through the real sync engine, against the fake server.

let server;

beforeEach(async () => {
  await resetPhone();
  server = createFakeServer();
  const user = makeUser();
  server.users.set(user.phone, user);
  await login(user.phone, user.password);
  await prepareUnlockedData();
});

/** A record with `count` photos taken for it, saved, waiting to sync. */
async function captureWithPhotos(count, { fullSize = 3000, thumbSize = 600 } = {}) {
  const recordId = crypto.randomUUID();
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(await savePhoto({ recordId, fieldKey: "house_photos", compressed: fakeCompressed({ fullSize, thumbSize, tag: i }) }));
  }
  await createRecord({
    id: recordId,
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Sunita Patil", house_photos: count > 0 ? ids : null },
  });
  return { recordId, ids };
}

const callIndex = (predicate) => server.calls.findIndex(predicate);
const lastCallIndex = (predicate) => server.calls.findLastIndex(predicate);
const isPush = (call) => call.path === "/api/sync/push";
const isComplete = (id) => (call) => call.path === `/api/attachments/${id}/complete`;
const chunkCalls = (id) =>
  server.calls.filter((call) => call.method === "PUT" && call.path.startsWith(`/api/attachments/${id}/`)).map((call) => call.path.split("/").slice(4).join("/"));

describe("photos before records", () => {
  test("both photos are uploaded whole, then the record is pushed and accepted", async () => {
    const { recordId, ids } = await captureWithPhotos(2);
    const summary = await runSync();
    assert.equal(summary.transportError, null, summary.transportError);
    assert.equal(summary.photosUploaded, 2);
    assert.equal(summary.accepted, 1);

    const push = callIndex(isPush);
    for (const id of ids) {
      assert.equal(server.attachments.get(id).status, "complete");
      assert.ok(lastCallIndex(isComplete(id)) < push, "photo completed before the push");
    }
    const pushed = server.calls[push].body.records.find((wire) => wire.id === recordId);
    assert.deepEqual(pushed.payload.house_photos, ids);
  });

  test("once accepted, the photos are copies of the server's: still on the phone, now evictable", async () => {
    const { recordId, ids } = await captureWithPhotos(1);
    await runSync();
    const [record] = await listRecords();
    assert.equal(record.id, recordId);
    assert.equal(record.syncState, "synced");
    const meta = await db.attachments.get(ids[0]);
    assert.equal(meta.state, PHOTO_STATE.CACHED);
    assert.equal(await db.attachmentBytes.where("id").equals(ids[0]).count(), 2);
  });

  test("the bytes the server joined are exactly the bytes taken", async () => {
    const { ids } = await captureWithPhotos(1, { fullSize: 5000 });
    await runSync();
    const expected = fakeCompressed({ fullSize: 5000, tag: 0 });
    assert.deepEqual(new Uint8Array(server.attachments.get(ids[0]).files.full), expected.full.bytes);
    assert.deepEqual(new Uint8Array(server.attachments.get(ids[0]).files.thumb), expected.thumb.bytes);
  });
});

describe("an interrupted upload", () => {
  test("the record waits, and the next sync sends only the missing chunks, then the record", async () => {
    // 5000 bytes in 1 KiB chunks: 5 for the full image, 1 for the thumbnail.
    const { recordId, ids } = await captureWithPhotos(1, { fullSize: 5000 });
    server.offlineAfterChunks = 2; // the connection drops after two chunks

    const first = await runSync();
    assert.ok(first.transportError, "the sync reports it could not reach the server");
    assert.equal(server.calls.some(isPush), false, "no push while a photo is unfinished");
    assert.equal((await listRecords())[0].syncState, "pending");
    assert.equal((await db.attachments.get(ids[0])).state, PHOTO_STATE.PENDING);
    assert.deepEqual([...server.attachments.get(ids[0]).chunks.full.keys()], [0, 1]);

    // Back online, as a new page load would be: nothing about progress is
    // trusted from the phone; init answers what the server holds.
    server.offline = false;
    server.offlineAfterChunks = null;
    server.calls = [];
    const second = await runSync();
    assert.equal(second.transportError, null, second.transportError);
    assert.deepEqual(chunkCalls(ids[0]), ["full/chunks/2", "full/chunks/3", "full/chunks/4", "thumb/chunks/0"]);
    assert.equal(second.accepted, 1);
    assert.ok(server.records.has(recordId));
  });

  test("a chunk damaged on the way is sent again in the same sync", async () => {
    const { recordId } = await captureWithPhotos(1, { fullSize: 3000 });
    server.refuseNext.add("chunkHash");
    const summary = await runSync();
    assert.equal(summary.photoError, null);
    assert.equal(summary.accepted, 1);
    assert.ok(server.records.has(recordId));
  });
});

describe("the retry outcome", () => {
  test("a record naming a photo the server lacks is answered retry; the photo goes up and the record again", async () => {
    const { recordId, ids } = await captureWithPhotos(1);
    // The phone believes the photo is up (say the server swept it after a
    // day unfinished, or lost it); the first push names a photo it lacks.
    await db.attachments.update(ids[0], { state: PHOTO_STATE.UPLOADED });

    const summary = await runSync();
    assert.equal(summary.transportError, null, summary.transportError);
    assert.equal(summary.photoRetries, 1);
    assert.equal(summary.accepted, 1);

    const pushes = server.calls.filter(isPush);
    assert.equal(pushes.length, 2, "pushed, answered retry, pushed again");
    const firstPush = callIndex(isPush);
    const secondPush = lastCallIndex(isPush);
    const completed = lastCallIndex(isComplete(ids[0]));
    assert.ok(firstPush < completed && completed < secondPush, "uploaded between the two pushes");
    assert.ok(server.records.has(recordId));
    assert.equal((await listRecords())[0].syncState, "synced");
  });

  test("a photo the phone no longer holds leaves the record pending, saying to retake it", async () => {
    const { recordId, ids } = await captureWithPhotos(1);
    await db.attachments.update(ids[0], { state: PHOTO_STATE.UPLOADED });
    await db.attachmentBytes.where("id").equals(ids[0]).delete();
    await db.attachments.update(ids[0], { hasFull: false, hasThumb: false });

    const summary = await runSync();
    assert.equal(summary.accepted, 0);
    assert.equal(server.records.has(recordId), false);
    const [record] = await listRecords();
    assert.equal(record.syncState, "pending");
    assert.equal(record.syncError.reason, "photo");
    assert.match(record.syncError.message, /no longer on this phone/);
  });
});

describe("refusals", () => {
  test("a photo the server will never take holds its record, with the reason on the row", async () => {
    const { recordId, ids } = await captureWithPhotos(1);
    server.refuseNext.add("notAnImage");
    const summary = await runSync();
    assert.equal(summary.photosFailed, 1);
    assert.equal(summary.photosWaiting, 1);
    assert.equal(server.calls.some(isPush), false);
    assert.equal((await db.attachments.get(ids[0])).error, "not_an_image");
    const [record] = await listRecords();
    assert.equal(record.id, recordId);
    assert.equal(record.syncState, "pending");
    assert.match(record.syncError.message, /could not be read as an image/);
  });

  test("a rate limit pauses photo uploads, but a record without photos still goes", async () => {
    const withPhotos = await captureWithPhotos(1);
    const without = await captureWithPhotos(0);
    server.refuseNext.add("rateLimited");
    const summary = await runSync();
    assert.ok(summary.photoError);
    assert.equal(server.records.has(without.recordId), true);
    assert.equal(server.records.has(withPhotos.recordId), false);

    // Next sync: the limit has passed, and the held record goes.
    const next = await runSync();
    assert.equal(next.accepted, 1);
    assert.equal(server.records.has(withPhotos.recordId), true);
  });
});
