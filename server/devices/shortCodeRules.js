// Short record codes: what one looks like, and how an install gets its prefix.
//
// Pure, like the other *Rules.js files, so every shape is tested with literals.
// client/src/records/shortCode.js holds the device's copy of the same rules, and
// a client test holds the two to each other.
//
// A CODE is "<prefix>-<counter>", e.g. K7QM-00042:
//
//   prefix   4 characters of Crockford base32 (0-9 and A-Z without I, L, O, U),
//            allocated by the server to one install (device_id), once, and the
//            same for that install every time it asks. The FIRST character is
//            always a letter: a code like 2026-00012 is one a spreadsheet opens
//            as a date, and K7QM-00012 is not.
//   counter  the install's own running number, zero-padded to 5 digits and
//            growing past 99999 without a format change: K7QM-100000 is the
//            next code after K7QM-99999. One spelling per number — padding only
//            up to 5 — so two copies of the same code are the same text.
//
// Read aloud, written on a household card, typed back in: no I/L/1 or O/0
// confusion in the prefix, and digits only after the dash.
//
// WHY THIS NEVER COLLIDES, OFFLINE. Each install owns its prefix outright — the
// devices table gives each prefix to exactly one device_id — and counts on its
// own, in the same IndexedDB transaction that saves the record. Two installs
// cannot produce the same code because they never share a prefix; one install
// cannot produce the same code twice because its counter only goes up. The
// only way to a collision is two installs claiming one device_id, which is a
// forged id: the push refuses the second as short_code_conflict and that
// device takes its next number.
//
// Prefixes are unique across ALL organisations, not only within one. A phone
// handed from one organisation's worker to another's keeps its device_id, and
// "the same prefix for the same install every time" is only possible if the
// prefix is not already someone else's in the second organisation. Codes stay
// unique per organisation either way, which is what UNIQUE(organization_id,
// short_code) on records holds.

export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
// The letters of the alphabet: what the first character of a prefix is drawn
// from.
export const PREFIX_LETTERS = CROCKFORD_ALPHABET.slice(10);

export const PREFIX_LENGTH = 4;
export const COUNTER_MIN_DIGITS = 5;
// 15 digits keeps every counter an exact JavaScript integer and the whole code
// inside records.short_code VARCHAR(20).
export const COUNTER_MAX_DIGITS = 15;
export const MAX_COUNTER = 10 ** COUNTER_MAX_DIGITS - 1;
export const SHORT_CODE_MAX_LENGTH = PREFIX_LENGTH + 1 + COUNTER_MAX_DIGITS;

// The prefix of every record that existed before short codes did: the
// backfill in migrations/010_backfill_short_codes.sql numbers them ZZZZ-00001,
// ZZZZ-00002, ... per organisation, oldest first. Never handed to an install —
// isAllocatablePrefix refuses it, and so does a CHECK on the devices table.
export const RESERVED_PREFIX = "ZZZZ";

const PREFIX_RE = /^[0-9A-HJKMNP-TV-Z]{4}$/;
const CODE_RE = /^([0-9A-HJKMNP-TV-Z]{4})-(\d{5,15})$/;

/** Four characters of the alphabet. The reserved prefix is one. */
export function isPrefix(value) {
  return typeof value === "string" && PREFIX_RE.test(value);
}

/** A prefix the server may give an install: starts with a letter, not reserved. */
export function isAllocatablePrefix(value) {
  return isPrefix(value) && PREFIX_LETTERS.includes(value[0]) && value !== RESERVED_PREFIX;
}

/** A counter a code may carry: a whole number from 1 to MAX_COUNTER. */
export function isCounter(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_COUNTER;
}

/** "K7QM", 42 -> "K7QM-00042". null for anything that cannot be a code. */
export function formatShortCode(prefix, counter) {
  if (!isPrefix(prefix) || !isCounter(counter)) return null;
  return `${prefix}-${String(counter).padStart(COUNTER_MIN_DIGITS, "0")}`;
}

/**
 * The parts of a code in its one canonical spelling, or null.
 *
 * Strict: "K7QM-000042" (padded past five) and "k7qm-00042" are not codes.
 * This is the check for what travels on the wire and is stored; a person's
 * typing is tidied by the device's search before it gets here.
 */
export function parseShortCode(value) {
  if (typeof value !== "string") return null;
  const match = CODE_RE.exec(value);
  if (!match) return null;
  const counter = Number(match[2]);
  if (!isCounter(counter)) return null;
  // Round-trips, or it is a second spelling of some other code.
  if (formatShortCode(match[1], counter) !== value) return null;
  return { prefix: match[1], counter };
}

export function isShortCode(value) {
  return parseShortCode(value) !== null;
}

/**
 * A fresh allocatable prefix.
 *
 * @param {(n: number) => number} randomInt  a uniform integer in [0, n), from
 *        a cryptographic source in production (crypto.randomInt); injected so
 *        tests can choose the draws
 */
export function randomPrefix(randomInt) {
  for (;;) {
    let prefix = PREFIX_LETTERS[randomInt(PREFIX_LETTERS.length)];
    for (let i = 1; i < PREFIX_LENGTH; i += 1) {
      prefix += CROCKFORD_ALPHABET[randomInt(CROCKFORD_ALPHABET.length)];
    }
    if (prefix !== RESERVED_PREFIX) return prefix;
  }
}

// What one attempt to store a (device, prefix) pair came to.
export const INSERT_OUTCOME = {
  INSERTED: "inserted",
  // Another request registered this same device first: read what it got.
  DEVICE_TAKEN: "device_taken",
  // The prefix belongs to another device: draw again.
  PREFIX_TAKEN: "prefix_taken",
};

// 22 x 32^3 = 720,896 prefixes. Ten draws all hitting taken prefixes means the
// space is nearly full, not unlucky: at 90% full the chance is 0.35.
export const MAX_PREFIX_ATTEMPTS = 10;

export class PrefixSpaceExhaustedError extends Error {
  constructor() {
    super("Could not find a free record-code prefix. Try again later.");
    this.name = "PrefixSpaceExhaustedError";
  }
}

/**
 * The prefix for this install: the one it already has, or a new one.
 *
 * IDEMPOTENT. An install that asks again — every online sign-in, and every
 * sync that starts without one — is answered with the prefix it was given the
 * first time. Two requests for one install racing each other end with one row:
 * the loser's insert finds the device already taken and reads the winner's.
 *
 * COLLISION RETRY. A random prefix already owned by another install is drawn
 * again, up to MAX_PREFIX_ATTEMPTS times. The unique key on devices.prefix is
 * what detects it, so two installs drawing the same prefix at the same moment
 * cannot both keep it.
 *
 * LIMITS. beforeCreate is asked once, after the lookup has found no prefix and
 * before the first insert, and refuses by throwing. An install that already
 * has a prefix never reaches it, so asking again never counts against a limit
 * (registrationLimits.js).
 *
 * The database work is injected, so this is tested without MySQL:
 *
 * @param {object} deps
 * @param {() => Promise<string|null>} deps.findPrefix   this install's prefix, or null
 * @param {(prefix: string) => Promise<string>} deps.insertPrefix
 *        stores (install, prefix); returns an INSERT_OUTCOME
 * @param {() => string} deps.drawPrefix  a fresh allocatable prefix
 * @param {() => Promise<void>} [deps.beforeCreate]  throws to refuse a new install
 * @param {number} [deps.maxAttempts]
 * @returns {Promise<{ prefix: string, created: boolean }>}
 */
export async function allocatePrefix({
  findPrefix,
  insertPrefix,
  drawPrefix,
  beforeCreate = async () => {},
  maxAttempts = MAX_PREFIX_ATTEMPTS,
}) {
  const existing = await findPrefix();
  if (existing) return { prefix: existing, created: false };

  await beforeCreate();

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const prefix = drawPrefix();
    // A broken generator must not hand out the reserved prefix, or one the
    // device's own copy of these rules would refuse.
    if (!isAllocatablePrefix(prefix)) continue;

    const outcome = await insertPrefix(prefix);
    if (outcome === INSERT_OUTCOME.INSERTED) return { prefix, created: true };
    if (outcome === INSERT_OUTCOME.DEVICE_TAKEN) {
      const winner = await findPrefix();
      if (winner) return { prefix: winner, created: false };
    }
    // PREFIX_TAKEN, or a DEVICE_TAKEN whose row vanished: draw again.
  }
  throw new PrefixSpaceExhaustedError();
}
