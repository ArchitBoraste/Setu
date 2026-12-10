import { db } from "../db/index.js";
import { newUuid } from "./uuid.js";

// Re-exported: callers have always found it here.
export { newUuid };

export const DEVICE_ID_META_KEY = "deviceId";

/**
 * One identity per install, generated once and reused forever. Every record
 * carries it, so a row can always be traced back to the phone that captured it,
 * which is what makes an audit trail and later conflict attribution possible.
 *
 * Read and write happen in one transaction: two callers racing on first launch
 * would otherwise each see an empty table and mint a different id, and the
 * loser's records would be attributed to a device that never existed.
 *
 * THE ID MUST NEVER OUTLIVE THE RECORDS. A pull leaves out every row whose
 * current version this id wrote, because this install already holds it (see
 * pullPageWithRetry in sync/syncEngine.js). If local records were ever deleted
 * while this id survived, those rows would never be sent here again.
 * removeAccountFromDevice() clears both in one transaction; anything else that
 * deletes records must remove DEVICE_ID_META_KEY with them.
 */
export function getDeviceId() {
  return db.transaction("rw", db.meta, async () => {
    const existing = await db.meta.get(DEVICE_ID_META_KEY);
    if (existing?.value) return existing.value;

    const deviceId = newUuid();
    await db.meta.put({ key: DEVICE_ID_META_KEY, value: deviceId });
    return deviceId;
  });
}
