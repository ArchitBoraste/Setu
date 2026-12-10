import crypto from "node:crypto";
import express from "express";
import { pool } from "../db/index.js";
import { loadArea, requireAuth } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { RESOLVED_DEVICE_ID, UUID_RE } from "../sync/pushRules.js";
import {
  INSERT_OUTCOME,
  PrefixSpaceExhaustedError,
  allocatePrefix,
  randomPrefix,
} from "../devices/shortCodeRules.js";

// POST /api/devices/register { deviceId } -> { deviceId, prefix }
//
// Gives an install the prefix of its short record codes (K7QM in K7QM-00042),
// or tells it again the one it already has. The phone calls this at every
// online sign-in, and at the start of a sync if it still has no prefix, and
// numbers what it captures from the answer, offline, for as long as it lives.
//
// IDEMPOTENT by device_id: one install, one prefix, every time. That is what
// lets the phone ask as often as it likes, and what makes a lost response
// harmless — it asks again and is told the same thing.
//
// Any signed-in user: every role captures. loadArea refuses a deactivated
// account, the same as sync. The prefix belongs to the INSTALL, not to the
// person: a shared phone numbers everyone's captures from one counter, and the
// codes stay unique because the counter does.

const router = express.Router();

// Which unique key an ER_DUP_ENTRY tripped. MySQL names it in the message,
// "Duplicate entry 'K7QM' for key 'devices.uq_devices_prefix'", and mysql2
// passes the message through as sqlMessage.
function duplicateOutcome(err) {
  return /uq_devices_prefix/.test(err.sqlMessage ?? "")
    ? INSERT_OUTCOME.PREFIX_TAKEN
    : INSERT_OUTCOME.DEVICE_TAKEN;
}

router.post(
  "/register",
  requireAuth,
  loadArea,
  asyncHandler(async (req, res) => {
    const deviceId = req.body?.deviceId;
    // The nil UUID marks versions the server wrote (see pushRules.js); no
    // install is ever given it, so none may register it either.
    if (typeof deviceId !== "string" || !UUID_RE.test(deviceId) || deviceId === RESOLVED_DEVICE_ID) {
      return res.status(400).json({ error: "deviceId must be a UUID", reason: "invalid_device" });
    }
    // Stored as the device sends it on every push, so lower case, as
    // crypto.randomUUID() makes it.
    const id = deviceId.toLowerCase();

    let result;
    try {
      result = await allocatePrefix({
        findPrefix: async () => {
          const [rows] = await pool.query(
            "SELECT prefix FROM devices WHERE device_id = ?",
            [id]
          );
          return rows[0]?.prefix ?? null;
        },
        insertPrefix: async (prefix) => {
          try {
            await pool.query(
              `INSERT INTO devices (device_id, prefix, organization_id, registered_by)
               VALUES (?, ?, ?, ?)`,
              [id, prefix, req.user.organizationId, req.user.id]
            );
            return INSERT_OUTCOME.INSERTED;
          } catch (err) {
            if (err.code === "ER_DUP_ENTRY") return duplicateOutcome(err);
            throw err;
          }
        },
        drawPrefix: () => randomPrefix(crypto.randomInt),
      });
    } catch (err) {
      if (err instanceof PrefixSpaceExhaustedError) {
        console.error(`[devices] no free prefix after retries for device ${id}`);
        return res.status(503).json({ error: err.message, reason: "prefix_unavailable" });
      }
      throw err;
    }

    if (!result.created) {
      // Which installs are still in use, for whoever one day has to retire
      // prefixes. Best effort: the answer does not depend on it.
      pool
        .query("UPDATE devices SET last_seen_at = NOW(3) WHERE device_id = ?", [id])
        .catch((err) => console.error(`[devices] last_seen_at for ${id}:`, err.message));
    }

    res.json({ deviceId: id, prefix: result.prefix });
  })
);

export default router;
