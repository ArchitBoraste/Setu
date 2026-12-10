import Dexie from "dexie";
import { db } from "../db/index.js";
import { getCachedUser } from "../auth/authService.js";
import { newUuid } from "../lib/uuid.js";
import { isReadable, openPhotoFile, openRecord, sealPhotoFile } from "../db/sealed.js";
import { PHOTO_CACHE_BYTES, evictionPlan, photoIdsIn } from "./photoRules.js";

// Photos in IndexedDB. No network code here: taking a photo writes it to the
// phone, the sync uploads it (sync/photoUpload.js), and viewing reads it from
// here first (photoFetch.js).
//
// Two tables (db/index.js, version 12): `attachments` holds plaintext metadata,
// `attachmentBytes` the files, sealed with the signed-in user's data key. A
// record's payload holds only the photo ids.

export const PHOTO_STATE = Object.freeze({
  PENDING: "pending",
  UPLOADED: "uploaded",
  CACHED: "cached",
});

/** Saving a photo failed. The record is never affected; only the photo is not added. */
export class PhotoStorageError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "PhotoStorageError";
  }
}

function isQuotaError(error) {
  return [error, error?.inner, error?.cause].some(
    (e) => e?.name === "QuotaExceededError" || e?.name === "NS_ERROR_DOM_QUOTA_REACHED"
  );
}

const QUOTA_MESSAGE =
  "This phone is out of storage space for Setu. The photo was not saved; the rest of the " +
  "form is still here. Free some space on the phone (or sync, so uploaded photos can be " +
  "cleared), then take the photo again.";

const tables = () => [db.attachments, db.attachmentBytes];

/**
 * Stores a photo just taken, sealed, and returns its id. The form adds the id
 * to its answer only once this resolves, so a failure leaves the answer as it
 * was.
 *
 * @param {object} args
 * @param {string} args.recordId   the record the form is for (new or edited)
 * @param {string} args.fieldKey
 * @param {object} args.compressed compressPhoto()'s { full, thumb }
 */
export async function savePhoto({ recordId, fieldKey, compressed }) {
  const user = await getCachedUser();
  if (!user) throw new PhotoStorageError("Sign in before taking photos.");
  const id = newUuid();
  const { full, thumb } = compressed;
  try {
    // Sealed before the transaction opens, both files in parallel.
    const [fullRow, thumbRow] = await Promise.all([
      sealPhotoFile(id, "full", full.bytes),
      sealPhotoFile(id, "thumb", thumb.bytes),
    ]);
    const now = Date.now();
    await db.transaction("rw", tables(), async () => {
      await db.attachmentBytes.bulkPut([fullRow, thumbRow]);
      await db.attachments.put({
        id,
        recordId,
        fieldKey,
        ownerId: user.userId,
        state: PHOTO_STATE.PENDING,
        mime: full.mime,
        fullSize: full.bytes.length,
        thumbSize: thumb.bytes.length,
        hasFull: true,
        hasThumb: true,
        progress: { full: 0, thumb: 0 },
        error: null,
        createdAt: now,
        lastViewedAt: now,
        sealedWith: fullRow.sealedWith,
      });
    });
  } catch (error) {
    if (isQuotaError(error)) throw new PhotoStorageError(QUOTA_MESSAGE, { cause: error });
    throw new PhotoStorageError("The photo could not be saved on this phone. Try again.", { cause: error });
  }
  return id;
}

/** The metadata row of a photo, or undefined. */
export function photoInfo(id) {
  return db.attachments.get(id);
}

/**
 * One file of a photo from this phone, opened, or null when the phone does
 * not hold it (or this user cannot open it). Notes the view for the size cap.
 */
export async function localPhotoBytes(id, variant) {
  const row = await db.attachmentBytes.get([id, variant]);
  const bytes = await openPhotoFile(row);
  if (bytes) {
    // A view of a cached photo moves it to the back of the eviction queue.
    await db.attachments.update(id, { lastViewedAt: Date.now() }).catch(() => {});
  }
  return bytes;
}

/**
 * Keeps a copy of a photo fetched from the server, sealed, for viewing
 * offline later. Never replaces a photo this phone took and has not finished
 * with; a copy sealed for another user is replaced, because it is only ever a
 * copy of the server's. Then trims the cache to its cap.
 */
export async function cachePhoto({ id, recordId, fieldKey, variant, bytes, mime }) {
  const sealed = await sealPhotoFile(id, variant, bytes);
  try {
    await db.transaction("rw", tables(), async () => {
      const current = await db.attachments.get(id);
      if (current && current.state !== PHOTO_STATE.CACHED) return;
      const mine = current && isReadable(current);
      const now = Date.now();
      const base = mine
        ? current
        : {
            id,
            recordId,
            fieldKey,
            ownerId: null,
            state: PHOTO_STATE.CACHED,
            mime,
            fullSize: 0,
            thumbSize: 0,
            hasFull: false,
            hasThumb: false,
            progress: null,
            error: null,
            createdAt: now,
          };
      if (!mine) await db.attachmentBytes.where("id").equals(id).delete();
      await db.attachmentBytes.put(sealed);
      await db.attachments.put({
        ...base,
        ...(variant === "full" ? { hasFull: true, fullSize: bytes.length } : { hasThumb: true, thumbSize: bytes.length }),
        lastViewedAt: now,
        sealedWith: sealed.sealedWith,
      });
    });
  } catch (error) {
    // A copy that could not be kept is only a copy: the photo is still shown.
    if (!isQuotaError(error)) throw error;
    console.warn("[photos] cache full; photo shown but not kept", id);
    return;
  }
  await enforcePhotoCacheCap();
}

/** Evicts the least recently viewed cached photos until the cache fits. */
export async function enforcePhotoCacheCap(capBytes = PHOTO_CACHE_BYTES) {
  await db.transaction("rw", tables(), async () => {
    const cached = await db.attachments.where("[state+lastViewedAt]").between(
      [PHOTO_STATE.CACHED, Dexie.minKey],
      [PHOTO_STATE.CACHED, Dexie.maxKey]
    ).toArray();
    const evict = evictionPlan(cached, capBytes);
    if (evict.length === 0) return;
    await db.attachments.bulkDelete(evict);
    await db.attachmentBytes.where("id").anyOf(evict).delete();
  });
}

/**
 * The ids a stored record names, or null when this user cannot open the row
 * (a row sealed for someone else names photos that are theirs to keep).
 */
async function referencedBy(recordId) {
  const row = await db.records.get(recordId);
  if (!row) return new Set();
  const opened = await openRecord(row);
  return opened ? photoIdsIn(opened.payload) : null;
}

/**
 * Deletes this user's photos of one record that no saved version names: taken
 * for a form that was then cancelled, or removed or retaken before saving.
 * Called after every save and every cancel of the form. Photos the stored row
 * names are kept, whatever their state.
 */
export async function discardUnsavedPhotos(recordId) {
  const user = await getCachedUser();
  if (!user || !recordId) return 0;
  const keep = await referencedBy(recordId);
  if (keep === null) return 0;
  return db.transaction("rw", tables(), async () => {
    const rows = await db.attachments.where("recordId").equals(recordId).toArray();
    const drop = rows
      .filter((row) => row.state === PHOTO_STATE.PENDING && row.ownerId === user.userId && !keep.has(row.id))
      .map((row) => row.id);
    await db.attachments.bulkDelete(drop);
    if (drop.length > 0) await db.attachmentBytes.where("id").anyOf(drop).delete();
    return drop.length;
  });
}

// A form left without Save or Cancel (a tab closed, the app locked, a discard
// that failed): its photos have no record, or a record that does not name
// them. A day is long enough that no form still on screen is affected.
export const ORPHAN_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes this user's unsent photos, a day old or more, that no stored
 * version of their record names: the record was never saved, or the saved
 * version left them out. A record this user cannot open keeps its photos
 * (they may be named in a change sealed for someone else).
 */
export async function sweepOrphanPhotos(userId, now = Date.now()) {
  const rows = await db.attachments
    .where("[ownerId+state]")
    .equals([userId, PHOTO_STATE.PENDING])
    .filter((row) => now - (row.createdAt ?? 0) > ORPHAN_AFTER_MS)
    .toArray();
  if (rows.length === 0) return 0;

  // Opened outside the transaction: crypto would let it commit early. Each
  // record is read as { version, ids }: version null when there is no record.
  const named = new Map();
  for (const recordId of new Set(rows.map((row) => row.recordId))) {
    const stored = await db.records.get(recordId);
    const ids = stored ? await referencedBy(recordId) : new Set();
    named.set(recordId, ids === null ? null : { version: stored?.version ?? null, ids });
  }
  return db.transaction("rw", db.records, ...tables(), async () => {
    const drop = [];
    for (const row of rows) {
      const read = named.get(row.recordId);
      if (read === null || read.ids.has(row.id)) continue;
      // Saved or edited since it was read: what it names now is unknown here,
      // so the photo waits for the next sweep.
      const stored = await db.records.get(row.recordId);
      if ((stored?.version ?? null) !== read.version) continue;
      drop.push(row.id);
    }
    await db.attachments.bulkDelete(drop);
    if (drop.length > 0) await db.attachmentBytes.where("id").anyOf(drop).delete();
    return drop.length;
  });
}

/**
 * After the server accepted a record: its photos it names are copies of the
 * server's from now on (evictable), and photos of it this phone still holds
 * that the accepted version does not name go. That includes photos on a
 * sensitive question of a supervisor's or admin's own capture: their echo is
 * masked, names no photo, and their phone must not keep what its sync would
 * never have sent it. Inside the caller's transaction.
 */
export async function settlePhotosOfAccepted(recordId, acceptedPayload) {
  const keep = photoIdsIn(acceptedPayload);
  const rows = await db.attachments.where("recordId").equals(recordId).toArray();
  const drop = [];
  for (const row of rows) {
    if (keep.has(row.id)) {
      if (row.state === PHOTO_STATE.UPLOADED) await db.attachments.update(row.id, { state: PHOTO_STATE.CACHED });
    } else if (row.state !== PHOTO_STATE.PENDING) {
      drop.push(row.id);
    }
  }
  await db.attachments.bulkDelete(drop);
  if (drop.length > 0) await db.attachmentBytes.where("id").anyOf(drop).delete();
}

/**
 * Every photo of these records, whatever its state, owner or key. The
 * consent purge, inside its transaction.
 */
export async function deletePhotosOfRecords(recordIds) {
  const ids = (await db.attachments.where("recordId").anyOf([...recordIds]).primaryKeys()) ?? [];
  if (ids.length === 0) return 0;
  await db.attachments.bulkDelete(ids);
  await db.attachmentBytes.where("id").anyOf(ids).delete();
  return ids.length;
}

/** The photos this user took that still have to go up, for these records. */
export async function pendingPhotosOf(userId, recordIds) {
  const wanted = new Set(recordIds);
  const [pending, uploaded] = await Promise.all(
    [PHOTO_STATE.PENDING, PHOTO_STATE.UPLOADED].map((state) =>
      db.attachments.where("[ownerId+state]").equals([userId, state]).toArray()
    )
  );
  return {
    pending: pending.filter((row) => wanted.has(row.recordId)),
    uploaded: uploaded.filter((row) => wanted.has(row.recordId)),
  };
}

/** Both files of a photo this phone took, opened, or null. */
export async function openBothFiles(id) {
  const [full, thumb] = await Promise.all([
    db.attachmentBytes.get([id, "full"]).then(openPhotoFile),
    db.attachmentBytes.get([id, "thumb"]).then(openPhotoFile),
  ]);
  return full && thumb ? { full, thumb } : null;
}

/** Records the server's progress on an upload, and its outcome. */
export function notePhotoUpload(id, changes) {
  return db.attachments.update(id, changes);
}

/**
 * Asks the browser not to clear Setu's storage under pressure. Photos make a
 * phone's IndexedDB large, and an evicted database is a week of visits gone.
 * Best effort: some browsers grant it only to installed apps.
 */
export async function requestPersistentStorage() {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.persist) return false;
    if (await navigator.storage.persisted?.()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
