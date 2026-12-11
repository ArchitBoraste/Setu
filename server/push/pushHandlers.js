// GET /api/push/public-key, POST and DELETE /api/push/subscription.
//
// Built from what they need (a pool, the push config, a limiter, the store) so
// server/test/pushSubscription.test.js runs them against fakes.

import * as defaultStore from "./pushStore.js";
import { SUBSCRIPTION_ERROR, validateSubscription, validateUnsubscribe } from "./pushRules.js";

const PUSH_DISABLED = {
  error: "Notifications are not set up on this server.",
  reason: "push_disabled",
};

function tooMany(res, retryAfterMs) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  res.set("Retry-After", String(seconds));
  return res.status(429).json({
    error: "Too many notification changes. Try again in a few minutes.",
    reason: "rate_limited",
  });
}

export function createPushHandlers({ pool, enabled, publicKey, limiter, store = defaultStore }) {
  /**
   * The key a browser subscribes with. Public by nature, so no sign-in: the
   * opt-in shows "not available" before anyone has to sign in.
   */
  async function getPublicKey(req, res) {
    if (!enabled) return res.json({ enabled: false, publicKey: null });
    return res.json({ enabled: true, publicKey });
  }

  async function subscribe(req, res) {
    if (!enabled) return res.status(503).json(PUSH_DISABLED);
    const gate = limiter.begin(req.user.id);
    if (!gate.allowed) return tooMany(res, gate.retryAfterMs);

    const parsed = validateSubscription(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error.message, reason: parsed.error.code });

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      try {
        // Inside the transaction, against a deactivation running at the same
        // moment: it deletes this user's rows, and this must not write one back.
        if (!(await store.isActiveUser(conn, req.user.id, req.user.organizationId))) {
          await conn.rollback();
          return res.status(401).json({ error: "This account is not active." });
        }
        const { previousUserId } = await store.saveSubscription(conn, {
          userId: req.user.id,
          organizationId: req.user.organizationId,
          ...parsed.value,
        });
        await conn.commit();
        // Says only whether it moved, never whose it was.
        return res.status(201).json({ subscribed: true, moved: previousUserId !== null });
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    } finally {
      conn.release();
    }
  }

  /** Works with push off too, so a sign-out after the keys were removed still cleans up. */
  async function unsubscribe(req, res) {
    const gate = limiter.begin(req.user.id);
    if (!gate.allowed) return tooMany(res, gate.retryAfterMs);

    const parsed = validateUnsubscribe(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error.message, reason: SUBSCRIPTION_ERROR.INVALID });

    const removed = await store.deleteSubscription(pool, { userId: req.user.id, ...parsed.value });
    return res.json({ removed });
  }

  return { getPublicKey, subscribe, unsubscribe };
}
