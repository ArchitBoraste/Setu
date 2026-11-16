// How the dashboard writes its numbers and times. Pure, so the wording is
// tested without a browser.

/**
 * "2026-11-16T18:42:07.123+05:30" -> "2026-11-16 18:42".
 *
 * Sliced, never parsed, like lib/time.js shortTime: the server already wrote
 * the time in APP_TIMEZONE, the zone the dashboard's "today" is in. new Date()
 * would move it into this browser's zone and the two would disagree on a
 * laptop set to anything else.
 */
export function zonedShort(iso) {
  return typeof iso === "string" && iso.length >= 16 ? iso.slice(0, 16).replace("T", " ") : null;
}

/** "just now", "12 min", "5 h", "3 days", "3 days 4 h". */
export function formatAge(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  const dayText = `${days} ${days === 1 ? "day" : "days"}`;
  // Hours only while they still change the picture; at a week, "7 days 3 h"
  // is noise.
  return days < 7 && rest > 0 ? `${dayText} ${rest} h` : dayText;
}

/** A bar's width as a percentage of the largest value in its column. */
export function barPercent(value, max) {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.min(100, Math.round((value / max) * 100));
}

/**
 * The file name a Content-Disposition header gives, or `fallback`.
 *
 * Only the plain quoted or bare filename= form, which is all this server
 * sends; the result is reduced to a safe set of characters either way, since a
 * header is not the place to trust a path.
 */
export function filenameFromDisposition(header, fallback) {
  const match = typeof header === "string" ? /filename="?([^";]+)"?/i.exec(header) : null;
  const name = match?.[1]?.trim();
  if (!name) return fallback;
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return safe === "" || safe.startsWith(".") ? fallback : safe;
}
