// What the dashboard's charts say, decided over plain rows.
//
// Pure, like dashboardRules.js: no Express, no MySQL, no clock. The analytics
// handler (dashboard/analytics.js) checks the query here, runs grouped
// queries, and hands their rows back here to be shaped. Every boundary below
// is tested with literals.
//
// TWO KINDS OF NUMBER, and the response keeps them apart:
//
//   captured     records CREATED inside the chosen days: per day, per area,
//                and by review status. The date range applies to these.
//   now          visits due and open conflicts. These describe the moment the
//                dashboard is read, so a date range cannot apply: "overdue
//                between 1 and 30 November" means nothing. Only the area
//                filter applies.
//
// Both leave out tombstones (deleted_at set), as the dashboard's household
// counts do. Open conflicts follow the dashboard's tile and the conflict queue
// instead, which list a conflict until it is resolved even if its record has
// since been deleted: the count must be the number of items waiting there.
//
// DAYS ARE IN A FIXED UTC OFFSET (ANALYTICS_UTC_OFFSET, default +05:30), not a
// named zone: the grouping happens in MySQL, which knows named zones only when
// its zone tables are loaded (see utils/zonedTime.js). dayNumberOf below is
// the formula the SQL uses, stated in JavaScript so it can be tested.

import { NO_AREA_NAME, addDays, bucketVisits, isCalendarDate } from "./dashboardRules.js";

/** The longest range one request may ask for: a leap year, inclusive. */
export const MAX_RANGE_DAYS = 366;

/** The client's default range, ending today. */
export const DEFAULT_RANGE_DAYS = 30;

/** areaId=none asks for records with no area (before migration 004, or by a worker without one). */
export const NO_AREA_PARAM = "none";

// Ranges must fall inside these years. Outside them UNIX_TIMESTAMP stops
// meaning anything useful (0 before 1970, an error after 2038 on older
// MySQL), and no record of this app was or will be captured there.
const EARLIEST_DATE = "2000-01-01";
const LATEST_DATE = "2099-12-31";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_SECONDS = 86_400;
const DAY_MS = DAY_SECONDS * 1000;

const toCount = (value) => Number(value ?? 0);

/** Every area of the organisation, no filter. */
export const ALL_AREAS = Object.freeze({ all: true, id: null });

// ---------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------

/** Inclusive: 2026-11-01 to 2026-11-30 is 30 days. Both must be calendar dates. */
export function dayCount(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

/**
 * Checks ?from=YYYY-MM-DD&to=YYYY-MM-DD&areaId=<uuid|none> before anything
 * touches the database.
 *
 * from and to are both required: a report whose range the server picked would
 * be a report nobody can reproduce from its own link. A repeated parameter
 * arrives from Express as an array, which is refused rather than guessed at.
 *
 * @returns {{ ok: true, value: { from, to, area: { all, id } } } | { ok: false, error: string }}
 */
export function parseAnalyticsQuery(query) {
  const { from, to, areaId } = query ?? {};
  const fail = (error) => ({ ok: false, error });

  if (from === undefined || to === undefined) {
    return fail("from and to are required, as YYYY-MM-DD.");
  }
  if (!isCalendarDate(from)) return fail("from must be a date written YYYY-MM-DD.");
  if (!isCalendarDate(to)) return fail("to must be a date written YYYY-MM-DD.");
  if (from < EARLIEST_DATE || to > LATEST_DATE) {
    return fail(`Dates must fall between ${EARLIEST_DATE} and ${LATEST_DATE}.`);
  }
  // Text order is date order for fixed-width YYYY-MM-DD.
  if (from > to) return fail("from must be on or before to.");
  if (dayCount(from, to) > MAX_RANGE_DAYS) {
    return fail(`A range may cover at most ${MAX_RANGE_DAYS} days.`);
  }

  let area = ALL_AREAS;
  if (areaId !== undefined) {
    if (areaId === NO_AREA_PARAM) area = { all: false, id: null };
    else if (typeof areaId === "string" && UUID_RE.test(areaId)) {
      area = { all: false, id: areaId.toLowerCase() };
    } else {
      return fail(`areaId must be an area's id, or "${NO_AREA_PARAM}" for records with no area.`);
    }
  }

  return { ok: true, value: { from, to, area } };
}

// ---------------------------------------------------------------------------
// Days in a fixed offset
// ---------------------------------------------------------------------------

/**
 * Which day an instant falls on, as a count of days since 1970-01-01 in the
 * offset. The SQL in dashboard/analytics.js computes exactly this:
 *
 *   (FLOOR(UNIX_TIMESTAMP(r.created_at)) + offsetSeconds) DIV 86400
 *
 * Whole seconds first, then INTEGER division, on purpose. The obvious
 * FLOOR((UNIX_TIMESTAMP(x) + o) / 86400) divides a DECIMAL, which MySQL rounds
 * to 7 decimal places: a record at 23:59:59.999 comes out as k.0000000 and is
 * counted on the next day. Dropping the milliseconds cannot move a record
 * across midnight, because every midnight in a whole-minute offset falls on a
 * whole second.
 */
export function dayNumberOf(epochSeconds, offsetMinutes) {
  return Math.floor((Math.floor(epochSeconds) + offsetMinutes * 60) / DAY_SECONDS);
}

/** 20409 -> "2025-11-17". */
export function dayKeyFromDayNumber(dayNumber) {
  return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

/** The calendar day an instant falls on in the offset, "YYYY-MM-DD". */
export function dayKeyOf(epochMs, offsetMinutes) {
  return dayKeyFromDayNumber(dayNumberOf(epochMs / 1000, offsetMinutes));
}

/**
 * The instants the range covers, half-open: [start, end), in epoch seconds.
 * Midnight at the start of `from` in the offset, to midnight at the end of
 * `to`. In +05:30, 2026-11-01 starts at 2026-10-31T18:30:00Z.
 */
export function rangeBounds(from, to, offsetMinutes) {
  const midnight = (dateKey) => Date.parse(`${dateKey}T00:00:00Z`) / 1000 - offsetMinutes * 60;
  return { startEpochSeconds: midnight(from), endEpochSeconds: midnight(addDays(to, 1)) };
}

/**
 * Every day from `from` to `to`, inclusive and in order, with its count; 0
 * for a day nothing was captured on. A line with gaps where the zeros should
 * be would draw a quiet week as a straight line between two busy days.
 *
 * Rows for days outside the range are dropped: the query's bounds should
 * already exclude them, and a chart must not grow a day nobody asked for.
 *
 * @param {Array<{ dayNumber, count }>} rows  from the per-day query
 * @returns {Array<{ date: string, count: number }>}
 */
export function zeroFillDays(rows, from, to) {
  const byKey = new Map();
  for (const row of rows ?? []) {
    const key = dayKeyFromDayNumber(Number(row.dayNumber));
    byKey.set(key, (byKey.get(key) ?? 0) + toCount(row.count));
  }

  const days = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    days.push({ date, count: byKey.get(date) ?? 0 });
  }
  return days;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export function emptyReviewStatus() {
  return { pending: 0, approved: 0, rejected: 0 };
}

/**
 * One bar per area, in the order the areas come (by name), each with its
 * captured count and their review status.
 *
 * With no area filter every area is listed, a village with nothing captured
 * included: an empty bar is the thing a supervisor is looking for. "No area"
 * is added only when something is filed there, as on the dashboard. With a
 * filter, only the chosen area, even at zero.
 *
 * @param {Array<{ id, name }>} areas  the organisation's areas
 * @param {Array<{ areaId, records, pending, approved, rejected }>} rows
 * @param {{ all: boolean, id: string|null }} area  the filter
 */
export function areaBreakdown(areas, rows, area) {
  const byArea = new Map();
  for (const row of rows ?? []) {
    byArea.set(row.areaId ?? null, {
      count: toCount(row.records),
      reviews: {
        pending: toCount(row.pending),
        approved: toCount(row.approved),
        rejected: toCount(row.rejected),
      },
    });
  }
  const entry = (areaId, name) => ({
    areaId,
    name,
    ...(byArea.get(areaId) ?? { count: 0, reviews: emptyReviewStatus() }),
  });

  if (!area.all) {
    if (area.id === null) return [entry(null, NO_AREA_NAME)];
    const chosen = (areas ?? []).find((a) => a.id === area.id);
    return chosen ? [entry(chosen.id, chosen.name)] : [];
  }

  const list = (areas ?? []).map((a) => entry(a.id, a.name));
  const unfiled = entry(null, NO_AREA_NAME);
  if (unfiled.count > 0) list.push(unfiled);
  return list;
}

/**
 * The analytics response, less the clock fields the handler adds.
 *
 * The review totals are summed from the per-area rows, and the per-day total
 * must equal them; both come from the same WHERE clause, so a disagreement
 * would mean the queries drifted, which the route test would see.
 *
 * Visits are bucketed by dashboardRules.bucketVisits against `today`, the
 * dashboard's own "today" in APP_TIMEZONE, so these three numbers are the
 * dashboard's tiles for the same area. "Later" is not charted.
 */
export function assembleAnalytics({ range, area, areas, dayRows, areaRows, visitRows, today, openConflicts }) {
  const perDay = zeroFillDays(dayRows, range.from, range.to);
  const perArea = areaBreakdown(areas, areaRows, area);

  const reviewStatus = emptyReviewStatus();
  let total = 0;
  for (const row of perArea) {
    total += row.count;
    for (const status of Object.keys(reviewStatus)) reviewStatus[status] += row.reviews[status];
  }

  const visitsDue = { overdue: 0, today: 0, next7Days: 0 };
  for (const counts of bucketVisits(visitRows, today).values()) {
    for (const group of Object.keys(visitsDue)) visitsDue[group] += counts[group];
  }

  let areaLabel = null;
  if (!area.all) {
    areaLabel = {
      areaId: area.id,
      name: area.id === null ? NO_AREA_NAME : ((areas ?? []).find((a) => a.id === area.id)?.name ?? null),
    };
  }

  return {
    range: { from: range.from, to: range.to, days: dayCount(range.from, range.to) },
    area: areaLabel,
    captured: { total, perDay, perArea, reviewStatus },
    visitsDue,
    openConflicts: toCount(openConflicts),
  };
}
