import { createFakeServer, makeUser, resetPhone } from "./helpers/fakeSetu.js";
import { fakeCompressed, fakeImageBytes } from "./helpers/fakePhotos.js";
import { before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { db } from "../src/db/index.js";
import { login, prepareUnlockedData } from "../src/auth/authService.js";
import {
  PHOTO_CACHE_BYTES,
  evictionPlan,
  heldBytes,
  isPhotoList,
  photoIdsIn,
} from "../src/photos/photoRules.js";
import {
  PHOTO_STATE,
  cachePhoto,
  enforcePhotoCacheCap,
  localPhotoBytes,
  savePhoto,
} from "../src/photos/photoStore.js";

// Viewed photos are kept on the phone, sealed, under a size cap, and the least
// recently viewed go first. Photos still waiting to upload are the only copy
// there is and are never evicted.

const id = () => crypto.randomUUID();
const row = (state, bytes, lastViewedAt, extra = {}) => ({
  id: extra.id ?? id(),
  state,
  hasFull: true,
  fullSize: bytes,
  hasThumb: false,
  thumbSize: 0,
  lastViewedAt,
  ...extra,
});

describe("evictionPlan (pure)", () => {
  test("under the cap, nothing goes", () => {
    assert.deepEqual(evictionPlan([row("cached", 100, 1), row("cached", 100, 2)], 1000), []);
  });

  test("over the cap, the least recently viewed go first until it fits", () => {
    const oldest = row("cached", 400, 1);
    const middle = row("cached", 400, 2);
    const newest = row("cached", 400, 3);
    assert.deepEqual(evictionPlan([newest, oldest, middle], 900), [oldest.id]);
    assert.deepEqual(evictionPlan([newest, oldest, middle], 500), [oldest.id, middle.id]);
  });

  test("pending and uploaded photos are never chosen, nor counted against the cap", () => {
    const pending = row("pending", 10_000, 0);
    const uploaded = row("uploaded", 10_000, 0);
    const cached = row("cached", 400, 5);
    assert.deepEqual(evictionPlan([pending, uploaded, cached], 500), []);
    assert.deepEqual(evictionPlan([pending, uploaded, cached], 100), [cached.id]);
  });

  test("both files count; a file not held counts nothing", () => {
    assert.equal(heldBytes({ hasFull: true, fullSize: 300, hasThumb: true, thumbSize: 20 }), 320);
    assert.equal(heldBytes({ hasFull: false, fullSize: 300, hasThumb: true, thumbSize: 20 }), 20);
  });

  test("the cap is 50 MB", () => {
    assert.equal(PHOTO_CACHE_BYTES, 50 * 1024 * 1024);
  });
});

describe("photo answers (pure)", () => {
  test("isPhotoList: a non-empty list of lower-case ids, nothing else", () => {
    const a = id();
    assert.equal(isPhotoList([a]), true);
    assert.equal(isPhotoList([]), false);
    assert.equal(isPhotoList("2 photos •••"), false);
    assert.equal(isPhotoList([a.toUpperCase()]), false);
  });

  test("photoIdsIn finds every photo in any field, and nothing that is not one", () => {
    const [a, b] = [id(), id()];
    const ids = photoIdsIn({ house: [a], card: [b, a], name: "Sunita", tags: ["x"], n: 3 });
    assert.deepEqual([...ids].sort(), [a, b].sort());
    assert.equal(photoIdsIn(null).size, 0);
  });
});

describe("the sealed cache in IndexedDB", () => {
  before(async () => {
    await resetPhone();
    const server = createFakeServer();
    const user = makeUser();
    server.users.set(user.phone, user);
    await login(user.phone, user.password);
    await prepareUnlockedData();
  });

  beforeEach(async () => {
    await db.attachments.clear();
    await db.attachmentBytes.clear();
  });

  async function cached(bytes, lastViewedAt) {
    const photoId = id();
    await cachePhoto({ id: photoId, recordId: id(), fieldKey: "house", variant: "full", bytes: fakeImageBytes(bytes), mime: "image/jpeg" });
    await db.attachments.update(photoId, { lastViewedAt });
    return photoId;
  }

  test("a fetched photo is kept as a cached copy, sealed, and opens again", async () => {
    const photoId = await cached(2000, 1);
    const meta = await db.attachments.get(photoId);
    assert.equal(meta.state, PHOTO_STATE.CACHED);
    assert.equal(meta.fullSize, 2000);
    const stored = await db.attachmentBytes.get([photoId, "full"]);
    assert.ok(stored.bytes.bin instanceof ArrayBuffer);
    assert.deepEqual(await localPhotoBytes(photoId, "full"), fakeImageBytes(2000));
  });

  test("over the cap, the least recently viewed are evicted, metadata and bytes together", async () => {
    const a = await cached(1000, 100);
    const b = await cached(1000, 200);
    const c = await cached(1000, 300);
    await enforcePhotoCacheCap(2500);
    assert.equal(await db.attachments.get(a), undefined);
    assert.equal(await db.attachmentBytes.where("id").equals(a).count(), 0);
    assert.ok(await db.attachments.get(b));
    assert.ok(await db.attachments.get(c));
  });

  test("viewing a photo moves it to the back of the queue", async () => {
    const a = await cached(1000, 100);
    const b = await cached(1000, 200);
    await localPhotoBytes(a, "full"); // viewed now, long after b
    await enforcePhotoCacheCap(1500);
    assert.ok(await db.attachments.get(a));
    assert.equal(await db.attachments.get(b), undefined);
  });

  test("a photo taken on this phone and not yet uploaded survives any cap", async () => {
    const taken = await savePhoto({ recordId: id(), fieldKey: "house", compressed: fakeCompressed({ fullSize: 5000 }) });
    await db.attachments.update(taken, { lastViewedAt: 0 });
    const viewed = await cached(1000, 100);
    await enforcePhotoCacheCap(10);
    assert.equal((await db.attachments.get(taken)).state, PHOTO_STATE.PENDING);
    assert.equal(await db.attachmentBytes.where("id").equals(taken).count(), 2);
    assert.equal(await db.attachments.get(viewed), undefined);
  });

  test("a fetched copy never replaces a photo this phone took and has not finished with", async () => {
    const taken = await savePhoto({ recordId: id(), fieldKey: "house", compressed: fakeCompressed({ fullSize: 3000 }) });
    await cachePhoto({ id: taken, recordId: id(), fieldKey: "house", variant: "full", bytes: fakeImageBytes(10, "X"), mime: "image/jpeg" });
    assert.equal((await db.attachments.get(taken)).state, PHOTO_STATE.PENDING);
    assert.equal((await localPhotoBytes(taken, "full")).length, 3000);
  });
});
