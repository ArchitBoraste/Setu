import { db } from "../db/index.js";
import { getCachedUser, updateCachedArea } from "../auth/authService.js";
import {
  NetworkError,
  NotAuthenticatedError,
  apiFetch,
} from "../lib/api.js";
import { getDeviceId } from "../lib/device.js";
import { samePayload } from "../lib/payload.js";
import { SYNC_STATE } from "../records/syncState.js";
import { belongsToPushQueue, canSeeRecord, seesWholeOrganisation } from "../records/scope.js";
import { refreshForms } from "./formSync.js";
import { loadCatalog } from "../forms/formStore.js";
import { deviceSensitiveFields, maskHeldCopies } from "../masking/deviceMasking.js";
import { ensureShortCodes, registerInstall } from "./deviceRegistration.js";
import { renumber } from "../records/shortCodeStore.js";
import {
  isReadable,
  openRecord,
  openRecords,
  sealRecord,
  sealRecordChanges,
  sealReview,
} from "../db/sealed.js";
import { LockedError, currentSession, isUnlocked } from "../crypto/keySession.js";
import { jitteredBackoff } from "./backoff.js";
import { isQuotaError } from "./syncStatusRules.js";
import { recordSyncHealth } from "./syncHealth.js";
import {
  dexieWithdrawnStore,
  isWithdrawnPushResult,
  purgeWithdrawn,
} from "../records/consentPurge.js";
import { settlePhotosOfAccepted } from "../photos/photoStore.js";
import { requeueMissingPhotos, sweepPhotosBeforePush, uploadPhotosOf } from "./photoUpload.js";
import { failureMessage } from "../photos/uploadRules.js";
import {
  PULL_ACTION,
  RESOLUTION_ACTION,
  classifyPulledRow,
  classifyResolution,
  heldForItsOwner,
  keyRefetchNeeded,
  maskRefetchNeeded,
  pulledMetadataPatch,
  readCursor,
  releaseLegacyDeletionLock,
  windowStart,
} from "./pullRules.js";
import {
  REVIEW_DECISION,
  isNewerReview,
  rejectionsToAnnounce,
  toStoredReview,
} from "../reviews/reviewRules.js";

// The only file in client/src that talks to the server about records. Capture
// writes to IndexedDB and returns; this moves what is there to the server on its
// own schedule, and nothing on the capture path waits for it.
//
// Rows are stored sealed (db/sealed.js). The push opens them just before they
// are sent; everything the server answers or sends is sealed before it is
// stored. A sync needs the key, so a locked app does not sync, and says so.
//
// A full sync is pushPending() then pullChanges(), in that order, and the reason
// is written out at the call site in executeSync(). pullChanges() reads three
// feeds over one window — resolutions, reviews, then records — and only then
// moves the cursor.

const PUSH_PATH = "/api/sync/push";
const PULL_PATH = "/api/sync/pull";
const RESOLUTIONS_PATH = "/api/sync/resolutions";
const REVIEWS_PATH = "/api/sync/reviews";

// Well under the server's 200 cap. Smaller batches finish inside the short
// connectivity windows a field phone actually gets, and a dropped response costs
// one batch of uncertainty rather than the whole queue's.
const PUSH_BATCH_SIZE = 50;
// How many times one sync renumbers records whose short code the server
// refused, before leaving them for the next sync. Once is the normal case (the
// server forgot this install, or two installs share an id); the bound is so a
// server that refuses every code cannot hold a sync in a loop.
const MAX_RENUMBER_ROUNDS = 3;
// The reason the server gives a refused short code. Not final, unlike every
// other rejection: the device takes its next number and pushes again itself.
const SHORT_CODE_CONFLICT = "short_code_conflict";
// How many times one sync uploads photos again for records the server
// answered "retry" (it did not hold every photo they name), before leaving
// them for the next sync. Bounded for the same reason as renumbering.
const MAX_PHOTO_ROUNDS = 2;

const MAX_PUSH_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

// A page well under the server's 500 cap. Each page is applied in its own
// transaction, so smaller pages mean less work thrown away when a pull is
// interrupted halfway down a village's worth of records.
const PULL_PAGE_SIZE = 100;

/**
 * THE DELTA CURSOR. The single most important value this device stores.
 *
 * It holds the string the SERVER returned as `serverTime`, byte for byte. It is
 * never parsed, never turned into a Date, never formatted and re-read, and never
 * compared against anything the device's own clock produced.
 *
 * Reparsing it would be enough to break it. The string carries no timezone, so
 * new Date(...) reads it in whatever zone the phone is set to; a device that
 * crosses a border, or whose user changes the setting, would shift its own
 * cursor by hours and either re-download everything or skip a day of records
 * permanently. Kept opaque, it is simply a token the server issued and the
 * device hands back.
 *
 * ONE PER USER, NOT ONE PER PHONE.
 *
 * A cursor says "everything in MY scope up to here has been applied". Scope is
 * per user — a field worker pulls their area, a supervisor the organisation.
 * A single device-wide cursor let one person's sync on a shared phone move it
 * past records and resolutions that were in someone else's scope and never
 * fetched for them. Nothing re-offers what falls below a cursor, so those never
 * arrived — and a row locked waiting for its resolution stayed locked for good.
 * Keyed by user, each person's window is theirs alone.
 *
 * AND STAMPED WITH THE SCOPE IT WAS ADVANCED IN. A user's scope can change
 * under them — a worker moved to another village — and a cursor from the old
 * one would skip the new one's older rows. The stored value is
 * { until, scope }; see THE CURSOR AND THE SCOPE IT WAS ADVANCED IN in
 * pullRules.js for how the server uses it and why it is not keyed by area.
 *
 * One cursor covers EVERY feed of a sync — resolutions, reviews and records —
 * and that is deliberate rather than an omission. All three are read over one
 * closed window and the cursor moves once, after all three have been applied.
 * Separate cursors could advance separately — records past a window whose
 * resolutions or reviews failed — which is the exact "moved past something
 * never delivered" failure this key exists to end.
 *
 * Written ONLY after the final page of every feed has been applied. Signing out
 * keeps it, so a worker returning to a shared phone resumes where they left off;
 * removeAccountFromDevice() clears the whole meta table, cursors included.
 */
const SYNC_CURSOR_PREFIX = "syncCursor:";

// When the server last answered this USER on this device, as the SERVER dated
// it — not Date.now(). Per user for the same reason as the cursor: on a shared
// phone, "Last synced 10:32" under the second worker's name would be the first
// worker's sync, telling them their records went up when they did not.
const LAST_SYNC_PREFIX = "serverSyncedAt:";

const cursorKey = (userId) => `${SYNC_CURSOR_PREFIX}${userId}`;
// Set by the Dexie upgrade that brought short codes (db/index.js, version
// 10): this user's next pull reads every record from the beginning, once.
const refetchKey = (userId) => `refetchAll:${userId}`;
const lastSyncKey = (userId) => `${LAST_SYNC_PREFIX}${userId}`;

// Fired after every sync attempt so any screen showing record state can re-read.
// A window event rather than a callback list: sync can start from a button in
// one component and from the "online" event with no component involved at all.
export const SYNC_EVENT = "setu:sync-finished";

export const PUSH_STATUS = {
  ACCEPTED: "accepted",
  CONFLICT: "conflict",
  REJECTED: "rejected",
  FAILED: "failed",
  // Not a verdict: the record names a photo the server does not hold yet. The
  // row stays pending; this sync uploads the photos named in `missing` and
  // pushes it again (see pushPending).
  RETRY: "retry",
};

/**
 * When the server last answered the signed-in user on this device, in the
 * server's own words. A string such as "2026-09-22 15:16:21.934000", for
 * display only.
 */
export async function getLastSyncAt() {
  const user = await getCachedUser();
  if (!user) return null;
  const row = await db.meta.get(lastSyncKey(user.userId));
  return typeof row?.value === "string" ? row.value : null;
}

// { until, scope }, or null for a user who has never synced on this phone,
// which pulls from the beginning — exactly like a fresh install. See REPLAY
// SAFETY in pullRules.js for why a full replay is harmless on both halves.
async function getSyncCursor(userId) {
  const row = await db.meta.get(cursorKey(userId));
  return readCursor(row?.value ?? null);
}

// The server answered one page of a sync in a different scope from the first.
// Someone changed this user's area or role while the sync was running.
class ScopeChangedError extends Error {
  constructor() {
    super("Your assignment changed while this sync was running.");
    this.name = "ScopeChangedError";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Full jitter between one request's tries; see backoff.js for why. The
// constants stay here, where bench/lib/clientConstants.js reads them.
function backoffDelay(attempt) {
  return jitteredBackoff(attempt, { baseMs: BASE_BACKOFF_MS, maxMs: MAX_BACKOFF_MS });
}

/**
 * What goes on the wire.
 *
 * organizationId, createdBy, createdAt and updatedAt are all deliberately
 * absent. The server takes ownership from the verified JWT and every timestamp
 * from its own clock, so sending them would only invite some later version of
 * this route to trust them.
 *
 * deleted is a boolean, not deletedAt, for the same reason: the device is
 * authoritative on WHETHER a row was deleted and never on WHEN.
 */
function toWire(row, deviceId) {
  return {
    id: row.id,
    // THIS device, not row.deviceId.
    //
    // row.deviceId is the phone that AUTHORED the row, and a pull overwrites it
    // with whatever device last wrote the server's copy. Sending that value made
    // this device claim to be another one — and records.device_id is the
    // discriminator the server's idempotency rule turns on. Phone B editing a
    // record it pulled from phone A would push under A's id, and a stale base
    // would then be read as A's own lost response and silently ACCEPTED: B's
    // edit overwriting A's with no conflict raised and no trace that two people
    // had disagreed.
    //
    // The field means "the phone this write came from", so it is answered by the
    // phone the write is coming from.
    deviceId,
    formType: row.formType,
    formVersion: row.formVersion,
    payload: row.payload,
    // The last version the SERVER confirmed, which is the base of the three-way
    // comparison. Not row.version: the local counter says how many times this
    // phone has written the row, which tells the server nothing about what the
    // edit was made from.
    baseVersion: row.syncedVersion ?? null,
    deleted: row.deletedAt !== null,
    // Read by the server only from the push that inserts the record, and
    // ignored on every later one. ensureShortCodes() numbered every unsent row
    // before this push began.
    shortCode: row.shortCode ?? null,
    // The household's consent, likewise read only from the insert: sent until
    // the server has confirmed a version (syncedVersion null), never after.
    consent: row.syncedVersion == null ? (row.consent ?? null) : null,
  };
}

/**
 * The changes this user made that the server has not got.
 *
 * Selected by lastEditedBy — who made the change — through the compound index,
 * never by createdBy and never by a global scan of pending rows. Once a record
 * can be changed by someone other than the person who captured it, createdBy
 * answers the wrong question: a supervisor's edit to worker A's record would
 * never be pushed by the supervisor, and would be pushed under A's token the
 * next time A signed in on the same phone — A's name on a change A never made.
 *
 * Phones are handed between workers, and a change made by A must not reach the
 * server under B's token, which is the only one the device holds once B signs
 * in. Leaving A's changes pending is the correct behaviour: they are still A's
 * work and still on the device, waiting for A to sign in again.
 *
 * `seen` excludes rows this run has already had an answer about. A row that
 * comes back FAILED, or that the worker edited mid-flight, stays pending on
 * purpose, and without this the loop that drains the queue would keep picking it
 * up and never terminate.
 */
async function collectPendingBatch(user, seen, summary) {
  for (;;) {
    const rows = await db.records
      .where("[lastEditedBy+syncState]")
      .equals([user.userId, SYNC_STATE.PENDING])
      .limit(PUSH_BATCH_SIZE + seen.size)
      .toArray();

    // The index already answers the question; the predicate is the tested
    // statement of it, applied again so the two cannot quietly disagree.
    const candidates = rows
      .filter((row) => !seen.has(row.id) && belongsToPushQueue(row, user))
      .slice(0, PUSH_BATCH_SIZE);
    if (candidates.length === 0) return [];

    // Opened here, just before sending: the wire carries the answers in the
    // clear (over HTTPS), and the stored row stays sealed. A row this user's
    // key cannot open — sealed under a key this phone has since lost, see
    // establishOnlineKey — cannot be sent; it is counted and passed over,
    // never sent as ciphertext.
    const opened = await openRecords(candidates);
    const openedIds = new Set(opened.map((row) => row.id));
    for (const row of candidates) {
      if (openedIds.has(row.id)) continue;
      seen.add(row.id);
      summary.unreadable += 1;
    }
    if (opened.length > 0) return opened;
  }
}

/**
 * Sends one batch, retrying only transport failures.
 *
 * NetworkError is the single retryable case: it means the request never reached
 * a server that looked at it. Anything else is an answer, and repeating a
 * request the server has already considered just asks it to say no again — an
 * ApiError (4xx) will not become a 2xx by being sent twice, and
 * NotAuthenticatedError needs a person, not a retry.
 */
async function pushBatchWithRetry(records) {
  let attempt = 0;

  for (;;) {
    try {
      return await apiFetch(PUSH_PATH, { method: "POST", body: { records } });
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;

      attempt += 1;
      if (attempt >= MAX_PUSH_ATTEMPTS) throw error;
      await sleep(backoffDelay(attempt));
    }
  }
}

/**
 * Writes the server's answers back onto the local rows.
 *
 * Every row is re-read inside the transaction rather than trusting the copy that
 * was sent. The request took time, and during it the worker may have edited the
 * record, signed out, or had the device wiped.
 */
// What applyResults will store from each answer, sealed before its transaction
// opens. Every one of these comes from the server's answer, not from the row,
// so nothing is lost by encrypting early; one the row then has no use for (an
// edit landed in flight) is simply not written.
async function sealAnswers(results, sentById) {
  const sealed = new Map();
  await Promise.all(
    results.map(async (result) => {
      if (!sentById.has(result.id)) return;
      if (result.status === PUSH_STATUS.ACCEPTED && result.payload && Array.isArray(result.maskedFields)) {
        sealed.set(result.id, await sealRecordChanges(result.id, { payload: result.payload }));
      } else if (result.status === PUSH_STATUS.CONFLICT) {
        sealed.set(result.id, await sealRecordChanges(result.id, { serverConflict: result.server }));
      } else if (result.status === PUSH_STATUS.REJECTED && result.reason !== SHORT_CODE_CONFLICT) {
        sealed.set(
          result.id,
          await sealRecordChanges(result.id, {
            syncError: {
              reason: result.reason ?? "unknown",
              message: result.message ?? "The server refused this record.",
              at: Date.now(),
            },
          })
        );
      }
    })
  );
  return sealed;
}

async function applyResults(user, sentById, results, summary, refusedCodes, photoRetries) {
  const sealedById = await sealAnswers(results, sentById);
  await db.transaction("rw", db.records, db.reviews, db.attachments, db.attachmentBytes, async () => {
    for (const result of results) {
      const sent = sentById.get(result.id);
      // An answer about a record this device did not send. Nothing sensible to
      // do with it, and applying it blind would let a reply rewrite an unrelated
      // row.
      if (!sent) continue;

      // The household withdrew consent and the server erased the record. This
      // copy goes too, unsent edit and all, whoever holds the row now: see
      // records/consentPurge.js for why this, and only this, overrides the
      // unsent-work rule.
      if (isWithdrawnPushResult(result)) {
        summary.purged += await purgeWithdrawn(dexieWithdrawnStore(), [result.id]);
        continue;
      }

      const row = await db.records.get(result.id);
      // Gone, or the device changed hands mid-sync. Either way the change this
      // answer is about is no longer this user's.
      if (!row || row.lastEditedBy !== user.userId) continue;

      if (result.status === PUSH_STATUS.ACCEPTED) {
        // The server accepted the state that was SENT. If the worker edited the
        // row while the request was in flight, the device now holds something
        // newer than the server does, so the row has to stay pending — marking
        // it synced would strand that edit on the phone forever.
        const editedInFlight = row.version !== sent.version;

        // syncedVersion moves either way. The server really did issue this
        // version, and it is the base the next push must send; holding it back
        // would make that push arrive with a stale base.
        await db.records.update(row.id, {
          syncedVersion: result.version,
          serverUpdatedAt: result.serverUpdatedAt,
          syncState: editedInFlight ? SYNC_STATE.PENDING : SYNC_STATE.SYNCED,
          syncError: null,
          // The device's provisional tombstone date, replaced by the server's.
          // A local delete has to write some date before it can be sent and the
          // only clock it has is its own; this is the moment the authoritative
          // value arrives. Guarded on the row still being deleted, because a
          // worker may have changed it while the request was in the air, and on
          // the server actually having sent one.
          ...(row.deletedAt !== null && typeof result.deletedAt === "string"
            ? { deletedAt: result.deletedAt }
            : {}),
          // Likewise the area: a capture carries the area this device last knew,
          // and the server has just filed it under the real one. Null is a real
          // answer here (a user with no area); only a missing field is not.
          ...(result.areaId !== undefined ? { areaId: result.areaId } : {}),
          // And the code the record is known by on the server: the one sent,
          // or for a replayed insert from an older build, none.
          ...(result.shortCode !== undefined ? { shortCode: result.shortCode } : {}),
          // A supervisor's or admin's answers as the server keeps them for
          // their phone: masked (see server/masking/syncMasking.js), so what
          // they captured does not stay here whole. Only when the row still
          // holds what was sent; an edit made in flight keeps its own.
          ...(!editedInFlight && result.payload && Array.isArray(result.maskedFields)
            ? { ...sealedById.get(row.id), maskedFields: result.maskedFields }
            : {}),
        });
        // Its photos are now the server's too: kept as evictable copies, and
        // any the accepted version does not name (a masked echo names none)
        // leave the phone. Not after an edit in flight, whose photos are
        // still to be sent.
        if (!editedInFlight) {
          await settlePhotosOfAccepted(
            row.id,
            result.payload && Array.isArray(result.maskedFields) ? result.payload : sent.payload
          );
        }
        summary.accepted += 1;
        continue;
      }

      if (result.status === PUSH_STATUS.RETRY) {
        // Left pending, untouched. pushPending uploads what is missing and
        // sends the record again.
        photoRetries.set(row.id, Array.isArray(result.missing) ? result.missing : []);
        summary.photoRetries += 1;
        continue;
      }

      if (result.status === PUSH_STATUS.CONFLICT) {
        // Keep the copy already on screen if this row is not the one currently
        // in conflict: a late answer to an older push would otherwise replace
        // the server version a worker is in the middle of reading with a staler
        // one.
        const keepExisting =
          row.serverConflict != null && row.syncState !== SYNC_STATE.CONFLICT;

        await db.records.update(row.id, {
          syncState: SYNC_STATE.CONFLICT,
          ...(keepExisting ? {} : sealedById.get(row.id)),
          syncError: null,
        });
        summary.conflicts += 1;
        continue;
      }

      if (result.status === PUSH_STATUS.REJECTED && result.reason === SHORT_CODE_CONFLICT) {
        // The one rejection that is not final, and not the worker's to fix:
        // the code is taken, or not this install's. The row stays PENDING and
        // pushPending() renumbers it and sends it again.
        refusedCodes.add(row.id);
        summary.renumbered += 1;
        continue;
      }

      if (result.status === PUSH_STATUS.REJECTED) {
        // A rejection is final. The row leaves PENDING, and since the push queue
        // only ever selects PENDING rows it is structurally impossible for this
        // to be retried — no attempt counter to get wrong, no backoff to tune. A
        // malformed record does not become valid by being sent again, and a
        // device that kept trying would burn a field worker's data allowance on
        // a request that can only fail.
        //
        // Nothing is deleted. The row stays on the device with its reason
        // attached, because a rejected household visit is still collected data.
        await db.records.update(row.id, {
          syncState: SYNC_STATE.REJECTED,
          // { reason, message, at }, sealed: the server's message can quote
          // an answer.
          ...sealedById.get(row.id),
        });
        summary.rejected += 1;
        continue;
      }

      // FAILED: the server did not reach a verdict. Left PENDING untouched so
      // the next sync picks it up.
      summary.failed += 1;
    }
  });
}

// A record held back because of a photo: the reason, sealed like any server
// message, on the row (still PENDING, so the next sync tries again). Only
// while the row is still this user's unsent change.
async function notePhotoProblem(user, id, message) {
  const sealed = await sealRecordChanges(id, { syncError: { reason: "photo", message, at: Date.now() } });
  await db.transaction("rw", db.records, async () => {
    const row = await db.records.get(id);
    if (!row || row.lastEditedBy !== user.userId || row.syncState !== SYNC_STATE.PENDING) return;
    await db.records.update(id, { syncError: sealed.syncError, sealedWith: sealed.sealedWith });
  });
}

async function pushPending(user, summary) {
  const seen = new Set();
  // Read once for the whole push: it is one value per install, and asking per
  // batch would open a Dexie transaction for something that cannot change.
  const deviceId = await getDeviceId();
  let renumberRounds = 0;
  let photoRounds = 0;
  await sweepPhotosBeforePush(user);

  for (;;) {
    const collected = await collectPendingBatch(user, seen, summary);
    if (collected.length === 0) return;

    // PHOTOS FIRST. Every photo a record names goes up before the record:
    // the server accepts no payload naming a photo it does not hold whole.
    // A record whose photos did not all make it waits, pending, for the next
    // sync; one whose photo can never be sent says so on the row.
    const { held } = await uploadPhotosOf(user, collected, summary);
    for (const [id, message] of held) {
      seen.add(id);
      await notePhotoProblem(user, id, message);
    }
    const batch = collected.filter((row) => !held.has(row.id));
    if (batch.length === 0) continue;

    const sentById = new Map(batch.map((row) => [row.id, row]));
    summary.attempted += batch.length;

    const refusedCodes = new Set();
    const photoRetries = new Map();
    const response = await pushBatchWithRetry(batch.map((row) => toWire(row, deviceId)));
    await applyResults(user, sentById, response.results ?? [], summary, refusedCodes, photoRetries);

    // Marked seen whatever the answer was, including the rows that stayed
    // pending, so this run cannot loop on them.
    for (const row of batch) seen.add(row.id);

    // RETRY: the server did not hold every photo a record names (this phone
    // thought one was uploaded, or an unfinished upload was cleared after a
    // day). The ones still on the phone are queued again and the record is
    // sent again; one no longer on the phone is a problem only the worker can
    // fix, by removing and retaking it.
    if (photoRetries.size > 0 && photoRounds < MAX_PHOTO_ROUNDS) {
      photoRounds += 1;
      for (const [id, missing] of photoRetries) {
        const lost = await requeueMissingPhotos(user.userId, missing);
        if (lost.length > 0) {
          await notePhotoProblem(user, id, failureMessage("lost"));
          continue;
        }
        seen.delete(id);
      }
    }

    // SHORT_CODE_CONFLICT: ask the server for this install's prefix again
    // (it may have changed, if the server lost the registration), give the
    // refused records the next numbers, and let this run send them again.
    // Bounded, so a server that refuses every code ends the loop.
    if (refusedCodes.size > 0 && renumberRounds < MAX_RENUMBER_ROUNDS) {
      renumberRounds += 1;
      try {
        await registerInstall();
      } catch (error) {
        // Without a confirmed prefix, new numbers could be refused for the
        // same reason. The rows stay pending for the next sync; what this one
        // already pushed is not undone by giving up here.
        console.warn("[sync] could not re-register for short codes", error);
        continue;
      }
      await renumber([...refusedCodes]);
      for (const id of refusedCodes) seen.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// PULL
// ---------------------------------------------------------------------------

/**
 * One page of the delta window.
 *
 * Retries on transport failure only, exactly as the push does: a NetworkError
 * means nothing was heard back, while an ApiError is the server's considered
 * answer and asking again only gets it repeated.
 *
 * A pull is naturally idempotent — it reads a closed window and writes nothing
 * on the server — so an interrupted page can simply be asked for again.
 */
async function getWithRetry(path, params) {
  let attempt = 0;
  for (;;) {
    try {
      return await apiFetch(`${path}?${params.toString()}`);
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error;

      attempt += 1;
      if (attempt >= MAX_PUSH_ATTEMPTS) throw error;
      await sleep(backoffDelay(attempt));
    }
  }
}

// `since` and `scope` always travel together: the cursor and the scope it was
// advanced in. The server ignores the one if the other is not current.
function windowParams({ since, scope, until, limit }) {
  const params = new URLSearchParams();
  if (since) params.set("since", since);
  if (scope) params.set("scope", scope);
  if (until) params.set("until", until);
  params.set("limit", String(limit));
  return params;
}

// deviceId tells the server which install is asking, so the page leaves out the
// rows whose current version this install wrote itself. It already holds every
// one of them, and without this each push came back once as a download the
// device threw away (see parseDeviceId in server/sync/pullRules.js). Only the
// record feed takes it: resolutions are written by a supervisor, never by a
// device, so there is nothing of this phone's to leave out there.
function pullPageWithRetry({ since, scope, until, after, limit, deviceId }) {
  const params = windowParams({ since, scope, until, limit });
  if (deviceId) params.set("deviceId", deviceId);
  if (after) {
    params.set("afterUpdatedAt", after.updatedAt);
    params.set("afterId", after.id);
  }
  return getWithRetry(PULL_PATH, params);
}

// The keyset here is a position in resolved_at, not updated_at. Two feeds, two
// parameter names, so one can never be paged with the other's cursor.
function resolutionPageWithRetry({ since, scope, until, after, limit }) {
  const params = windowParams({ since, scope, until, limit });
  if (after) {
    params.set("afterResolvedAt", after.resolvedAt);
    params.set("afterId", after.id);
  }
  return getWithRetry(RESOLUTIONS_PATH, params);
}

// And a position in reviewed_at, under a third name. No deviceId: a review is
// written by a supervisor's request, never by a device, so there is nothing of
// this phone's to leave out.
function reviewPageWithRetry({ since, scope, until, after, limit }) {
  const params = windowParams({ since, scope, until, limit });
  if (after) {
    params.set("afterReviewedAt", after.reviewedAt);
    params.set("afterId", after.id);
  }
  return getWithRetry(REVIEWS_PATH, params);
}

/**
 * The server's copy, shaped for the local store.
 *
 * localUpdatedAt is the device clock and orders the worker's list; it means
 * "when this device last wrote this row", which a pull is. It is emphatically
 * not a cursor — that is serverUpdatedAt, which is the server's string, stored
 * unchanged.
 */
function toLocalRow(remote, organizationId, previous) {
  return {
    id: remote.id,
    organizationId,
    createdBy: remote.createdBy,
    // Display only. Null when the server did not record one, and shown as such.
    createdByName: remote.createdByName ?? null,
    updatedByName: remote.updatedByName ?? null,
    // The server's last editor. Only a LOCAL write makes a row pending, and
    // every local write sets this to whoever made it, so on a synced copy it
    // never selects anything into a push queue.
    lastEditedBy: remote.updatedBy ?? null,
    // What decides who on this phone may be shown the row. See canSeeRecord.
    areaId: remote.areaId ?? null,
    deviceId: remote.deviceId,
    formType: remote.formType,
    formVersion: remote.formVersion,
    payload: remote.payload,
    // Which answers this copy holds only as masks: every sensitive answer
    // when a supervisor or admin pulled it, none when a field worker did.
    // Those fields are read-only on screen, and the push sends the masks
    // back for the server to read as "unchanged".
    maskedFields: Array.isArray(remote.maskedFields) ? remote.maskedFields : [],
    // How the household's consent was recorded, as the server keeps it. A
    // server from before consent sends none, and the phone keeps its own.
    consent: remote.consent !== undefined ? remote.consent : (previous?.consent ?? null),
    version: remote.version,
    createdAt: previous?.createdAt ?? Date.now(),
    localUpdatedAt: Date.now(),
    serverUpdatedAt: remote.updatedAt,
    // The server has confirmed this version by definition: it just sent it.
    syncedVersion: remote.version,
    // The server's code. A server from before codes sends none, and the
    // device keeps what it had rather than forgetting it.
    shortCode: remote.shortCode !== undefined ? remote.shortCode : (previous?.shortCode ?? null),
    serverConflict: null,
    // Carried across, because this is a whole-row put and every field not named
    // here is dropped. A supervisor's decision is news the worker has not
    // acknowledged yet; the next ordinary pull of the same record must not
    // quietly take the explanation off their screen — least of all when the
    // notice is holding the only local copy of the answers that were discarded.
    resolvedNotice: previous?.resolvedNotice ?? null,
    // The server's deletion time, stored unchanged. Both sides of deletedAt are
    // the same representation now (see lib/time.js), so this is simply the
    // authoritative value replacing whatever the device had guessed — dated by
    // the machine that actually made the decision.
    deletedAt: remote.deletedAt,
    syncState: SYNC_STATE.SYNCED,
    syncError: null,
  };
}

/**
 * Applies one page, in one Dexie transaction.
 *
 * The transaction boundary is the page, and it matters: a pull that dies halfway
 * through writing a page must leave that page entirely unapplied, because the
 * cursor is only written after the LAST page. Half a page applied with the
 * cursor unmoved is harmless — it gets re-fetched — but half a page applied
 * with a partially-updated row is not.
 */
// The answers and names a pulled row brings, sealed for this user before the
// page's transaction opens, in parallel. Used when the row is inserted or
// overwritten; a row that turns out to be a SKIP simply does not use them.
async function sealPulledFields(remote) {
  const fields = {
    payload: remote.payload,
    createdByName: remote.createdByName ?? null,
    updatedByName: remote.updatedByName ?? null,
    ...(remote.consent !== undefined ? { consent: remote.consent } : {}),
  };
  return sealRecordChanges(remote.id, fields);
}

/**
 * The local row a pulled record is judged against.
 *
 * A row sealed for ANOTHER user on this phone is not this user's to read. If
 * it holds that user's unsent work or an unread notice (heldForItsOwner) it is
 * left exactly as it is — only a consent purge may touch it. Otherwise it is
 * just an earlier copy of the server's record, and the pulled one replaces it
 * as if the phone held nothing, sealed for the user syncing now.
 */
function judgedLocal(stored) {
  if (!stored || isReadable(stored)) return { local: stored ?? null, foreignHeld: false };
  if (heldForItsOwner(stored)) return { local: stored, foreignHeld: true };
  return { local: null, foreignHeld: false };
}

async function applyPulledPage(user, records, summary) {
  if (records.length === 0) return;

  // Sealed up front only for the rows that will likely be written, judged
  // from a read before the transaction; the transaction judges again and
  // seals anything it then needs on the spot.
  const before = await db.records.bulkGet(records.map((remote) => remote.id));
  const presealed = new Map();
  await Promise.all(
    records.map(async (remote, i) => {
      const { local, foreignHeld } = judgedLocal(before[i]);
      if (foreignHeld) return;
      const { action } = classifyPulledRow(local, remote);
      if (action === PULL_ACTION.INSERT || action === PULL_ACTION.OVERWRITE) {
        presealed.set(remote.id, await sealPulledFields(remote));
      }
    })
  );

  await db.transaction("rw", db.records, db.reviews, db.attachments, db.attachmentBytes, async () => {
    for (const remote of records) {
      const stored = await db.records.get(remote.id);
      const { local, foreignHeld } = judgedLocal(stored);
      const { action } = classifyPulledRow(local, remote);
      summary.pulled += 1;

      // Another user's unsent work or unread notice. Not this sync's to
      // change — unless the household withdrew consent, which deletes it
      // whoever it belongs to (records/consentPurge.js).
      if (foreignHeld && action !== PULL_ACTION.PURGE) {
        summary.heldBack += 1;
        continue;
      }

      if (action === PULL_ACTION.PURGE) {
        // Consent withdrawn. Counted only when there was a copy to delete; a
        // review may be held for a record this phone never stored.
        const purged = await purgeWithdrawn(dexieWithdrawnStore(), [remote.id]);
        if (stored) summary.purged += purged;
        continue;
      }

      if (action === PULL_ACTION.SKIP) {
        // Already at this version — but perhaps without its area or names,
        // which decide who on this phone the row is shown to. See
        // pulledMetadataPatch; nothing the record says is touched.
        // Compared with the opened row: the names are sealed, and a stored
        // envelope never equals the server's string.
        const opened = await openRecord(local);
        const patch = opened ? pulledMetadataPatch(opened, remote) : null;
        if (patch) await db.records.update(remote.id, await sealRecordChanges(remote.id, patch));
        continue;
      }

      if (action === PULL_ACTION.KEEP_LOCAL) {
        // Deliberately nothing. See pullRules.js — touching syncedVersion here
        // would make the next push silently overwrite another device's edit.
        summary.heldBack += 1;
        continue;
      }

      if (action === PULL_ACTION.REFRESH_CONFLICT) {
        await db.records.update(remote.id, await sealRecordChanges(remote.id, { serverConflict: remote }));
        summary.pullConflicts += 1;
        continue;
      }

      if (action === PULL_ACTION.KEEP_LOCAL_DELETED) {
        // The worker's row stays exactly as it is — payload, syncedVersion, and
        // above all syncState, so it stays in the push queue. Only the server's
        // tombstone is stored beside it, so the worker is told the record was
        // deleted and that their copy is going to a supervisor. The next push
        // files the conflict on the server; see the tombstone case in
        // pullRules.js for why that push cannot undo the deletion.
        await db.records.update(remote.id, await sealRecordChanges(remote.id, { serverConflict: remote }));
        summary.deletedOnServer += 1;
        continue;
      }

      // INSERT and OVERWRITE. organizationId comes from the signed-in user
      // rather than the wire: the server scopes the query to that organisation
      // already, and the row has no business carrying a second opinion.
      //
      // Sealed: the fields presealed above, and anything carried across from
      // the earlier copy that is still plaintext (a row from before
      // encryption) sealed here.
      const sealedFields = presealed.get(remote.id) ?? (await sealPulledFields(remote));
      await db.records.put(await sealRecord({ ...toLocalRow(remote, user.organizationId, local), ...sealedFields }));
      summary.applied += 1;
      // A copy sealed for another user, replaced, is not news to anyone.
      if (!stored) summary.received += 1;
    }
  });
}

/**
 * What the worker is told, kept on the row itself.
 *
 * `discardedPayload` is the copy THIS DEVICE was holding when the resolution
 * landed — the one the adopt below is about to overwrite.
 *
 * THE GUARANTEE, stated plainly, because a kept_server resolution destroys a
 * worker's local answers and this is the only thing standing between that and a
 * silent loss:
 *
 *   1. It is snapshotted HERE, before db.records.put() replaces the payload, in
 *      the same Dexie transaction. There is no window in which the local copy is
 *      gone and the notice does not yet hold it.
 *   2. The row stays in the worker's list while the notice is set, even if the
 *      resolution deleted it — listRecords() keeps any row carrying one — so the
 *      copy is on screen, not merely in storage.
 *   3. It survives the device entirely. The same payload is the row in
 *      record_conflicts on the server, which resolution never deletes; that is
 *      exactly why the conflict row outlives the decision. So even a phone that
 *      is wiped, lost, or dismissed too fast has not taken the last copy with
 *      it, and dismissResolutionNotice() says so before it asks.
 *
 * It is set only when the copy is actually being replaced by something
 * different. On a kept_client resolution the worker's own copy is what WON, so
 * there is nothing discarded, and telling them their data was dropped when it
 * was adopted would be its own kind of wrong.
 */
function toResolutionNotice(user, resolution, discarded, local) {
  // What the record said on the SERVER immediately before the decision replaced
  // it — as opposed to `discarded`, which is what THIS PHONE was holding.
  //
  // The server's copy is used rather than whatever this row holds, even though
  // resolutions now run before the record pages and the row is still untouched
  // at this point. The row may be several versions behind — a phone offline for
  // a week — and what it holds is then OLDER than what the decision replaced.
  // Showing that as "what the record said before" would put the wrong answers in
  // front of the worker. record_conflicts.superseded_payload is the exact
  // version the supervisor overrode.
  //
  // Kept only when it tells the worker something: not when it matches what the
  // record says now, and not when it would repeat the discarded copy shown
  // beside it.
  const superseded = resolution.superseded ?? null;
  const showSuperseded =
    superseded !== null &&
    !samePayload(superseded.payload, resolution.record.payload) &&
    !(discarded && samePayload(discarded.payload, superseded.payload));

  return {
    conflictId: resolution.conflictId,
    resolution: resolution.resolution,
    resolvedAt: resolution.resolvedAt,
    resolvedByName: resolution.resolvedByName ?? null,
    // Whether the copy under judgement was THIS user's push.
    //
    // The feed also reaches the worker who captured the record without having
    // submitted anything, and the two need opposite sentences: "a supervisor
    // kept your version" is false for the second, and telling somebody their
    // data won when it was never in question is how a notice stops being read.
    submittedByMe: resolution.submitted?.byId === user.userId,
    // Whether the copy under judgement was itself a deletion. "A supervisor kept
    // your version" is only a complete sentence when that version and the
    // record's current state agree about whether the household still exists.
    submittedDeleted: resolution.submitted?.deleted === true,
    // The decision put a deleted household back in the register.
    //
    // Worked out here rather than sent by the server, because record_conflicts
    // keeps what a resolution replaced but not whether the record was deleted
    // before it. This phone knows: resolutions run before the record pages, so
    // the row still shows the server's state as this phone last saw it — as the
    // tombstone beside a conflicted or unsent row, or as the synced row itself.
    // Only keep-worker can restore, so only keep-worker is credited with it.
    restored:
      resolution.resolution === "kept_client" &&
      resolution.record?.deletedAt == null &&
      heldAsDeleted(local),
    discardedPayload: discarded ? discarded.payload : null,
    discardedVersion: discarded ? discarded.version : null,
    // Which form version each kept copy was captured under, so the comparison
    // labels it with that version's fields. Absent on notices written before
    // form definitions; the screen falls back to the record's own version.
    discardedFormVersion: discarded ? (discarded.formVersion ?? null) : null,
    supersededPayload: showSuperseded ? superseded.payload : null,
    supersededVersion: showSuperseded ? superseded.version : null,
    supersededFormVersion: showSuperseded ? (superseded.formVersion ?? null) : null,
    // Device clock, and only ever used to order notices on screen.
    noticedAt: Date.now(),
  };
}

// Whether this phone's row showed the record as deleted on the server.
function heldAsDeleted(local) {
  if (!local) return false;
  if (local.serverConflict?.deletedAt != null) return true;
  return local.syncState === SYNC_STATE.SYNCED && local.deletedAt != null;
}

/**
 * Applies one page of resolutions, in one Dexie transaction.
 *
 * Runs BEFORE the record pages of the same window, and the order matters. The
 * decision whether to tell a worker about a resolution turns on whether their
 * row still holds the version it replaced (see heldReplacedVersion() in
 * pullRules.js). Run after the records, the ordinary pull would already have
 * overwritten that row with the new version, and the evidence would be gone —
 * so every notice would either be lost or have to be guessed at.
 *
 * Nothing the record pages do afterwards undoes this: an adopted row is synced
 * at the server's version, so its record arrives as SKIP; a notified row keeps
 * its notice through an overwrite (toLocalRow carries it across); and a row
 * still locked for a different dispute only has its server copy refreshed.
 */
async function applyResolutions(user, resolutions, summary, deviceId) {
  if (resolutions.length === 0) return;

  await db.transaction("rw", db.records, db.reviews, db.attachments, db.attachmentBytes, async () => {
    for (const resolution of resolutions) {
      const stored = await db.records.get(resolution.recordId);

      // Consent withdrawn: delete the copy before anything else is asked,
      // including whether the signed-in user may see the row — or open it.
      // Deleting what the household asked to have deleted is right for every
      // user, and needs no key.
      if (stored && classifyResolution(stored, resolution, deviceId).action === RESOLUTION_ACTION.PURGE) {
        summary.purged += await purgeWithdrawn(dexieWithdrawnStore(), [stored.id]);
        continue;
      }

      // Sealed for another user on this phone: their resolution comes in their
      // own feed, which their cursor has not passed. And a copy this user
      // cannot open is not one to compare or replace.
      if (stored && !isReadable(stored)) continue;
      const local = stored ? await openRecord(stored) : null;
      if (stored && !local) continue;

      // Re-read inside the transaction and re-checked, exactly as the push
      // results are: the request took time, and the device may have changed
      // hands during it. By scope, not createdBy: a supervisor whose edit to a
      // worker's record raised a conflict needs that conflict's resolution to
      // unlock their row.
      if (local && !canSeeRecord(local, user)) continue;

      const { action } = classifyResolution(local ?? null, resolution, deviceId);

      if (action === RESOLUTION_ACTION.SKIP) continue;

      if (action === RESOLUTION_ACTION.NOTIFY) {
        // The record is NOT touched. Only the notice is written, so a row
        // holding unsent work keeps it and a synced row is not churned.
        await db.records.update(
          local.id,
          await sealRecordChanges(local.id, {
            resolvedNotice: toResolutionNotice(user, resolution, null, local),
          })
        );
        summary.resolutionsNoticed += 1;
        continue;
      }

      // ADOPT. The dispute is settled, so the server's copy becomes this
      // device's copy whole — payload, version, form identity and tombstone —
      // and syncedVersion advances to the server's version. That last field is
      // the entire point: it is the base the next push sends, and until it moves
      // every push from this row arrives stale and conflicts again.
      const replaced = !samePayload(local.payload, resolution.record.payload);

      await db.records.put(
        await sealRecord({
          ...toLocalRow(resolution.record, user.organizationId, local),
          resolvedNotice: toResolutionNotice(user, resolution, replaced ? local : null, local),
        })
      );
      summary.resolutionsApplied += 1;
    }
  });
}

// The scope key a page says it was served in, or null.
function servedKey(page) {
  return typeof page?.scope?.key === "string" ? page.scope.key : null;
}

/**
 * Takes on the area the server says this user is in now, and returns the user
 * the rest of the sync should be applied as.
 *
 * Done before any row is applied, so a worker moved to another village has the
 * new village's rows judged against the new village — and the list they see
 * afterwards is filtered by it, without having to sign out and in again.
 */
async function adoptServedArea(user, served) {
  const areaId = served.areaId ?? null;
  const areaName = served.areaName ?? null;
  if (areaId === user.areaId && areaName === user.areaName) return user;

  await updateCachedArea(user.userId, { areaId, areaName });
  return { ...user, areaId, areaName };
}

/**
 * Walks the resolutions feed over one closed window, and returns that window's
 * upper edge and the scope it was served in, for the record pull to reuse.
 *
 * It goes first, so it is the feed that fixes the edge: its first page's
 * serverTime becomes `until` for every page of all three feeds, and one sync
 * reads one interval across them. The first page's scope is likewise the scope of
 * the whole sync; a later page served in another one means the user was moved
 * mid-sync, and the sync stops with the cursor unmoved.
 */
async function pullResolutions(user, summary, { since, scope, deviceId }) {
  let until = null;
  let served = null;
  let current = user;
  let after = null;
  let pages = 0;

  for (;;) {
    const page = await resolutionPageWithRetry({
      since,
      scope,
      until,
      after,
      limit: PULL_PAGE_SIZE,
    });

    if (pages === 0) {
      until = page.serverTime ?? null;
      served = servedKey(page) ? page.scope : null;
      // Nothing to window or stamp a cursor with. Stop before applying anything.
      if (!until || !served) return { until: null, served: null, user };
      current = await adoptServedArea(user, served);
    } else if (servedKey(page) !== served.key) {
      throw new ScopeChangedError();
    }

    await applyResolutions(current, page.resolutions ?? [], summary, deviceId);
    pages += 1;

    if (!page.hasMore || !page.nextCursor) break;
    after = page.nextCursor;
  }

  summary.resolutionPages = pages;
  return { until, served, user: current };
}

/**
 * Applies one page of reviews, in one Dexie transaction.
 *
 * Only the reviews table is written. A review never changes a record — on the
 * server or here — so nothing in this function can touch a household's
 * answers, its version or its place in the push queue, whatever a response
 * says. The record and its review meet only on screen (reviewBadge).
 *
 * The newest review per record wins and anything older is ignored (see
 * isNewerReview), which is what makes a replayed window harmless: a full pull
 * from the epoch delivers every review again, and every one that is already
 * here, or already superseded here, changes nothing. That holds across users
 * on a shared phone too, since the newest decision about a record is the same
 * news whoever's sync brought it.
 *
 * `rejected` collects the records a rejection was stored for, so the sync can
 * say afterwards how many need fixing — once the record pages have landed and
 * it can tell which of them the worker has not already fixed.
 */
async function applyReviews(reviews, summary, rejected) {
  // Without these the review cannot be ordered or keyed, and storing it would
  // only give a later, well-formed one something odd to beat.
  const wellFormed = reviews.filter(
    (wire) =>
      typeof wire?.recordId === "string" &&
      typeof wire.reviewId === "string" &&
      typeof wire.reviewedAt === "string"
  );
  if (wellFormed.length === 0) return;

  // Remarks and the reviewer's name, sealed before the transaction opens.
  const sealed = await Promise.all(wellFormed.map((wire) => sealReview(toStoredReview(wire))));

  await db.transaction("rw", db.reviews, async () => {
    for (let i = 0; i < wellFormed.length; i += 1) {
      const wire = wellFormed[i];
      const stored = await db.reviews.get(wire.recordId);
      // The same review sealed for another user on this phone is replaced by
      // this user's copy, so they can read it; anything older is ignored as
      // always.
      const sameButForeign = stored && !isReadable(stored) && stored.reviewId === wire.reviewId;
      if (!sameButForeign && !isNewerReview(wire, stored ?? null)) continue;

      await db.reviews.put(sealed[i]);
      summary.reviewsReceived += 1;
      if (wire.decision === REVIEW_DECISION.REJECTED) rejected.add(wire.recordId);
    }
  });
}

/**
 * Walks the reviews feed over the window the resolutions feed fixed: the same
 * since, scope and until, so it reads exactly the interval the other two read
 * and the one cursor stays honest for all three.
 *
 * Between resolutions and records, and the order costs nothing either way —
 * reviews go to their own table and no decision here reads record state. Before
 * the record pages so that the small, important news lands first: on a link
 * that dies partway through a village's worth of records, the worker has still
 * been told what was sent back, and the unmoved cursor brings the rest next
 * time.
 *
 * Returns the ids of the records a rejection was stored for.
 */
async function pullReviews(summary, { since, scope, until, servedScope }) {
  const rejected = new Set();
  let after = null;
  let pages = 0;

  for (;;) {
    const page = await reviewPageWithRetry({ since, scope, until, after, limit: PULL_PAGE_SIZE });

    // Checked before the page is applied, as on the record pages: reviews from
    // another scope belong to a window this sync is not reading.
    if (servedKey(page) !== servedScope) throw new ScopeChangedError();

    await applyReviews(page.reviews ?? [], summary, rejected);
    pages += 1;

    // As in pullRecords: hasMore with no nextCursor would loop on one page.
    if (!page.hasMore || !page.nextCursor) break;
    after = page.nextCursor;
  }

  summary.reviewPages = pages;
  return [...rejected];
}

/**
 * How many of the rejections this sync stored are for records that need fixing
 * now, on this device, by this user. Read after the record pages, so a
 * rejection of a version the worker has already moved past — or of a record
 * they cannot see — is not announced.
 */
async function countRejectionsToFix(user, recordIds) {
  if (recordIds.length === 0) return 0;

  const [records, reviews] = await db.transaction("r", db.records, db.reviews, () =>
    Promise.all([db.records.bulkGet(recordIds), db.reviews.bulkGet(recordIds)])
  );

  return rejectionsToAnnounce(
    recordIds.map((_, i) => ({
      record: canSeeRecord(records[i], user) && isReadable(records[i]) ? records[i] : null,
      review: reviews[i] ?? null,
    })),
    user
  );
}

/**
 * Walks the record pages of a window whose edge and scope the resolutions feed
 * has already fixed.
 */
async function pullRecords(user, summary, { since, scope, until, servedScope, deviceId }) {
  let after = null;
  let pages = 0;

  for (;;) {
    const page = await pullPageWithRetry({
      since,
      scope,
      until,
      after,
      limit: PULL_PAGE_SIZE,
      deviceId,
    });

    // Checked before the page is applied. Rows from another scope belong to a
    // window this sync is not reading, and the cursor must not claim them.
    if (servedKey(page) !== servedScope) throw new ScopeChangedError();

    await applyPulledPage(user, page.records ?? [], summary);
    pages += 1;

    // nextCursor missing while hasMore is set would loop forever on the same
    // page. Stopping leaves the cursor unmoved, so the window is simply re-read
    // next time rather than partially skipped.
    if (!page.hasMore || !page.nextCursor) break;
    after = page.nextCursor;
  }

  summary.pullPages = pages;
}

/**
 * Frees this user's rows still held by the old pull-side lock, now that the
 * window's resolutions have had their chance to adopt the real ones. See
 * releaseLegacyDeletionLock() in pullRules.js.
 *
 * Only the signed-in user's rows: the lock is released into the push queue, and
 * the push queue is per editor. Another worker's flagged rows wait for them.
 */
async function releaseLegacyDeletionLocks(user, summary) {
  await db.transaction("rw", db.records, async () => {
    const locked = await db.records
      .where("[lastEditedBy+syncState]")
      .equals([user.userId, SYNC_STATE.CONFLICT])
      .toArray();

    for (const row of locked) {
      const releaseTo = releaseLegacyDeletionLock(row);
      if (!releaseTo) continue;

      await db.records.update(row.id, {
        syncState: releaseTo,
        // Dexie's update() removes a key set to undefined, so the flag is gone
        // rather than left false for something to misread later.
        legacyDeletionLock: undefined,
      });
      summary.legacyLocksReleased += 1;
    }
  });
}

/**
 * Every feed of the delta window — resolutions, reviews, then records — and
 * only then the signed-in user's cursor.
 *
 * The cursor is written ONCE, after the final page of all three. Advancing it
 * any earlier means an interrupted sync — a tunnel, a flat battery, a closed
 * tab — leaves it past something that was never fetched, and the next window
 * starts above it. Nothing retries it, because nothing knows it was missed; for
 * a resolution, that is a row locked for good, and for a review, a rejection
 * the worker is never told about. Leaving the cursor unmoved costs one re-read
 * of a window already applied, which the replay rules in pullRules.js and
 * isNewerReview in reviews/reviewRules.js make harmless.
 */
async function pullChanges(user, summary) {
  const cursor = await getSyncCursor(user.userId);
  // Which phone this is, so the resolutions half can recognise the disputes
  // this phone raised and the record half can leave out this phone's own
  // writes. One value per install; read once per sync.
  const deviceId = await getDeviceId();
  // Once, after the upgrade that brought short codes: the record pages read
  // from the beginning, this install's own writes included, so every record
  // it holds learns the code the server gave it (pulledMetadataPatch). A
  // wider window than the other feeds is safe — records are applied by
  // version, and a re-read is a SKIP — and the cursor still moves only after
  // all three.
  //
  // And whenever a row this user may see holds its sensitive answers in the
  // wrong shape for their role (maskRefetchNeeded in pullRules.js): whole on a
  // supervisor's phone, masked on a worker's. Re-reading the scope is the only
  // way to get the same version again in the other shape.
  //
  // And whenever rows this user may see are sealed with another user's key
  // (keyRefetchNeeded): a shared phone changing hands. The same full read
  // brings them back sealed for this user.
  const sensitive = deviceSensitiveFields(await loadCatalog(user.organizationId));
  const keyId = currentSession()?.keyId ?? null;
  const stored = await db.records.toArray();
  // The shape check reads answers, so it runs on opened rows: synced ones this
  // user can see and open (the cache makes this a memory read after unlock).
  const shapeCandidates = await openRecords(
    stored.filter((row) => row.syncState === SYNC_STATE.SYNCED && canSeeRecord(row, user) && isReadable(row))
  );
  const wrongShape = maskRefetchNeeded(shapeCandidates, user, sensitive);
  const foreignKeyed = keyRefetchNeeded(stored, user, keyId);
  const refetchAll =
    Boolean((await db.meta.get(refetchKey(user.userId)))?.value) || wrongShape || foreignKeyed;
  // Reviews sealed for another user are read again from the start too, so the
  // same review arrives for this user to hold (see applyReviews). Replaying the
  // reviews feed is harmless: older reviews are ignored.
  const foreignReviews = Boolean(
    await db.reviews.filter((row) => Boolean(row.sealedWith) && row.sealedWith !== keyId).first()
  );

  // The same request on every page of both halves: the cursor and the scope it
  // was advanced in. The server honours the one only alongside the other.
  const request = { since: cursor?.until ?? null, scope: cursor?.scope ?? null };

  const {
    until,
    served,
    user: current,
  } = await pullResolutions(user, summary, { ...request, deviceId });

  // A response with no serverTime or scope cannot be windowed, or its cursor
  // stamped. Stop with the cursor unmoved rather than read records over an
  // interval nobody fixed.
  if (!until || !served) return;

  // The same window, edge and scope as the resolutions just read. See
  // pullReviews for why here.
  const rejected = await pullReviews(summary, {
    ...request,
    ...(foreignReviews ? { since: null } : {}),
    until,
    servedScope: served.key,
  });

  await pullRecords(current, summary, {
    ...request,
    ...(refetchAll ? { since: null } : {}),
    until,
    servedScope: served.key,
    deviceId: refetchAll ? null : deviceId,
  });

  // After every feed, never before the resolutions: a flagged row that was a
  // real conflict already decided on the server must be adopted by its
  // resolution, not re-pushed into a second dispute. Released rows go up with
  // the next sync's push — one push phase per sync, before the pull, as always.
  await releaseLegacyDeletionLocks(current, summary);

  // Counted now that the records have landed too, against the versions this
  // device actually holds.
  summary.rejectionsToFix = await countRejectionsToFix(current, rejected);

  // Where this window really began: the old cursor if the server honoured it,
  // the beginning if the scope had changed.
  const since = windowStart(cursor, served.key);

  // Only forward. resolveWindow() already refuses to hand back an edge below
  // the cursor it was given, but a cursor that moves backwards re-delivers what
  // has been applied, so the device checks too rather than trusting a response
  // to be well-formed.
  if (!since || until > since) {
    await db.meta.put({
      key: cursorKey(user.userId),
      value: { until, scope: served.key },
    });
  }
  await db.meta.put({ key: lastSyncKey(user.userId), value: until });
  if (refetchAll) await db.meta.delete(refetchKey(user.userId));

  // The copies a supervisor's phone keeps beside its rows — the server's copy
  // beside a conflict, the answers a resolution notice kept — masked too. The
  // server sends them masked from now on; this covers the ones it sent whole
  // before. Unsent rows' own answers are left alone: they are work this phone
  // has not delivered.
  if (seesWholeOrganisation(current)) await maskHeldCopiesOnDevice(sensitive);
}

async function maskHeldCopiesOnDevice(sensitive) {
  await db.transaction("rw", db.records, async () => {
    // Only rows this user can open: a copy sealed for another user is theirs,
    // and is masked by their own sync if they are a supervisor too.
    const rows = await db.records
      .filter((row) => (row.serverConflict != null || row.resolvedNotice != null) && isReadable(row))
      .toArray();
    for (const row of rows) {
      const opened = await openRecord(row);
      const patch = opened ? maskHeldCopies(opened, sensitive) : null;
      if (patch) await db.records.update(row.id, await sealRecordChanges(row.id, patch));
    }
  });
}

function emptySummary() {
  return {
    attempted: 0,
    accepted: 0,
    conflicts: 0,
    rejected: 0,
    failed: 0,
    // Records whose short code the server refused, renumbered and sent again.
    renumbered: 0,
    // Photos. Uploaded this sync; refused for good (the record says to retake
    // them); records held back because a photo did not go up; records the
    // server answered "retry" for; and why uploads stopped early, if they did
    // (a rate limit, the daily cap).
    photosUploaded: 0,
    photosFailed: 0,
    photosWaiting: 0,
    photoRetries: 0,
    photoError: null,
    // Records deleted from this device because the household withdrew consent:
    // by a push answer, a pulled tombstone or a resolution.
    purged: 0,
    // Pull side. `pulled` is everything the window returned; `received` counts
    // only rows this device had never seen, which is the number a worker cares
    // about. `heldBack` is rows the server sent that were deliberately NOT
    // applied because this device holds unsent work for them.
    pulled: 0,
    applied: 0,
    received: 0,
    heldBack: 0,
    pullConflicts: 0,
    // Rows the server deleted while this device held unsent work for them. Kept
    // queued; the next push files each as a conflict for a supervisor.
    deletedOnServer: 0,
    // Rows freed from the old pull-side lock, back in the queue for next sync.
    legacyLocksReleased: 0,
    pullPages: 0,
    // Resolutions. `applied` are rows that LEFT conflict state and rejoined
    // normal operation — the deadlock exit actually firing. `noticed` are rows
    // that were not in conflict on this device and were only told what a
    // supervisor decided.
    resolutionsApplied: 0,
    resolutionsNoticed: 0,
    resolutionPages: 0,
    // Reviews. `received` is how many were newer than what this device held;
    // `rejectionsToFix` is how many records a supervisor sent back that the
    // signed-in user can see and has not fixed yet — the notice after a sync.
    reviewsReceived: 0,
    rejectionsToFix: 0,
    reviewPages: 0,
    // Unsent rows this user's key could not open (sealed under a key this
    // phone has lost), and so could not send.
    unreadable: 0,
    // The offline-login gap: tokens are null, so the server cannot be reached as
    // anybody. Not an error to show in red — an instruction.
    needsOnlineSignIn: false,
    // The app is locked: no key, so nothing can be read, sealed or sent, and
    // the tokens that reach the server are sealed too. Nothing was attempted.
    locked: false,
    transportError: null,
    // "network" when no answer came back (offline, dead uplink, 502/503/504),
    // "server" when the server answered with an error. The banner tells the
    // two apart from the browser's own online flag; see syncStatusRules.js.
    transportKind: null,
    // The browser refused to store more (IndexedDB quota). Nothing was lost:
    // the transaction that hit it rolled back, and unsent rows stay pending.
    storageFull: false,
    signedOut: false,
    // This user's area or role changed on the server during the sync. The
    // cursor was not moved; the next sync reads the new scope from the start.
    scopeChanged: false,
  };
}

async function executeSync() {
  const summary = emptySummary();
  const user = await getCachedUser();

  if (!user) {
    summary.signedOut = true;
    return summary;
  }

  // Locked (a reload, or idle): no key to open the push queue or seal what is
  // pulled, and no token either. Not an error — the screen says to unlock.
  if (!isUnlocked() || currentSession().userId !== user.userId) {
    summary.locked = true;
    return summary;
  }

  try {
    // FORMS FIRST, because the device is online now and a newly published
    // version should reach the capture screen without waiting for a sign-in.
    // Nothing below depends on it, so only a missing session stops the sync
    // here; any other failure leaves the forms already stored, which stay
    // valid, and push and pull go ahead and report the network themselves.
    try {
      await refreshForms();
    } catch (error) {
      if (error instanceof NotAuthenticatedError) throw error;
      console.warn("[sync] forms not refreshed", error);
    }

    // SHORT CODES BEFORE THE PUSH. A code is read only from the push that
    // inserts a record, so every unsent record is numbered first; an install
    // with no prefix yet asks for one here. If it cannot, the sync stops
    // before anything is sent, rather than send records that would then never
    // have a code.
    await ensureShortCodes();

    // PUSH, THEN PULL. Not a preference — the other order silently destroys
    // work.
    //
    // Pulling first hands this device the server's copy of rows it is about to
    // overwrite. Those copies are, by definition, older than the local edits
    // waiting to go out, so applying them either overwrites unsent work outright
    // or raises a conflict against data the device was seconds away from
    // superseding. The worker is then asked to reconcile their own record
    // against a version of it that no longer matters.
    //
    // Pushing first means the server has already accepted whatever this device
    // had to say before it answers the question "what changed?". Rows that come
    // back are genuinely other people's changes, and a row still pending after
    // the push is pending because the push failed — which pullRules.js treats as
    // the exception it is, rather than the normal case it would become.
    await pushPending(user, summary);
    await pullChanges(user, summary);
  } catch (error) {
    // THE OFFLINE-LOGIN GAP.
    //
    // A worker who signed in offline has a usable device and no tokens at all —
    // loginOffline() leaves them null on purpose, because a cached hash unlocks
    // local data and cannot create a server session. Every sync from that device
    // therefore fails here, at the first request, before a single record is
    // sent.
    //
    // Left alone this is silent: records pile up, the pending count climbs, and
    // nothing on screen explains that the one thing standing between a week of
    // household visits and the server is a password the worker knows. The
    // records are untouched — not failed, not rejected, still PENDING — and the
    // caller is told to ask for a sign-in.
    if (error instanceof LockedError) {
      // Locked part-way through (idle, or signed out in another tab). Every
      // transaction that was running rolled back; the cursor did not move.
      summary.locked = true;
    } else if (error instanceof NotAuthenticatedError) {
      summary.needsOnlineSignIn = true;
    } else if (error instanceof ScopeChangedError) {
      // Not a failure of anything on this device, and nothing is lost: what was
      // applied is real, and the unmoved cursor makes the next sync re-read it.
      summary.scopeChanged = true;
    } else if (error instanceof NetworkError) {
      // Out of retries, or offline the whole time. Every row is still pending,
      // which is exactly where it should be.
      summary.transportError = error.message;
      summary.transportKind = "network";
    } else if (isQuotaError(error)) {
      // A full disk is not the server's fault and a retry will not fix it.
      summary.storageFull = true;
      console.warn("[sync] storage full", error);
    } else {
      // An ApiError or a bug. Rows stay pending; surface it rather than
      // swallowing it.
      summary.transportError = error.message;
      summary.transportKind = "server";
      console.error("[sync] push failed", error);
    }
  }

  return summary;
}

let syncInFlight = null;

/**
 * Runs a sync, or joins the one already running.
 *
 * Single-flight, the same shape as refreshAccessToken() in lib/api.js. Two
 * overlapping runs would read the same PENDING rows and push both copies: the
 * second arrives with the same base version the first is still being answered
 * for, and the device ends up resolving a conflict against itself. A worker
 * tapping Sync twice, or tapping it as the "online" event fires, is the ordinary
 * case, not the exotic one.
 *
 * The second caller gets the first run's promise and its result. That is the
 * intent — it is the same work — so the summary a joiner sees describes the run
 * that was already going.
 */
export function runSync() {
  syncInFlight ??= executeSync()
    .then(async (summary) => {
      // Kept for the banner, once per run however many callers joined it:
      // consecutive failures, the last state, the last success by this
      // phone's clock. Never in the way of the result.
      try {
        await recordSyncHealth(summary);
      } catch (error) {
        console.warn("[sync] could not record sync health", error);
      }
      return summary;
    })
    .finally(() => {
      syncInFlight = null;
    });

  const current = syncInFlight;
  return current.then((summary) => {
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: summary }));
    return summary;
  });
}

/**
 * Syncs when the browser reports the network is back.
 *
 * navigator.onLine and this event only know that an interface came up, not that
 * anything is reachable through it — captive portals and dead uplinks both
 * report online. That is tolerable here, unlike in login, where acting on a
 * false signal costs a failed attempt against the device lockout. The worst case
 * here is one request that times out and leaves every row pending.
 *
 * Background Sync is deliberately not registered yet: it would run this with no
 * tab open, which is where an unprompted failure becomes truly invisible.
 */
export function startSyncOnReconnect() {
  const onOnline = () => {
    // Nothing awaits this and a rejected promise here has nowhere to go, so the
    // result is dropped on purpose; executeSync already folds every expected
    // failure into the summary.
    void runSync().catch(() => {});
  };

  window.addEventListener("online", onOnline);
  return () => window.removeEventListener("online", onOnline);
}
