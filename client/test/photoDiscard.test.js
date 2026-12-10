import { createFakeServer, makeUser, resetPhone } from "./helpers/fakeSetu.js";
import { fakeCompressed } from "./helpers/fakePhotos.js";
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { db } from "../src/db/index.js";
import { login, prepareUnlockedData } from "../src/auth/authService.js";
import { createRecord, updateRecord } from "../src/records/recordService.js";
import { runSync } from "../src/sync/syncEngine.js";
import { ORPHAN_AFTER_MS, discardUnsavedPhotos, savePhoto, sweepOrphanPhotos } from "../src/photos/photoStore.js";

// The record id is minted when the form opens, and a photo is stored the
// moment it is taken. So a form left without saving must take its photos with
// it: Cancel, consent refused, a photo removed or retaken before Save, another
// record opened, the screen unmounted (CaptureScreen calls
// discardUnsavedPhotos on each). Whatever slips past (a tab closed, a discard
// that failed) the sync's sweep deletes after a day. No orphans either way.

let user;

beforeEach(async () => {
  await resetPhone();
  const server = createFakeServer();
  user = makeUser();
  server.users.set(user.phone, user);
  await login(user.phone, user.password);
  await prepareUnlockedData();
});

const take = (recordId, tag = "") =>
  savePhoto({ recordId, fieldKey: "house_photos", compressed: fakeCompressed({ tag }) });

async function held(id) {
  return { meta: Boolean(await db.attachments.get(id)), files: await db.attachmentBytes.where("id").equals(id).count() };
}
const GONE = { meta: false, files: 0 };
const KEPT = { meta: true, files: 2 };

const save = (recordId, ids) =>
  createRecord({ id: recordId, formType: "household_survey", formVersion: 1, payload: { head_name: "Sunita Patil", house_photos: ids } });

describe("discardUnsavedPhotos: leaving a form", () => {
  test("a NEW form cancelled after two photos: both photos and their bytes are gone", async () => {
    const recordId = crypto.randomUUID();
    const a = await take(recordId, "a");
    const b = await take(recordId, "b");
    assert.deepEqual(await held(a), KEPT);

    assert.equal(await discardUnsavedPhotos(recordId), 2);
    assert.deepEqual(await held(a), GONE);
    assert.deepEqual(await held(b), GONE);
    assert.equal(await db.attachments.count(), 0);
    assert.equal(await db.attachmentBytes.count(), 0);
  });

  test("a saved form keeps the photos it names; one removed or retaken before Save goes", async () => {
    const recordId = crypto.randomUUID();
    const retakenAway = await take(recordId, "old");
    const kept = await take(recordId, "new");
    await save(recordId, [kept]);

    assert.equal(await discardUnsavedPhotos(recordId), 1);
    assert.deepEqual(await held(kept), KEPT);
    assert.deepEqual(await held(retakenAway), GONE);
  });

  test("an EDIT cancelled: the photo added in it goes, the record's own stay", async () => {
    const recordId = crypto.randomUUID();
    const original = await take(recordId, "orig");
    await save(recordId, [original]);

    const added = await take(recordId, "added"); // edit opened, photo taken, then Cancel
    await discardUnsavedPhotos(recordId);
    assert.deepEqual(await held(original), KEPT);
    assert.deepEqual(await held(added), GONE);
  });

  test("an EDIT saved without a photo the record had: that photo goes once the edit is saved", async () => {
    const recordId = crypto.randomUUID();
    const a = await take(recordId, "a");
    const b = await take(recordId, "b");
    await save(recordId, [a, b]);
    await updateRecord(recordId, { head_name: "Sunita Patil", house_photos: [b] });

    await discardUnsavedPhotos(recordId);
    assert.deepEqual(await held(a), GONE);
    assert.deepEqual(await held(b), KEPT);
  });

  test("photos another user took on this phone are never this user's to discard", async () => {
    const recordId = crypto.randomUUID();
    const theirs = await take(recordId);
    await db.attachments.update(theirs, { ownerId: crypto.randomUUID() });
    assert.equal(await discardUnsavedPhotos(recordId), 0);
    assert.deepEqual(await held(theirs), KEPT);
  });
});

describe("sweepOrphanPhotos: what a closed tab left behind", () => {
  const dayLater = () => Date.now() + ORPHAN_AFTER_MS + 60_000;

  test("a photo whose record was never saved goes after a day, not before", async () => {
    const orphan = await take(crypto.randomUUID());
    assert.equal(await sweepOrphanPhotos(user.id, Date.now() + 60_000), 0);
    assert.deepEqual(await held(orphan), KEPT);
    assert.equal(await sweepOrphanPhotos(user.id, dayLater()), 1);
    assert.deepEqual(await held(orphan), GONE);
  });

  test("a photo an edit added and never saved goes; the photos the record names stay", async () => {
    const recordId = crypto.randomUUID();
    const named = await take(recordId, "named");
    await save(recordId, [named]);
    const stray = await take(recordId, "stray");

    assert.equal(await sweepOrphanPhotos(user.id, dayLater()), 1);
    assert.deepEqual(await held(named), KEPT);
    assert.deepEqual(await held(stray), GONE);
  });

  test("every sync sweeps, even one with nothing to send", async () => {
    const orphan = await take(crypto.randomUUID());
    await db.attachments.update(orphan, { createdAt: Date.now() - ORPHAN_AFTER_MS - 60_000 });
    const summary = await runSync();
    assert.equal(summary.attempted, 0);
    assert.deepEqual(await held(orphan), GONE);
  });
});
