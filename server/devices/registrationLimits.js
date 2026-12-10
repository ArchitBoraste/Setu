// Limits on POST /api/devices/register: how often one account may ask for a
// prefix for an install the server has never seen, and how many installs one
// account may hold at once.
//
// WHY. A prefix is given away for good: nothing hands one back. There are
// 22 x 32^3 ≈ 720,000 of them (shortCodeRules.js), and allocation gives up
// with 503 prefix_unavailable once ten random draws all hit taken ones. Without
// these limits, one signed-in account inventing device ids could take most of
// them, and every real new phone would then be refused a prefix and could
// never sync what it captured.
//
// ONLY NEW INSTALLS ARE LIMITED. An install that already has a prefix is
// answered from its devices row before either limit is looked at (see
// registerDevice.js). A phone asks at every online sign-in and must always be
// told the same thing, so asking again never counts against anything.
//
// TWO LIMITS, BECAUSE THEY STOP DIFFERENT THINGS.
//   perUser         a rate limit on attempts, the approach of
//                   utils/loginLimiter.js: a sliding window per key, counted
//                   up front, released when the request broke before anything
//                   was decided, in memory and per process, on a monotonic
//                   clock. It bounds the work one account can cause, including
//                   attempts the cap refuses.
//   activeInstalls  the cap that actually protects the prefix space: how many
//                   installs this account registered that were seen recently.
//                   Counted from the devices table under a lock on the
//                   account's row, so it holds across restarts, processes and
//                   concurrent requests, which the in-memory limit does not.
//
// "ACTIVE" MEANS SEEN IN THE LAST windowDays, by last_seen_at, which moves each
// time the install asks again (every online sign-in). A lifetime cap would lock
// a worker out for good: "Remove account" and a cleared browser both give the
// next sign-in a new install id, and with it a new prefix. With a window, an
// install that stopped asking drops out of the count on its own.
//
// No imports, like loginLimiter.js, so this is tested without .env, a database
// or real time passing.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const REGISTRATION_LIMITS = Object.freeze({
  // Attempts to register an unknown install, per account, over a sliding hour.
  perUser: Object.freeze({ max: 10, windowMs: HOUR_MS }),
  // Installs this account registered first and that were seen in the window.
  // Five covers a phone, a spare, a tablet and a browser or two; a supervisor
  // who signs in on a worker's phone does not use one up, because that phone
  // is already registered.
  activeInstalls: Object.freeze({ max: 5, windowDays: 30 }),
  // How often a request also clears out accounts with no attempts left in the
  // window. See sweepRegistrations().
  sweepEveryMs: MINUTE_MS,
});

/** Empty limiter state, created at clock reading `now`. */
export function createRegistrationState(now) {
  return {
    // userId -> ascending timestamps of attempts still inside the window,
    // never more than perUser.max of them.
    users: new Map(),
    lastSweepAt: now,
  };
}

// An attempt counts while now < at + windowMs, as in loginLimiter.js.
function dropExpired(log, now, windowMs) {
  let expired = 0;
  while (expired < log.length && log[expired] + windowMs <= now) expired += 1;
  if (expired > 0) log.splice(0, expired);
}

/**
 * Drops every attempt that has aged out, and every account left with none.
 * Entries come only from signed-in accounts registering unknown installs, so
 * the map is bounded by the number of accounts; this keeps it near the number
 * active in the last hour.
 */
export function sweepRegistrations(state, now, limits = REGISTRATION_LIMITS) {
  for (const [userId, log] of state.users) {
    dropExpired(log, now, limits.perUser.windowMs);
    if (log.length === 0) state.users.delete(userId);
  }
  state.lastSweepAt = now;
}

/**
 * Decides whether this account may try to register an unknown install now.
 *
 * { allowed: false, retryAfterMs } records nothing, so retrying while refused
 * does not push the moment it lifts further away.
 *
 * { allowed: true, attempt } has ALREADY counted the attempt, before the
 * database is touched, for the reason loginLimiter.js gives: counted only once
 * it finished, eleven simultaneous requests would all pass this check. The
 * caller calls releaseRegistration() when the request broke before anything
 * was decided, or turned out to be for an install that was registered after
 * all (another request got there first). A prefix given out, a cap refusal and
 * an exhausted prefix space all stay counted: each was real work.
 */
export function beginRegistration(state, userId, now, limits = REGISTRATION_LIMITS) {
  if (now - state.lastSweepAt >= limits.sweepEveryMs) sweepRegistrations(state, now, limits);

  const { max, windowMs } = limits.perUser;
  const log = state.users.get(userId) ?? [];
  dropExpired(log, now, windowMs);

  if (log.length >= max) {
    // The oldest of the last `max` attempts has to age out first.
    return { allowed: false, retryAfterMs: log[log.length - max] + windowMs - now };
  }

  log.push(now);
  state.users.set(userId, log);
  return { allowed: true, attempt: { userId, at: now } };
}

/** The attempt decided nothing, so it no longer counts. */
export function releaseRegistration(state, attempt) {
  const log = state.users.get(attempt.userId);
  if (!log) return;
  const index = log.lastIndexOf(attempt.at);
  if (index !== -1) log.splice(index, 1);
  if (log.length === 0) state.users.delete(attempt.userId);
}

/**
 * Whether this account may hold one more install.
 *
 * @param {number[]} agesMs  how long ago each of the account's active installs
 *        was last seen, by the database's clock, NEWEST FIRST and at most
 *        activeInstalls.max of them (the query's LIMIT). The newest `max` are
 *        all it takes: when the account is at the cap, the max-th newest is the
 *        last one that has to leave the window before fewer than `max` remain,
 *        and every older install leaves before it.
 * @returns {{ allowed: true } | { allowed: false, retryAfterMs: number }}
 */
export function installCapDecision(agesMs, limits = REGISTRATION_LIMITS) {
  const { max, windowDays } = limits.activeInstalls;
  if (agesMs.length < max) return { allowed: true };
  return { allowed: false, retryAfterMs: windowDays * DAY_MS - agesMs[max - 1] };
}

// "12 days", "3 hours", "40 minutes": rounded up, never 0.
function describeWait(ms) {
  const wait = (count, unit) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (ms > DAY_MS) return wait(Math.ceil(ms / DAY_MS), "day");
  if (ms > HOUR_MS) return wait(Math.ceil(ms / HOUR_MS), "hour");
  return wait(Math.max(1, Math.ceil(ms / MINUTE_MS)), "minute");
}

/** What the sync screen shows when the rate limit refuses. */
export function tooManyRegistrationsMessage(retryAfterMs) {
  return `Too many attempts to register a new phone for this account. Try again in ${describeWait(retryAfterMs)}.`;
}

/**
 * What the sync screen shows when the cap refuses. It says what it means for
 * the worker's records, because that is the question they will have: capture
 * still works, and nothing leaves this device until it has a prefix.
 */
export function installCapMessage(retryAfterMs, limits = REGISTRATION_LIMITS) {
  const { max, windowDays } = limits.activeInstalls;
  return (
    `This account is already registered on ${max} phones or browsers used in the last ` +
    `${windowDays} days, the most allowed. This one can be registered in ` +
    `${describeWait(retryAfterMs)}. Until then, records captured here stay on this device ` +
    `and are not synced.`
  );
}

/**
 * The limiter the register route holds: the functions above bound to one state
 * object and a monotonic clock (performance.now(), as for login: these
 * readings never leave the process, and an NTP step back must not stretch a
 * wait).
 */
export function createRegistrationLimiter({
  limits = REGISTRATION_LIMITS,
  now = () => performance.now(),
} = {}) {
  const state = createRegistrationState(now());
  return {
    begin: (userId) => beginRegistration(state, userId, now(), limits),
    release: (attempt) => releaseRegistration(state, attempt),
  };
}
