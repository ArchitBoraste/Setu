// What the dashboard's charts and printed report say, decided over plain data.
//
// Pure, like dashboardFormat.js: no React, no Chart.js, no fetch, no clock.
// "Today" always comes from the server's dashboard answer (APP_TIMEZONE's
// today), never from this device: a phone whose clock or zone is off would
// otherwise ask for a different "last 30 days" than the supervisor beside it.

import { addDays, daysBetween, isCalendarDate } from "../../records/visitsDue.js";

// The server's limits (server/dashboard/analyticsRules.js), checked here first
// so a bad range is explained beside the inputs rather than as a 400.
// client/test/reportRules.test.js holds the two to each other.
export const MAX_RANGE_DAYS = 366;
const EARLIEST_DATE = "2000-01-01";
const LATEST_DATE = "2099-12-31";

/** The area filter's value for records with no area; the server's areaId=none. */
export const NO_AREA_VALUE = "none";
/** The area filter's value for every area. */
export const ALL_AREAS_VALUE = "";

export const DEFAULT_PRESET = "30d";

export const RANGE_PRESETS = Object.freeze([
  { id: "7d", label: "Last 7 days", days: 7 },
  { id: "30d", label: "Last 30 days", days: 30 },
  { id: "90d", label: "Last 90 days", days: 90 },
  { id: "month", label: "This month" },
  { id: "custom", label: "Custom range" },
]);

/**
 * The days a preset covers, ending today. "Last 30 days" includes today: a
 * supervisor checking at 5 pm expects this morning's captures in it.
 * null for "custom", whose dates the inputs hold.
 */
export function presetRange(presetId, today) {
  if (!isCalendarDate(today)) return null;
  if (presetId === "month") return { from: `${today.slice(0, 8)}01`, to: today };
  const preset = RANGE_PRESETS.find((p) => p.id === presetId);
  if (!preset?.days) return null;
  return { from: addDays(today, -(preset.days - 1)), to: today };
}

/** Inclusive day count, as the server counts it. */
export function rangeDays(from, to) {
  return daysBetween(from, to) + 1;
}

/** null when the server would accept the range, otherwise why not, in words. */
export function checkRange(from, to) {
  if (!isCalendarDate(from) || !isCalendarDate(to)) return "Choose a start and an end date.";
  if (from < EARLIEST_DATE || to > LATEST_DATE) {
    return `Dates must fall between ${EARLIEST_DATE} and ${LATEST_DATE}.`;
  }
  if (from > to) return "The start date must be on or before the end date.";
  if (rangeDays(from, to) > MAX_RANGE_DAYS) return `Choose at most ${MAX_RANGE_DAYS} days.`;
  return null;
}

/**
 * The analytics query string. The area select's "" (all) is left out, so the
 * URL of an all-areas report has no areaId at all, as the server expects.
 */
export function analyticsQuery({ from, to, areaValue }) {
  const params = new URLSearchParams({ from, to });
  if (areaValue) params.set("areaId", areaValue);
  return params.toString();
}

/** The area select's value for a dashboard area row (areaId null is "No area"). */
export function areaValueOf(areaId) {
  return areaId === null ? NO_AREA_VALUE : areaId;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "2026-12-03" -> "3 Dec". Sliced, never parsed into a Date: the date is
 * already a calendar day in India, and a Date would move it into this
 * browser's zone.
 */
export function shortDay(dateKey) {
  if (!isCalendarDate(dateKey)) return "";
  return `${Number(dateKey.slice(8, 10))} ${MONTHS[Number(dateKey.slice(5, 7)) - 1]}`;
}

/** "2026-12-03" -> "3 Dec 2026". */
export function longDay(dateKey) {
  return isCalendarDate(dateKey) ? `${shortDay(dateKey)} ${dateKey.slice(0, 4)}` : "";
}

/** "1 Nov 2026 – 30 Nov 2026 (30 days)". */
export function rangeLabel(from, to) {
  const days = rangeDays(from, to);
  return `${longDay(from)} – ${longDay(to)} (${days} ${days === 1 ? "day" : "days"})`;
}

/** The name the report gives its area filter. */
export function areaLabel(analyticsArea) {
  return analyticsArea ? analyticsArea.name : "All areas";
}

/**
 * Which points of the per-day line carry a number: the busiest day and the
 * last day, never every point. Empty when nothing was captured.
 */
export function labelledDayIndices(perDay) {
  if (!Array.isArray(perDay) || perDay.length === 0) return [];
  let peak = 0;
  for (let i = 1; i < perDay.length; i += 1) if (perDay[i].count > perDay[peak].count) peak = i;
  if (perDay[peak].count === 0) return [];
  const last = perDay.length - 1;
  return peak === last ? [last] : [peak, last];
}

/** A sentence a screen reader reads instead of the line. */
export function perDaySummary(perDay) {
  if (!Array.isArray(perDay) || perDay.length === 0) return "No days in range.";
  const total = perDay.reduce((sum, day) => sum + day.count, 0);
  if (total === 0) return `No records captured from ${longDay(perDay[0].date)} to ${longDay(perDay.at(-1).date)}.`;
  const peak = perDay.reduce((best, day) => (day.count > best.count ? day : best), perDay[0]);
  return (
    `${total} records captured from ${longDay(perDay[0].date)} to ${longDay(perDay.at(-1).date)}; ` +
    `busiest day ${longDay(peak.date)} with ${peak.count}.`
  );
}

/** "Wadgaon 12, Shirur 0." for a bar chart's screen-reader text. */
export function barsSummary(title, bars) {
  return `${title}: ${bars.map((bar) => `${bar.label} ${bar.value}`).join(", ")}.`;
}

// ---------------------------------------------------------------------------
// Report tables
// ---------------------------------------------------------------------------

export const REVIEW_BARS = Object.freeze([
  { key: "approved", label: "Approved" },
  { key: "rejected", label: "Rejected" },
  { key: "pending", label: "Awaiting review" },
]);

export const VISIT_BARS = Object.freeze([
  { key: "overdue", label: "Overdue" },
  { key: "today", label: "Today" },
  { key: "next7Days", label: "Next 7 days" },
]);

/**
 * The report's tiles: the dashboard's totals for every area, or the chosen
 * area's row (whose numbers the dashboard's own table already shows). null
 * when the chosen area has no row, which happens only for "No area" while
 * nothing is filed there; the report says so rather than printing zeros it
 * did not read.
 */
export function summaryFor(dashboard, analyticsArea) {
  if (!analyticsArea) {
    return {
      households: dashboard.totals.households,
      createdLast7Days: dashboard.totals.createdLast7Days,
      changedLast7Days: dashboard.totals.changedLast7Days,
      openConflicts: dashboard.conflicts.open,
      visits: dashboard.totals.visits,
      reviews: dashboard.totals.reviews,
    };
  }
  const row = dashboard.areas.find((area) => area.areaId === analyticsArea.areaId);
  if (!row) return null;
  return {
    households: row.households,
    createdLast7Days: row.createdLast7Days,
    changedLast7Days: row.changedLast7Days,
    openConflicts: row.openConflicts,
    visits: row.visits,
    reviews: row.reviews,
  };
}

/**
 * One row per area for the report's table: what was captured in the range
 * (analytics) beside where the area stands now (dashboard). Areas in the
 * dashboard's order; an area only one side knows is still listed, with dashes
 * for the side that does not.
 */
export function reportAreaRows(dashboardAreas, perArea) {
  const captured = new Map((perArea ?? []).map((row) => [row.areaId, row]));
  const rows = [];
  const seen = new Set();

  for (const area of dashboardAreas ?? []) {
    if (!captured.has(area.areaId)) continue;
    seen.add(area.areaId);
    rows.push({ areaId: area.areaId, name: area.name, captured: captured.get(area.areaId).count, now: area });
  }
  for (const row of perArea ?? []) {
    if (seen.has(row.areaId)) continue;
    rows.push({ areaId: row.areaId, name: row.name, captured: row.count, now: null });
  }
  return rows;
}

/** The review table: each status's count and share of the captured records. */
export function reviewRows(reviewStatus) {
  const total = REVIEW_BARS.reduce((sum, { key }) => sum + (reviewStatus?.[key] ?? 0), 0);
  return REVIEW_BARS.map(({ key, label }) => {
    const count = reviewStatus?.[key] ?? 0;
    return { key, label, count, percent: total > 0 ? Math.round((count / total) * 100) : 0 };
  });
}

/**
 * The document title while the report is open, which is also the file name
 * the browser offers when saving as PDF. Only [A-Za-z0-9 -] and Devanagari
 * letters survive, so an area name cannot make a path.
 */
export function reportTitle(from, to, analyticsArea) {
  const area = areaLabel(analyticsArea).replace(/[^\p{L}\p{M}\p{N} -]/gu, "").trim() || "area";
  return `Setu report ${from} to ${to} ${area}`;
}

/**
 * Text for a CSS string: content: "<this>". Backslash and quote escaped, line
 * breaks turned into CSS's \A. For the printed page header, which repeats the
 * area name an admin typed.
 */
export function cssString(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ");
}
