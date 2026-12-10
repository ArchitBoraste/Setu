// Short record codes on the device: K7QM-00042.
//
// The format half is a copy of server/devices/shortCodeRules.js, which says
// why codes look the way they do; client/test/shortCodeParity.test.js holds
// the two copies to each other. Change one, change both.
//
// The device makes codes offline, from the prefix the server gave this install
// (POST /api/devices/register) and its own counter, in the same IndexedDB
// transaction that saves the record — see shortCodeStore.js.

export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PREFIX_LETTERS = CROCKFORD_ALPHABET.slice(10);
export const PREFIX_LENGTH = 4;
export const COUNTER_MIN_DIGITS = 5;
export const COUNTER_MAX_DIGITS = 15;
export const MAX_COUNTER = 10 ** COUNTER_MAX_DIGITS - 1;
export const RESERVED_PREFIX = "ZZZZ";

const PREFIX_RE = /^[0-9A-HJKMNP-TV-Z]{4}$/;
const CODE_RE = /^([0-9A-HJKMNP-TV-Z]{4})-(\d{5,15})$/;

export function isPrefix(value) {
  return typeof value === "string" && PREFIX_RE.test(value);
}

export function isAllocatablePrefix(value) {
  return isPrefix(value) && PREFIX_LETTERS.includes(value[0]) && value !== RESERVED_PREFIX;
}

export function isCounter(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_COUNTER;
}

export function formatShortCode(prefix, counter) {
  if (!isPrefix(prefix) || !isCounter(counter)) return null;
  return `${prefix}-${String(counter).padStart(COUNTER_MIN_DIGITS, "0")}`;
}

export function parseShortCode(value) {
  if (typeof value !== "string") return null;
  const match = CODE_RE.exec(value);
  if (!match) return null;
  const counter = Number(match[2]);
  if (!isCounter(counter)) return null;
  if (formatShortCode(match[1], counter) !== value) return null;
  return { prefix: match[1], counter };
}

export function isShortCode(value) {
  return parseShortCode(value) !== null;
}

// ---------------------------------------------------------------------------
// Search: what a person types, read the way Crockford base32 means it to be.
//
// A code is read off a card or heard over a phone, so the search box forgives
// what the alphabet was chosen to forgive: lower case, O typed for 0, I or L
// typed for 1, spaces, and a missing dash. "k7qm 42", "K7QM42" and "k7qm-00042"
// all find K7QM-00042. Only the device's search does this; what travels on the
// wire and is stored is the one canonical spelling, checked by parseShortCode.
// ---------------------------------------------------------------------------

const LOOKALIKES = { O: "0", I: "1", L: "1" };

function crockfordPrefix(text) {
  return Array.from(text, (char) => LOOKALIKES[char] ?? char).join("");
}

/**
 * A typed query as code parts, or null when it cannot be part of a code.
 *
 *   { prefix, digits }   "K7QM-42", "k7qm 00042", "K7QM42"
 *   { prefix, digits: "" }   "K7QM" or "K7QM-": every code of one install
 */
export function readCodeQuery(text) {
  if (typeof text !== "string") return null;
  const compact = text.toUpperCase().replace(/[\s-]+/g, "");
  if (compact.length < PREFIX_LENGTH) return null;
  const prefix = crockfordPrefix(compact.slice(0, PREFIX_LENGTH));
  const digits = compact.slice(PREFIX_LENGTH);
  if (!isPrefix(prefix) || !/^\d*$/.test(digits)) return null;
  return { prefix, digits };
}

/**
 * Whether a record's code answers a typed query. A query with digits matches
 * the code with that number ("K7QM-42" finds K7QM-00042, never K7QM-00420);
 * a prefix alone matches every code of that install.
 */
export function shortCodeMatches(code, text) {
  const parsed = parseShortCode(code);
  const query = readCodeQuery(text);
  if (!parsed || !query) return false;
  if (parsed.prefix !== query.prefix) return false;
  if (query.digits === "") return true;
  return parsed.counter === Number(query.digits);
}
