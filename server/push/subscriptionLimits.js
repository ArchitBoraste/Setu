// How often one account may subscribe or unsubscribe.
//
// WHY. Each POST writes a row and each one moves an endpoint between users; a
// script looping on it would churn the table and, on a shared phone, flip a
// colleague's notices back and forth. A person turns notifications on or off
// a few times a day at most; sign-in and sign-out each add one call.
//
// The approach of masking/revealLimits.js: a sliding window per account,
// counted up front, in memory and per process, on a monotonic clock. The same
// gaps: a restart forgets the counts, and several processes would each allow
// their own. Listed in CLAUDE.md.
//
// No imports, so this is tested without .env or real time passing.

const MINUTE_MS = 60 * 1000;

export const SUBSCRIPTION_LIMITS = Object.freeze({
  perUser: Object.freeze({ max: 20, windowMs: 15 * MINUTE_MS }),
  sweepEveryMs: MINUTE_MS,
});

export function createSubscriptionLimiter({ limits = SUBSCRIPTION_LIMITS, now = () => performance.now() } = {}) {
  const users = new Map();
  let lastSweepAt = now();

  const dropExpired = (log, at) => {
    let expired = 0;
    while (expired < log.length && log[expired] + limits.perUser.windowMs <= at) expired += 1;
    if (expired > 0) log.splice(0, expired);
  };

  return {
    /** { allowed: true } (counted) or { allowed: false, retryAfterMs } (not counted). */
    begin(userId) {
      const at = now();
      if (at - lastSweepAt >= limits.sweepEveryMs) {
        for (const [id, log] of users) {
          dropExpired(log, at);
          if (log.length === 0) users.delete(id);
        }
        lastSweepAt = at;
      }
      const log = users.get(userId) ?? [];
      dropExpired(log, at);
      const { max, windowMs } = limits.perUser;
      if (log.length >= max) return { allowed: false, retryAfterMs: log[log.length - max] + windowMs - at };
      log.push(at);
      users.set(userId, log);
      return { allowed: true };
    },
  };
}
