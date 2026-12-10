import express from "express";
import crypto from "crypto";
import { pool } from "../db/index.js";
import { requireAuth, requireLiveRole, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import {
  currentReview,
  parseReviewStatus,
  planReview,
  reviewStatus,
  validateReviewInput,
} from "../reviews/reviewRules.js";
import {
  CURRENT_REVIEW_JOIN,
  LATEST_REVIEW_JOIN,
  REVIEW_STATUS_SQL,
} from "../reviews/reviewSql.js";

// The supervisor's review of captured records: approve, or reject with remarks.
//
// ONLINE-ONLY, like /api/conflicts, and for the same reason: a review is a
// decision one person takes about somebody else's work, and two offline
// supervisors deciding about one record would be ordered by whichever phone
// found signal first. Nothing on a field worker's path to capturing or syncing
// passes through here; the worker LEARNS of a decision through the device feed
// (GET /api/sync/reviews), which only reads.
//
// Supervisors and admins only, from the verified token and then the database
// on every request (requireLiveRole): a supervisor demoted a minute ago must
// not keep approving for the rest of their token's fifteen minutes.
//
// A REVIEW NEVER WRITES TO `records` — see reviews/reviewRules.js. The row is
// locked, never updated.
//
// Two routers, because the API names two things: a record's review
// (/api/records/:id/review) and the queue (/api/reviews). Neither uses
// router.use(), so mounting one under a prefix cannot put a role check in front
// of some other route that happens to share it.

const requireSupervisor = [
  requireAuth,
  requireRole("supervisor", "admin"),
  requireLiveRole("supervisor", "admin"),
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVER_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;

// Sorts before every value DATE_FORMAT can produce, so the first page uses the
// same query as every other (the conflict queue does the same).
const EPOCH_CURSOR = "1970-01-01 00:00:00.000000";

const DEFAULT_QUEUE_LIMIT = 50;
const MAX_QUEUE_LIMIT = 200;

// How much of a record's review history its page shows. A record reviewed more
// often than this has a story better told by the supervisor who keeps sending
// it back.
const HISTORY_LIMIT = 20;

// ---------------------------------------------------------------------------
// One record
// ---------------------------------------------------------------------------

export const recordReviewRoutes = express.Router();

// The record as it stands now, for the reviewer to read. Never SELECT *:
// password_hash is one join away on both user joins.
const RECORD_VIEW_SQL = `
  SELECT r.id,
         r.short_code      AS shortCode,
         r.organization_id AS organizationId,
         r.form_type       AS formType,
         r.form_version    AS formVersion,
         r.payload,
         r.version,
         ar.name           AS areaName,
         cu.full_name      AS createdByName,
         uu.full_name      AS updatedByName,
         DATE_FORMAT(r.created_at, '${SERVER_TIME_FORMAT}') AS createdAt,
         DATE_FORMAT(r.updated_at, '${SERVER_TIME_FORMAT}') AS updatedAt,
         DATE_FORMAT(r.deleted_at, '${SERVER_TIME_FORMAT}') AS deletedAt,
         EXISTS (SELECT 1 FROM record_conflicts rc
                  WHERE rc.record_id = r.id AND rc.status = 'open') AS hasOpenConflict
    FROM records r
    JOIN users cu      ON cu.id = r.created_by
    LEFT JOIN users uu ON uu.id = r.updated_by
    LEFT JOIN areas ar ON ar.id = r.area_id
   WHERE r.id = ? AND r.organization_id = ?`;

// Newest first. reviewed_by may name an account since deactivated; the
// decision outlives the person, so the join is LEFT and a missing name is
// shown as such.
const HISTORY_SQL = `
  SELECT rv.id,
         rv.record_version AS recordVersion,
         rv.decision,
         rv.remarks,
         ru.full_name      AS reviewedByName,
         DATE_FORMAT(rv.reviewed_at, '${SERVER_TIME_FORMAT}') AS reviewedAt
    FROM record_reviews rv
    LEFT JOIN users ru ON ru.id = rv.reviewed_by
   WHERE rv.record_id = ? AND rv.organization_id = ?
   ORDER BY rv.reviewed_at DESC, rv.id DESC
   LIMIT ?`;

function toReviewView(row) {
  return {
    id: row.id,
    recordVersion: row.recordVersion,
    decision: row.decision,
    remarks: row.remarks,
    reviewedByName: row.reviewedByName ?? null,
    reviewedAt: row.reviewedAt,
  };
}

/**
 * One record and its review history, read fresh — the screen calls this when a
 * supervisor opens a record and again after any 409, so a decision is always
 * taken against the record as the server holds it.
 */
recordReviewRoutes.get(
  "/:id/review",
  requireSupervisor,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "record id must be a UUID" });

    const [[record]] = await pool.query(RECORD_VIEW_SQL, [id, req.user.organizationId]);
    // One answer for missing and for another organisation's.
    if (!record) return res.status(404).json({ error: "Record not found." });

    const [rows] = await pool.query(HISTORY_SQL, [id, req.user.organizationId, HISTORY_LIMIT]);
    const history = rows.map(toReviewView);
    const current = currentReview(record, history);

    res.json({
      record: {
        id: record.id,
        shortCode: record.shortCode ?? null,
        formType: record.formType,
        formVersion: record.formVersion,
        payload: record.payload,
        version: record.version,
        areaName: record.areaName ?? null,
        createdByName: record.createdByName,
        updatedByName: record.updatedByName ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        deletedAt: record.deletedAt,
        // EXISTS comes back as 1/0. The API speaks booleans.
        hasOpenConflict: Number(record.hasOpenConflict) === 1,
      },
      status: reviewStatus(record, history),
      review: current,
      history,
    });
  })
);

/**
 * Approve or reject one version of one record.
 *
 * Body: { decision: "approved" | "rejected", remarks?: string, version: n }.
 *
 * Not idempotent and not meant to be: a supervisor pressing Approve twice files
 * two approvals of the same version, and the status is the same either way —
 * the later one is current. Nothing about a second review can do harm, because
 * a review writes nothing a device edits.
 */
recordReviewRoutes.post(
  "/:id/review",
  requireSupervisor,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "record id must be a UUID" });

    const input = validateReviewInput(req.body);
    if (input.error) {
      return res.status(400).json({ error: input.error.message, reason: input.error.reason });
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      try {
        // FOR UPDATE: the record row lock every writer of this record takes —
        // the push route before it compares versions, the conflict route
        // before it resolves. Holding it here means no push can move the
        // version, and no conflict can be filed or closed, between the checks
        // below and the insert. A push arriving now waits a few milliseconds
        // and then sees an unchanged row, because nothing here writes to it.
        // Records first, as both other routes lock: one lock order everywhere
        // is what keeps two of them from deadlocking.
        const [[record]] = await conn.query(
          `SELECT id, organization_id AS organizationId, version,
                  DATE_FORMAT(deleted_at, '${SERVER_TIME_FORMAT}') AS deletedAt
             FROM records WHERE id = ? FOR UPDATE`,
          [id]
        );

        // A locking read, not a plain one. Every writer of record_conflicts
        // for this record holds the lock just taken, so nothing can change
        // here until commit — but a plain SELECT could still read an older
        // snapshot of it. FOR SHARE reads the latest committed rows.
        let hasOpenConflict = false;
        if (record) {
          const [open] = await conn.query(
            `SELECT id FROM record_conflicts
              WHERE record_id = ? AND status = 'open'
              LIMIT 1 FOR SHARE`,
            [id]
          );
          hasOpenConflict = open.length > 0;
        }

        const plan = planReview({
          actor: req.user,
          record: record ?? null,
          hasOpenConflict,
          review: input.value,
        });

        if (plan.error) {
          await conn.rollback();
          const { status, message, reason, currentVersion } = plan.error;
          return res.status(status).json({
            error: message,
            reason,
            ...(currentVersion === undefined ? {} : { currentVersion }),
          });
        }

        // The database's clock, read once in this transaction, as the conflict
        // route reads it. Never the device's, never Node's: reviewed_at is the
        // feed's cursor column, and the cursor rule is that only the server's
        // clock writes one.
        const [[{ serverNow }]] = await conn.query(
          `SELECT DATE_FORMAT(NOW(3), '${SERVER_TIME_FORMAT}') AS serverNow`
        );

        const reviewId = crypto.randomUUID();
        const review = plan.value;
        await conn.query(
          `INSERT INTO record_reviews
             (id, organization_id, record_id, record_version, decision, remarks,
              reviewed_by, reviewed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            reviewId,
            review.organizationId,
            review.recordId,
            review.recordVersion,
            review.decision,
            review.remarks,
            // The verified caller. A body naming a reviewer is not read.
            req.user.id,
            serverNow,
          ]
        );

        await conn.commit();

        res.status(201).json({
          id: reviewId,
          recordId: review.recordId,
          recordVersion: review.recordVersion,
          decision: review.decision,
          remarks: review.remarks,
          reviewedAt: serverNow,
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

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

export const reviewQueueRoutes = express.Router();

// Oldest change first, on every tab, by the record's own (updated_at, id).
//
// Oldest first because a record that has waited a week for a decision matters
// more than one saved this morning, and a newest-first queue buries exactly
// those. One ordering for all three tabs, as the conflict queue does, so there
// is one keyset to get right. It is stable under reviewing: a review never
// moves updated_at, so approving a record on page one cannot shift page two.
//
// (updated_at, id), not updated_at alone: one batch push writes many rows in
// one millisecond, and a page boundary inside that group would skip or repeat
// rows. idx_records_org_updated serves the order; the status is read per row
// through CURRENT_REVIEW_JOIN and filtered. A tab with few matches in a large
// organisation therefore walks many rows to fill a page — fine at an
// organisation's size, and noted in CLAUDE.md.
//
// Deleted records are never in the queue. hasOpenConflict is shown, not
// filtered: the supervisor should see that a record is waiting on them twice.
const QUEUE_SQL = `
  SELECT r.id,
         r.short_code      AS shortCode,
         ar.name           AS areaName,
         r.form_type       AS formType,
         r.form_version    AS formVersion,
         r.payload,
         r.version,
         cu.full_name      AS createdByName,
         uu.full_name      AS updatedByName,
         DATE_FORMAT(r.updated_at, '${SERVER_TIME_FORMAT}') AS updatedAt,
         ${REVIEW_STATUS_SQL} AS status,
         rv.id             AS reviewId,
         rv.record_version AS reviewVersion,
         rv.decision       AS reviewDecision,
         rv.remarks        AS reviewRemarks,
         ru.full_name      AS reviewedByName,
         DATE_FORMAT(rv.reviewed_at, '${SERVER_TIME_FORMAT}') AS reviewedAt,
         lr.id             AS lastReviewId,
         lr.record_version AS lastReviewVersion,
         lr.decision       AS lastReviewDecision,
         lr.remarks        AS lastReviewRemarks,
         lru.full_name     AS lastReviewedByName,
         DATE_FORMAT(lr.reviewed_at, '${SERVER_TIME_FORMAT}') AS lastReviewedAt,
         EXISTS (SELECT 1 FROM record_conflicts rc
                  WHERE rc.record_id = r.id AND rc.status = 'open') AS hasOpenConflict
    FROM records r
    JOIN users cu       ON cu.id = r.created_by
    LEFT JOIN users uu  ON uu.id = r.updated_by
    LEFT JOIN areas ar  ON ar.id = r.area_id
    ${CURRENT_REVIEW_JOIN}
    LEFT JOIN users ru  ON ru.id = rv.reviewed_by
    ${LATEST_REVIEW_JOIN}
    LEFT JOIN users lru ON lru.id = lr.reviewed_by
   WHERE r.organization_id = ?
     AND r.deleted_at IS NULL
     AND ${REVIEW_STATUS_SQL} = ?
     AND (r.updated_at > ? OR (r.updated_at = ? AND r.id > ?))
   ORDER BY r.updated_at ASC, r.id ASC
   LIMIT ?`;

function reviewFrom(row, prefix) {
  if (row[`${prefix}Id`] === null) return null;
  return {
    id: row[`${prefix}Id`],
    recordVersion: row[`${prefix}Version`],
    decision: row[`${prefix}Decision`],
    remarks: row[`${prefix}Remarks`],
  };
}

function toQueueItem(row) {
  const review = reviewFrom(row, "review");
  const last = reviewFrom(row, "lastReview");
  return {
    recordId: row.id,
    shortCode: row.shortCode ?? null,
    areaName: row.areaName ?? null,
    formType: row.formType,
    formVersion: row.formVersion,
    payload: row.payload,
    version: row.version,
    createdByName: row.createdByName,
    updatedByName: row.updatedByName ?? null,
    updatedAt: row.updatedAt,
    status: row.status,
    hasOpenConflict: Number(row.hasOpenConflict) === 1,
    // The review that sets the status; null on the pending tab.
    review: review && {
      ...review,
      reviewedByName: row.reviewedByName ?? null,
      reviewedAt: row.reviewedAt,
    },
    // The latest review of any version. On the pending tab, the one a record
    // came back from: what the supervisor asked to have fixed.
    lastReview: last && {
      ...last,
      reviewedByName: row.lastReviewedByName ?? null,
      reviewedAt: row.lastReviewedAt,
    },
  };
}

reviewQueueRoutes.get(
  "/",
  requireSupervisor,
  asyncHandler(async (req, res) => {
    const { afterUpdatedAt, afterId, limit } = req.query;

    const status = parseReviewStatus(req.query.status);
    if (status === null) {
      return res.status(400).json({ error: "status must be pending, approved or rejected" });
    }

    // Half a keyset would silently restart the sequence at the top of the queue
    // and re-deliver every row before it.
    const hasAfter = afterUpdatedAt !== undefined || afterId !== undefined;
    if (hasAfter) {
      if (typeof afterUpdatedAt !== "string" || !SERVER_TIME_RE.test(afterUpdatedAt)) {
        return res.status(400).json({ error: "afterUpdatedAt must be a server timestamp" });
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
      // Capped, not refused, like every other page size here.
      pageSize = Math.min(parsed, MAX_QUEUE_LIMIT);
    }

    const cursorAt = hasAfter ? afterUpdatedAt : EPOCH_CURSOR;
    const cursorId = hasAfter ? afterId : "";

    // One row more than asked for: its presence is the hasMore answer.
    const [rows] = await pool.query(QUEUE_SQL, [
      req.user.organizationId,
      status,
      cursorAt,
      cursorAt,
      cursorId,
      pageSize + 1,
    ]);

    const hasMore = rows.length > pageSize;
    const page = hasMore ? rows.slice(0, pageSize) : rows;
    const last = page[page.length - 1];

    res.json({
      status,
      records: page.map(toQueueItem),
      hasMore,
      nextCursor: hasMore && last ? { updatedAt: last.updatedAt, id: last.id } : null,
    });
  })
);
