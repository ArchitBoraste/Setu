// "Visits due": which records a worker should go back to, and when.
//
// A form version may name one date field as its follow-up date
// (followUpField, see server/forms/formRules.js). Every record the signed-in
// user can see whose version has one, and whose answer to it is set, is
// listed under the follow-up date's group:
//
//   Overdue      before today
//   Today
//   Next 7 days  tomorrow up to and including today + 7
//   Later        after that
//
// Pure, with no Dexie and no clock: the caller passes the rows it already read
// and today's date, so every boundary is tested with literals and nothing here
// can quietly depend on when the tests happen to run.
//
// DATES ARE CALENDAR DATES, NOT INSTANTS. A follow-up date is "2026-11-18" —
// the day the worker means to knock on the door — and is compared with today's
// date on this phone's own calendar, as plain "YYYY-MM-DD" text. Fixed width
// makes text order date order. It is never turned into a timestamp: new
// Date("2026-11-18") is midnight UTC, which in India is 05:30 on the 18th and
// in a timezone behind UTC is the evening of the 17th, so "is it due today?"
// would change answer with the phone's region setting.
//
// EACH RECORD IS READ AGAINST ITS OWN FORM VERSION. A record captured on a
// version without a follow-up date is not listed, even if a later version made
// the same key the follow-up date: the earlier version never told the worker
// that this answer would schedule anything.

import { canSeeRecord, editBlockReason } from "./scope.js";
import { findDefinition, recordTitle } from "../forms/formRules.js";

export const VISIT_GROUP = Object.freeze({
  OVERDUE: "overdue",
  TODAY: "today",
  NEXT_7_DAYS: "next7Days",
  LATER: "later",
});

/** In the order the screen shows them. */
export const VISIT_GROUPS = Object.freeze([
  { id: VISIT_GROUP.OVERDUE, label: "Overdue" },
  { id: VISIT_GROUP.TODAY, label: "Today" },
  { id: VISIT_GROUP.NEXT_7_DAYS, label: "Next 7 days" },
  { id: VISIT_GROUP.LATER, label: "Later" },
]);

export const UPCOMING_DAYS = 7;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (value) => String(value).padStart(2, "0");

/**
 * The calendar day a Date falls on in THIS DEVICE's time zone, as "YYYY-MM-DD".
 * Local getters, because "today" for a worker is the day on their own phone.
 */
export function localDateKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Is this a real calendar date written YYYY-MM-DD? The same round trip the
 * form check uses: the pattern alone would let "2026-02-30" through.
 */
export function isCalendarDate(text) {
  if (typeof text !== "string" || !ISO_DATE_RE.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

// Calendar arithmetic, done in UTC on purpose: UTC has no daylight saving, so
// "plus seven days" is always seven calendar days, never six days and 23 hours
// that lands on the wrong date.
function toUtcDay(dateKey) {
  return Date.parse(`${dateKey}T00:00:00Z`);
}

/** "2026-11-11" + 7 -> "2026-11-18". */
export function addDays(dateKey, days) {
  return new Date(toUtcDay(dateKey) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`: positive when `to` is later. */
export function daysBetween(from, to) {
  return Math.round((toUtcDay(to) - toUtcDay(from)) / DAY_MS);
}

/** Which group a follow-up date falls in, seen from `today`; null if not a date. */
export function visitGroup(dueDate, today) {
  if (!isCalendarDate(dueDate) || !isCalendarDate(today)) return null;
  if (dueDate < today) return VISIT_GROUP.OVERDUE;
  if (dueDate === today) return VISIT_GROUP.TODAY;
  if (dueDate <= addDays(today, UPCOMING_DAYS)) return VISIT_GROUP.NEXT_7_DAYS;
  return VISIT_GROUP.LATER;
}

/** "today", "tomorrow", "in 3 days", "yesterday", "5 days ago". */
export function relativeDay(dueDate, today) {
  const days = daysBetween(today, dueDate);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

/**
 * The follow-up date field of a definition, or null. Defensive about a
 * definition that names a key it does not have or a field that is not a date:
 * the server refuses both at publish, but a phone must not list records by a
 * text answer because a row in its store said so.
 */
export function followUpFieldOf(definition) {
  const key = definition?.followUpField;
  if (typeof key !== "string") return null;
  const field = definition.fields?.find((candidate) => candidate.key === key);
  return field?.type === "date" ? field : null;
}

/**
 * Every visit due, grouped and sorted.
 *
 * @param {object}       args
 * @param {Array}        args.records  local rows, e.g. listRecords()
 * @param {Array}        args.catalog  published definitions on this device
 * @param {object|null}  args.user     the signed-in user
 * @param {string}       args.today    this device's date, "YYYY-MM-DD"
 * @returns {{ groups: Record<string, Array<{ record, title, dueDate, label, locked }>>,
 *             counts: Record<string, number>, dueNow: number, total: number }}
 */
export function visitsDue({ records, catalog, user, today }) {
  const groups = Object.fromEntries(VISIT_GROUPS.map(({ id }) => [id, []]));

  for (const record of records ?? []) {
    // The caller's list already applies both rules; they are applied again so
    // this function's answer does not depend on where its rows came from.
    if (!canSeeRecord(record, user)) continue;
    if (record.deletedAt != null) continue;

    const definition = findDefinition(catalog ?? [], record.formType, record.formVersion);
    const field = followUpFieldOf(definition);
    if (!field) continue;

    const dueDate = record.payload?.[field.key] ?? null;
    const group = visitGroup(dueDate, today);
    if (!group) continue;

    groups[group].push({
      record,
      title: recordTitle(record.payload, definition),
      dueDate,
      label: relativeDay(dueDate, today),
      // Listed regardless — the visit is still due — but the screen cannot
      // open it for editing, for the reason scope.js gives.
      locked: editBlockReason(record, user),
    });
  }

  // Earliest first in every group, so the most overdue visit leads. Ties by
  // name and then id, so the order does not shuffle between two reads.
  const byDate = (a, b) =>
    a.dueDate.localeCompare(b.dueDate) ||
    a.title.localeCompare(b.title) ||
    a.record.id.localeCompare(b.record.id);
  for (const list of Object.values(groups)) list.sort(byDate);

  const counts = Object.fromEntries(Object.entries(groups).map(([id, list]) => [id, list.length]));
  return {
    groups,
    counts,
    // What the badge shows: what needs a visit now, not everything scheduled.
    dueNow: counts[VISIT_GROUP.OVERDUE] + counts[VISIT_GROUP.TODAY],
    total: Object.values(counts).reduce((sum, n) => sum + n, 0),
  };
}
