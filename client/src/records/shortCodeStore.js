import { db } from "../db/index.js";
import { DEVICE_ID_META_KEY } from "../lib/device.js";
import { SYNC_STATE } from "./syncState.js";
import { formatShortCode, isAllocatablePrefix } from "./shortCode.js";

// Where this install keeps its short-code prefix and counter: the meta table,
// beside the device id they belong to. removeAccountFromDevice() clears all
// three together, so a prefix never outlives the install it was given to.
export const SHORT_CODE_META = Object.freeze({
  PREFIX: "shortCodePrefix",
  // The LAST number used. Only ever goes up, prefix change or not: a counter
  // that went back could repeat a code already written on a card.
  COUNTER: "shortCodeCounter",
  // Set when a record was saved before the install had a prefix, or by the
  // Dexie upgrade that brought codes (records captured before it). Cleared
  // once every such record is numbered.
  OWED: "shortCodesOwed",
});

// meta rows are { key, value }; this is the two operations the code needs,
// over whatever table the caller's transaction holds.
function metaOf(table) {
  return {
    get: async (key) => (await table.get(key))?.value ?? null,
    put: (key, value) => table.put({ key, value }),
    delete: (key) => table.delete(key),
  };
}

/**
 * The next code of this install, with the counter moved past it — or null if
 * the install has no prefix yet.
 *
 * MUST run inside the transaction that also writes the record the code is for.
 * Counter and record commit together or not at all: a crash between them
 * would otherwise leave a number spent with no record (harmless) or, worse, a
 * record holding a number the counter does not know is spent, which the next
 * capture would hand out again.
 */
export async function takeNextCode(meta) {
  const prefix = await meta.get(SHORT_CODE_META.PREFIX);
  if (!prefix) return null;
  const next = Number(await meta.get(SHORT_CODE_META.COUNTER) ?? 0) + 1;
  const code = formatShortCode(prefix, next);
  if (code === null) return null;
  await meta.put(SHORT_CODE_META.COUNTER, next);
  return code;
}

/**
 * Saves a new record with the next code, in one transaction with the counter.
 *
 * The store is injected so the atomicity can be tested without IndexedDB:
 *
 * @param {object} store
 * @param {(work: () => Promise<any>) => Promise<any>} store.transaction
 *        runs work in ONE transaction over records and meta
 * @param {object} store.meta       { get, put } inside that transaction
 * @param {(row) => Promise<any>} store.addRecord
 * @param {object} row  the record, without its code
 * @returns {Promise<object>} the row as saved, shortCode included (null if the
 *          install has no prefix yet; it is numbered before it is pushed)
 */
export async function insertWithShortCode(store, row) {
  return store.transaction(async () => {
    const shortCode = await takeNextCode(store.meta);
    if (shortCode === null) await store.meta.put(SHORT_CODE_META.OWED, true);
    const saved = { ...row, shortCode };
    await store.addRecord(saved);
    return saved;
  });
}

/** The production store: Dexie, records and meta in one rw transaction. */
export function dexieRecordStore() {
  return {
    transaction: (work) => db.transaction("rw", db.records, db.meta, work),
    meta: metaOf(db.meta),
    addRecord: (row) => db.records.add(row),
  };
}

export async function getShortCodePrefix() {
  return (await db.meta.get(SHORT_CODE_META.PREFIX))?.value ?? null;
}

/**
 * Keeps the prefix the server gave this install.
 *
 * Only if the install is still the one that asked: removeAccountFromDevice()
 * may have cleared the device id while the request was out, and a prefix
 * stored against the next install would be another install's. A changed
 * prefix (the server lost this install's registration) is adopted, and the
 * counter carries on from where it was.
 *
 * @returns {Promise<boolean>} whether it was kept
 */
export async function adoptPrefix(deviceId, prefix) {
  if (!isAllocatablePrefix(prefix)) return false;
  return db.transaction("rw", db.meta, async () => {
    const current = (await db.meta.get(DEVICE_ID_META_KEY))?.value ?? null;
    if (current !== deviceId) return false;
    const stored = (await db.meta.get(SHORT_CODE_META.PREFIX))?.value ?? null;
    if (stored !== prefix) await db.meta.put({ key: SHORT_CODE_META.PREFIX, value: prefix });
    return true;
  });
}

function byCreation(a, b) {
  return (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// A code is set by the push that inserts a record, and never after. So only a
// record the server has never accepted can still be given one.
function unsent(row) {
  return row != null && (row.syncedVersion === null || row.syncedVersion === undefined);
}

/**
 * The next codes for these records, in the order they were captured, so a
 * household registered first gets the lower number. Records the server has
 * already accepted are left out: their code is fixed. Moves the counter, so
 * like takeNextCode it MUST run in the transaction that writes the codes.
 *
 * @returns {Promise<Array<{ row, shortCode }>>} shortCode null if no prefix
 */
export async function numberRows(meta, rows) {
  const ordered = rows.filter(unsent).sort(byCreation);
  const numbered = [];
  for (const row of ordered) numbered.push({ row, shortCode: await takeNextCode(meta) });
  return numbered;
}

/**
 * Numbers every unsent record that has no code, oldest capture first, once
 * the install has a prefix. Called after registering and before every push.
 * Cheap when nothing is owed: one meta read.
 *
 * @returns {Promise<number>} how many records were numbered
 */
export async function assignOwedCodes() {
  return db.transaction("rw", db.records, db.meta, async () => {
    const meta = metaOf(db.meta);
    if (!(await meta.get(SHORT_CODE_META.OWED))) return 0;
    if (!(await meta.get(SHORT_CODE_META.PREFIX))) return 0;

    // A scan, but a rare one: only while something is owed, which is the
    // first sync after an install had no prefix.
    const owed = await db.records.filter((row) => (row.shortCode ?? null) === null).toArray();

    const numbered = await numberRows(meta, owed);
    for (const { row, shortCode } of numbered) {
      await db.records.update(row.id, { shortCode });
    }
    await meta.delete(SHORT_CODE_META.OWED);
    return numbered.length;
  });
}

/**
 * Gives new codes to records whose code the server refused
 * (short_code_conflict), and puts them back in the push queue. Oldest first,
 * from the counter, so they take the next numbers this install has.
 *
 * @param {string[]} ids
 * @returns {Promise<number>} how many were renumbered
 */
export async function renumber(ids) {
  if (ids.length === 0) return 0;
  return db.transaction("rw", db.records, db.meta, async () => {
    const meta = metaOf(db.meta);
    const numbered = await numberRows(meta, await db.records.bulkGet(ids));

    for (const { row, shortCode } of numbered) {
      if (shortCode === null) await meta.put(SHORT_CODE_META.OWED, true);
      await db.records.update(row.id, {
        shortCode,
        // A refused code is not the worker's problem: back to the queue, and
        // no error on screen.
        ...(row.syncState === SYNC_STATE.REJECTED ? { syncState: SYNC_STATE.PENDING } : {}),
        syncError: null,
      });
    }
    return numbered.length;
  });
}
