// What the sync banner reads from the phone: the health kept between syncs,
// and the unsent work waiting now. Local only; nothing here is sent anywhere.
//
// The health lives in Dexie meta per user (`syncHealth:<userId>`): a state
// name, a failure count and two timestamps, no household data, so plaintext
// like the cursor beside it. removeAccountFromDevice() clears meta whole.

import { db } from "../db/index.js";
import { getCachedUser } from "../auth/authService.js";
import { SYNC_STATE } from "../records/syncState.js";
import { PHOTO_STATE } from "../photos/photoStore.js";
import { classifySyncOutcome, emptyHealth, nextHealth } from "./syncStatusRules.js";

const healthKey = (userId) => `syncHealth:${userId}`;

export async function readSyncHealth(userId) {
  const row = await db.meta.get(healthKey(userId));
  return { ...emptyHealth(), ...(row?.value ?? {}) };
}

/** Folds one run's summary into the stored health. Called once per run by runSync. */
export async function recordSyncHealth(summary, { browserOnline = navigator.onLine, now = Date.now() } = {}) {
  const user = await getCachedUser();
  if (!user) return null;
  const state = classifySyncOutcome(summary, { browserOnline });
  if (state === null) return null;
  const health = nextHealth(await readSyncHealth(user.userId), state, now);
  await db.meta.put({ key: healthKey(user.userId), value: health });
  return health;
}

/**
 * The unsent work this user's Sync would send, and the records the server
 * refused, counted from plaintext metadata (no row is opened).
 *
 * oldestUnsentAt is the oldest `localUpdatedAt` among pending records and the
 * oldest `createdAt` among photos not yet on the server. A record edited again
 * counts from its last edit, so the warning can come late, never early.
 */
export async function loadSyncFacts(userId) {
  // Photos still on this phone only. One already uploaded is on the server;
  // its record is what waits, and is counted as a record.
  const [pending, rejectedRecords, photos] = await Promise.all([
    db.records.where("[lastEditedBy+syncState]").equals([userId, SYNC_STATE.PENDING]).toArray(),
    db.records.where("[lastEditedBy+syncState]").equals([userId, SYNC_STATE.REJECTED]).count(),
    db.attachments.where("[ownerId+state]").equals([userId, PHOTO_STATE.PENDING]).toArray(),
  ]);
  const times = [
    ...pending.map((row) => row.localUpdatedAt),
    ...photos.map((row) => row.createdAt),
  ].filter(Number.isFinite);
  return {
    pendingRecords: pending.length,
    pendingPhotos: photos.length,
    rejectedRecords,
    oldestUnsentAt: times.length > 0 ? Math.min(...times) : null,
  };
}
