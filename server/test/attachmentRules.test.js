import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  ATTACHMENT_LIMITS,
  UPLOAD_ERROR,
  checkAssembled,
  checkChunk,
  chunkCount,
  detectImageMime,
  etagMatches,
  etagOf,
  expectedChunkSize,
  initRefusal,
  missingChunks,
  sameDeclaration,
  uploadStatus,
  validateInit,
  viewRefusal,
} from "../attachments/attachmentRules.js";
import { GRANT_TTL_MS, issueGrant, verifyGrant } from "../attachments/revealGrants.js";
import { beginUploadRequest, createUploadLimiter } from "../attachments/uploadLimits.js";

// The rules of photo upload and viewing, with literals. The I/O around them is
// in attachmentRoutes.test.js.

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "99999999-9999-4999-8999-999999999999";
const AREA = "22222222-2222-4222-8222-222222222222";
const OTHER_AREA = "33333333-3333-4333-8333-333333333333";
const WORKER = "44444444-4444-4444-8444-444444444444";
const COLLEAGUE = "55555555-5555-4555-8555-555555555555";
const SUPERVISOR = "66666666-6666-4666-8666-666666666666";
const PHOTO = "77777777-7777-4777-8777-777777777777";
const RECORD = "88888888-8888-4888-8888-888888888888";

const KB = 1024;
const CHUNK = ATTACHMENT_LIMITS.chunkBytes;
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

const JPEG_HEAD = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_HEAD = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const PNG_HEAD = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

const worker = { id: WORKER, role: "field_worker", organizationId: ORG, areaId: AREA };
const supervisor = { id: SUPERVISOR, role: "supervisor", organizationId: ORG, areaId: null };

function init(overrides = {}) {
  return {
    id: PHOTO,
    recordId: RECORD,
    fieldKey: "house",
    full: { size: 300 * KB, sha256: "a".repeat(64), mime: "image/jpeg" },
    thumb: { size: 20 * KB, sha256: "b".repeat(64), mime: "image/jpeg" },
    ...overrides,
  };
}

describe("magic bytes, not the phone's claim", () => {
  test("JPEG and WebP are recognised from their first bytes", () => {
    assert.equal(detectImageMime(JPEG_HEAD), "image/jpeg");
    assert.equal(detectImageMime(WEBP_HEAD), "image/webp");
  });

  test("anything else is not an image this server keeps", () => {
    assert.equal(detectImageMime(PNG_HEAD), null);
    assert.equal(detectImageMime(Buffer.from("<html><script>")), null);
    assert.equal(detectImageMime(Uint8Array.from([0xff, 0xd8])), null, "too short to be sure");
    // RIFF but not WEBP: a WAV file.
    assert.equal(detectImageMime(Buffer.from("RIFF\x24\x00\x00\x00WAVE", "latin1")), null);
    assert.equal(detectImageMime(null), null);
  });

  test("an assembled file that matches its hash but is not an image is refused, without a restart", () => {
    const problem = checkAssembled({ size: 12, sha256: "c".repeat(64) }, { size: 12, sha256: "c".repeat(64), head: PNG_HEAD });
    assert.equal(problem.reason, UPLOAD_ERROR.NOT_AN_IMAGE);
    assert.equal(problem.restart, false);
  });
});

describe("chunk planning", () => {
  test("a file is cut into whole chunks and a shorter last one", () => {
    assert.equal(chunkCount(1), 1);
    assert.equal(chunkCount(CHUNK), 1);
    assert.equal(chunkCount(CHUNK + 1), 2);
    assert.equal(chunkCount(400 * KB), 2);
    assert.equal(expectedChunkSize(400 * KB, 0), CHUNK);
    assert.equal(expectedChunkSize(400 * KB, 1), 400 * KB - CHUNK);
    assert.equal(expectedChunkSize(400 * KB, 2), null, "past the end");
    assert.equal(expectedChunkSize(400 * KB, -1), null);
  });

  test("what is still missing, whatever order the chunks arrived in", () => {
    assert.deepEqual(missingChunks(3 * CHUNK, []), [0, 1, 2]);
    assert.deepEqual(missingChunks(3 * CHUNK, [2, 0]), [1]);
    assert.deepEqual(missingChunks(3 * CHUNK, [0, 1, 2, 2]), []);
  });

  test("resume: status lists received and missing chunks of each variant", () => {
    const row = { id: PHOTO, status: "uploading", fullSize: 3 * CHUNK + 5, thumbSize: 20 * KB };
    const status = uploadStatus(row, { full: [3, 0, 0], thumb: [] });
    assert.equal(status.chunkBytes, CHUNK);
    assert.deepEqual(status.full, { size: 3 * CHUNK + 5, chunks: 4, received: [0, 3], missing: [1, 2] });
    assert.deepEqual(status.thumb, { size: 20 * KB, chunks: 1, received: [], missing: [0] });
  });

  test("a complete upload has nothing missing", () => {
    const status = uploadStatus({ id: PHOTO, status: "complete", fullSize: 2 * CHUNK, thumbSize: 10 }, {});
    assert.deepEqual(status.full.missing, []);
    assert.deepEqual(status.full.received, [0, 1]);
  });
});

describe("checkChunk", () => {
  const body = Buffer.alloc(CHUNK, 7);
  const good = { size: 2 * CHUNK, n: "0", length: CHUNK, declared: sha(body), actual: sha(body) };

  test("a whole chunk with its hash is stored", () => {
    assert.equal(checkChunk(good), null);
  });

  test("a chunk whose bytes do not match its own SHA-256 is refused, to be sent again", () => {
    const problem = checkChunk({ ...good, actual: sha(Buffer.alloc(CHUNK, 8)) });
    assert.deepEqual([problem.status, problem.reason], [422, UPLOAD_ERROR.CHUNK_HASH]);
  });

  test("a chunk of the wrong length is refused", () => {
    const problem = checkChunk({ ...good, length: CHUNK - 1 });
    assert.deepEqual([problem.status, problem.reason], [422, UPLOAD_ERROR.CHUNK_SIZE]);
  });

  test("chunk numbers outside the file, and malformed hashes, are bad requests", () => {
    assert.equal(checkChunk({ ...good, n: "2" }).status, 400);
    assert.equal(checkChunk({ ...good, n: "-1" }).status, 400);
    assert.equal(checkChunk({ ...good, n: "1e3" }).status, 400);
    assert.equal(checkChunk({ ...good, declared: "ABC" }).status, 400);
  });
});

describe("checkAssembled: the whole file", () => {
  test("a file whose whole hash differs from the declaration restarts that variant", () => {
    const problem = checkAssembled(
      { size: 100, sha256: "a".repeat(64) },
      { size: 100, sha256: "b".repeat(64), head: JPEG_HEAD }
    );
    assert.equal(problem.reason, UPLOAD_ERROR.FILE_HASH);
    assert.equal(problem.restart, true);
  });

  test("a size mismatch is a hash mismatch", () => {
    const problem = checkAssembled({ size: 100, sha256: "a".repeat(64) }, { size: 99, sha256: "a".repeat(64), head: JPEG_HEAD });
    assert.equal(problem.reason, UPLOAD_ERROR.FILE_HASH);
  });

  test("the declared file, an image, passes", () => {
    assert.equal(checkAssembled({ size: 100, sha256: "a".repeat(64) }, { size: 100, sha256: "a".repeat(64), head: WEBP_HEAD }), null);
  });
});

describe("validateInit", () => {
  test("a well-formed declaration passes; the claimed mime is not kept", () => {
    const { value } = validateInit(init());
    assert.deepEqual(value.full, { size: 300 * KB, sha256: "a".repeat(64) });
  });

  test("a full image over the size limit is 413", () => {
    const { error } = validateInit(init({ full: { size: ATTACHMENT_LIMITS.maxFullBytes + 1, sha256: "a".repeat(64) } }));
    assert.deepEqual([error.status, error.reason], [413, UPLOAD_ERROR.TOO_LARGE]);
  });

  test("a thumbnail over its limit is 413", () => {
    const { error } = validateInit(init({ thumb: { size: ATTACHMENT_LIMITS.maxThumbBytes + 1, sha256: "b".repeat(64) } }));
    assert.equal(error.status, 413);
  });

  test("a configured limit is the one applied", () => {
    const limits = { ...ATTACHMENT_LIMITS, maxFullBytes: 200 * KB };
    assert.equal(validateInit(init(), limits).error.status, 413);
  });

  test("ids in any spelling but the canonical lower case, bad keys and hashes are refused", () => {
    assert.ok(validateInit(init({ id: "ABCDEF12-3456-4789-8ABC-DEF123456789" })).error);
    assert.ok(validateInit(init({ recordId: "not-a-uuid" })).error);
    assert.ok(validateInit(init({ fieldKey: "../etc" })).error);
    assert.ok(validateInit(init({ full: { size: 10, sha256: "A".repeat(64) } })).error);
    assert.ok(validateInit(init({ full: { size: 0, sha256: "a".repeat(64) } })).error);
    assert.ok(validateInit(init({ full: { size: 10, sha256: "a".repeat(64), mime: "image/png" } })).error);
    assert.ok(validateInit(null).error);
  });

  test("the same declaration by the same user is the same upload; anything else is not", () => {
    const declared = validateInit(init()).value;
    const row = {
      organizationId: ORG, uploadedBy: WORKER, recordId: RECORD, fieldKey: "house",
      fullSize: 300 * KB, fullSha256: "a".repeat(64), thumbSize: 20 * KB, thumbSha256: "b".repeat(64),
    };
    assert.equal(sameDeclaration(row, declared, worker), true);
    assert.equal(sameDeclaration(row, declared, { ...worker, id: COLLEAGUE }), false);
    assert.equal(sameDeclaration({ ...row, fullSha256: "c".repeat(64) }, declared, worker), false);
    assert.equal(sameDeclaration({ ...row, recordId: PHOTO }, declared, worker), false);
  });
});

describe("initRefusal: limits", () => {
  const declared = validateInit(init()).value;
  const base = { actor: worker, record: null, recordCount: 0, bytesToday: 0, init: declared };

  test("photos for a record not pushed yet are the ordinary case", () => {
    assert.equal(initRefusal(base), null);
  });

  test("a record the caller may not see is not found", () => {
    const record = { organizationId: ORG, areaId: OTHER_AREA, createdBy: COLLEAGUE, consentWithdrawnAt: null };
    assert.equal(initRefusal({ ...base, record }).status, 404);
    assert.equal(initRefusal({ ...base, record: { ...record, organizationId: OTHER_ORG, areaId: AREA } }).status, 404);
  });

  test("a withdrawn record takes no photos", () => {
    const record = { organizationId: ORG, areaId: AREA, createdBy: COLLEAGUE, consentWithdrawnAt: "2026-12-10 10:00:00.000000" };
    const refusal = initRefusal({ ...base, record });
    assert.deepEqual([refusal.status, refusal.reason], [410, UPLOAD_ERROR.WITHDRAWN]);
  });

  test("per record: no more than maxPerRecord photos are ever uploaded", () => {
    assert.equal(initRefusal({ ...base, recordCount: ATTACHMENT_LIMITS.maxPerRecord - 1 }), null);
    const refusal = initRefusal({ ...base, recordCount: ATTACHMENT_LIMITS.maxPerRecord });
    assert.deepEqual([refusal.status, refusal.reason], [409, UPLOAD_ERROR.TOO_MANY]);
  });

  test("per user per day: declared bytes count against the cap", () => {
    const cap = ATTACHMENT_LIMITS.dailyBytesPerUser;
    const size = declared.full.size + declared.thumb.size;
    assert.equal(initRefusal({ ...base, bytesToday: cap - size }), null);
    const refusal = initRefusal({ ...base, bytesToday: cap - size + 1 });
    assert.deepEqual([refusal.status, refusal.reason], [429, UPLOAD_ERROR.DAILY_CAP]);
  });
});

describe("upload rate limit", () => {
  const limits = { perUser: { max: 3, windowMs: 1000 }, sweepEveryMs: 10_000 };

  test("an account is stopped after max requests in the window, and let go when it slides", () => {
    const state = { users: new Map(), lastSweepAt: 0 };
    for (let i = 0; i < 3; i += 1) assert.equal(beginUploadRequest(state, WORKER, 100 + i, limits).allowed, true);
    const refused = beginUploadRequest(state, WORKER, 200, limits);
    assert.equal(refused.allowed, false);
    assert.equal(refused.retryAfterMs, 900);
    assert.equal(beginUploadRequest(state, COLLEAGUE, 200, limits).allowed, true, "per account");
    assert.equal(beginUploadRequest(state, WORKER, 1100, limits).allowed, true);
  });

  test("a refused request does not push the moment it lifts further away", () => {
    let now = 0;
    const limiter = createUploadLimiter({ limits, now: () => now });
    for (let i = 0; i < 3; i += 1) limiter.begin(WORKER);
    now = 500;
    limiter.begin(WORKER);
    limiter.begin(WORKER);
    now = 1000;
    assert.equal(limiter.begin(WORKER).allowed, true);
  });
});

describe("viewing: scope and masking", () => {
  const row = (overrides = {}) => ({
    id: PHOTO,
    organizationId: ORG,
    status: "complete",
    recordFound: RECORD,
    recordOrganizationId: ORG,
    areaId: AREA,
    createdBy: COLLEAGUE,
    consentWithdrawnAt: null,
    referenced: true,
    ...overrides,
  });

  test("a worker sees the photos of records in their area", () => {
    assert.equal(viewRefusal({ actor: worker, row: row(), sensitive: false, granted: false }), null);
  });

  test("a worker in another area, or another organisation, is told it does not exist", () => {
    assert.equal(viewRefusal({ actor: { ...worker, areaId: OTHER_AREA }, row: row(), sensitive: false }).status, 404);
    assert.equal(viewRefusal({ actor: { ...worker, organizationId: OTHER_ORG }, row: row(), sensitive: false }).status, 404);
  });

  test("an unfinished upload, a record never pushed, or a photo the record no longer names is not found", () => {
    for (const changed of [{ status: "uploading" }, { recordFound: null }, { referenced: false }]) {
      assert.equal(viewRefusal({ actor: worker, row: row(changed), sensitive: false }).status, 404);
    }
    assert.equal(viewRefusal({ actor: worker, row: null, sensitive: false }).status, 404);
  });

  test("a withdrawn record's photos are gone", () => {
    assert.equal(viewRefusal({ actor: worker, row: row({ consentWithdrawnAt: "2026-12-10 10:00:00.000000" }), sensitive: false }).status, 410);
  });

  test("a sensitive photo is masked for a supervisor until revealed", () => {
    const refusal = viewRefusal({ actor: supervisor, row: row(), sensitive: true, granted: false });
    assert.deepEqual([refusal.status, refusal.reason], [403, "masked"]);
    assert.equal(viewRefusal({ actor: supervisor, row: row(), sensitive: true, granted: true }), null);
    assert.equal(viewRefusal({ actor: supervisor, row: row(), sensitive: false, granted: false }), null);
  });

  test("a field worker's feeds are whole, so is their view of a sensitive photo", () => {
    assert.equal(viewRefusal({ actor: worker, row: row(), sensitive: true, granted: false }), null);
  });

  test("ETags are the hash, and If-None-Match is read as HTTP writes it", () => {
    const etag = etagOf("a".repeat(64));
    assert.equal(etag, `"${"a".repeat(64)}"`);
    assert.equal(etagMatches(etag, etag), true);
    assert.equal(etagMatches(`"x", W/${etag}`, etag), true);
    assert.equal(etagMatches("*", etag), true);
    assert.equal(etagMatches('"other"', etag), false);
    assert.equal(etagMatches(undefined, etag), false);
  });
});

describe("reveal grants", () => {
  const key = crypto.randomBytes(32);
  const now = 1_000_000;
  const grant = issueGrant({ key, userId: SUPERVISOR, attachmentId: PHOTO, now });

  test("a grant opens exactly one photo for exactly one user, until it expires", () => {
    assert.equal(verifyGrant({ key, token: grant, userId: SUPERVISOR, attachmentId: PHOTO, now: now + 1000 }), true);
    assert.equal(verifyGrant({ key, token: grant, userId: COLLEAGUE, attachmentId: PHOTO, now }), false);
    assert.equal(verifyGrant({ key, token: grant, userId: SUPERVISOR, attachmentId: RECORD, now }), false);
    assert.equal(verifyGrant({ key, token: grant, userId: SUPERVISOR, attachmentId: PHOTO, now: now + GRANT_TTL_MS }), false);
  });

  test("a tampered, foreign or missing grant opens nothing", () => {
    const [expires, signature] = grant.split(".");
    assert.equal(verifyGrant({ key, token: `${Number(expires) + 60_000}.${signature}`, userId: SUPERVISOR, attachmentId: PHOTO, now }), false);
    assert.equal(verifyGrant({ key: crypto.randomBytes(32), token: grant, userId: SUPERVISOR, attachmentId: PHOTO, now }), false);
    assert.equal(verifyGrant({ key, token: undefined, userId: SUPERVISOR, attachmentId: PHOTO, now }), false);
    assert.equal(verifyGrant({ key, token: "garbage", userId: SUPERVISOR, attachmentId: PHOTO, now }), false);
  });
});
