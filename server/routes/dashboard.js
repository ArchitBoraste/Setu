import express from "express";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { requireAuth, requireLiveRole, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { calendarDateIn, epochMsFromUnixSeconds, isoInZone } from "../utils/zonedTime.js";
import { CURRENT_REVIEW_JOIN, REVIEW_STATUS_SQL } from "../reviews/reviewSql.js";
import {
  ACTIVITY_WINDOW_DAYS,
  ageSeconds,
  assembleAreas,
  bucketVisits,
  followUpGroups,
  jsonPathForKey,
} from "../dashboard/dashboardRules.js";

// The supervisor dashboard: one read of how the organisation's field work
// stands.
//
// ONLINE-ONLY, like /api/conflicts and /api/admin, but for a different reason:
// it decides nothing, it reports. A count is only worth showing if it is the
// server's count now; a copy cached on a supervisor's phone would be a number
// that looks authoritative and is not. Nothing here writes, and no field
// worker's path to capturing or syncing passes through it.
//
// Supervisors and admins only, re-checked in the database on every request:
// the per-worker table is a list of staff and when they last signed in, which a
// demoted supervisor should stop seeing at once, not when their token expires.
//
// Every query is scoped to the caller's organisation from the verified token.
//
// TIMES ARE ISO 8601 IN APP_TIMEZONE, unlike the rest of this API. Sync and the
// conflict queue send MySQL's DATETIME text because a device hands it back as a
// cursor and it must round-trip byte for byte. Nothing here is ever sent back:
// it is read by a person, next to a "today" that is APP_TIMEZONE's today, and
// the two must be in the same zone or a visit due at 00:30 lands on the wrong
// day. Each timestamp leaves MySQL as UNIX_TIMESTAMP — an instant, read in the
// zone that wrote it — and is formatted in utils/zonedTime.js.

const router = express.Router();

router.use(
  requireAuth,
  requireRole("supervisor", "admin"),
  requireLiveRole("supervisor", "admin")
);

const toCount = (value) => Number(value ?? 0);

function zoned(unixSeconds) {
  const ms = epochMsFromUnixSeconds(unixSeconds);
  return ms === null ? null : isoInZone(ms, config.appTimeZone);
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const organizationId = req.user.organizationId;

    // One connection, one snapshot. Without it a push landing between two of
    // these queries would show, say, a household in the area table that the
    // visits count has not seen yet — small, but a supervisor comparing two
    // numbers on one screen deserves numbers taken at one moment. READ ONLY
    // because nothing here writes, and InnoDB skips transaction-id bookkeeping
    // for it.
    const conn = await pool.getConnection();
    try {
      await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
      try {
        // The database's clock, read once and bound into every window below.
        // NOW() is constant within a statement but not across them, so each
        // query reading its own would draw the 7-day line at a slightly
        // different instant. It is MySQL's clock, not Node's, because MySQL's
        // is the one that wrote every created_at and updated_at being compared.
        const [[clock]] = await conn.query(
          `SELECT UNIX_TIMESTAMP(NOW(3)) AS nowEpoch,
                  DATE_FORMAT(NOW(3) - INTERVAL ? DAY, '${SERVER_TIME_FORMAT}') AS windowStart`,
          [ACTIVITY_WINDOW_DAYS]
        );
        const nowMs = epochMsFromUnixSeconds(clock.nowEpoch);
        const today = calendarDateIn(nowMs, config.appTimeZone);
        const { windowStart } = clock;

        const [areas] = await conn.query(
          `SELECT id, name FROM areas
            WHERE organization_id = ?
            ORDER BY name ASC, id ASC`,
          [organizationId]
        );

        // Households are live records. "Created" counts only those still live
        // — a duplicate captured and deleted this week is not a new household.
        // "Changed" counts every record whose last accepted change falls in
        // the window, deletions included: removing a household is work done.
        // A rolling 7 × 24 hours, not calendar days.
        const [recordCounts] = await conn.query(
          `SELECT area_id AS areaId,
                  SUM(deleted_at IS NULL) AS households,
                  SUM(deleted_at IS NULL AND created_at >= ?) AS createdLast7Days,
                  SUM(updated_at >= ?) AS changedLast7Days
             FROM records
            WHERE organization_id = ?
            GROUP BY area_id`,
          [windowStart, windowStart, organizationId]
        );

        // Filed under the area of the record each conflict is about. The
        // oldest per area comes along so the organisation's oldest is the MIN
        // of these rows, not another query.
        const [conflictCounts] = await conn.query(
          `SELECT r.area_id AS areaId,
                  COUNT(*) AS openConflicts,
                  UNIX_TIMESTAMP(MIN(rc.created_at)) AS oldestEpoch
             FROM record_conflicts rc
             JOIN records r ON r.id = rc.record_id
            WHERE rc.organization_id = ? AND rc.status = 'open'
            GROUP BY r.area_id`,
          [organizationId]
        );

        // Live records by review status, per area: the rule every other
        // reader applies (reviews/reviewSql.js) — the latest review of the
        // version each record holds now, and pending without one. So these
        // three numbers add up to the households above, and each is what the
        // queue's tab of the same name would list. Deleted records are not in
        // the queue and are not counted here.
        const [reviewCounts] = await conn.query(
          `SELECT r.area_id AS areaId,
                  SUM(${REVIEW_STATUS_SQL} = 'pending')  AS pending,
                  SUM(${REVIEW_STATUS_SQL} = 'approved') AS approved,
                  SUM(${REVIEW_STATUS_SQL} = 'rejected') AS rejected
             FROM records r
             ${CURRENT_REVIEW_JOIN}
            WHERE r.organization_id = ? AND r.deleted_at IS NULL
            GROUP BY r.area_id`,
          [organizationId]
        );

        // Every published version, read once: the follow-up fields come from
        // here, and so do the titles for form usage and the export's choices.
        const [definitions] = await conn.query(
          `SELECT id, form_type AS formType, version, title, fields,
                  follow_up_field AS followUpField
             FROM form_definitions
            WHERE organization_id = ? AND status = 'published'
            ORDER BY form_type ASC, version ASC`,
          [organizationId]
        );

        // Visits due: one query per distinct follow-up KEY, not per record or
        // per version. Each reads the key through a JSON path bound as a
        // parameter — the SQL text never contains the key — and only on
        // records whose OWN version names that key as its follow-up date (the
        // join to that version's definition id). Grouped by the date's text,
        // so the rows that come back number (areas × distinct dates), and the
        // bucketing into Overdue/Today/Next 7 days happens in dashboardRules,
        // where it is tested.
        const visitRows = [];
        for (const [key, definitionIds] of followUpGroups(definitions)) {
          const [rows] = await conn.query(
            `SELECT r.area_id AS areaId,
                    JSON_UNQUOTE(JSON_EXTRACT(r.payload, ?)) AS dueDate,
                    COUNT(*) AS count
               FROM records r
               JOIN form_definitions fd
                 ON fd.organization_id = r.organization_id
                AND fd.form_type = r.form_type
                AND fd.version = r.form_version
              WHERE r.organization_id = ?
                AND r.deleted_at IS NULL
                AND fd.id IN (?)
              GROUP BY r.area_id, dueDate`,
            [jsonPathForKey(key), organizationId, definitionIds]
          );
          visitRows.push(...rows);
        }

        // Field workers only, active or not: a deactivated worker's records
        // are still in the organisation, and the flag is what says why their
        // last sign-in stopped.
        //
        // "Last change" is the latest updated_at among records whose LAST
        // accepted change was theirs. records keeps no history, so a change of
        // theirs that someone else has since overwritten no longer counts —
        // this can be older than their true last change, never newer.
        const [workers] = await conn.query(
          `SELECT u.id,
                  u.full_name AS fullName,
                  u.area_id   AS areaId,
                  a.name      AS areaName,
                  u.is_active AS isActive,
                  UNIX_TIMESTAMP(u.last_login_at) AS lastLoginEpoch,
                  (SELECT COUNT(*) FROM records r
                    WHERE r.created_by = u.id AND r.organization_id = u.organization_id
                      AND r.deleted_at IS NULL) AS recordsCreated,
                  (SELECT UNIX_TIMESTAMP(MAX(r.updated_at)) FROM records r
                    WHERE r.updated_by = u.id AND r.organization_id = u.organization_id)
                    AS lastChangeEpoch
             FROM users u
             LEFT JOIN areas a ON a.id = u.area_id
            WHERE u.organization_id = ? AND u.role = 'field_worker'
              AND u.deleted_at IS NULL
            ORDER BY u.full_name ASC, u.id ASC`,
          [organizationId]
        );

        // Live and deleted side by side: a version with no live records but
        // many deleted ones is a form people stopped trusting, which is worth
        // seeing before it is retired.
        const [usage] = await conn.query(
          `SELECT form_type AS formType,
                  form_version AS formVersion,
                  SUM(deleted_at IS NULL) AS records,
                  SUM(deleted_at IS NOT NULL) AS deletedRecords
             FROM records
            WHERE organization_id = ?
            GROUP BY form_type, form_version
            ORDER BY form_type ASC, form_version ASC`,
          [organizationId]
        );

        await conn.commit();

        const { rows: areaRows, totals } = assembleAreas({
          areas,
          recordCounts,
          conflictCounts,
          visits: bucketVisits(visitRows, today),
          reviewCounts,
        });

        const oldestEpochs = conflictCounts
          .map((row) => epochMsFromUnixSeconds(row.oldestEpoch))
          .filter((ms) => ms !== null);
        const oldestMs = oldestEpochs.length > 0 ? Math.min(...oldestEpochs) : null;

        const titles = new Map(
          definitions.map((d) => [`${d.formType}#${d.version}`, d.title])
        );
        // The latest title of each form type, for the export's choice of form.
        const latestTitle = new Map();
        for (const d of definitions) latestTitle.set(d.formType, d.title);

        res.json({
          asOf: isoInZone(nowMs, config.appTimeZone),
          timeZone: config.appTimeZone,
          today,
          windowDays: ACTIVITY_WINDOW_DAYS,
          totals: {
            households: totals.households,
            createdLast7Days: totals.createdLast7Days,
            changedLast7Days: totals.changedLast7Days,
            visits: totals.visits,
            // { pending, approved, rejected }, over live records.
            reviews: totals.reviews,
          },
          conflicts: {
            open: totals.openConflicts,
            oldestOpenAt: oldestMs === null ? null : isoInZone(oldestMs, config.appTimeZone),
            oldestOpenAgeSeconds: ageSeconds(oldestMs, nowMs),
          },
          areas: areaRows,
          workers: workers.map((w) => ({
            id: w.id,
            fullName: w.fullName,
            areaId: w.areaId ?? null,
            areaName: w.areaName ?? null,
            recordsCreated: toCount(w.recordsCreated),
            lastChangeAt: zoned(w.lastChangeEpoch),
            lastLoginAt: zoned(w.lastLoginEpoch),
            // TINYINT(1) arrives as 1/0. The API speaks booleans.
            isActive: w.isActive === 1,
          })),
          formUsage: usage.map((u) => ({
            formType: u.formType,
            formVersion: u.formVersion,
            // Null only if a record claims a version that is not published,
            // which push refuses; shown as the bare version rather than hidden.
            title: titles.get(`${u.formType}#${u.formVersion}`) ?? null,
            records: toCount(u.records),
            deletedRecords: toCount(u.deletedRecords),
          })),
          forms: [...latestTitle].map(([formType, title]) => ({ formType, title })),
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
