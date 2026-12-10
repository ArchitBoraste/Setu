import express from "express";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { SERVER_TIME_FORMAT } from "../sync/serverTime.js";
import { epochMsFromUnixSeconds, isoInZone } from "../utils/zonedTime.js";
import { accessLogParams, parseAccessLogQuery, toAccessLogPage } from "../admin/accessLogRules.js";

// GET /api/admin/access-log — who saw sensitive answers, and why.
//
// Mounted by routes/admin.js AFTER its router.use(requireAuth, requireRole
// ("admin"), requireLiveRole("admin")), so admins only, re-checked in the
// database on every request. Supervisors reveal; admins read who did. A
// supervisor reading the log of their own reveals would be an audit trail its
// subject can watch, which is no help to anyone auditing.
//
// The log holds field keys, never values, so reading it reveals nothing.

const router = express.Router();

// One statement for every filter combination; see accessLogParams. The user
// and record joins are LEFT: an entry outlives a deactivated account, and the
// short code is shown only to help an admin find the household.
const ACCESS_LOG_SQL = `
  SELECT l.id,
         l.action,
         l.user_id     AS userId,
         u.full_name   AS userName,
         l.record_id   AS recordId,
         r.short_code  AS shortCode,
         l.field_key   AS fieldKey,
         l.form_type   AS formType,
         l.reason,
         DATE_FORMAT(l.accessed_at, '${SERVER_TIME_FORMAT}') AS accessedAt,
         UNIX_TIMESTAMP(l.accessed_at) AS accessedAtEpoch
    FROM sensitive_access_log l
    LEFT JOIN users u   ON u.id = l.user_id
    LEFT JOIN records r ON r.id = l.record_id
   WHERE l.organization_id = ?
     AND (? = 1 OR l.user_id = ?)
     AND (? = 1 OR l.accessed_at >= FROM_UNIXTIME(?))
     AND (? = 1 OR l.accessed_at <  FROM_UNIXTIME(?))
     AND (l.accessed_at < ? OR (l.accessed_at = ? AND l.id < ?))
   ORDER BY l.accessed_at DESC, l.id DESC
   LIMIT ?`;

function toEntryView(row) {
  return {
    id: row.id,
    action: row.action,
    userId: row.userId,
    userName: row.userName ?? null,
    recordId: row.recordId ?? null,
    shortCode: row.shortCode ?? null,
    fieldKey: row.fieldKey ?? null,
    formType: row.formType,
    reason: row.reason,
    // The cursor's own text, and an ISO time in APP_TIMEZONE for people.
    accessedAt: row.accessedAt,
    accessedAtIso: isoInZone(epochMsFromUnixSeconds(row.accessedAtEpoch), config.appTimeZone),
  };
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const parsed = parseAccessLogQuery(req.query, config.analyticsUtcOffsetMinutes);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const [rows] = await pool.query(
      ACCESS_LOG_SQL,
      accessLogParams(req.user.organizationId, parsed.value)
    );
    const { page, nextCursor } = toAccessLogPage(rows, parsed.value.limit);
    res.json({ entries: page.map(toEntryView), nextCursor });
  })
);

export default router;
