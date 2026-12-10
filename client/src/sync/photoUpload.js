import { ApiError, NetworkError, apiFetch } from "../lib/api.js";
import { digestHex } from "../crypto/cipher.js";
import {
  PHOTO_STATE,
  notePhotoUpload,
  openBothFiles,
  pendingPhotosOf,
  photoInfo,
  sweepOrphanPhotos,
} from "../photos/photoStore.js";
import { photoIdsIn } from "../photos/photoRules.js";
import { UPLOAD_STEP, failureMessage, planChunks, progressOf, uploadStep } from "../photos/uploadRules.js";

// Uploads the photos of the records a push is about to send. Part of the sync,
// and like the rest of it, never on the capture path: a photo is saved on the
// phone at once, and this sends it later.
//
// ORDER. A record's photos go up BEFORE the record. The server never accepts
// a payload naming a photo it does not hold whole (server/sync/pushRules.js,
// attachmentsVerdict); a record pushed first would only come back "retry".
// A record whose photos could not all go up this time is held back from the
// push and stays pending, with its photos, for the next sync.
//
// RESUMING. Nothing about an upload's progress is trusted from the phone. Each
// photo starts with init, which answers what the server already has; only the
// missing chunks are sent. A tab killed mid-upload, a dropped connection, a
// phone switched off: the next sync carries on from the server's count.

const BASE = "/api/attachments";
// How many times one photo starts again from init in one sync (a forgotten
// upload, a joined file whose hash was wrong) before it waits for the next.
const MAX_RESTARTS = 2;
const MAX_NETWORK_ATTEMPTS = 3;

class StopUploads extends Error {
  constructor(message) {
    super(message);
    this.name = "StopUploads";
  }
}

async function withNetworkRetry(request) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof NetworkError) || attempt >= MAX_NETWORK_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt * (0.5 + Math.random() / 2)));
    }
  }
}

/** Sends one photo whole, or throws. Resolves "uploaded" or "dropped". */
async function uploadOne(row, files) {
  const declaration = {
    id: row.id,
    recordId: row.recordId,
    fieldKey: row.fieldKey,
    full: { size: files.full.length, sha256: await digestHex(files.full), mime: row.mime },
    thumb: { size: files.thumb.length, sha256: await digestHex(files.thumb), mime: row.mime },
  };

  for (let restarts = 0; ; ) {
    try {
      let status = await withNetworkRetry(() => apiFetch(BASE, { method: "POST", body: declaration }));
      // Chunks, then complete; a complete that finds a chunk missing (or one
      // damaged on the way) sends what is missing once more.
      for (let pass = 0; status.status !== "complete"; pass += 1) {
        for (const chunk of planChunks(status)) {
          const bytes = files[chunk.variant].subarray(chunk.start, chunk.end);
          const hash = await digestHex(bytes);
          await withNetworkRetry(() =>
            apiFetch(`${BASE}/${row.id}/${chunk.variant}/chunks/${chunk.n}`, {
              method: "PUT",
              rawBody: bytes,
              headers: { "X-Chunk-Sha256": hash },
            })
          );
        }
        try {
          status = await withNetworkRetry(() => apiFetch(`${BASE}/${row.id}/complete`, { method: "POST" }));
        } catch (error) {
          if (pass === 0 && error instanceof ApiError && uploadStep(error.status, error.body?.reason) === UPLOAD_STEP.RESUME) {
            status = await withNetworkRetry(() => apiFetch(`${BASE}/${row.id}/status`));
            continue;
          }
          throw error;
        }
      }
      await notePhotoUpload(row.id, { state: PHOTO_STATE.UPLOADED, progress: progressOf(status), error: null });
      return "uploaded";
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const step = uploadStep(error.status, error.body?.reason);
      // A chunk damaged on the way (RESUME) starts again from init too: init
      // answers what the server holds, so only the missing chunks go again.
      // Stopping every upload for one bad chunk would hold the whole queue.
      if ((step === UPLOAD_STEP.RESTART || step === UPLOAD_STEP.RESUME) && restarts < MAX_RESTARTS) {
        restarts += 1;
        continue;
      }
      if (step === UPLOAD_STEP.DROP) return "dropped";
      if (step === UPLOAD_STEP.FAIL) {
        await notePhotoUpload(row.id, { error: error.body?.reason ?? "invalid_upload" });
        const failure = new Error(failureMessage(error.body?.reason));
        failure.photoFailed = true;
        throw failure;
      }
      // WAIT, or a restart that keeps failing: nothing more this sync.
      throw new StopUploads(error.message);
    }
  }
}

/**
 * Deletes this user's photos that no record will ever send (photoStore's
 * sweepOrphanPhotos). Once per sync, before the push, whether or not anything
 * is waiting: a phone with nothing to send is exactly the one whose orphans
 * would otherwise stay forever. Never in the way of the sync.
 */
export async function sweepPhotosBeforePush(user) {
  await sweepOrphanPhotos(user.userId).catch((error) => console.warn("[photos] orphan sweep failed", error));
}

/**
 * Uploads the photos of these records (opened rows, about to be pushed).
 *
 * @returns {Promise<{ held: Map<string, string> }>} records NOT to push this
 *   time, each with why. A NetworkError is thrown: the sync stops there, as it
 *   does for any push that cannot reach the server.
 */
export async function uploadPhotosOf(user, records, summary) {
  const held = new Map();
  if (records.length === 0) return { held };

  const { pending } = await pendingPhotosOf(
    user.userId,
    records.map((record) => record.id)
  );
  const byId = new Map(pending.map((row) => [row.id, row]));
  let stopped = null;

  for (const record of records) {
    const named = [...photoIdsIn(record.payload)].filter((id) => byId.has(id));
    for (const id of named) {
      if (stopped) {
        held.set(record.id, stopped);
        break;
      }
      const row = byId.get(id);
      const files = await openBothFiles(id);
      if (!files) {
        // Sealed under a key this phone lost, or damaged: it cannot be sent,
        // and the record cannot go without it.
        held.set(record.id, failureMessage("lost"));
        summary.photosFailed += 1;
        break;
      }
      try {
        const outcome = await uploadOne(row, files);
        if (outcome === "uploaded") summary.photosUploaded += 1;
        byId.delete(id);
      } catch (error) {
        if (error instanceof NetworkError) throw error;
        if (error.photoFailed) {
          held.set(record.id, error.message);
          summary.photosFailed += 1;
          break;
        }
        if (error instanceof StopUploads || error instanceof ApiError) {
          stopped = error.message;
          summary.photoError = error.message;
          held.set(record.id, stopped);
          break;
        }
        throw error;
      }
    }
  }
  summary.photosWaiting += held.size;
  return { held };
}

/**
 * After a push answered "retry" for photos the server does not hold: the
 * ones this phone has go back in the queue (whatever it believed about them),
 * so the same sync uploads them again. Only this user's own: a photo is
 * accepted only from the account that uploaded it. Returns the ids that
 * cannot be sent from here.
 */
export async function requeueMissingPhotos(userId, missing) {
  const lost = [];
  for (const id of missing) {
    const row = await photoInfo(id);
    if (row && row.ownerId === userId && row.hasFull && row.hasThumb) await notePhotoUpload(id, { state: PHOTO_STATE.PENDING, error: null });
    else lost.push(id);
  }
  return lost;
}
