// How a photo goes up, decided without a network or a database.
//
// Pure, with no imports (client/test/uploadRules.test.js). sync/photoUpload.js
// does the requests and the writes; this says which chunks to send, where each
// one starts and ends, and what each kind of refusal means.
//
// THE PROTOCOL (server/attachments/attachmentHandlers.js):
//
//   POST /api/attachments                   init: id, record, field, and each
//                                           file's size, sha256 and type.
//                                           Answers which chunks the server
//                                           has: a retried init is a resume.
//   PUT  /api/attachments/:id/:variant/chunks/:n
//                                           one chunk, raw bytes, with its own
//                                           sha256 in X-Chunk-Sha256
//   POST /api/attachments/:id/complete      the server joins the chunks and
//                                           checks each whole file's sha256
//                                           and that it really is an image
//   GET  /api/attachments/:id/status        what it has, any time
//
// Every step can be repeated. A tab killed mid-upload loses nothing: the next
// sync's init answers with the chunks already there, and only the rest go.

export const PHOTO_VARIANTS = Object.freeze(["full", "thumb"]);

/** Byte range of chunk n of a file of `size` bytes: [start, end). */
export function chunkRange(size, n, chunkBytes) {
  const start = n * chunkBytes;
  if (!Number.isInteger(n) || n < 0 || start >= size) throw new Error(`No chunk ${n} in ${size} bytes`);
  return { start, end: Math.min(size, start + chunkBytes) };
}

/** How many chunks a file of `size` bytes is. */
export function chunkCount(size, chunkBytes) {
  return Math.max(1, Math.ceil(size / chunkBytes));
}

/**
 * The chunks still to send, from the server's status answer, full image
 * first (it is the one that matters if the connection drops for good), each
 * with its byte range. Empty once the upload is complete.
 *
 * @param {object} status  { status, chunkBytes, full: { size, missing }, thumb: { ... } }
 */
export function planChunks(status) {
  if (!status || status.status === "complete") return [];
  const plan = [];
  for (const variant of PHOTO_VARIANTS) {
    const file = status[variant];
    if (!file) continue;
    for (const n of [...(file.missing ?? [])].sort((a, b) => a - b)) {
      plan.push({ variant, n, ...chunkRange(file.size, n, status.chunkBytes) });
    }
  }
  return plan;
}

/** { full, thumb }: how many chunks of each the server has, for the screen. */
export function progressOf(status) {
  const count = (file) => (status?.status === "complete" ? (file?.chunks ?? 0) : (file?.received?.length ?? 0));
  return { full: count(status?.full), thumb: count(status?.thumb) };
}

/** Whether the server holds every chunk of both files (complete may still refuse). */
export function allChunksSent(status) {
  return PHOTO_VARIANTS.every((variant) => (status?.[variant]?.missing ?? []).length === 0);
}

// What to do about a refusal. The server's `reason` codes are
// server/attachments/attachmentRules.js UPLOAD_ERROR.
export const UPLOAD_STEP = Object.freeze({
  // Start this photo again from init: the server forgot it (swept after 24
  // hours unfinished) or dropped its chunks (the joined file's hash was wrong).
  RESTART: "restart",
  // Ask the server what it has and send what is missing.
  RESUME: "resume",
  // Stop uploading photos for this sync; try again at the next. Rate limit,
  // daily cap, a server error.
  WAIT: "wait",
  // The record is gone for good (consent withdrawn): its push will say so and
  // the phone will purge it. Nothing to send.
  DROP: "drop",
  // This photo can never be sent as it is. The record waits, and the screen
  // says to remove and retake it.
  FAIL: "fail",
});

/**
 * @param {number} status  HTTP status of the refusal
 * @param {string} [reason] the server's reason code
 */
export function uploadStep(status, reason) {
  if (status === 404) return UPLOAD_STEP.RESTART;
  if (status === 410) return UPLOAD_STEP.DROP;
  if (status === 429) return UPLOAD_STEP.WAIT;
  if (status === 409 && reason === "missing_chunks") return UPLOAD_STEP.RESUME;
  if (status === 422 && (reason === "hash_mismatch" || reason === "chunk_hash_mismatch" || reason === "chunk_size_mismatch")) {
    // A chunk damaged on the way, or joined chunks that do not add up: send
    // again. Bounded by the caller, so a phone whose bytes really are wrong
    // does not loop.
    return reason === "hash_mismatch" ? UPLOAD_STEP.RESTART : UPLOAD_STEP.RESUME;
  }
  if (status >= 500) return UPLOAD_STEP.WAIT;
  // 400 invalid, 409 id_taken or too_many_photos, 413 too_large,
  // 415, 422 not_an_image.
  return UPLOAD_STEP.FAIL;
}

/** What the screen says about a photo the server will not take. */
export function failureMessage(reason) {
  switch (reason) {
    case "too_large":
      return "A photo is too large to upload. Remove it and take it again.";
    case "too_many_photos":
      return "This record already has the most photos the server allows. Remove one.";
    case "not_an_image":
      return "A photo could not be read as an image. Remove it and take it again.";
    case "id_taken":
      return "A photo clashes with another one on the server. Remove it and take it again.";
    case "lost":
      return "A photo on this record is no longer on this phone. Remove it and take it again.";
    default:
      return "A photo could not be uploaded. Remove it and take it again.";
  }
}
