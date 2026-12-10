import crypto from "crypto";
import { FORM_TYPE_RE } from "../forms/formRules.js";
import { checkAccessReason } from "../masking/maskRules.js";

// "Export with sensitive fields": the admin's export of a form with every
// answer in full. POST /api/export/sensitive/records.csv and .xlsx (see
// routes/export.js), admins only, a reason required, and a
// sensitive_access_log row written before the first byte of the file.
//
// The request rules and the log write live here, apart from the route, so
// they are tested without a database (server/test/sensitiveExport.test.js).

/**
 * The JSON body: { formType, includeDeleted?, reason }. A POST, not a GET, so
 * the reason never sits in a URL, a proxy's log or the browser's history.
 */
export function parseSensitiveExportBody(body) {
  const { formType, includeDeleted, reason } = body ?? {};
  if (typeof formType !== "string" || !FORM_TYPE_RE.test(formType)) {
    return { error: "formType must be a form type such as household_survey." };
  }
  if (includeDeleted !== undefined && typeof includeDeleted !== "boolean") {
    return { error: "includeDeleted must be true or false." };
  }
  const reasonProblem = checkAccessReason(reason);
  if (reasonProblem) return { error: reasonProblem };
  return { formType, includeDeleted: includeDeleted === true, reason: reason.trim() };
}

/**
 * The hook the export runs once it knows the form exists and before it sends
 * anything: writes the access log row. Its own autocommitted statement on the
 * pool, because the export's snapshot is READ ONLY, and the row must stand even
 * if the download is then abandoned.
 *
 * @param {object} db  pool-shaped: query(sql, params)
 */
export function sensitiveExportLogger(db, req, { formType, reason }) {
  return () =>
    db.query(
      `INSERT INTO sensitive_access_log
         (id, organization_id, user_id, action, record_id, field_key, form_type, reason, accessed_at)
       VALUES (?, ?, ?, 'export', NULL, NULL, ?, ?, NOW(3))`,
      [crypto.randomUUID(), req.user.organizationId, req.user.id, formType, reason]
    );
}
