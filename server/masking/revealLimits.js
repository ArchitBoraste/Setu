// How often one account may reveal a sensitive answer.
//
// WHY. Every reveal is logged with a reason, and the log is what an admin reads
// to see who looked at what. A log is a deterrent only at the pace a person
// reads it: a supervisor (or a stolen supervisor token) scripting a reveal of
// every phone number in the organisation would leave thousands of rows nobody
// reads before the data is gone. The limit keeps reveals at the pace of a
// person deciding to look at one household, and turns a bulk attempt into a
// wall of 429s an admin can notice. Someone who needs many values at once is
// an admin, and has the logged sensitive export for that.
//
// THE APPROACH OF utils/loginLimiter.js AND devices/registrationLimits.js: a
// sliding window per account, counted up front (counted only once finished,
// thirty simultaneous requests would all pass the check), released when the
// request broke before anything was decided, in memory and per process, on a
// monotonic clock. The same gaps too: a restart forgets the counts, and several
// processes would each allow their own. Listed in CLAUDE.md.
//
// No imports, so this is tested without .env, a database or real time passing.

const MINUTE_MS = 60 * 1000;

export const REVEAL_LIMITS = Object.freeze({
  // Reveals per account over a sliding 15 minutes. A supervisor checking a
  // dozen households' numbers before a round of calls stays well inside it.
  perUser: Object.freeze({ max: 30, windowMs: 15 * MINUTE_MS }),
  // How often a request also clears out accounts with no reveals left in the
  // window, so the map stays near the number of accounts active recently.
  sweepEveryMs: MINUTE_MS,
});

export function createRevealState(now) {
  // userId -> ascending timestamps still inside the window, at most max.
  return { users: new Map(), lastSweepAt: now };
}

// A reveal counts while now < at + windowMs, as in loginLimiter.js.
function dropExpired(log, now, windowMs) {
  let expired = 0;
  while (expired < log.length && log[expired] + windowMs <= now) expired += 1;
  if (expired > 0) log.splice(0, expired);
}

export function sweepReveals(state, now, limits = REVEAL_LIMITS) {
  for (const [userId, log] of state.users) {
    dropExpired(log, now, limits.perUser.windowMs);
    if (log.length === 0) state.users.delete(userId);
  }
  state.lastSweepAt = now;
}

/**
 * Whether this account may reveal one more answer now.
 *
 * { allowed: false, retryAfterMs } records nothing, so asking again while
 * refused does not push the moment it lifts further away.
 *
 * { allowed: true, attempt } has ALREADY counted it. The caller releases it
 * only when the request broke before anything was decided (a database error).
 * A refusal for a missing record or a field that is not sensitive stays
 * counted: walking ids or keys to find out what exists is exactly the pattern
 * this limit is for.
 */
export function beginReveal(state, userId, now, limits = REVEAL_LIMITS) {
  if (now - state.lastSweepAt >= limits.sweepEveryMs) sweepReveals(state, now, limits);

  const { max, windowMs } = limits.perUser;
  const log = state.users.get(userId) ?? [];
  dropExpired(log, now, windowMs);

  if (log.length >= max) {
    return { allowed: false, retryAfterMs: log[log.length - max] + windowMs - now };
  }

  log.push(now);
  state.users.set(userId, log);
  return { allowed: true, attempt: { userId, at: now } };
}

/** The reveal decided nothing, so it no longer counts. */
export function releaseReveal(state, attempt) {
  const log = state.users.get(attempt.userId);
  if (!log) return;
  const index = log.lastIndexOf(attempt.at);
  if (index !== -1) log.splice(index, 1);
  if (log.length === 0) state.users.delete(attempt.userId);
}

/** What the screen shows. Rounded up, so it never says "0 minutes". */
export function tooManyRevealsMessage(retryAfterMs, limits = REVEAL_LIMITS) {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / MINUTE_MS));
  const windowMinutes = Math.round(limits.perUser.windowMs / MINUTE_MS);
  return (
    `You have revealed ${limits.perUser.max} answers in the last ${windowMinutes} minutes, ` +
    `the most allowed. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`
  );
}

/** The limiter the reveal route holds: one state, a monotonic clock. */
export function createRevealLimiter({ limits = REVEAL_LIMITS, now = () => performance.now() } = {}) {
  const state = createRevealState(now());
  return {
    begin: (userId) => beginReveal(state, userId, now(), limits),
    release: (attempt) => releaseReveal(state, attempt),
  };
}
