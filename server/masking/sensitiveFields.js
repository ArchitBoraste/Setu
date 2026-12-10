import { maskPayload, sensitiveFieldsByForm, sensitiveFieldsOf } from "./maskRules.js";

// The sensitive fields of one organisation, read for one request, and the one
// way a supervisor or admin route masks a payload before it leaves the server.
//
// Every route that returns payload values to a supervisor or an admin calls
// maskedPayload() on each one (reviews, conflicts, duplicates, exports), and
// the sync feeds mask for supervisors and admins through syncMasking.js. The
// only payloads that leave unmasked are:
//   - a field worker's sync feeds, which carry the answers the worker needs at
//     the household, for their own area only.
//   - POST /api/records/:id/reveal and the admin's sensitive export, which
//     write sensitive_access_log before they answer.
// server/test/maskedEndpoints.test.js reads the route files and fails if a new
// one selects a payload column without coming through here.

// Published versions only: a draft's flags reach no phone and no record yet,
// and every record was captured under a published version. The phone role is
// part of it, because the household phone is masked to its last four digits.
const SENSITIVE_DEFINITIONS_SQL = `
  SELECT form_type         AS formType,
         version,
         fields,
         match_phone_field AS matchPhoneField
    FROM form_definitions
   WHERE organization_id = ? AND status = 'published'`;

/**
 * Map(formType -> Map(key -> kind)) for this organisation, read once per
 * request. A few rows per form type; reading them all is cheaper than working
 * out which form types a page will turn out to hold.
 */
export async function loadSensitiveFields(conn, organizationId) {
  const [rows] = await conn.query(SENSITIVE_DEFINITIONS_SQL, [organizationId]);
  return sensitiveFieldsByForm(rows);
}

/**
 * A payload as a supervisor or admin may see it without asking: sensitive
 * answers masked, and which keys were, so the screen can offer to reveal them.
 * null stays null (a conflict with no superseded copy, say).
 */
export function maskedPayload(byForm, formType, payload) {
  if (payload === null || payload === undefined) return { payload: null, maskedFields: [] };
  return maskPayload(payload, sensitiveFieldsOf(byForm, formType));
}

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A conflict merge with its sensitive answers taken from the server's own
 * copies, never from the request.
 *
 * The supervisor merged on a masked screen: what their browser holds for a
 * sensitive key is "•••3210", and saving that would overwrite the household's
 * phone number with its mask. So for every sensitive key the client says only
 * which side it picked (`picks[key]`: "worker" or "server"), and the value is
 * read here from the conflict's pushed copy or the record as locked. A value
 * the request carries for a sensitive key is ignored. Any pick other than
 * "worker" is the server's copy, the side that changes nothing.
 *
 * @param {object} merged     the payload as the client assembled it
 * @param {object} args
 * @param {Map}    args.sensitive  key -> kind for the record's form type
 * @param {object} [args.picks]    key -> "worker" | "server"
 * @param {object} args.worker     the conflict's pushed payload
 * @param {object} args.server     the record's payload, as locked
 * @returns {object} a copy; anything but a plain object is returned as given,
 *          for validatePayload to refuse.
 */
export function fillSensitiveAnswers(merged, { sensitive, picks, worker, server }) {
  if (!isPlainObject(merged) || !sensitive || sensitive.size === 0) return merged;
  const out = { ...merged };
  for (const key of sensitive.keys()) {
    const source = isPlainObject(picks) && picks[key] === "worker" ? worker : server;
    const value = isPlainObject(source) ? source[key] : undefined;
    if (value === null || value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

/**
 * The sensitive keys whose answers differ between two copies. Masks can hide
 * a difference ("•••3210" for two numbers ending alike), so a compare screen
 * is told which ones really differ. One bit per key, and no value.
 */
export function sensitiveDifferences(sensitive, a, b) {
  if (!sensitive || sensitive.size === 0) return [];
  const differs = [];
  for (const key of sensitive.keys()) {
    const left = isPlainObject(a) ? a[key] ?? null : null;
    const right = isPlainObject(b) ? b[key] ?? null : null;
    if (JSON.stringify(left) !== JSON.stringify(right)) differs.push(key);
  }
  return differs;
}
