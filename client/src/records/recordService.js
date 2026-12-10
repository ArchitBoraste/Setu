import Dexie from "dexie";
import { db, isDatabaseOutdated } from "../db/index.js";
import { getCachedUser } from "../auth/authService.js";
import { getDeviceId, newUuid } from "../lib/device.js";
import { toServerTimeString } from "../lib/time.js";
import { SYNC_STATE } from "./syncState.js";
import { dexieRecordStore, insertWithShortCode } from "./shortCodeStore.js";
import { buildConsentBlock, consentRequired } from "../consent/consentRules.js";
import {
  isReadable,
  openRecord,
  openRecords,
  openReview,
  sealRecord,
  sealRecordChanges,
} from "../db/sealed.js";
import {
  EDIT_BLOCK,
  canSeeRecord,
  countUnsynced,
  editBlockReason,
} from "./scope.js";

// No network code lives in this file, by design. Capture writes to IndexedDB and
// returns; the sync layer moves rows to the server on its own schedule.
//
// What is stored is sealed (db/sealed.js): every write here encrypts the
// household's fields before they reach IndexedDB, and every read hands back
// rows already opened. Nothing in this file, or anything that calls it, ever
// sees an envelope. Rows sealed for another user on a shared phone are not
// this user's to read, and every read leaves them out.

// Defined in its own module so the pull decision table can use it without
// dragging Dexie in, and re-exported here because this is where every caller
// already expects to find it.
export { SYNC_STATE };

/**
 * Payload value rule, for this form and every form after it:
 *
 *   numbers  stored as JSON numbers, never "5". An empty answer is null, not 0
 *            and not "" — "nobody answered" and "answered zero" are different
 *            facts about a household, and only one of them is a measurement.
 *   dates    ISO 8601 strings ("2026-09-22"), not Date objects and not epoch
 *            millis. They survive JSON and MySQL JSON columns unchanged, sort
 *            correctly as text, and carry no timezone to be misread.
 *   text     trimmed strings, empty answer as null.
 *   choices  the option value as a string.
 *   yes/no   true or false; unanswered is null, never a default false.
 *
 * Coercion happens at capture (toPayload in forms/formRules.js), where the
 * record's form definition says which field is which. Once
 * a row is stored, its types are what the server will validate against, and
 * changing the rule later means rewriting rows on every device.
 */
export class RecordError extends Error {
  constructor(message) {
    super(message);
    this.name = "RecordError";
  }
}

// Reads are still allowed while outdated so the list on screen does not blank
// out; only writes are refused.
function assertWritable() {
  if (isDatabaseOutdated()) {
    throw new RecordError("Setu was updated in another tab. Reload to continue.");
  }
}

async function requireUser() {
  const user = await getCachedUser();
  // Records are stamped with an owner and an organisation, so there is nothing
  // sensible to write without a signed-in user.
  if (!user) throw new RecordError("Sign in before capturing records.");
  return user;
}

/**
 * The one place a local row is written. Create, edit and delete differ only in
 * the fields they change; everything about sync bookkeeping is decided here, so
 * no path can forget to bump the version or mark the row pending.
 *
 * localUpdatedAt is the device clock and is used ONLY to order the local list.
 * It is never a sync cursor: phone clocks run fast, slow and sometimes years
 * off, and a device that trusted its own clock would skip rows forever.
 * serverUpdatedAt is the authoritative value and stays null until the server
 * stamps the row.
 */
function stampLocalWrite(row, changes, user) {
  return {
    ...row,
    ...changes,
    version: row.version + 1,
    localUpdatedAt: Date.now(),
    // Whose change this is, which is whose sync sends it. See belongsToPushQueue
    // in scope.js: a row now changes hands between people, and the push has to
    // go out under the token of the person who made the edit.
    lastEditedBy: user.userId,
    updatedByName: user.fullName,
    syncState: SYNC_STATE.PENDING,
    // Editing is how a worker gets a rejected row moving again: it re-enters the
    // push queue, and the old reason no longer describes what is about to be
    // sent. serverConflict is left alone; a conflicted row cannot reach here at
    // all now (see assertEditable), and on a rejected row there is nothing to
    // clear.
    syncError: null,
  };
}

/**
 * A CONFLICTED ROW IS READ-ONLY UNTIL SOMEBODY RESOLVES IT.
 *
 * This is the guard that makes the conflict state terminate instead of looping.
 * Without it:
 *
 *   the worker edits the conflicted row  -> stampLocalWrite puts it back to
 *                                           PENDING
 *   the push queue picks it up           -> it selects PENDING rows
 *   it is sent with the same stale base  -> syncedVersion is untouched by an
 *                                           edit, and a conflict never advances
 *                                           it
 *   the server compares base < version   -> conflict, again
 *   a second row lands in record_conflicts, the state goes back to CONFLICT,
 *   and the worker edits it again.
 *
 * That is an infinite loop that fills a supervisor's queue with copies of one
 * disagreement, burns a field worker's data allowance on pushes that cannot
 * succeed, and never once moves the record forward. The row must sit still until
 * a person decides, which is what a conflict means.
 *
 * Reading is untouched. A worker may open the row and compare both versions for
 * as long as they like — see ConflictCompare in CaptureScreen.jsx. What they may
 * not do is produce a third version while two are already in dispute.
 *
 * REJECTED is deliberately NOT blocked. A rejection means the payload was
 * malformed, and editing is the only way a worker can fix it and get the row
 * moving again.
 *
 * A row holding ANOTHER person's unsent change is blocked too — see
 * editBlockReason in scope.js for why that change has to go out first.
 */
function assertEditable(row, user) {
  const reason = editBlockReason(row, user);
  if (reason === EDIT_BLOCK.CONFLICT) {
    throw new RecordError(
      "This record is waiting for a supervisor to decide which version is right. " +
        "You can compare both versions, but it cannot be changed until then."
    );
  }
  if (reason === EDIT_BLOCK.OTHER_EDITOR) {
    throw new RecordError(
      "Someone else changed this record on this phone and has not synced it yet. " +
        "It can be changed again once they sign in here and sync."
    );
  }
}

/**
 * Applies a change to one record the current user can see.
 * Read, scope check and write happen inside a transaction so two edits of the
 * same row cannot both read version N and both write N+1.
 */
async function updateVisibleRecord(id, changes) {
  assertWritable();
  const user = await requireUser();

  // Encrypted before the transaction opens: the new answers and the editor's
  // name do not depend on what the row holds, so the transaction itself never
  // waits on WebCrypto in the ordinary case.
  const sealed = await sealRecordChanges(id, { ...changes, updatedByName: user.fullName });

  const updated = await db.transaction("rw", db.records, async () => {
    const row = await db.records.get(id);
    // Phones are shared, so a row being on the device says nothing about
    // whether this user may touch it. Reported as missing, not refused: whether
    // it exists is itself none of this user's business. A row sealed for
    // someone else is the same: this user cannot even read it.
    if (!canSeeRecord(row, user) || !isReadable(row)) throw new RecordError("Record not found.");
    // Checked inside the transaction, on the row as stored. A sync running in
    // another tab may have moved this row into conflict since the screen drew
    // the Edit button.
    assertEditable(row, user);

    // sealRecord seals whatever is still plaintext on a row from before
    // encryption; the fields sealed above pass through untouched.
    const next = await sealRecord({ ...stampLocalWrite(row, changes, user), ...sealed });
    await db.records.put(next);
    return next;
  });
  return openRecord(updated);
}

/**
 * The device mints the UUID, not the server. A phone with no signal cannot ask
 * for an id, and if two devices each took "the next number" they would give
 * different households the same one, and sync would silently merge two families
 * into one row.
 */
/**
 * Saves a new record.
 *
 * `definition` is the form version captured on. When it requires consent
 * (consent/consentRules.js), `consentGiven` must be true: the worker read the
 * statement and the household agreed. A refusal never reaches here — the
 * screen saves nothing — and this refuses a call that skipped the question,
 * because the server would refuse the record anyway (consent_missing), after
 * the worker has left the household.
 */
export async function createRecord({ id = null, formType, formVersion = 1, payload, definition = null, consentGiven = false }) {
  assertWritable();
  const user = await requireUser();

  let consent = null;
  if (consentRequired(definition)) {
    if (consentGiven !== true) {
      throw new Error("This form asks for the household's consent before anything is saved.");
    }
    // Built here, from the signed-in user and the version captured on, so the
    // block always names the record's own version and the statement it shows.
    consent = buildConsentBlock({ definition, userId: user.userId });
  }
  const deviceId = await getDeviceId();
  const now = Date.now();

  const row = {
    // The id the form minted when it opened, so the photos taken in it
    // (stored as they were taken, under this id) belong to this record. A
    // fresh one when the caller has none.
    id: id ?? newUuid(),
    organizationId: user.organizationId,
    createdBy: user.userId,
    // Names for the list, which is shared once supervisors see everyone's rows.
    // The server's own copies replace these on the next pull.
    createdByName: user.fullName,
    updatedByName: user.fullName,
    // Who made the change waiting to go out. See belongsToPushQueue in scope.js.
    lastEditedBy: user.userId,
    // Provisional, so the new row shows in this worker's list straight away.
    // The server sets the real area from its own database when the row first
    // arrives, and the push answer replaces this with it.
    areaId: user.areaId ?? null,
    deviceId,
    formType,
    // Which revision of the form produced these answers. A payload is only
    // interpretable next to the form that collected it, and forms change.
    formVersion,
    payload,
    // The household's consent, when the version asks: sent with the first push
    // only, and never changed after, like the short code. Not part of the
    // answers, so no edit can touch it.
    consent,
    version: 1,
    createdAt: now,
    localUpdatedAt: now,
    // Only the server sets this, on the first successful push.
    serverUpdatedAt: null,
    // The last version the SERVER confirmed, which a push sends as its base
    // version. `version` alone cannot answer the server's question: two devices
    // offline at v3 both produce v4, and identical numbers say nothing about
    // what each edited from. Null until this row has ever synced.
    syncedVersion: null,
    // The server's copy when our push loses a conflict, kept here so the
    // comparison can happen offline, on the phone, with no network.
    serverConflict: null,
    // What a supervisor decided about this record, once one has. Holds the
    // worker's own copy when that copy is the one being discarded — see
    // applyResolutions() in sync/syncEngine.js.
    resolvedNotice: null,
    deletedAt: null,
    syncState: SYNC_STATE.PENDING,
  };

  // The short code (K7QM-00042) is taken from this install's counter in the
  // SAME transaction that saves the row, so a number is never spent twice and
  // never handed to a record that was not saved. Offline is the normal case
  // and needs nothing: the prefix was fetched once, the counter is local. An
  // install with no prefix yet saves the record with shortCode null; it is
  // numbered, in capture order, before it is first pushed.
  const stored = await insertWithShortCode(dexieRecordStore(), await sealRecord(row));
  return openRecord(stored);
}

export function updateRecord(id, payload) {
  return updateVisibleRecord(id, { payload });
}

/**
 * Soft delete: the row stays, with deletedAt set, and goes back to pending so
 * the deletion itself syncs. A hard delete would be invisible to every other
 * device — a row that is simply absent looks identical to a row that never
 * arrived, so the other phone would keep its copy and push it back.
 */
export function softDeleteRecord(id) {
  // The server's timestamp shape, not Date.now(). deletedAt has exactly one
  // representation across both sides now — see lib/time.js for why it is the
  // server's format and why this device-clock value is provisional until the
  // first successful push answers with the authoritative one.
  return updateVisibleRecord(id, { deletedAt: toServerTimeString() });
}

/**
 * Clears the "a supervisor decided this" notice from a row.
 *
 * Deliberately NOT routed through updateVisibleRecord: dismissing a notice is not
 * an edit to the record. Going through stampLocalWrite would bump version, mark
 * the row PENDING and push it — so acknowledging that a supervisor resolved a
 * conflict would immediately raise the next one.
 *
 * WHAT THIS DESTROYS, AND WHAT STILL HOLDS AFTERWARDS. The notice carries
 * discardedPayload: the worker's own copy of the answers, kept on the device
 * precisely because the resolution overwrote them. Clearing it removes that last
 * LOCAL copy. It does not remove the last copy: the same payload is the row in
 * record_conflicts on the server, which is never deleted on resolution — that is
 * the whole reason the conflict row outlives the decision. The screen says so
 * before it asks.
 */
export async function dismissResolutionNotice(id) {
  assertWritable();
  const user = await requireUser();

  return db.transaction("rw", db.records, async () => {
    const row = await db.records.get(id);
    if (!canSeeRecord(row, user) || !isReadable(row)) throw new RecordError("Record not found.");
    await db.records.update(id, { resolvedNotice: null });
  });
}

/**
 * The live records the signed-in user may see, newest first: the whole
 * organisation for a supervisor, a field worker's own share otherwise (see
 * canSeeRecord). Soft-deleted rows are filtered out here rather than by an
 * index, because IndexedDB drops rows with a null key from an index entirely.
 *
 * The exception is a deleted row the server would not take. Hiding those would
 * leave a worker with a conflict or a rejection they are never shown and cannot
 * act on, and a deletion that quietly failed is the one kind a supervisor most
 * needs to hear about. A merely PENDING deletion stays hidden: it is ordinary
 * unfinished work, and showing it back would read as the delete not having
 * worked.
 *
 * A row carrying an unread resolution notice is the second exception, and it
 * matters most when the resolution was a deletion. Without it, a supervisor
 * settling a conflict by keeping a tombstone would make the row SYNCED and
 * deleted — and it would vanish from the worker's list in the same instant the
 * news arrived, taking the explanation with it. The record a worker walked to a
 * household for would simply stop existing, unannounced.
 */
export async function listRecords() {
  const user = await requireUser();

  // The filter reads only plaintext metadata (scope, deletion, sync state, and
  // whether a notice is present), so it runs on the stored rows; only the rows
  // it keeps are opened, from the cache warmed at unlock.
  const rows = await db.records
    .where("[organizationId+localUpdatedAt]")
    .between([user.organizationId, Dexie.minKey], [user.organizationId, Dexie.maxKey])
    .reverse()
    .filter(
      (row) =>
        canSeeRecord(row, user) &&
        (row.deletedAt === null ||
          row.syncState === SYNC_STATE.CONFLICT ||
          row.syncState === SYNC_STATE.REJECTED ||
          row.resolvedNotice != null)
    )
    .toArray();
  return openRecords(rows);
}

/**
 * The stored supervisor review of each of these records, by record id. Records
 * nobody has reviewed are simply absent from the map.
 *
 * Takes the rows the caller already has from listRecords(), so a review is only
 * ever read for a record this user may see: the reviews table itself is not
 * scoped, because on a shared phone it holds whatever every user's sync
 * brought, exactly like the records table does.
 */
export async function reviewsFor(records) {
  const ids = records.map((row) => row.id);
  const reviews = await Promise.all((await db.reviews.bulkGet(ids)).map(openReview));
  const byRecord = new Map();
  reviews.forEach((review, i) => {
    if (review) byRecord.set(ids[i], review);
  });
  return byRecord;
}

export async function getRecord(id) {
  const user = await requireUser();
  const row = await db.records.get(id);
  // A row outside this user's scope is reported as missing rather than
  // refused: whether it exists is itself none of this user's business.
  return canSeeRecord(row, user) ? openRecord(row) : null;
}

/**
 * How many changes this user's next sync will send — the same lastEditedBy
 * rule the push queue uses, so the number is exactly what Sync can clear.
 * Counts soft-deleted rows too: a pending deletion is unsent work like any
 * other.
 */
export async function countPendingRecords() {
  const user = await requireUser();
  return db.records
    .where("[lastEditedBy+syncState]")
    .equals([user.userId, SYNC_STATE.PENDING])
    .count();
}

/**
 * Unsynced work sitting on this device, counted across EVERY worker who has
 * used it — not only the one signed in now.
 *
 * This is the one read in the file that deliberately ignores the scoping every
 * other query enforces, and it exists precisely because that scoping is
 * otherwise total. Phones get handed on. A worker signs in, sees "0 waiting to
 * sync", and has no way to learn that a colleague's week of household visits is
 * sitting in the same IndexedDB — invisible to every list, every count and
 * every sync, because all of them are correctly scoped to the person holding
 * the phone. That is exactly the state in which a device gets wiped or passed
 * along, and the work is gone.
 *
 * Split by who made each unsent change (lastEditedBy), not who created the
 * record: "yours" has to mean "your Sync sends it". See countUnsynced in
 * scope.js.
 *
 * It returns counts only. Who the other worker is stays out of it: the rows the
 * warning is about may be outside the signed-in user's scope, and naming the
 * person behind them would say more about those rows than the list may.
 *
 * "Unsynced" is every row the server has not accepted — pending, conflicted and
 * rejected alike. A conflicted row's pushed copy does survive server-side in
 * record_conflicts, so counting it here errs toward warning about a record that
 * could in fact be recovered. That is the right direction to be wrong in.
 *
 * A full scan, because syncState is only indexed beside lastEditedBy and there
 * is no way to range across every editor at once. It runs when a screen loads
 * and before a destructive action, never in a loop.
 */
export async function countUnsyncedOnDevice() {
  const user = await getCachedUser();
  return countUnsynced(await db.records.toArray(), user);
}
