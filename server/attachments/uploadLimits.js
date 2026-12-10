// How often one account may call the upload routes (init, chunk, status,
// complete).
//
// WHY. The daily byte cap (initRefusal in attachmentRules.js) bounds what an
// account can store; this bounds how hard it can hit the server doing it. A
// phone uploading a day's photos makes about seven requests a photo (init, a
// few chunks, a thumbnail chunk, complete); a script hammering the chunk route
// makes thousands. The limit sits far above the first and far below the second.
//
// THE APPROACH OF masking/revealLimits.js: a sliding window per account,
// counted up front, in memory and per process, on a monotonic clock. The same
// gaps: a restart forgets the counts, and several processes would each allow
// their own. A retried request counts again, which is deliberate: a phone in a
// retry storm is exactly what this is for.
//
// No imports, so this is tested without .env, a database or real time passing.

const MINUTE_MS = 60 * 1000;

export const UPLOAD_RATE_LIMITS = Object.freeze({
  // ~130 photos' worth of requests in 15 minutes: a worker syncing a week of
  // visits at once gets through; a loop on one chunk is stopped in seconds.
  perUser: Object.freeze({ max: 900, windowMs: 15 * MINUTE_MS }),
  sweepEveryMs: MINUTE_MS,
});

function dropExpired(log, now, windowMs) {
  let expired = 0;
  while (expired < log.length && log[expired] + windowMs <= now) expired += 1;
  if (expired > 0) log.splice(0, expired);
}

/**
 * { allowed: true } having counted this request, or { allowed: false,
 * retryAfterMs } having counted nothing.
 */
export function beginUploadRequest(state, userId, now, limits = UPLOAD_RATE_LIMITS) {
  if (now - state.lastSweepAt >= limits.sweepEveryMs) {
    for (const [id, log] of state.users) {
      dropExpired(log, now, limits.perUser.windowMs);
      if (log.length === 0) state.users.delete(id);
    }
    state.lastSweepAt = now;
  }
  const { max, windowMs } = limits.perUser;
  const log = state.users.get(userId) ?? [];
  dropExpired(log, now, windowMs);
  if (log.length >= max) return { allowed: false, retryAfterMs: log[log.length - max] + windowMs - now };
  log.push(now);
  state.users.set(userId, log);
  return { allowed: true };
}

export function tooManyUploadsMessage(retryAfterMs) {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / MINUTE_MS));
  return `Too many photo uploads at once. They will continue in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/** The limiter the attachment routes hold: one state, a monotonic clock. */
export function createUploadLimiter({ limits = UPLOAD_RATE_LIMITS, now = () => performance.now() } = {}) {
  const state = { users: new Map(), lastSweepAt: now() };
  return { begin: (userId) => beginUploadRequest(state, userId, now(), limits) };
}
