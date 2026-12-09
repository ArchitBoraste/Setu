// Instants as a person in one place reads them: the calendar day, and the wall
// time with its offset.
//
// No imports, like liveRole.js: every boundary is tested with literal instants,
// and nothing here reads the process clock or the machine's own zone setting.
//
// WHY A NAMED ZONE AND NOT THE SERVER'S OWN. "Today" on the supervisor
// dashboard decides which visits are overdue, and an export's file name and
// timestamps are read by people in the field. Both must mean the day those
// people are living in. The machine running Node may be set to UTC (most cloud
// hosts are), and MySQL's DATETIME columns are in MySQL's own session zone —
// two settings nobody chooses with field workers in mind. APP_TIMEZONE names
// the zone outright, and every reporting surface uses it.
//
// The input is always an instant (milliseconds since the epoch), never a
// DATETIME string: a DATETIME carries no zone, so turning one into an instant
// is MySQL's job (UNIX_TIMESTAMP reads it in the zone that wrote it).

export const DEFAULT_APP_TIMEZONE = "Asia/Kolkata";

// One formatter per zone. Building an Intl.DateTimeFormat costs far more than
// using one, and an export formats three timestamps on every row.
const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      // h23, not hour12: false. The latter prints midnight as "24" in some
      // engines, which would put a 00:30 visit on the previous day's date.
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Whether Intl knows this IANA zone name. For checking APP_TIMEZONE at boot. */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.trim() === "") return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    // RangeError: Invalid time zone specified.
    return false;
  }
}

const pad = (value, width = 2) => String(value).padStart(width, "0");

// The wall clock in `timeZone` at `epochMs`, to the second.
function wallParts(epochMs, timeZone) {
  const parts = {};
  for (const { type, value } of formatterFor(timeZone).formatToParts(new Date(epochMs))) {
    parts[type] = value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/**
 * The calendar day `epochMs` falls on in `timeZone`, as "YYYY-MM-DD" — the same
 * text shape a date field's answer has, so the two compare as strings.
 */
export function calendarDateIn(epochMs, timeZone) {
  const { year, month, day } = wallParts(epochMs, timeZone);
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/**
 * ISO 8601 with the zone's offset at that instant, e.g.
 * "2026-11-16T18:42:07.123+05:30".
 *
 * An explicit offset rather than "Z": a supervisor in Pune reading a column of
 * UTC times would be five and a half hours off on every row, and a spreadsheet
 * will not correct it for them. The offset keeps the value unambiguous for
 * anything that does parse it.
 *
 * The offset is measured, not looked up: the wall time read back as if it were
 * UTC, minus the instant itself. That gives the right answer on both sides of a
 * daylight-saving change without this file knowing any zone's rules.
 */
export function isoInZone(epochMs, timeZone) {
  const wall = wallParts(epochMs, timeZone);
  const millis = ((epochMs % 1000) + 1000) % 1000;
  const wallAsUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second
  );
  const offsetMinutes = Math.round((wallAsUtc - (epochMs - millis)) / 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);

  return (
    `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}` +
    `T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}.${pad(millis, 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

// ---------------------------------------------------------------------------
// Fixed offsets
// ---------------------------------------------------------------------------

// The analytics charts group records by day INSIDE MySQL, where a named zone
// is out of reach: CONVERT_TZ(..., 'Asia/Kolkata') needs the time zone tables
// loaded, and a stock Windows MySQL install has none, so it returns NULL and
// every record falls out of every day. A fixed offset is plain arithmetic on
// UNIX_TIMESTAMP and works on any install. India has no daylight saving, so
// for the default zone the two never disagree; config/env.js warns at boot if
// APP_TIMEZONE and ANALYTICS_UTC_OFFSET disagree now.

export const DEFAULT_ANALYTICS_UTC_OFFSET = "+05:30";

const UTC_OFFSET_RE = /^([+-])(\d{2}):(\d{2})$/;
const MAX_OFFSET_MINUTES = 14 * 60; // UTC+14:00, Kiribati, is the furthest any zone goes

/** "+05:30" -> 330, "-03:00" -> -180; null for anything else. */
export function parseUtcOffset(text) {
  if (typeof text !== "string") return null;
  const match = UTC_OFFSET_RE.exec(text);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (minutes >= 60) return null;
  const total = hours * 60 + minutes;
  if (total > MAX_OFFSET_MINUTES) return null;
  // -00:00 is 0, not -0: Object.is(-0, 0) is false, and the offset is compared.
  return match[1] === "-" && total !== 0 ? -total : total;
}

/** 330 -> "+05:30". The inverse of parseUtcOffset. */
export function formatUtcOffset(offsetMinutes) {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * What MySQL's UNIX_TIMESTAMP() of a DATETIME(3) arrives as, in milliseconds.
 *
 * mysql2 hands DECIMAL columns over as strings ("1763297520.123") so that no
 * precision is lost on the way. Rounded after scaling, because 1763297520.123
 * has no exact binary form and * 1000 lands a hair either side of the integer.
 * null (a NULL column) stays null.
 */
export function epochMsFromUnixSeconds(value) {
  if (value === null || value === undefined) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}
