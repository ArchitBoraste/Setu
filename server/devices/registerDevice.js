import { RESOLVED_DEVICE_ID, UUID_RE } from "../sync/pushRules.js";
import { retryAfterSeconds } from "../utils/loginLimiter.js";
import {
  INSERT_OUTCOME,
  PrefixSpaceExhaustedError,
  allocatePrefix,
} from "./shortCodeRules.js";
import {
  REGISTRATION_LIMITS,
  installCapDecision,
  installCapMessage,
  tooManyRegistrationsMessage,
} from "./registrationLimits.js";

// POST /api/devices/register { deviceId } -> { deviceId, prefix }
//
// Gives an install the prefix of its short record codes (K7QM in K7QM-00042),
// or tells it again the one it already has. The phone calls this at every
// online sign-in, and at the start of a sync if it still has no prefix, and
// numbers what it captures from the answer, offline, for as long as it lives.
//
// IDEMPOTENT by device_id: one install, one prefix, every time. That is what
// lets the phone ask as often as it likes, and what makes a lost response
// harmless: it asks again and is told the same thing. A known install is
// answered before either limit is looked at, so asking again is never refused.
//
// LIMITED for installs the server has not seen (registrationLimits.js): a rate
// limit per account, then a cap on how many recently seen installs one account
// may hold. Both answer 429 with Retry-After and a sentence the sync screen
// shows as it is.
//
// Any signed-in user: every role captures. The prefix belongs to the INSTALL,
// not to the person: a shared phone numbers everyone's captures from one
// counter, and the codes stay unique because the counter does. registered_by
// is only whose cap the install counts against.

// The newest of this account's installs seen inside the window, newest first,
// with how long ago by MySQL's clock (the clock that wrote last_seen_at). At
// most activeInstalls.max rows: installCapDecision needs no more.
const RECENT_INSTALLS_SQL = `
  SELECT TIMESTAMPDIFF(MICROSECOND, last_seen_at, NOW(3)) DIV 1000 AS ageMs
    FROM devices
   WHERE registered_by = ?
     AND last_seen_at > NOW(3) - INTERVAL ? DAY
   ORDER BY last_seen_at DESC
   LIMIT ?`;

export class InstallCapReachedError extends Error {
  constructor(retryAfterMs, limits) {
    super(installCapMessage(retryAfterMs, limits));
    this.name = "InstallCapReachedError";
    this.retryAfterMs = retryAfterMs;
  }
}

// Which unique key an ER_DUP_ENTRY tripped. MySQL names it in the message,
// "Duplicate entry 'K7QM' for key 'devices.uq_devices_prefix'", and mysql2
// passes the message through as sqlMessage.
function duplicateOutcome(err) {
  return /uq_devices_prefix/.test(err.sqlMessage ?? "")
    ? INSERT_OUTCOME.PREFIX_TAKEN
    : INSERT_OUTCOME.DEVICE_TAKEN;
}

async function findPrefix(db, deviceId) {
  const [rows] = await db.query("SELECT prefix FROM devices WHERE device_id = ?", [deviceId]);
  return rows[0]?.prefix ?? null;
}

// Which installs are still in use: the cap counts by it, and whoever one day
// retires prefixes will need it. Best effort: the answer does not depend on it.
function touchLastSeen(pool, deviceId) {
  pool
    .query("UPDATE devices SET last_seen_at = NOW(3) WHERE device_id = ?", [deviceId])
    .catch((err) => console.error(`[devices] last_seen_at for ${deviceId}:`, err.message));
}

/**
 * Registers an install the lookup did not find, in one transaction.
 *
 * The account's row is locked FOR UPDATE first, so two new installs for one
 * account are decided one after the other: each counts the account's installs
 * after the previous one committed, and the cap cannot be overrun by sending
 * requests side by side. Different accounts do not wait for each other.
 *
 * READ COMMITTED, for this transaction only: every read sees the latest
 * commit. After a duplicate key on device_id (another account registering the
 * same install at the same moment, a shared phone) the lookup has to find the
 * winner's row, which a REPEATABLE READ snapshot taken before that commit would
 * not show. It also keeps the lookup of a missing id from taking gap locks
 * that two inserts could deadlock on.
 */
async function registerNewInstall({ pool, deviceId, user, drawPrefix, limits }) {
  const conn = await pool.getConnection();
  try {
    await conn.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await conn.beginTransaction();
    try {
      await conn.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [user.id]);

      const result = await allocatePrefix({
        findPrefix: () => findPrefix(conn, deviceId),
        insertPrefix: async (prefix) => {
          try {
            await conn.query(
              `INSERT INTO devices (device_id, prefix, organization_id, registered_by)
               VALUES (?, ?, ?, ?)`,
              [deviceId, prefix, user.organizationId, user.id]
            );
            return INSERT_OUTCOME.INSERTED;
          } catch (err) {
            // InnoDB rolls back only the statement, so the transaction and the
            // account lock carry on into the next draw.
            if (err.code === "ER_DUP_ENTRY") return duplicateOutcome(err);
            throw err;
          }
        },
        drawPrefix,
        beforeCreate: async () => {
          const { max, windowDays } = limits.activeInstalls;
          const [rows] = await conn.query(RECENT_INSTALLS_SQL, [user.id, windowDays, max]);
          const decision = installCapDecision(
            rows.map((row) => Number(row.ageMs)),
            limits
          );
          if (!decision.allowed) throw new InstallCapReachedError(decision.retryAfterMs, limits);
        },
      });

      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    }
  } finally {
    conn.release();
  }
}

function refuse(res, status, reason, message, retryAfterMs) {
  res.set("Retry-After", String(retryAfterSeconds(retryAfterMs)));
  return res.status(status).json({ error: message, reason });
}

/**
 * @param {object} deps
 * @param {{ query: Function, getConnection: Function }} deps.pool  the mysql2 pool
 * @param {{ begin: Function, release: Function }} deps.limiter
 *        createRegistrationLimiter(), one per process
 * @param {() => string} deps.drawPrefix  a fresh allocatable prefix
 * @param {object} [deps.limits]
 * @returns {(req, res) => Promise<void>}  wrap in asyncHandler, after requireAuth
 *          and loadArea (which refuses a deactivated account, as sync does)
 */
export function createRegisterHandler({ pool, limiter, drawPrefix, limits = REGISTRATION_LIMITS }) {
  return async function register(req, res) {
    const deviceId = req.body?.deviceId;
    // The nil UUID marks versions the server wrote (see pushRules.js); no
    // install is ever given it, so none may register it either.
    if (typeof deviceId !== "string" || !UUID_RE.test(deviceId) || deviceId === RESOLVED_DEVICE_ID) {
      return res.status(400).json({ error: "deviceId must be a UUID", reason: "invalid_device" });
    }
    // Stored as the device sends it on every push, so lower case, as
    // crypto.randomUUID() makes it.
    const id = deviceId.toLowerCase();

    // A known install: the same answer as every time before, ahead of both
    // limits and without a transaction.
    const known = await findPrefix(pool, id);
    if (known) {
      touchLastSeen(pool, id);
      return res.json({ deviceId: id, prefix: known });
    }

    // An unknown one. Counted now, before the database is asked anything else.
    const gate = limiter.begin(req.user.id);
    if (!gate.allowed) {
      return refuse(
        res,
        429,
        "rate_limited",
        tooManyRegistrationsMessage(gate.retryAfterMs),
        gate.retryAfterMs
      );
    }

    let result;
    try {
      result = await registerNewInstall({ pool, deviceId: id, user: req.user, drawPrefix, limits });
    } catch (err) {
      if (err instanceof InstallCapReachedError) {
        return refuse(res, 429, "install_cap", err.message, err.retryAfterMs);
      }
      if (err instanceof PrefixSpaceExhaustedError) {
        console.error(`[devices] no free prefix after retries for device ${id}`);
        return res.status(503).json({ error: err.message, reason: "prefix_unavailable" });
      }
      // Broke before anything was decided: it must not use up the account's
      // attempts, or an outage would lock out every phone that retried.
      limiter.release(gate.attempt);
      throw err;
    }

    if (!result.created) {
      // Registered by another request between the lookup and the lock: a known
      // install after all, which never counts.
      limiter.release(gate.attempt);
      touchLastSeen(pool, id);
    }

    res.json({ deviceId: id, prefix: result.prefix });
  };
}
