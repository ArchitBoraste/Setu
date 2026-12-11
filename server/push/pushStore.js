// The SQL behind push subscriptions. Every function takes the pool or a
// connection (`db.query`), so the routes can run one inside a transaction and
// the tests can hand in a fake.

import crypto from "node:crypto";
import { endpointHash } from "./pushRules.js";

/**
 * Saves the caller's subscription for this install, moving it if needed.
 *
 * A browser holds one subscription per site, so on a shared phone the same
 * endpoint arrives from whoever turned notifications on last: the row for that
 * endpoint is deleted and written again under the new user, never copied, so
 * the previous user stops getting this phone's notices. Their row for this
 * install under an older endpoint goes too (one row per user per install).
 *
 * Runs inside the caller's transaction. Returns { previousUserId }, the user
 * the endpoint belonged to before, or null.
 */
export async function saveSubscription(conn, { userId, organizationId, deviceId, endpoint, p256dh, auth }) {
  const hash = endpointHash(endpoint);
  const [previous] = await conn.query(
    `SELECT user_id AS userId FROM push_subscriptions
      WHERE endpoint_hash = ? OR (user_id = ? AND device_id = ?)
        FOR UPDATE`,
    [hash, userId, deviceId]
  );
  await conn.query(
    `DELETE FROM push_subscriptions WHERE endpoint_hash = ? OR (user_id = ? AND device_id = ?)`,
    [hash, userId, deviceId]
  );
  await conn.query(
    `INSERT INTO push_subscriptions
       (id, user_id, organization_id, device_id, endpoint, endpoint_hash, p256dh, auth_secret)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [crypto.randomUUID(), userId, organizationId, deviceId, endpoint, hash, p256dh, auth]
  );
  const other = previous.find((row) => row.userId !== userId);
  return { previousUserId: other?.userId ?? null };
}

/**
 * Deletes the caller's subscription for this install, and the endpoint's row
 * if it is the caller's. Never another user's row: a phone signing out cannot
 * switch off a colleague's notices by naming their endpoint.
 */
export async function deleteSubscription(db, { userId, deviceId, endpoint }) {
  const [result] = await db.query(
    `DELETE FROM push_subscriptions
      WHERE user_id = ? AND (device_id = ? OR endpoint_hash = ?)`,
    [userId, deviceId, endpoint ? endpointHash(endpoint) : ""]
  );
  return result.affectedRows;
}

/** The push service said 404/410: the browser dropped it. */
export async function deleteById(db, id) {
  await db.query(`DELETE FROM push_subscriptions WHERE id = ?`, [id]);
}

/** A deactivated user gets no more notices. Inside the deactivation's transaction. */
export async function deleteForUser(db, userId) {
  await db.query(`DELETE FROM push_subscriptions WHERE user_id = ?`, [userId]);
}

export async function markSuccess(db, id) {
  await db.query(`UPDATE push_subscriptions SET last_success_at = NOW(3) WHERE id = ?`, [id]);
}

// Only active, not deleted users: a deactivation deletes their rows, and this
// also covers a send already queued when it happened.
const ACTIVE_USER = `JOIN users u ON u.id = s.user_id AND u.is_active = 1 AND u.deleted_at IS NULL`;

/** The subscriptions to send a user's notice to. */
export async function subscriptionsForUser(db, userId) {
  const [rows] = await db.query(
    `SELECT s.id, s.endpoint, s.p256dh, s.auth_secret AS auth
       FROM push_subscriptions s ${ACTIVE_USER}
      WHERE s.user_id = ?`,
    [userId]
  );
  return rows;
}

/**
 * Users in an organisation with these roles who have at least one
 * subscription: who a form publish or a digest is for. Only users with a
 * subscription, so a large organisation with few subscribers stays cheap.
 */
export async function subscribedUsersInOrganization(db, organizationId, roles) {
  if (roles.length === 0) return [];
  const [rows] = await db.query(
    `SELECT DISTINCT s.user_id AS userId
       FROM push_subscriptions s ${ACTIVE_USER}
      WHERE s.organization_id = ? AND u.organization_id = ? AND u.role IN (?)`,
    [organizationId, organizationId, roles]
  );
  return rows.map((row) => row.userId);
}

/**
 * This install finished a pull for this user. Also ends a stale spell, so the
 * next one is told about again. Matches nothing for an install that never
 * subscribed.
 */
export async function recordSync(db, { userId, deviceId }) {
  await db.query(
    `UPDATE push_subscriptions
        SET last_sync_at = NOW(3), stale_notified_at = NULL
      WHERE user_id = ? AND device_id = ?`,
    [userId, deviceId]
  );
}

/**
 * Installs that have not finished a pull for `days` days (counted from the
 * subscription if they never have), not yet told about it in this spell.
 * `days` is how many whole days, for the notice.
 */
export async function staleSubscriptions(db, days, limit = 500) {
  const [rows] = await db.query(
    `SELECT s.id, s.user_id AS userId, s.endpoint, s.p256dh, s.auth_secret AS auth,
            TIMESTAMPDIFF(DAY, COALESCE(s.last_sync_at, s.created_at), NOW(3)) AS days
       FROM push_subscriptions s ${ACTIVE_USER}
      WHERE s.stale_notified_at IS NULL
        AND COALESCE(s.last_sync_at, s.created_at) < NOW(3) - INTERVAL ? DAY
      LIMIT ?`,
    [days, limit]
  );
  return rows;
}

export async function markStaleNotified(db, id) {
  await db.query(`UPDATE push_subscriptions SET stale_notified_at = NOW(3) WHERE id = ?`, [id]);
}

/** Whether the account may hold a subscription at all (active, not deleted). Inside the save's transaction. */
export async function isActiveUser(conn, userId, organizationId) {
  const [[row]] = await conn.query(
    `SELECT id FROM users
      WHERE id = ? AND organization_id = ? AND is_active = 1 AND deleted_at IS NULL
        FOR SHARE`,
    [userId, organizationId]
  );
  return Boolean(row);
}
