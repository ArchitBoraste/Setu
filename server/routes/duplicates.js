import express from "express";
import { pool } from "../db/index.js";
import { requireAuth, requireLiveRole, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { UUID_RE } from "../sync/pushRules.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { writeServerVersion } from "../sync/serverWrite.js";
import {
  FLAG_STATUS,
  parseFlagStatus,
  planDismiss,
  planRemoval,
  validateRemoveInput,
} from "../duplicates/duplicateRules.js";
import { OPEN_PAIR_LIVE_SQL, PAIR_RECORDS_JOIN } from "../duplicates/duplicateSql.js";
import { detectAfterWrites } from "../duplicates/duplicateDetection.js";

// Possible duplicate households: the supervisor's queue and its two decisions.
//
//   GET  /api/duplicates?status=open|dismissed|resolved   pairs, oldest first
//   POST /api/duplicates/:id/dismiss                      "not duplicates"
//   POST /api/duplicates/:id/remove { recordId, version, otherVersion }
//
// ONLINE-ONLY, like conflict resolution and review, and for the same reason:
// removing a household is a decision about someone's data, and two offline
// phones making it in an order nobody chose is how both copies end up gone.
// No field worker's path reaches here. Supervisors and admins, from the
// verified token and again from the database on every request.
//
// ONLY A SUPERVISOR'S DECISION WRITES TO records. Finding pairs writes flags
// (duplicates/duplicateDetection.js); "remove" writes a tombstone through
// sync/serverWrite.js, the write a conflict resolution makes: version + 1,
// the nil device id, the server's clock. Every phone that holds the record
// pulls the tombstone at its next sync and stops listing it.

const router = express.Router();

const requireSupervisor = [
  requireAuth,
  requireRole("supervisor", "admin"),
  requireLiveRole("supervisor", "admin"),
];

const DEFAULT_QUEUE_LIMIT = 25;
const MAX_QUEUE_LIMIT = 100;
const SERVER_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;
const EPOCH_CURSOR = "1970-01-01 00:00:00.000000";

// One side of a pair, prefixed so the two sides share one row.
function sideColumns(alias) {
  return `
  ${alias}.id           AS ${alias}Id,
  ${alias}.short_code   AS ${alias}ShortCode,
  ${alias}.form_type    AS ${alias}FormType,
  ${alias}.form_version AS ${alias}FormVersion,
  ${alias}.payload      AS ${alias}Payload,
  ${alias}.version      AS ${alias}Version,
  ${alias}ar.name       AS ${alias}AreaName,
  ${alias}cu.full_name  AS ${alias}CreatedByName,
  ${alias}uu.full_name  AS ${alias}UpdatedByName,
  DATE_FORMAT(${alias}.created_at, '${SERVER_TIME_FORMAT}') AS ${alias}CreatedAt,
  DATE_FORMAT(${alias}.updated_at, '${SERVER_TIME_FORMAT}') AS ${alias}UpdatedAt,
  DATE_FORMAT(${alias}.deleted_at, '${SERVER_TIME_FORMAT}') AS ${alias}DeletedAt,
  EXISTS (SELECT 1 FROM record_conflicts ${alias}c
           WHERE ${alias}c.record_id = ${alias}.id AND ${alias}c.status = 'open')
    AS ${alias}HasOpenConflict`;
}

function sideJoins(alias) {
  return `
    JOIN users ${alias}cu ON ${alias}cu.id = ${alias}.created_by
    LEFT JOIN users ${alias}uu ON ${alias}uu.id = ${alias}.updated_by
    LEFT JOIN areas ${alias}ar ON ${alias}ar.id = ${alias}.area_id`;
}

// Oldest first, by the flag's own age, with (created_at, id) as the keyset —
// the same shape as the conflict queue, and for its reasons. The open tab
// shows only pairs whose records both still exist (duplicateSql.js).
function queueSql(status) {
  return `
  SELECT f.id,
         f.status,
         f.score,
         f.reasons,
         DATE_FORMAT(f.created_at, '${SERVER_TIME_FORMAT}') AS createdAt,
         DATE_FORMAT(f.decided_at, '${SERVER_TIME_FORMAT}') AS decidedAt,
         du.full_name AS decidedByName,
         f.removed_record_id    AS removedRecordId,
         f.removed_version      AS removedVersion,
         f.removed_form_type    AS removedFormType,
         f.removed_form_version AS removedFormVersion,
         f.removed_payload      AS removedPayload,
         ${sideColumns("a")},
         ${sideColumns("b")}
    FROM duplicate_flags f
    ${PAIR_RECORDS_JOIN}
    ${sideJoins("a")}
    ${sideJoins("b")}
    LEFT JOIN users du ON du.id = f.decided_by
   WHERE f.organization_id = ?
     AND ${status === FLAG_STATUS.OPEN ? OPEN_PAIR_LIVE_SQL : "f.status = ?"}
     AND (f.created_at > ? OR (f.created_at = ? AND f.id > ?))
   ORDER BY f.created_at ASC, f.id ASC
   LIMIT ?`;
}

function toSide(row, alias) {
  return {
    id: row[`${alias}Id`],
    shortCode: row[`${alias}ShortCode`],
    formType: row[`${alias}FormType`],
    formVersion: row[`${alias}FormVersion`],
    payload: row[`${alias}Payload`],
    version: row[`${alias}Version`],
    areaName: row[`${alias}AreaName`],
    createdByName: row[`${alias}CreatedByName`],
    updatedByName: row[`${alias}UpdatedByName`],
    createdAt: row[`${alias}CreatedAt`],
    updatedAt: row[`${alias}UpdatedAt`],
    deletedAt: row[`${alias}DeletedAt`],
    hasOpenConflict: row[`${alias}HasOpenConflict`] === 1,
  };
}

function toQueueItem(row) {
  return {
    id: row.id,
    status: row.status,
    score: Number(row.score),
    reasons: row.reasons,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
    decidedByName: row.decidedByName,
    // The record whose write found the pair, and the one it looked like.
    record: toSide(row, "a"),
    candidate: toSide(row, "b"),
    // What a removal replaced with a tombstone, kept because records keeps
    // no history. Null unless resolved.
    removed:
      row.removedRecordId === null
        ? null
        : {
            recordId: row.removedRecordId,
            version: row.removedVersion,
            formType: row.removedFormType,
            formVersion: row.removedFormVersion,
            payload: row.removedPayload,
          },
  };
}

router.get(
  "/",
  requireSupervisor,
  asyncHandler(async (req, res) => {
    const { afterCreatedAt, afterId, limit } = req.query;

    const status = parseFlagStatus(req.query.status);
    if (status === null) {
      return res.status(400).json({ error: "status must be open, dismissed or resolved" });
    }

    // Half a keyset would silently restart at the top of the queue.
    const hasAfter = afterCreatedAt !== undefined || afterId !== undefined;
    if (hasAfter) {
      if (typeof afterCreatedAt !== "string" || !SERVER_TIME_RE.test(afterCreatedAt)) {
        return res.status(400).json({ error: "afterCreatedAt must be a server timestamp" });
      }
      if (typeof afterId !== "string" || !UUID_RE.test(afterId)) {
        return res.status(400).json({ error: "afterId must be a UUID" });
      }
    }

    let pageSize = DEFAULT_QUEUE_LIMIT;
    if (limit !== undefined) {
      const parsed = Number(limit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return res.status(400).json({ error: "limit must be a positive integer" });
      }
      pageSize = Math.min(parsed, MAX_QUEUE_LIMIT);
    }

    const cursorAt = hasAfter ? afterCreatedAt : EPOCH_CURSOR;
    const cursorId = hasAfter ? afterId : "";
    const params = [req.user.organizationId];
    if (status !== FLAG_STATUS.OPEN) params.push(status);
    params.push(cursorAt, cursorAt, cursorId, pageSize + 1);

    const [rows] = await pool.query(queueSql(status), params);

    const hasMore = rows.length > pageSize;
    const page = hasMore ? rows.slice(0, pageSize) : rows;
    const last = page[page.length - 1];

    res.json({
      status,
      items: page.map(toQueueItem),
      hasMore,
      nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null,
    });
  })
);

function badFlagId(id) {
  return typeof id !== "string" || !UUID_RE.test(id);
}

function refuse(res, error) {
  const { status, ...body } = error;
  return res.status(status).json({ error: body.message, ...body });
}

router.post(
  "/:id/dismiss",
  requireSupervisor,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (badFlagId(id)) return res.status(400).json({ error: "flag id must be a UUID" });

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      try {
        // Locked, so two supervisors deciding the same pair at once serialise
        // here and the second reads the first one's decision.
        const [[flag]] = await conn.query(
          `SELECT id, organization_id AS organizationId, status
             FROM duplicate_flags WHERE id = ? FOR UPDATE`,
          [id]
        );
        const plan = planDismiss({ actor: req.user, flag });
        if (plan.error) {
          await conn.rollback();
          return refuse(res, plan.error);
        }

        const [[{ serverNow }]] = await conn.query(
          `SELECT DATE_FORMAT(NOW(3), '${SERVER_TIME_FORMAT}') AS serverNow`
        );
        await conn.query(
          `UPDATE duplicate_flags
              SET status = 'dismissed', decided_by = ?, decided_at = ?
            WHERE id = ? AND status = 'open'`,
          [req.user.id, serverNow, id]
        );
        await conn.commit();
        res.json({ id, status: FLAG_STATUS.DISMISSED, decidedAt: serverNow });
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    } finally {
      conn.release();
    }
  })
);

const LOCKED_RECORD_COLUMNS = `
  id,
  organization_id AS organizationId,
  area_id         AS areaId,
  form_type       AS formType,
  form_version    AS formVersion,
  payload,
  version,
  DATE_FORMAT(deleted_at, '${SERVER_TIME_FORMAT}') AS deletedAt`;

router.post(
  "/:id/remove",
  requireSupervisor,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (badFlagId(id)) return res.status(400).json({ error: "flag id must be a UUID" });

    const input = validateRemoveInput(req.body);
    if (input.error) return refuse(res, input.error);

    const conn = await pool.getConnection();
    try {
      // An unlocked read, only to learn which two records to lock. Nothing is
      // decided on it: the flag is read again under its lock below. It exists
      // so the locks are taken records first — the order push, conflict
      // resolution and review all take them in.
      const [[peek]] = await conn.query(
        `SELECT record_id AS recordId, candidate_id AS candidateId,
                organization_id AS organizationId
           FROM duplicate_flags WHERE id = ?`,
        [id]
      );
      if (!peek || peek.organizationId !== req.user.organizationId) {
        return res.status(404).json({ error: "This possible duplicate was not found.", reason: "not_found" });
      }

      await conn.beginTransaction();
      try {
        // Both records, in primary-key order, so two removals touching the
        // same records always lock them the same way round.
        const [records] = await conn.query(
          `SELECT ${LOCKED_RECORD_COLUMNS}
             FROM records WHERE id IN (?, ?)
            ORDER BY id
              FOR UPDATE`,
          [peek.recordId, peek.candidateId]
        );
        const [[flag]] = await conn.query(
          `SELECT id, organization_id AS organizationId, status,
                  record_id AS recordId, candidate_id AS candidateId
             FROM duplicate_flags WHERE id = ? FOR UPDATE`,
          [id]
        );

        const removeId = input.value.recordId;
        const keepId = flag && removeId === flag.recordId ? flag.candidateId : flag?.recordId;
        const removeRecord = records.find((row) => row.id === removeId) ?? null;
        const keepRecord = records.find((row) => row.id === keepId) ?? null;

        // Shared, like the review route: an open conflict filed after this
        // read would have to wait for this transaction, and then sees the
        // tombstone.
        const [openConflicts] = removeRecord
          ? await conn.query(
              `SELECT id FROM record_conflicts
                WHERE record_id = ? AND status = 'open' LIMIT 1 FOR SHARE`,
              [removeRecord.id]
            )
          : [[]];

        const plan = planRemoval({
          actor: req.user,
          flag,
          input: input.value,
          removeRecord,
          keepRecord,
          hasOpenConflict: openConflicts.length > 0,
        });
        if (plan.error) {
          await conn.rollback();
          return refuse(res, plan.error);
        }

        const [[{ serverNow }]] = await conn.query(
          `SELECT DATE_FORMAT(NOW(3), '${SERVER_TIME_FORMAT}') AS serverNow`
        );
        const payloadText = JSON.stringify(removeRecord.payload);

        // A tombstone: the same answers, deleted now, by this supervisor.
        await writeServerVersion(conn, {
          recordId: removeRecord.id,
          formType: removeRecord.formType,
          formVersion: removeRecord.formVersion,
          payloadText,
          version: plan.value.version,
          actorId: req.user.id,
          serverNow,
          deletedAt: serverNow,
        });

        // What was removed, in the same transaction as the tombstone: there is
        // no instant at which the household's answers are gone from records
        // and not yet kept here.
        const [result] = await conn.query(
          `UPDATE duplicate_flags
              SET status = 'resolved', decided_by = ?, decided_at = ?,
                  removed_record_id = ?, removed_version = ?,
                  removed_form_type = ?, removed_form_version = ?,
                  removed_payload = CAST(? AS JSON)
            WHERE id = ? AND status = 'open'`,
          [
            req.user.id,
            serverNow,
            removeRecord.id,
            removeRecord.version,
            removeRecord.formType,
            removeRecord.formVersion,
            payloadText,
            id,
          ]
        );
        if (result.affectedRows !== 1) {
          await conn.rollback();
          return res
            .status(409)
            .json({ error: "Someone has already decided this pair.", reason: "already_decided" });
        }

        await conn.commit();
        res.json({
          id,
          status: FLAG_STATUS.RESOLVED,
          decidedAt: serverNow,
          removedRecordId: removeRecord.id,
          keptRecordId: keepRecord.id,
          version: plan.value.version,
        });

        // The removed household is never a candidate again. After the answer,
        // and unable to fail it.
        await detectAfterWrites(conn, [
          {
            id: removeRecord.id,
            organizationId: removeRecord.organizationId,
            areaId: removeRecord.areaId,
            formType: removeRecord.formType,
            formVersion: removeRecord.formVersion,
            version: plan.value.version,
            deleted: true,
            payload: removeRecord.payload,
          },
        ]).catch((error) => {
          console.error(`[duplicates] clearing keys of ${removeRecord.id} failed`, error);
        });
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    } finally {
      conn.release();
    }
  })
);

export default router;
