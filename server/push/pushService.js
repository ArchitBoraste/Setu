// Sends Web Push notices: queued per user, merged, and sent after the work
// that caused them has committed.
//
// NEVER IN THE WAY. A notice is a hint that makes a worker open the app, which
// then syncs as it always does. Nothing waits on one: notify() only adds to an
// in-memory count and returns; the send happens later on a timer, outside any
// transaction and any request, and every failure is logged and dropped. A
// route that calls notify() cannot be slowed, failed or rolled back by it.
//
// IN MEMORY, PER PROCESS, like the login limiter. A restart forgets what was
// waiting (at most a few minutes of worker notices, an hour of digests), and
// several processes would each merge their own. Listed in CLAUDE.md.
//
// DISABLED WITHOUT VAPID KEYS. Every method is then a no-op, so callers never
// check.

import * as defaultStore from "./pushStore.js";
import { PUSH_RULES, SEND_OUTCOME, addCount, classifySendStatus, createUserState, dueAt, isIdle, takeDue } from "./pushRules.js";
import { PUSH_KIND, pushPayload, renderNotification } from "./pushTemplates.js";
import { buildPushRequest } from "./webPushCrypto.js";

const SEND_TIMEOUT_MS = 10_000;

export function createPushService({
  db,
  vapid = null,
  subject = null,
  rules = PUSH_RULES,
  store = defaultStore,
  fetchImpl = (url, init) => fetch(url, init),
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
  log = console,
} = {}) {
  const enabled = Boolean(vapid && subject);
  const states = new Map();
  const timers = new Map();

  function schedule(userId) {
    const state = states.get(userId);
    if (timers.has(userId)) {
      clearTimer(timers.get(userId));
      timers.delete(userId);
    }
    if (!state) return;
    const at = dueAt(state, rules);
    if (at === null) {
      if (isIdle(state, now(), rules)) states.delete(userId);
      return;
    }
    timers.set(
      userId,
      // Returns the flush's promise, which setTimeout ignores and a test's
      // timer can await. flush() never rejects.
      setTimer(() => {
        timers.delete(userId);
        return flush(userId);
      }, Math.max(0, at - now()))
    );
  }

  async function sendTo(subscription, notification) {
    let outcome = SEND_OUTCOME.FAILED;
    try {
      const { url, init } = buildPushRequest({
        subscription,
        payload: pushPayload(notification),
        vapid,
        subject,
        ttlSeconds: Math.round(rules.ttlSeconds),
        topic: notification.tag,
        nowSeconds: Math.floor(now() / 1000),
      });
      const response = await fetchImpl(url, {
        ...init,
        // The endpoint passed the allowlist; a redirect would leave it.
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      outcome = classifySendStatus(response.status);
      if (outcome === SEND_OUTCOME.FAILED) log.warn(`[push] push service answered ${response.status}`);
    } catch (error) {
      log.warn("[push] send failed", error?.message ?? error);
    }
    try {
      if (outcome === SEND_OUTCOME.GONE) await store.deleteById(db, subscription.id);
      else if (outcome === SEND_OUTCOME.OK) await store.markSuccess(db, subscription.id);
    } catch (error) {
      log.error("[push] could not update a subscription", error);
    }
    return outcome;
  }

  async function flush(userId) {
    const state = states.get(userId);
    if (!state) return [];
    const counts = takeDue(state, now(), rules);
    schedule(userId);
    if (!counts) return [];
    const notification = renderNotification(counts);
    if (!notification) return [];
    try {
      const subscriptions = await store.subscriptionsForUser(db, userId);
      return await Promise.all(subscriptions.map((subscription) => sendTo(subscription, notification)));
    } catch (error) {
      log.error("[push] flush failed", error);
      return [];
    }
  }

  /** Counts `n` of `kind` for each user. Synchronous, never throws, never sends. */
  function notify(userIds, kind, n = 1) {
    if (!enabled) return;
    try {
      const at = now();
      for (const userId of new Set(userIds)) {
        if (typeof userId !== "string" || userId === "") continue;
        const state = states.get(userId) ?? createUserState();
        addCount(state, kind, n, at);
        states.set(userId, state);
        schedule(userId);
      }
    } catch (error) {
      log.error("[push] notify failed", error);
    }
  }

  /** notify() for everyone in an organisation with these roles who has subscribed. */
  async function notifyOrganization(organizationId, roles, kind, n = 1, { exceptUserId = null } = {}) {
    if (!enabled) return;
    try {
      const userIds = await store.subscribedUsersInOrganization(db, organizationId, roles);
      notify(
        userIds.filter((id) => id !== exceptUserId),
        kind,
        n
      );
    } catch (error) {
      log.error("[push] could not find recipients", error);
    }
  }

  /**
   * The daily check: each install that has not synced for `days`, told once.
   * Sent straight to that install, not merged per user: the sentence says
   * "this phone", which would be wrong on the user's other phone.
   */
  async function notifyStaleInstalls(days = rules.staleSyncDays) {
    if (!enabled) return 0;
    let told = 0;
    try {
      const rows = await store.staleSubscriptions(db, days);
      for (const row of rows) {
        const notification = renderNotification({ [PUSH_KIND.SYNC_STALE]: Number(row.days) });
        if (notification) await sendTo(row, { ...notification, tag: "setu-stale" });
        // Marked whatever the outcome, so a failing service is not retried
        // every day of the same spell. A "gone" row is already deleted.
        await store.markStaleNotified(db, row.id);
        told += 1;
      }
    } catch (error) {
      log.error("[push] stale-sync check failed", error);
    }
    return told;
  }

  function stop() {
    for (const handle of timers.values()) clearTimer(handle);
    timers.clear();
    states.clear();
  }

  return {
    enabled,
    notify,
    notifyOrganization,
    notifyStaleInstalls,
    flush,
    stop,
    /** For tests: the counts waiting for a user. */
    pending: (userId) => ({ ...(states.get(userId)?.counts ?? {}) }),
  };
}

/** Runs the stale-sync check once a minute after boot, then every `everyMs`. */
export function startStaleSyncCheck({ push, days, everyMs = PUSH_RULES.staleCheckEveryMs, firstAfterMs = 60_000 }) {
  if (!push.enabled) return () => {};
  const run = () =>
    push.notifyStaleInstalls(days).then((count) => {
      if (count > 0) console.log(`[push] told ${count} install(s) they have not synced for ${days}+ days`);
    });
  const first = setTimeout(run, firstAfterMs);
  first.unref?.();
  const timer = setInterval(run, everyMs);
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
