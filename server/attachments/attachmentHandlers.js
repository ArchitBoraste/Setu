import crypto from "crypto";
import { ATTACHMENT_ID_RE } from "../forms/formRules.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { ORGANISATION_ROLES } from "../sync/scopeRules.js";
import { sensitiveFieldsOf } from "../masking/maskRules.js";
import { loadSensitiveFields } from "../masking/sensitiveFields.js";
import { retryAfterSeconds } from "../utils/loginLimiter.js";
import {
  ATTACHMENT_LIMITS,
  UPLOAD_ERROR,
  VARIANTS,
  checkAssembled,
  checkChunk,
  detectImageMime,
  etagMatches,
  etagOf,
  initRefusal,
  missingChunks,
  sameDeclaration,
  uploadStatus,
  validateInit,
  viewRefusal,
} from "./attachmentRules.js";
import { tooManyUploadsMessage } from "./uploadLimits.js";
import { GRANT_HEADER, verifyGrant } from "./revealGrants.js";

// The handlers behind routes/attachments.js. They take their database, disk
// store, limits, limiter and grant key as arguments, so they are tested with a
// fake database and a temporary folder (server/test/attachmentRoutes.test.js).
// Every rule they apply lives in attachmentRules.js; this file is the I/O.

const ATTACHMENT_SQL = `
  SELECT id,
         organization_id AS organizationId,
         record_id       AS recordId,
         field_key       AS fieldKey,
         uploaded_by     AS uploadedBy,
         status,
         full_size       AS fullSize,
         full_sha256     AS fullSha256,
         thumb_size      AS thumbSize,
         thumb_sha256    AS thumbSha256
    FROM attachments
   WHERE id = ?`;

const RECORD_SQL = `
  SELECT organization_id AS organizationId,
         area_id         AS areaId,
         created_by      AS createdBy,
         DATE_FORMAT(consent_withdrawn_at, '${SERVER_TIME_FORMAT}') AS consentWithdrawnAt
    FROM records
   WHERE id = ?`;

// The photo, its record, and whether the record — or an open conflict copy of
// it, which a supervisor may be deciding — still names it. Asked of MySQL with
// JSON_CONTAINS, so no answer is read into this process at all. field_key
// passed FIELD_KEY_RE at init (a plain identifier), so '$.<key>' is a path.
const VIEW_SQL = `
  SELECT a.id,
         a.organization_id AS organizationId,
         a.record_id       AS recordId,
         a.field_key       AS fieldKey,
         a.status,
         a.full_size       AS fullSize,
         a.full_sha256     AS fullSha256,
         a.full_mime       AS fullMime,
         a.thumb_size      AS thumbSize,
         a.thumb_sha256    AS thumbSha256,
         a.thumb_mime      AS thumbMime,
         r.id              AS recordFound,
         r.organization_id AS recordOrganizationId,
         r.area_id         AS areaId,
         r.created_by      AS createdBy,
         r.form_type       AS formType,
         DATE_FORMAT(r.consent_withdrawn_at, '${SERVER_TIME_FORMAT}') AS consentWithdrawnAt,
         (COALESCE(JSON_CONTAINS(r.payload, JSON_QUOTE(a.id), CONCAT('$.', a.field_key)), 0) = 1
          OR EXISTS (SELECT 1 FROM record_conflicts c
                      WHERE c.record_id = a.record_id AND c.status = 'open'
                        AND COALESCE(JSON_CONTAINS(c.payload, JSON_QUOTE(a.id), CONCAT('$.', a.field_key)), 0) = 1)
         ) AS referenced
    FROM attachments a
    LEFT JOIN records r ON r.id = a.record_id
   WHERE a.id = ?`;

const sha256Hex = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function refuse(res, { status, reason, message, ...extra }) {
  return res.status(status).json({ error: message, reason, ...extra });
}

const notFound = (res) => refuse(res, { status: 404, reason: UPLOAD_ERROR.NOT_FOUND, message: "Photo not found." });

const actorOf = (req) => ({
  id: req.user.id,
  role: req.user.role,
  organizationId: req.user.organizationId,
  areaId: req.user.areaId ?? null,
});

const whereOf = (row) => ({ organizationId: row.organizationId, recordId: row.recordId, id: row.id });

/**
 * @param {object} deps
 * @param {object} deps.db        pool-shaped: query(sql, params)
 * @param {object} deps.store     createAttachmentStore(root)
 * @param {object} [deps.limits]  ATTACHMENT_LIMITS, as configured
 * @param {object} deps.limiter   createUploadLimiter()
 * @param {Buffer} deps.grantKey  for reveal grants
 * @param {Function} [deps.now]   ms clock, for grants
 */
export function createAttachmentHandlers({ db, store, limits = ATTACHMENT_LIMITS, limiter, grantKey, now = () => Date.now() }) {
  // Counted before any work, like the reveal limit. false: the answer is sent.
  function gate(req, res) {
    const result = limiter.begin(req.user.id);
    if (result.allowed) return true;
    res.set("Retry-After", String(retryAfterSeconds(result.retryAfterMs)));
    refuse(res, { status: 429, reason: UPLOAD_ERROR.RATE_LIMITED, message: tooManyUploadsMessage(result.retryAfterMs) });
    return false;
  }

  // The caller's own upload, or null. Someone else's is "not found": an
  // upload in progress is seen by nobody but the phone sending it.
  async function ownUpload(req) {
    const { id } = req.params;
    if (!ATTACHMENT_ID_RE.test(String(id ?? ""))) return null;
    const [[row]] = await db.query(ATTACHMENT_SQL, [id]);
    if (!row || row.organizationId !== req.user.organizationId || row.uploadedBy !== req.user.id) return null;
    return row;
  }

  async function statusOf(row) {
    const received = row.status === "complete" ? { full: [], thumb: [] } : await store.receivedChunks(whereOf(row));
    // A variant assembled before the other finished counts as whole.
    if (row.status !== "complete") {
      for (const variant of VARIANTS) {
        if (await store.hasFile(whereOf(row), variant)) {
          const size = variant === "full" ? row.fullSize : row.thumbSize;
          received[variant] = Array.from({ length: Math.ceil(size / limits.chunkBytes) }, (_, n) => n);
        }
      }
    }
    return uploadStatus(row, received, limits.chunkBytes);
  }

  // ---------------------------------------------------------------------
  // POST /api/attachments
  // ---------------------------------------------------------------------
  async function init(req, res) {
    const input = validateInit(req.body, limits);
    if (input.error) return refuse(res, input.error);
    if (!gate(req, res)) return;
    const actor = actorOf(req);
    const declared = input.value;

    const [[existing]] = await db.query(ATTACHMENT_SQL, [declared.id]);
    if (existing) {
      // The same declaration again: a retried init, answered with where the
      // upload got to. Anything else under this id is refused.
      if (sameDeclaration(existing, declared, actor)) return res.json(await statusOf(existing));
      return refuse(res, { status: 409, reason: UPLOAD_ERROR.ID_TAKEN, message: "That photo id is already in use." });
    }

    const [[record]] = await db.query(RECORD_SQL, [declared.recordId]);
    const [[{ count }]] = await db.query(`SELECT COUNT(*) AS count FROM attachments WHERE record_id = ?`, [
      declared.recordId,
    ]);
    const [[{ bytes }]] = await db.query(
      `SELECT COALESCE(SUM(full_size + thumb_size), 0) AS bytes
         FROM attachments
        WHERE uploaded_by = ? AND created_at > NOW(3) - INTERVAL 1 DAY`,
      [actor.id]
    );
    const refusal = initRefusal({
      actor,
      record: record ?? null,
      recordCount: Number(count),
      bytesToday: Number(bytes),
      init: declared,
      limits,
    });
    if (refusal) {
      if (refusal.status === 429) res.set("Retry-After", String(60 * 60));
      return refuse(res, refusal);
    }

    const row = {
      id: declared.id,
      organizationId: actor.organizationId,
      recordId: declared.recordId,
      fieldKey: declared.fieldKey,
      uploadedBy: actor.id,
      status: "uploading",
      fullSize: declared.full.size,
      fullSha256: declared.full.sha256,
      thumbSize: declared.thumb.size,
      thumbSha256: declared.thumb.sha256,
    };
    try {
      await db.query(
        `INSERT INTO attachments
           (id, organization_id, record_id, field_key, uploaded_by,
            full_size, full_sha256, thumb_size, thumb_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [row.id, row.organizationId, row.recordId, row.fieldKey, row.uploadedBy,
          row.fullSize, row.fullSha256, row.thumbSize, row.thumbSha256]
      );
    } catch (error) {
      if (error.code !== "ER_DUP_ENTRY") throw error;
      // Two inits raced; the one that lost reads the winner's row.
      const [[winner]] = await db.query(ATTACHMENT_SQL, [declared.id]);
      if (winner && sameDeclaration(winner, declared, actor)) return res.json(await statusOf(winner));
      return refuse(res, { status: 409, reason: UPLOAD_ERROR.ID_TAKEN, message: "That photo id is already in use." });
    }
    res.status(201).json(uploadStatus(row, { full: [], thumb: [] }, limits.chunkBytes));
  }

  // ---------------------------------------------------------------------
  // GET /api/attachments/:id/status
  // ---------------------------------------------------------------------
  async function status(req, res) {
    if (!gate(req, res)) return;
    const row = await ownUpload(req);
    if (!row) return notFound(res);
    res.json(await statusOf(row));
  }

  // ---------------------------------------------------------------------
  // PUT /api/attachments/:id/:variant/chunks/:n
  // ---------------------------------------------------------------------
  async function chunk(req, res) {
    const { variant, n } = req.params;
    if (!VARIANTS.includes(variant)) return notFound(res);
    if (!Buffer.isBuffer(req.body)) {
      return refuse(res, {
        status: 415,
        reason: UPLOAD_ERROR.INVALID,
        message: "Send the chunk as application/octet-stream.",
      });
    }
    if (!gate(req, res)) return;
    const row = await ownUpload(req);
    if (!row) return notFound(res);

    // Idempotent past the end: a chunk retried after complete changes nothing.
    if (row.status === "complete" || (await store.hasFile(whereOf(row), variant))) {
      return res.json({ id: row.id, variant, n: Number(n), stored: false });
    }

    const size = variant === "full" ? row.fullSize : row.thumbSize;
    const problem = checkChunk({
      size,
      n,
      length: req.body.length,
      declared: String(req.get("x-chunk-sha256") ?? "").toLowerCase(),
      actual: sha256Hex(req.body),
      chunkBytes: limits.chunkBytes,
    });
    if (problem) return refuse(res, problem);

    await store.writeChunk(whereOf(row), variant, Number(n), req.body);
    res.json({ id: row.id, variant, n: Number(n), stored: true });
  }

  // ---------------------------------------------------------------------
  // POST /api/attachments/:id/complete
  // ---------------------------------------------------------------------
  async function complete(req, res) {
    if (!gate(req, res)) return;
    const row = await ownUpload(req);
    if (!row) return notFound(res);
    if (row.status === "complete") return res.json(await statusOf(row));

    const where = whereOf(row);
    const mimes = {};
    for (const variant of VARIANTS) {
      const declared =
        variant === "full" ? { size: row.fullSize, sha256: row.fullSha256 } : { size: row.thumbSize, sha256: row.thumbSha256 };

      if (await store.hasFile(where, variant)) {
        // Assembled and checked by an earlier complete that then stopped at
        // the other variant.
        mimes[variant] = await readMime(where, variant);
        continue;
      }

      const received = (await store.receivedChunks(where))[variant];
      const missing = missingChunks(declared.size, received, limits.chunkBytes);
      if (missing.length > 0) {
        return refuse(res, {
          status: 409,
          reason: UPLOAD_ERROR.MISSING_CHUNKS,
          message: `The ${variant} image is missing ${missing.length} chunk(s).`,
          variant,
          missing,
        });
      }

      const joined = await store.assemble(where, variant, Math.ceil(declared.size / limits.chunkBytes));
      const problem = checkAssembled(declared, joined);
      if (problem) {
        await joined.discard({ restart: problem.restart });
        return refuse(res, { status: 422, reason: problem.reason, message: problem.message, variant, restart: problem.restart });
      }
      await joined.commit();
      mimes[variant] = detectImageMime(joined.head);
    }

    await db.query(
      `UPDATE attachments
          SET status = 'complete', completed_at = NOW(3), full_mime = ?, thumb_mime = ?
        WHERE id = ? AND status = 'uploading'`,
      [mimes.full, mimes.thumb, row.id]
    );
    res.json(await statusOf({ ...row, status: "complete" }));
  }

  async function readMime(where, variant) {
    const stream = store.openFile(where, variant);
    try {
      for await (const piece of stream) return detectImageMime(piece);
      return null;
    } finally {
      stream.destroy();
    }
  }

  // ---------------------------------------------------------------------
  // GET /api/attachments/:id/thumb and /full
  // ---------------------------------------------------------------------
  function view(variant) {
    return async function viewVariant(req, res) {
      const { id } = req.params;
      if (!ATTACHMENT_ID_RE.test(String(id ?? ""))) return notFound(res);
      const actor = actorOf(req);
      const [[row]] = await db.query(VIEW_SQL, [id]);

      // Masking matters only to the roles it applies to, and only for a row
      // that could otherwise be shown.
      let sensitive = false;
      let granted = false;
      if (row && row.recordFound && ORGANISATION_ROLES.has(actor.role) && row.organizationId === actor.organizationId) {
        const byForm = await loadSensitiveFields(db, actor.organizationId);
        sensitive = sensitiveFieldsOf(byForm, row.formType).has(row.fieldKey);
        granted =
          sensitive &&
          verifyGrant({ key: grantKey, token: req.get(GRANT_HEADER), userId: actor.id, attachmentId: id, now: now() });
      }

      const refusal = viewRefusal({
        actor,
        row: row ? { ...row, referenced: Number(row.referenced) === 1 } : null,
        sensitive,
        granted,
      });
      if (refusal) return refuse(res, refusal);

      const sha256 = variant === "full" ? row.fullSha256 : row.thumbSha256;
      const etag = etagOf(sha256);
      // NOT the browser's HTTP cache: it is plaintext on disk, where a lost
      // phone gives it up. The phone keeps viewed photos in its own sealed
      // cache instead, and revalidates them with If-None-Match, which is still
      // checked against scope above before a 304 is sent.
      res.set({
        ETag: etag,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
      });
      if (etagMatches(req.get("if-none-match"), etag)) return res.status(304).end();

      const stream = store.openFile(whereOf(row), variant);
      stream.on("error", (error) => {
        if (!res.headersSent) {
          console.error(`[attachments] ${id} ${variant} could not be read`, error.code ?? error);
          notFound(res);
        } else {
          res.destroy(error);
        }
      });
      stream.once("open", () => {
        res.status(200);
        res.type((variant === "full" ? row.fullMime : row.thumbMime) ?? "application/octet-stream");
        res.set("Content-Length", String(variant === "full" ? row.fullSize : row.thumbSize));
        stream.pipe(res);
      });
    };
  }

  return { init, status, chunk, complete, viewThumb: view("thumb"), viewFull: view("full") };
}
