// SQL the dashboard and its charts both run. One copy, so the visits a chart
// counts for an area are the visits the dashboard's table shows for it.
//
// Each function takes a connection already inside the caller's READ ONLY
// snapshot: they are steps of one read, never reads of their own.

import { followUpGroups, jsonPathForKey } from "./dashboardRules.js";

/**
 * The area filter, as a predicate on records aliased `r`. Binds two
 * parameters; see areaFilterParams. `<=>` is MySQL's NULL-safe equality, so
 * the one fragment covers a chosen area and "no area" (r.area_id IS NULL)
 * alike, and the SQL text never depends on the filter.
 */
export const AREA_FILTER_SQL = `(? = 1 OR r.area_id <=> ?)`;

/** The parameters for AREA_FILTER_SQL: every area, or one (null = no area). */
export function areaFilterParams(area) {
  return area?.all === false ? [0, area.id] : [1, null];
}

/**
 * Every published version of every form: the follow-up fields come from here,
 * and the dashboard also takes its titles from it.
 */
export async function readPublishedDefinitions(conn, organizationId) {
  const [definitions] = await conn.query(
    `SELECT id, form_type AS formType, version, title, fields,
            follow_up_field AS followUpField
       FROM form_definitions
      WHERE organization_id = ? AND status = 'published'
      ORDER BY form_type ASC, version ASC`,
    [organizationId]
  );
  return definitions;
}

/**
 * Follow-up dates of live records, counted per (area, date), for
 * dashboardRules.bucketVisits.
 *
 * One query per distinct follow-up KEY, not per record or per version. Each
 * reads the key through a JSON path bound as a parameter — the SQL text never
 * contains the key — and only on records whose OWN version names that key as
 * its follow-up date (the join to that version's definition id). Grouped by
 * the date's text, so the rows that come back number (areas × distinct dates),
 * and the bucketing into Overdue/Today/Next 7 days happens in dashboardRules,
 * where it is tested.
 *
 * @param {{ organizationId, definitions, area? }} options
 *        definitions from readPublishedDefinitions; area as in
 *        areaFilterParams, every area when left out
 */
export async function readVisitRows(conn, { organizationId, definitions, area }) {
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
          AND ${AREA_FILTER_SQL}
        GROUP BY r.area_id, dueDate`,
      [jsonPathForKey(key), organizationId, definitionIds, ...areaFilterParams(area)]
    );
    visitRows.push(...rows);
  }
  return visitRows;
}
