import { isCalendarDate } from "../dashboard/dashboardRules.js";
import { rangeBounds } from "../dashboard/analyticsRules.js";

// GET /api/admin/access-log: who revealed or exported sensitive answers, and
// why. Newest first, keyset-paged, filtered by user and by date range.
//
// Pure, so the query's rules are tested without a database.
//
// NEWEST FIRST, ON (accessed_at, id). An admin opens the log to see what just
// happened, and pages back. The keyset is the pair, not the time alone, because
// two reveals in the same millisecond are two rows and an OFFSET would skip or
// repeat one when a new row lands between pages. idx_access_log_org_time and
// idx_access_log_org_user_time (migration 012) serve both orders of filter.
//
// DATES ARE CALENDAR DAYS IN ANALYTICS_UTC_OFFSET, like the dashboard's range:
// an admin asking about "10 December" means the day as their office counts it,
// and the same days as the charts beside it. Either end may be left open.

export const DEFAULT_ACCESS_LOG_LIMIT = 50;
export const MAX_ACCESS_LOG_LIMIT = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVER_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;

// Sorts after every time DATE_FORMAT can produce and every id, so the first
// page runs the same query as every later one.
export const NEWEST_CURSOR = Object.freeze({
  beforeAt: "9999-12-31 23:59:59.999999",
  beforeId: "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
});

const EARLIEST_DATE = "2000-01-01";
const LATEST_DATE = "2099-12-31";

/**
 * ?userId=&from=YYYY-MM-DD&to=YYYY-MM-DD&beforeAt=&beforeId=&limit=
 *
 * @returns {{ value: { userId, bounds, cursor, limit } } | { error: string }}
 *          bounds is { startEpochSeconds, endEpochSeconds } with either end
 *          null when open.
 */
export function parseAccessLogQuery(query, offsetMinutes) {
  const { userId, from, to, beforeAt, beforeId, limit } = query ?? {};

  if (userId !== undefined && (typeof userId !== "string" || !UUID_RE.test(userId))) {
    return { error: "userId must be a user's id." };
  }

  for (const [name, value] of [["from", from], ["to", to]]) {
    if (value === undefined) continue;
    if (typeof value !== "string" || !isCalendarDate(value)) {
      return { error: `${name} must be a date written YYYY-MM-DD.` };
    }
    if (value < EARLIEST_DATE || value > LATEST_DATE) {
      return { error: `Dates must fall between ${EARLIEST_DATE} and ${LATEST_DATE}.` };
    }
  }
  if (from !== undefined && to !== undefined && from > to) {
    return { error: "from must be on or before to." };
  }

  // Both or neither: half a cursor is a client bug, not a first page.
  if ((beforeAt === undefined) !== (beforeId === undefined)) {
    return { error: "beforeAt and beforeId go together." };
  }
  if (beforeAt !== undefined) {
    if (typeof beforeAt !== "string" || !SERVER_TIME_RE.test(beforeAt)) {
      return { error: "beforeAt must be a time from a previous page." };
    }
    if (typeof beforeId !== "string" || !UUID_RE.test(beforeId)) {
      return { error: "beforeId must be an id from a previous page." };
    }
  }

  let pageSize = DEFAULT_ACCESS_LOG_LIMIT;
  if (limit !== undefined) {
    const parsed = typeof limit === "string" && /^\d{1,4}$/.test(limit) ? Number(limit) : NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ACCESS_LOG_LIMIT) {
      return { error: `limit must be between 1 and ${MAX_ACCESS_LOG_LIMIT}.` };
    }
    pageSize = parsed;
  }

  const start = from === undefined ? null : rangeBounds(from, from, offsetMinutes).startEpochSeconds;
  const end = to === undefined ? null : rangeBounds(to, to, offsetMinutes).endEpochSeconds;

  return {
    value: {
      userId: userId === undefined ? null : userId.toLowerCase(),
      bounds: { startEpochSeconds: start, endEpochSeconds: end },
      cursor: beforeAt === undefined ? NEWEST_CURSOR : { beforeAt, beforeId: beforeId.toLowerCase() },
      limit: pageSize,
    },
  };
}

/**
 * The page's SQL parameters, in the order ACCESS_LOG_SQL binds them. One
 * statement for every combination of filters, each switched off by a flag, so
 * there is no SQL built from pieces.
 */
export function accessLogParams(organizationId, parsed) {
  const { userId, bounds, cursor, limit } = parsed;
  return [
    organizationId,
    userId === null ? 1 : 0,
    userId,
    bounds.startEpochSeconds === null ? 1 : 0,
    bounds.startEpochSeconds ?? 0,
    bounds.endEpochSeconds === null ? 1 : 0,
    bounds.endEpochSeconds ?? 0,
    cursor.beforeAt,
    cursor.beforeAt,
    cursor.beforeId,
    // One more than the page, to know whether there is a next one.
    limit + 1,
  ];
}

/** Rows (limit + 1 of them at most) -> the page and the cursor for the next. */
export function toAccessLogPage(rows, limit) {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    page,
    nextCursor: rows.length > limit && last ? { beforeAt: last.accessedAt, beforeId: last.id } : null,
  };
}
