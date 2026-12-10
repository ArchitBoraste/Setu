// Photo uploads: what an upload may be, how it is cut into chunks, and who may
// see the result. Pure functions over plain objects and byte arrays, like
// sync/pushRules.js: no Express, no MySQL, no disk. routes/attachments.js does
// the I/O and asks these.
//
// THE PROTOCOL
//
//   POST /api/attachments                 init: { id, recordId, fieldKey,
//                                         full: { size, sha256, mime },
//                                         thumb: { size, sha256, mime } }
//   PUT  /api/attachments/:id/:variant/chunks/:n   raw bytes, X-Chunk-Sha256
//   GET  /api/attachments/:id/status      which chunks of each variant arrived
//   POST /api/attachments/:id/complete    the server checks each whole file
//   GET  /api/attachments/:id/thumb|full  the image, streamed
//
// One attachment is one photo, and every photo has two files ("variants"): the
// full image the worker took and a 320 px thumbnail, so a list of records
// never downloads full images. The variant is in the path because a chunk
// number means nothing without it.
//
// Init and chunks are idempotent. Init with the same declaration answers the
// same attachment and the chunks already received; a chunk sent twice is
// written twice to the same name. So a phone whose connection dropped asks
// /status (or simply inits again) and sends only what is missing. A phone
// cannot make an attachment mean something else after the fact: a second init
// with another declaration under the same id is refused.
//
// THE PHONE'S CLAIMS ARE CHECKED, NOT TRUSTED. Sizes and hashes are declared at
// init so each chunk can be checked as it arrives and the whole file at
// complete; the mime type the phone names is ignored in favour of the file's
// own magic bytes, and a file that is neither JPEG nor WebP is refused.

import { ATTACHMENT_ID_RE, FIELD_KEY_RE } from "../forms/formRules.js";
import { ORGANISATION_ROLES, canSeeRecord } from "../sync/scopeRules.js";

export const VARIANTS = Object.freeze(["full", "thumb"]);

const KIB = 1024;
const MIB = 1024 * KIB;

export const ATTACHMENT_LIMITS = Object.freeze({
  // The chunk size, told to the phone in every init and status answer, so the
  // two sides never have to agree on it by copy. 256 KB is one round trip a
  // 2G connection finishes in seconds; a dropped one costs that much again.
  chunkBytes: 256 * KIB,
  // The phone compresses to about 400 KB; this is the ceiling for one that
  // could not get there. Overridden by ATTACHMENT_MAX_BYTES.
  maxFullBytes: 1 * MIB,
  // A 320 px JPEG is a few tens of KB.
  maxThumbBytes: 128 * KIB,
  // Photos one record may ever have had uploaded for it, retakes included.
  // Ten photo questions of five photos each, plus room for retakes.
  maxPerRecord: 60,
  // Declared bytes one account may start uploading in 24 hours. Overridden by
  // ATTACHMENT_DAILY_MB_PER_USER. A worker's busy day is ~60 photos (~30 MB).
  dailyBytesPerUser: 200 * MIB,
  // An upload not completed within this long is deleted, rows and files.
  abandonAfterMs: 24 * 60 * 60 * 1000,
});

// What a stored file may be, by its first bytes. Ordered: the first match wins.
const MAGIC = Object.freeze([
  { mime: "image/jpeg", test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: "image/webp",
    // "RIFF" <4 bytes of length> "WEBP"
    test: (b) =>
      b.length >= 12 &&
      b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
]);

export const ACCEPTED_MIMES = Object.freeze(MAGIC.map((entry) => entry.mime));

// How many leading bytes detectImageMime needs.
export const MAGIC_BYTES = 12;

/** "image/jpeg", "image/webp", or null: read from the bytes, never a claim. */
export function detectImageMime(head) {
  if (!head) return null;
  const bytes = head instanceof Uint8Array ? head : new Uint8Array(head);
  return MAGIC.find((entry) => entry.test(bytes))?.mime ?? null;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export const UPLOAD_ERROR = Object.freeze({
  INVALID: "invalid_upload",
  TOO_LARGE: "too_large",
  TOO_MANY: "too_many_photos",
  DAILY_CAP: "daily_cap",
  RATE_LIMITED: "rate_limited",
  ID_TAKEN: "id_taken",
  NOT_FOUND: "not_found",
  WITHDRAWN: "consent_withdrawn",
  CHUNK_HASH: "chunk_hash_mismatch",
  CHUNK_SIZE: "chunk_size_mismatch",
  MISSING_CHUNKS: "missing_chunks",
  FILE_HASH: "hash_mismatch",
  NOT_AN_IMAGE: "not_an_image",
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

/** How many chunks a file of `size` bytes is sent in. */
export function chunkCount(size, chunkBytes = ATTACHMENT_LIMITS.chunkBytes) {
  return Math.max(1, Math.ceil(size / chunkBytes));
}

/** The exact length chunk `n` must have: every chunk is whole but the last. */
export function expectedChunkSize(size, n, chunkBytes = ATTACHMENT_LIMITS.chunkBytes) {
  const count = chunkCount(size, chunkBytes);
  if (!Number.isInteger(n) || n < 0 || n >= count) return null;
  return n < count - 1 ? chunkBytes : size - chunkBytes * (count - 1);
}

/** The chunk numbers not yet received, ascending. */
export function missingChunks(size, received, chunkBytes = ATTACHMENT_LIMITS.chunkBytes) {
  const have = new Set(received);
  const missing = [];
  for (let n = 0; n < chunkCount(size, chunkBytes); n += 1) if (!have.has(n)) missing.push(n);
  return missing;
}

/**
 * Why a chunk cannot be stored, or null.
 *
 * @param {object} args
 * @param {number} args.size        the variant's declared size
 * @param {string} args.n           the chunk number from the path, as text
 * @param {number} args.length      the body's length in bytes
 * @param {string} args.declared    X-Chunk-Sha256, lower-case hex
 * @param {string} args.actual      the body's SHA-256, lower-case hex
 */
export function checkChunk({ size, n, length, declared, actual, chunkBytes = ATTACHMENT_LIMITS.chunkBytes }) {
  const number = /^\d{1,4}$/.test(String(n)) ? Number(n) : NaN;
  const expected = expectedChunkSize(size, number, chunkBytes);
  if (expected === null) return { status: 400, reason: UPLOAD_ERROR.INVALID, message: "That chunk number is not part of this photo." };
  if (typeof declared !== "string" || !SHA256_RE.test(declared)) {
    return { status: 400, reason: UPLOAD_ERROR.INVALID, message: "X-Chunk-Sha256 must be 64 lower-case hex digits." };
  }
  if (length !== expected) {
    return {
      status: 422,
      reason: UPLOAD_ERROR.CHUNK_SIZE,
      message: `Chunk ${number} must be ${expected} bytes, not ${length}.`,
    };
  }
  if (declared !== actual) {
    // Damaged on the way. The phone sends this chunk again.
    return { status: 422, reason: UPLOAD_ERROR.CHUNK_HASH, message: `Chunk ${number} arrived damaged. Send it again.` };
  }
  return null;
}

/**
 * Why an assembled file is not the one declared, or null.
 *
 * @param {object} declared  { size, sha256 }
 * @param {object} actual    { size, sha256, head } — head: the first bytes
 * @returns {null | { reason, message, restart }}  restart: the phone must
 *          send every chunk of this variant again.
 */
export function checkAssembled(declared, actual) {
  if (actual.size !== declared.size || actual.sha256 !== declared.sha256) {
    return {
      reason: UPLOAD_ERROR.FILE_HASH,
      message: "The photo arrived different from what was declared. It will be sent again.",
      restart: true,
    };
  }
  if (!detectImageMime(actual.head)) {
    return { reason: UPLOAD_ERROR.NOT_AN_IMAGE, message: "Only JPEG and WebP photos are accepted.", restart: false };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function checkVariant(name, value, maxBytes) {
  if (!isPlainObject(value)) return { error: `${name} must be { size, sha256, mime }` };
  const { size, sha256, mime } = value;
  if (!Number.isInteger(size) || size < 1) return { error: `${name}.size must be a positive whole number of bytes` };
  if (size > maxBytes) {
    return { error: `${name} is ${size} bytes; at most ${maxBytes} are accepted`, reason: UPLOAD_ERROR.TOO_LARGE };
  }
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    return { error: `${name}.sha256 must be 64 lower-case hex digits` };
  }
  // Recorded only as what was claimed; the stored type is read from the bytes.
  if (mime !== undefined && mime !== null && !ACCEPTED_MIMES.includes(mime)) {
    return { error: `${name}.mime must be one of ${ACCEPTED_MIMES.join(", ")}` };
  }
  return { value: { size, sha256 } };
}

/**
 * The init body, checked. { value } or { error: { status, reason, message } }.
 */
export function validateInit(body, limits = ATTACHMENT_LIMITS) {
  const fail = (message, reason = UPLOAD_ERROR.INVALID, status = 400) => ({ error: { status, reason, message } });
  if (!isPlainObject(body)) return fail("body must be an object");
  const { id, recordId, fieldKey } = body;
  if (typeof id !== "string" || !ATTACHMENT_ID_RE.test(id)) return fail("id must be a lower-case UUID");
  if (typeof recordId !== "string" || !ATTACHMENT_ID_RE.test(recordId)) return fail("recordId must be a lower-case UUID");
  if (typeof fieldKey !== "string" || !FIELD_KEY_RE.test(fieldKey)) return fail("fieldKey must be a field key");

  const full = checkVariant("full", body.full, limits.maxFullBytes);
  if (full.error) return fail(full.error, full.reason, full.reason === UPLOAD_ERROR.TOO_LARGE ? 413 : 400);
  const thumb = checkVariant("thumb", body.thumb, limits.maxThumbBytes);
  if (thumb.error) return fail(thumb.error, thumb.reason, thumb.reason === UPLOAD_ERROR.TOO_LARGE ? 413 : 400);

  return { value: { id, recordId, fieldKey, full: full.value, thumb: thumb.value } };
}

/** Whether a stored attachment row is the one this init declares. */
export function sameDeclaration(row, init, actor) {
  return (
    row.organizationId === actor.organizationId &&
    row.uploadedBy === actor.id &&
    row.recordId === init.recordId &&
    row.fieldKey === init.fieldKey &&
    row.fullSize === init.full.size &&
    row.fullSha256 === init.full.sha256 &&
    row.thumbSize === init.thumb.size &&
    row.thumbSha256 === init.thumb.sha256
  );
}

/**
 * Whether this caller may start uploading a photo for this record now.
 *
 * @param {object} args
 * @param {object} args.actor          { id, role, organizationId, areaId }
 * @param {object|null} args.record    the record if the server has it:
 *                                     { organizationId, areaId, createdBy, consentWithdrawnAt }
 * @param {number} args.recordCount    attachments already stored for the record
 * @param {number} args.bytesToday     declared bytes this caller started in 24 h
 * @param {object} args.init           validateInit's value
 * @returns {null | { status, reason, message }}
 */
export function initRefusal({ actor, record, recordCount, bytesToday, init, limits = ATTACHMENT_LIMITS }) {
  // A record not pushed yet is the ordinary case: photos go up first. The push
  // ties them to it. A record the server has must be one this caller may write.
  if (record) {
    if (record.organizationId !== actor.organizationId || !canSeeRecord(actor, record)) {
      return { status: 404, reason: UPLOAD_ERROR.NOT_FOUND, message: "Record not found." };
    }
    if (record.consentWithdrawnAt !== null && record.consentWithdrawnAt !== undefined) {
      return {
        status: 410,
        reason: UPLOAD_ERROR.WITHDRAWN,
        message: "The household withdrew consent. No photo can be added to this record.",
      };
    }
  }
  if (recordCount >= limits.maxPerRecord) {
    return {
      status: 409,
      reason: UPLOAD_ERROR.TOO_MANY,
      message: `This record already has ${recordCount} photos uploaded, the most allowed.`,
    };
  }
  const declared = init.full.size + init.thumb.size;
  if (bytesToday + declared > limits.dailyBytesPerUser) {
    const mb = Math.round(limits.dailyBytesPerUser / MIB);
    return {
      status: 429,
      reason: UPLOAD_ERROR.DAILY_CAP,
      message: `You have uploaded ${mb} MB of photos in the last 24 hours, the most allowed. They will upload later.`,
    };
  }
  return null;
}

/** What init and status answer: each variant's chunks, received and missing. */
export function uploadStatus(row, received, chunkBytes = ATTACHMENT_LIMITS.chunkBytes) {
  const variant = (size, have) => {
    const chunks = chunkCount(size, chunkBytes);
    // Once complete the chunk files are gone, assembled into one: every chunk
    // counts as received.
    const list =
      row.status === "complete"
        ? Array.from({ length: chunks }, (_, n) => n)
        : [...new Set(have)].filter((n) => n < chunks).sort((a, b) => a - b);
    return { size, chunks, received: list, missing: missingChunks(size, list, chunkBytes) };
  };
  return {
    id: row.id,
    status: row.status,
    chunkBytes,
    full: variant(row.fullSize, received.full ?? []),
    thumb: variant(row.thumbSize, received.thumb ?? []),
  };
}

// ---------------------------------------------------------------------------
// Viewing
// ---------------------------------------------------------------------------

/**
 * Why this caller may not see this photo, or null.
 *
 * A photo is seen exactly when its record is: the same scope rule, re-checked
 * per request. And only while the record (or an open conflict copy of it, for
 * the supervisor deciding one) still names it: a photo removed from a record
 * is no longer part of it. Every refusal that could tell a caller whether a
 * photo exists elsewhere reads "not found".
 *
 * A photo on a SENSITIVE question is masked for supervisors and admins like
 * any sensitive answer: refused until they reveal it, which logs the reveal
 * and hands them a short-lived grant per photo (attachments/revealGrants.js).
 * A field worker sees it, as their sync feeds carry sensitive answers whole.
 *
 * @param {object} args
 * @param {object} args.actor       { id, role, organizationId, areaId }
 * @param {object|null} args.row    the attachment and its record, as the
 *                                  route reads them; see VIEW_SQL there
 * @param {boolean} args.sensitive  whether the photo's question is sensitive
 * @param {boolean} args.granted    whether a valid reveal grant was sent
 */
export function viewRefusal({ actor, row, sensitive, granted }) {
  const notFound = { status: 404, reason: UPLOAD_ERROR.NOT_FOUND, message: "Photo not found." };
  if (!row || row.organizationId !== actor.organizationId) return notFound;
  if (row.status !== "complete") return notFound;
  if (!row.recordFound) return notFound;
  const record = { organizationId: row.recordOrganizationId, areaId: row.areaId, createdBy: row.createdBy };
  if (!canSeeRecord(actor, record)) return notFound;
  if (row.consentWithdrawnAt !== null && row.consentWithdrawnAt !== undefined) {
    return { status: 410, reason: UPLOAD_ERROR.WITHDRAWN, message: "The household withdrew consent." };
  }
  if (!row.referenced) return notFound;
  if (sensitive && ORGANISATION_ROLES.has(actor.role) && !granted) {
    return {
      status: 403,
      reason: "masked",
      message: "This photo is on a sensitive question. Reveal it, with a reason, to see it.",
    };
  }
  return null;
}

/** The ETag of a stored variant: its SHA-256, which never changes. */
export function etagOf(sha256) {
  return `"${sha256}"`;
}

/** Whether If-None-Match names this ETag (a list, a weak tag, or *). */
export function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== "string" || ifNoneMatch === "") return false;
  if (ifNoneMatch.trim() === "*") return true;
  return ifNoneMatch
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .includes(etag);
}
