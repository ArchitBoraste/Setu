import Dexie from "dexie";
import { db } from "./index.js";
import { isBinaryEnvelope, isEnvelope, open, openBinary, seal, sealBinary } from "../crypto/cipher.js";
import { cacheGet, cachePut, currentSession, requireSession } from "../crypto/keySession.js";
import { SYNC_STATE } from "../records/syncState.js";

// What is encrypted in IndexedDB, and the glue between Dexie and the cipher.
//
// Field by field, not row by row: every index, every sync decision and every
// count reads plaintext metadata (ids, versions, sync state, timestamps), and
// only the fields that hold household data — or staff names, or secrets — are
// sealed. Each sealed field is its own envelope { v: 1, iv, ct } with a fresh
// IV, and its additional data names the table, the row and the field, so a
// ciphertext copied into another record or another field does not open.
//
// A sealed row also carries `sealedWith`: the id of the key that sealed it.
// Not personal (a random UUID per user per install). A user opens only rows
// sealed with their own key; see crypto/keyring.js for why keys are per user.
//
// TRANSACTIONS. WebCrypto is asynchronous, and an IndexedDB transaction commits
// as soon as it has nothing pending — an await on crypto.subtle inside one
// would end it, and the next write would throw. So inside a Dexie transaction
// every encrypt and decrypt goes through Dexie.waitFor, which keeps the
// transaction alive while it waits. Outside one it is a plain await. Callers
// that can seal before they open a transaction (a pulled page, a push answer)
// do, in parallel, and the in-transaction path is then a cache hit or a rare
// race.

export const SEALED_FIELDS = Object.freeze({
  records: Object.freeze([
    "payload", // the household's answers
    "consent", // the consent block: version, statement hash, who, when
    "serverConflict", // the server's copy beside a conflict (answers, names)
    "resolvedNotice", // a resolution's notice: the discarded and replaced answers
    "syncError", // the server's reason for refusing a push, which can quote an answer
    "createdByName", // staff names
    "updatedByName",
  ]),
  reviews: Object.freeze(["remarks", "reviewedByName"]),
  authCache: Object.freeze(["accessToken", "refreshToken"]),
  // A photo file, full or thumbnail, as a binary envelope (cipher.sealBinary).
  attachmentBytes: Object.freeze(["bytes"]),
});

// Everything else a stored row holds. Nothing personal may be on this list:
// client/test/atRest.test.js fails if a stored row has a field on neither.
export const PLAIN_FIELDS = Object.freeze({
  records: Object.freeze([
    "id",
    "organizationId",
    "createdBy",
    "lastEditedBy",
    "areaId",
    "deviceId",
    "formType",
    "formVersion",
    "maskedFields", // field KEYS whose answers are masks, never answers
    "version",
    "syncedVersion",
    "syncState",
    "shortCode",
    "createdAt",
    "localUpdatedAt",
    "serverUpdatedAt",
    "deletedAt",
    "legacyDeletionLock",
    "sealedWith",
  ]),
  reviews: Object.freeze(["recordId", "reviewId", "recordVersion", "decision", "reviewedById", "reviewedAt", "sealedWith"]),
  // Photo metadata: which photo, whose record and field, sizes and upload
  // progress. What the photo shows is only ever in attachmentBytes, sealed.
  attachments: Object.freeze([
    "id",
    "recordId",
    "fieldKey",
    "ownerId",
    "state",
    "mime",
    "fullSize",
    "thumbSize",
    "hasFull",
    "hasThumb",
    "progress", // { full, thumb }: chunks the server confirmed, a count each
    "error", // a reason code from the server ("not_an_image"), never a message
    "createdAt",
    "lastViewedAt",
    "sealedWith",
  ]),
  attachmentBytes: Object.freeze(["id", "variant", "sealedWith"]),
});

const aad = (table, id, field) => `setu:${table}:${id}:${field}`;

function inTransaction(promise) {
  return Dexie.currentTransaction ? Dexie.waitFor(promise) : promise;
}

async function sealValue(session, table, id, field, value) {
  if (value === null || value === undefined || isEnvelope(value)) return value;
  const where = aad(table, id, field);
  const envelope = await inTransaction(seal(session.key, value, where));
  // The writer knows the plaintext; the next reader need not decrypt it.
  cachePut(where, envelope, value);
  return envelope;
}

async function openValue(session, table, id, field, stored) {
  if (stored === null || stored === undefined || !isEnvelope(stored)) return stored;
  const where = aad(table, id, field);
  const hit = cacheGet(where, stored);
  if (hit !== undefined) return hit;
  const value = await inTransaction(open(session.key, stored, where));
  cachePut(where, stored, value);
  return value;
}

async function sealFields(session, table, id, values) {
  const out = {};
  await Promise.all(
    SEALED_FIELDS[table]
      .filter((field) => field in values)
      .map(async (field) => {
        out[field] = await sealValue(session, table, id, field, values[field]);
      })
  );
  return out;
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/**
 * `changes` with every sealed field in it encrypted, plus `sealedWith`. Other
 * fields pass through as they are. For a put or an update of a row this user
 * may write.
 */
export async function sealRecordChanges(id, changes) {
  const session = requireSession();
  return { ...changes, ...(await sealFields(session, "records", id, changes)), sealedWith: session.keyId };
}

/** A whole row, ready to store. */
export async function sealRecord(row) {
  return { ...row, ...(await sealRecordChanges(row.id, row)) };
}

/** Whether the unlocked user can open this row: their key, or not sealed at all. */
export function isReadable(row, session = currentSession()) {
  if (!row) return false;
  if (!row.sealedWith) return true;
  return session !== null && row.sealedWith === session.keyId;
}

// A row sealed for someone else that holds their unsent work or an unread
// notice stays as it is; any other row sealed for someone else is a copy of the
// server's record, and the incoming user's next pull replaces it with one
// sealed for them. The rule lives with the pull's other rules.
export { heldForItsOwner } from "../sync/pullRules.js";

// Rows this user's unlock may seal from plaintext: their own unsent work, and
// any copy of the server's record. Another user's unsent work stays as it is
// until that user unlocks — sealing it with this key would lock them out of it.
export function mayClaim(row, userId) {
  return row.syncState === SYNC_STATE.SYNCED || row.lastEditedBy === userId;
}

/** Whether any sealed field of this row is still plaintext. */
export function needsSealing(row, table = "records") {
  return SEALED_FIELDS[table].some((field) => row[field] != null && !isEnvelope(row[field]));
}

function reportPlaintext(session, row, table, idOf) {
  if (session.migrated && needsSealing(row, table) && (table !== "records" || mayClaim(row, session.userId))) {
    // After this key's migration finished, nothing this user may claim should
    // be plaintext. Something wrote around the sealing layer: a bug.
    console.error(`[sealed] plaintext ${table} row after migration`, idOf(row));
  }
}

/**
 * The row with its sealed fields opened, or null when this user cannot open
 * it (sealed for someone else, or damaged). Plaintext fields from before
 * encryption are returned as they are.
 */
export async function openRecord(row) {
  if (!row) return null;
  const session = requireSession();
  if (!isReadable(row, session)) return null;
  reportPlaintext(session, row, "records", (r) => r.id);
  try {
    const opened = {};
    await Promise.all(
      SEALED_FIELDS.records.map(async (field) => {
        if (field in row) opened[field] = await openValue(session, "records", row.id, field, row[field]);
      })
    );
    return { ...row, ...opened };
  } catch (error) {
    // A wrong-key or tampered ciphertext. Never shown as if it were data.
    console.error("[sealed] record could not be opened", row.id, error);
    return null;
  }
}

/** The rows this user can open, opened, in the same order. */
export async function openRecords(rows) {
  return (await Promise.all(rows.map(openRecord))).filter(Boolean);
}

/** One sealed field of a row, opened. For a transaction that needs only one. */
export async function openRecordField(row, field) {
  const session = requireSession();
  if (!isReadable(row, session)) throw new Error("Record is sealed for another user");
  return openValue(session, "records", row.id, field, row[field]);
}

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

export async function sealReview(review) {
  const session = requireSession();
  return {
    ...review,
    ...(await sealFields(session, "reviews", review.recordId, review)),
    sealedWith: session.keyId,
  };
}

export async function openReview(review) {
  if (!review) return null;
  const session = requireSession();
  if (!isReadable(review, session)) return null;
  reportPlaintext(session, review, "reviews", (r) => r.recordId);
  try {
    const opened = {};
    await Promise.all(
      SEALED_FIELDS.reviews.map(async (field) => {
        if (field in review) opened[field] = await openValue(session, "reviews", review.recordId, field, review[field]);
      })
    );
    return { ...review, ...opened };
  } catch (error) {
    console.error("[sealed] review could not be opened", review.recordId, error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Photos
// ---------------------------------------------------------------------------
//
// The bytes of a photo, sealed whole: one binary envelope per file. The
// additional data names the photo and the file ("bytes" for the full image,
// "thumb" for the thumbnail), so neither can be passed off as another photo
// or as the other file. Not put in the opened-value cache: a megabyte per
// photo would stay in memory until the lock, and a screen holds the object
// URL it made anyway.

const photoAad = (id, variant) => aad("attachments", id, variant === "full" ? "bytes" : "thumb");

/** A row for attachmentBytes: { id, variant, bytes: envelope, sealedWith }. */
export async function sealPhotoFile(id, variant, bytes) {
  if (variant !== "full" && variant !== "thumb") throw new Error("Not a photo file");
  const session = requireSession();
  const envelope = await inTransaction(sealBinary(session.key, bytes, photoAad(id, variant)));
  return { id, variant, bytes: envelope, sealedWith: session.keyId };
}

/**
 * The bytes of one attachmentBytes row, or null when this user cannot open
 * it: sealed for someone else, or damaged.
 */
export async function openPhotoFile(row) {
  if (!row || !isBinaryEnvelope(row.bytes)) return null;
  const session = requireSession();
  if (!isReadable(row, session)) return null;
  try {
    return await inTransaction(openBinary(session.key, row.bytes, photoAad(row.id, row.variant)));
  } catch (error) {
    console.error("[sealed] photo could not be opened", row.id, row.variant, error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------
//
// The access and refresh tokens act on the server as this person. In plaintext
// a lost phone with a live session — or a copied profile — would carry a
// 30-day refresh token that pulls the whole area from the server in the clear,
// which would make encrypting the records beside it pointless. So they are
// sealed with the same key, and a locked app cannot reach the server.

export async function sealTokens(userId, { accessToken, refreshToken }) {
  const session = requireSession(userId);
  return sealFields(session, "authCache", userId, { accessToken, refreshToken });
}

/** { accessToken, refreshToken } in plaintext. Throws LockedError when locked. */
export async function openTokens(row) {
  const session = requireSession(row.userId);
  const opened = await Promise.all(
    SEALED_FIELDS.authCache.map((field) => openValue(session, "authCache", row.userId, field, row[field] ?? null))
  );
  return { accessToken: opened[0], refreshToken: opened[1] };
}

// ---------------------------------------------------------------------------
// After unlock: seal what is still plaintext, then warm the cache
// ---------------------------------------------------------------------------

export const SEAL_BATCH_SIZE = 200;
const progressKey = (keyId) => `sealMigration:${keyId}`;

async function sealTable({ table, keyPath, sealRow, claim, progress, field, save, batchSize, onBatch }) {
  let sealedCount = 0;
  for (;;) {
    const after = progress[field];
    const page =
      after == null
        ? await table.orderBy(":id").limit(batchSize).toArray()
        : await table.where(":id").above(after).limit(batchSize).toArray();
    if (page.length === 0) return sealedCount;

    // Encrypted outside the transaction, in parallel; written inside it only
    // if the row is still the one that was encrypted.
    const todo = page.filter(claim);
    const sealed = await Promise.all(todo.map(sealRow));

    await db.transaction("rw", table, db.meta, async () => {
      for (let i = 0; i < todo.length; i += 1) {
        const current = await table.get(todo[i][keyPath]);
        const unchanged =
          current &&
          current.version === todo[i].version &&
          current.localUpdatedAt === todo[i].localUpdatedAt &&
          current.reviewId === todo[i].reviewId &&
          needsSealing(current, table.name);
        if (!unchanged) continue;
        await table.put(sealed[i]);
        sealedCount += 1;
      }
      progress[field] = page[page.length - 1][keyPath];
      await save();
    });
    onBatch?.(sealedCount);
  }
}

/**
 * Seals every plaintext row this user may claim, in batches, keeping where it
 * got to in meta so a closed tab or a lock resumes rather than restarts. Runs
 * on every unlock and returns at once when this key's pass is done.
 *
 * Once done, reads still accept plaintext (another user's unsent work from
 * before the upgrade stays plaintext until that user unlocks), but a plaintext
 * row this user could have claimed is logged as a bug (reportPlaintext).
 */
export async function sealPlaintextRows({ batchSize = SEAL_BATCH_SIZE, onProgress } = {}) {
  const session = requireSession();
  const key = progressKey(session.keyId);
  const progress = (await db.meta.get(key))?.value ?? { recordsAfter: null, reviewsAfter: null, done: false };
  if (progress.done) {
    session.migrated = true;
    return { sealed: 0, done: true };
  }
  const save = () => db.meta.put({ key, value: { ...progress } });
  const owns = (row) => !row.sealedWith || row.sealedWith === session.keyId;

  let sealed = 0;
  sealed += await sealTable({
    table: db.records,
    keyPath: "id",
    sealRow: sealRecord,
    claim: (row) => owns(row) && needsSealing(row, "records") && mayClaim(row, session.userId),
    progress,
    field: "recordsAfter",
    save,
    batchSize,
    onBatch: (n) => onProgress?.({ table: "records", sealed: n }),
  });
  sealed += await sealTable({
    table: db.reviews,
    keyPath: "recordId",
    sealRow: sealReview,
    // A review is one supervisor decision, the same news for every user.
    claim: (row) => owns(row) && needsSealing(row, "reviews"),
    progress,
    field: "reviewsAfter",
    save,
    batchSize,
    onBatch: (n) => onProgress?.({ table: "reviews", sealed: n }),
  });

  progress.done = true;
  await save();
  // Only if the same session is still unlocked: a lock during the pass would
  // have made requireSession throw above anyway.
  if (currentSession() === session) session.migrated = true;
  return { sealed, done: true };
}

/**
 * Opens every record and review this user's key sealed, filling the cache, so
 * the list, search and the duplicate check read from memory. Returns counts.
 */
export async function warmCache() {
  const session = requireSession();
  const [records, reviews] = await Promise.all([
    db.records.filter((row) => row.sealedWith === session.keyId).toArray(),
    db.reviews.filter((row) => row.sealedWith === session.keyId).toArray(),
  ]);
  const opened = await openRecords(records);
  await Promise.all(reviews.map(openReview));
  return { records: opened.length, reviews: reviews.length };
}
