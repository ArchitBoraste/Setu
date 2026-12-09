// GET /api/dashboard/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD[&areaId=<uuid|none>]
//
// The numbers behind the dashboard's charts, and nothing else: counts per
// day, per area and per review status, visits due and open conflicts. Never a
// record, never a name or an answer — a chart needs only how many.
//
// ONLINE-ONLY and READ-ONLY like the rest of /api/dashboard, and mounted on
// its router, so it is behind the same requireAuth + requireLiveRole. Scoped to
// the caller's organisation from the verified token in every query.
//
// Built from its dependencies (createAnalyticsHandler), like
// utils/liveRole.js, so server/test/analyticsRoute.test.js can run the real
// handler against a fake connection. Nothing here imports the pool or config.
//
// One connection, one READ ONLY snapshot, for the dashboard's reason: the
// per-day total and the per-area total must be counted at the same moment, or
// a push landing between them makes the two charts disagree.

import { epochMsFromUnixSeconds, calendarDateIn, isoInZone, formatUtcOffset } from "../utils/zonedTime.js";
import { CURRENT_REVIEW_JOIN, REVIEW_STATUS_SQL } from "../reviews/reviewSql.js";
import { AREA_FILTER_SQL, areaFilterParams, readPublishedDefinitions, readVisitRows } from "./dashboardQueries.js";
import { assembleAnalytics, parseAnalyticsQuery, rangeBounds } from "./analyticsRules.js";

// Records captured inside [start, end), live ones only, in the area filter.
// Binds: organisation, start, end, then AREA_FILTER_SQL's two.
//
// UNIX_TIMESTAMP(created_at) on both sides, not created_at >= FROM_UNIXTIME(?):
// the bounds and the day each record is filed under must be computed the same
// way, or a record could pass the WHERE and land on a day outside the range.
// Nothing is lost by it today, because no index starts with created_at; if one
// is added, switch both to FROM_UNIXTIME bounds together.
const CAPTURED_WHERE = `
   WHERE r.organization_id = ?
     AND r.deleted_at IS NULL
     AND UNIX_TIMESTAMP(r.created_at) >= ?
     AND UNIX_TIMESTAMP(r.created_at) < ?
     AND ${AREA_FILTER_SQL}`;

// The day number of analyticsRules.dayNumberOf, in SQL: whole seconds, plus the
// offset, then integer division. Binds the offset in seconds first.
const PER_DAY_SQL = `
  SELECT (FLOOR(UNIX_TIMESTAMP(r.created_at)) + ?) DIV 86400 AS dayNumber,
         COUNT(*) AS count
    FROM records r
  ${CAPTURED_WHERE}
   GROUP BY dayNumber`;

// Per area, with the review status of each record's CURRENT version — the one
// rule (reviews/reviewSql.js) the queue, the dashboard and the export apply.
const PER_AREA_SQL = `
  SELECT r.area_id AS areaId,
         COUNT(*) AS records,
         SUM(${REVIEW_STATUS_SQL} = 'pending')  AS pending,
         SUM(${REVIEW_STATUS_SQL} = 'approved') AS approved,
         SUM(${REVIEW_STATUS_SQL} = 'rejected') AS rejected
    FROM records r
    ${CURRENT_REVIEW_JOIN}
  ${CAPTURED_WHERE}
   GROUP BY r.area_id`;

// Filed under the area of the record each conflict is about, as on the
// dashboard. Deleted records are not excluded here, on purpose: see the note
// in analyticsRules.js.
const OPEN_CONFLICTS_SQL = `
  SELECT COUNT(*) AS openConflicts
    FROM record_conflicts rc
    JOIN records r ON r.id = rc.record_id
   WHERE rc.organization_id = ? AND rc.status = 'open'
     AND ${AREA_FILTER_SQL}`;

/**
 * @param {object} deps
 * @param {() => Promise<object>} deps.getConnection  a pooled mysql2 connection
 * @param {string} deps.timeZone  APP_TIMEZONE: "today" for visits, and asOf
 * @param {number} deps.utcOffsetMinutes  ANALYTICS_UTC_OFFSET: the days charted
 * @returns {(req, res) => Promise<void>}  wrap in asyncHandler
 */
export function createAnalyticsHandler({ getConnection, timeZone, utcOffsetMinutes }) {
  return async function analytics(req, res) {
    // Checked before a connection is taken: a malformed request costs nothing.
    const parsed = parseAnalyticsQuery(req.query);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const { from, to, area } = parsed.value;
    const organizationId = req.user.organizationId;
    const { startEpochSeconds, endEpochSeconds } = rangeBounds(from, to, utcOffsetMinutes);
    const capturedParams = [organizationId, startEpochSeconds, endEpochSeconds, ...areaFilterParams(area)];

    const conn = await getConnection();
    try {
      await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
      try {
        // MySQL's clock, as on the dashboard: the clock that wrote every
        // created_at, and the "today" visits due are read against.
        const [[clock]] = await conn.query(`SELECT UNIX_TIMESTAMP(NOW(3)) AS nowEpoch`);
        const nowMs = epochMsFromUnixSeconds(clock.nowEpoch);

        const [areas] = await conn.query(
          `SELECT id, name FROM areas
            WHERE organization_id = ?
            ORDER BY name ASC, id ASC`,
          [organizationId]
        );

        // Another organisation's area is answered exactly like one that does
        // not exist. An empty chart would look like "nothing captured there".
        if (!area.all && area.id !== null && !areas.some((a) => a.id === area.id)) {
          await conn.rollback();
          return res.status(404).json({ error: "No such area." });
        }

        const [dayRows] = await conn.query(PER_DAY_SQL, [utcOffsetMinutes * 60, ...capturedParams]);
        const [areaRows] = await conn.query(PER_AREA_SQL, capturedParams);

        const definitions = await readPublishedDefinitions(conn, organizationId);
        const visitRows = await readVisitRows(conn, { organizationId, definitions, area });

        const [[conflicts]] = await conn.query(OPEN_CONFLICTS_SQL, [
          organizationId,
          ...areaFilterParams(area),
        ]);

        await conn.commit();

        const today = calendarDateIn(nowMs, timeZone);
        res.json({
          asOf: isoInZone(nowMs, timeZone),
          timeZone,
          utcOffset: formatUtcOffset(utcOffsetMinutes),
          today,
          ...assembleAnalytics({
            range: { from, to },
            area,
            areas,
            dayRows,
            areaRows,
            visitRows,
            today,
            openConflicts: conflicts?.openConflicts,
          }),
        });
      } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
      }
    } finally {
      conn.release();
    }
  };
}
