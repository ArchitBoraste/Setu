// What the supervisor dashboard says, decided over plain rows.
//
// Pure, like admin/adminRules.js and sync/pushRules.js: no Express, no MySQL, no
// clock. routes/dashboard.js runs a handful of grouped queries and hands their
// rows here; every number on the screen comes out of a function tested with
// literals.
//
// VISITS ARE BUCKETED EXACTLY AS A PHONE BUCKETS THEM. client/src/records/
// visitsDue.js decides what a worker sees under Overdue, Today and Next 7 days;
// a supervisor's count for an area must agree with what the workers there are
// looking at, or the dashboard becomes the thing people argue with. So the
// boundaries below are the client's, line for line, and a client test
// (client/test/visitBucketsParity.test.js) holds the two to each other over
// every day in a range. The one difference is where "today" comes from: a phone
// uses its own calendar, the server uses APP_TIMEZONE (utils/zonedTime.js).
//
// A follow-up date is a calendar date, "YYYY-MM-DD", compared as text. It is
// never turned into an instant; see visitsDue.js for why that matters.

import { FIELD_KEY_RE } from "../forms/formRules.js";

export const VISIT_GROUP = Object.freeze({
  OVERDUE: "overdue",
  TODAY: "today",
  NEXT_7_DAYS: "next7Days",
  LATER: "later",
});

export const UPCOMING_DAYS = 7;

/** The rolling window "created / changed in the last N days" counts over. */
export const ACTIVITY_WINDOW_DAYS = 7;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Is this a real calendar date written YYYY-MM-DD? The pattern alone would let
 * "2026-02-30" through, so the date is round-tripped as the client does.
 */
export function isCalendarDate(text) {
  if (typeof text !== "string" || !ISO_DATE_RE.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

/** "2026-11-11" + 7 -> "2026-11-18". In UTC, which has no daylight saving. */
export function addDays(dateKey, days) {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** Which group a follow-up date falls in, seen from `today`; null if not a date. */
export function visitGroup(dueDate, today) {
  if (!isCalendarDate(dueDate) || !isCalendarDate(today)) return null;
  if (dueDate < today) return VISIT_GROUP.OVERDUE;
  if (dueDate === today) return VISIT_GROUP.TODAY;
  if (dueDate <= addDays(today, UPCOMING_DAYS)) return VISIT_GROUP.NEXT_7_DAYS;
  return VISIT_GROUP.LATER;
}

export function emptyVisitCounts() {
  return { overdue: 0, today: 0, next7Days: 0, later: 0 };
}

// ---------------------------------------------------------------------------
// Follow-up fields
// ---------------------------------------------------------------------------

/**
 * The JSON path that reads one top-level key, for binding as a parameter to
 * JSON_EXTRACT. The key is quoted inside the path so that it is read as a
 * name, whatever it contains — but it must also pass FIELD_KEY_RE, the rule
 * every stored key was held to at publish. A key that fails it did not come
 * from a published definition, and nothing should be read with it.
 */
export function jsonPathForKey(key) {
  if (typeof key !== "string" || !FIELD_KEY_RE.test(key)) {
    throw new Error(`Not a form field key: ${JSON.stringify(String(key).slice(0, 64))}`);
  }
  return `$."${key}"`;
}

/**
 * Which published versions schedule visits, grouped by the key they read.
 *
 * Each record is read against ITS OWN version, as on a phone: a version without
 * a follow-up date contributes nothing, even if a later version made the same
 * key the follow-up date. Versions sharing a key are grouped so the route can
 * read them with one query per key rather than one per version.
 *
 * Defensive like the client's followUpFieldOf: a version whose followUpField is
 * missing from its fields, or names something other than a date field, is
 * skipped. The server refuses both at publish, but a count of "visits" read
 * from a free-text answer would be worse than no count.
 *
 * @param {Array<{ id, followUpField, fields }>} definitions  published versions
 * @returns {Map<string, string[]>} follow-up key -> definition ids
 */
export function followUpGroups(definitions) {
  const groups = new Map();
  for (const definition of definitions ?? []) {
    const key = definition?.followUpField;
    if (typeof key !== "string" || !FIELD_KEY_RE.test(key)) continue;
    const field = Array.isArray(definition.fields)
      ? definition.fields.find((candidate) => candidate?.key === key)
      : null;
    if (field?.type !== "date") continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(definition.id);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Areas
// ---------------------------------------------------------------------------

// Rows keyed by area id come back with null for "no area", which a Map holds
// as a key perfectly well; the constant only exists to name it in the output.
export const NO_AREA_NAME = "No area";

/**
 * Follow-up dates counted into each area's groups.
 *
 * @param {Array<{ areaId, dueDate, count }>} rows  one per (area, date) pair
 * @param {string} today  "YYYY-MM-DD" in APP_TIMEZONE
 * @returns {Map<string|null, ReturnType<typeof emptyVisitCounts>>}
 */
export function bucketVisits(rows, today) {
  const byArea = new Map();
  for (const row of rows ?? []) {
    const group = visitGroup(row.dueDate, today);
    // Unanswered (SQL NULL, or JSON null read back as the text "null") and
    // anything that is not a calendar date are not visits, as on a phone.
    if (!group) continue;
    const areaId = row.areaId ?? null;
    if (!byArea.has(areaId)) byArea.set(areaId, emptyVisitCounts());
    byArea.get(areaId)[group] += Number(row.count);
  }
  return byArea;
}

const toCount = (value) => Number(value ?? 0);

export function emptyReviewCounts() {
  return { pending: 0, approved: 0, rejected: 0 };
}

/**
 * One row per area of the organisation, plus "No area" when anything is filed
 * there, with the totals as the sum of the rows.
 *
 * Every area is listed, including one with nothing in it yet: a village where
 * no household has been captured is exactly what a supervisor needs to see.
 * "No area" (records captured before areas, or by a worker without one) is
 * listed only when it holds something, so an organisation that has always had
 * areas is not shown an empty row it can do nothing about.
 *
 * The totals are summed from these rows rather than counted separately, so the
 * top of the screen can never disagree with the table under it.
 *
 * @param {object} input
 * @param {Array<{ id, name }>} input.areas
 * @param {Array<{ areaId, households, createdLast7Days, changedLast7Days }>} input.recordCounts
 * @param {Array<{ areaId, openConflicts }>} input.conflictCounts
 * @param {Map} input.visits  from bucketVisits
 * @param {Array<{ areaId, pending, approved, rejected }>} [input.reviewCounts]
 *        live records by review status, decided by reviews/reviewSql.js — the
 *        same rule the review queue and every phone apply
 */
export function assembleAreas({ areas, recordCounts, conflictCounts, visits, reviewCounts }) {
  const blank = () => ({
    households: 0,
    createdLast7Days: 0,
    changedLast7Days: 0,
    openConflicts: 0,
    visits: emptyVisitCounts(),
    reviews: emptyReviewCounts(),
  });

  const byArea = new Map();
  const entry = (areaId) => {
    const key = areaId ?? null;
    if (!byArea.has(key)) byArea.set(key, blank());
    return byArea.get(key);
  };

  for (const area of areas ?? []) entry(area.id);
  for (const row of recordCounts ?? []) {
    const target = entry(row.areaId);
    target.households = toCount(row.households);
    target.createdLast7Days = toCount(row.createdLast7Days);
    target.changedLast7Days = toCount(row.changedLast7Days);
  }
  for (const row of conflictCounts ?? []) {
    entry(row.areaId).openConflicts = toCount(row.openConflicts);
  }
  for (const [areaId, counts] of visits ?? new Map()) {
    entry(areaId).visits = { ...counts };
  }
  for (const row of reviewCounts ?? []) {
    entry(row.areaId).reviews = {
      pending: toCount(row.pending),
      approved: toCount(row.approved),
      rejected: toCount(row.rejected),
    };
  }

  const rows = (areas ?? []).map((area) => ({
    areaId: area.id,
    name: area.name,
    ...byArea.get(area.id),
  }));

  const unfiled = byArea.get(null);
  if (unfiled && hasAnything(unfiled)) {
    rows.push({ areaId: null, name: NO_AREA_NAME, ...unfiled });
  }

  const totals = blank();
  for (const row of rows) {
    totals.households += row.households;
    totals.createdLast7Days += row.createdLast7Days;
    totals.changedLast7Days += row.changedLast7Days;
    totals.openConflicts += row.openConflicts;
    for (const group of Object.keys(totals.visits)) totals.visits[group] += row.visits[group];
    for (const status of Object.keys(totals.reviews)) totals.reviews[status] += row.reviews[status];
  }

  return { rows, totals };
}

function hasAnything(entry) {
  return (
    entry.households > 0 ||
    entry.changedLast7Days > 0 ||
    entry.openConflicts > 0 ||
    Object.values(entry.visits).some((n) => n > 0)
  );
}

/**
 * Whole seconds from `fromMs` to `nowMs`, never negative: a conflict filed a
 * moment after the dashboard's clock was read is "just now", not -1 seconds.
 * null when there is nothing to measure.
 */
export function ageSeconds(fromMs, nowMs) {
  if (fromMs === null || fromMs === undefined || nowMs === null || nowMs === undefined) {
    return null;
  }
  return Math.max(0, Math.floor((nowMs - fromMs) / 1000));
}
