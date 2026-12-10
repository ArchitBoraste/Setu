import crypto from "node:crypto";
import express from "express";
import { pool } from "../db/index.js";
import { loadArea, requireAuth } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { randomPrefix } from "../devices/shortCodeRules.js";
import { createRegisterHandler } from "../devices/registerDevice.js";
import { createRegistrationLimiter } from "../devices/registrationLimits.js";

// POST /api/devices/register { deviceId } -> { deviceId, prefix }
//
// An install's short-code prefix: the same one every time for an install the
// server knows, a new one (within limits) for one it does not. The handler and
// why it works as it does are in devices/registerDevice.js.
//
// Any signed-in user: every role captures. loadArea refuses a deactivated
// account, the same as sync.

const router = express.Router();

// One limiter for this process, like the login limiter: in memory, so a
// restart forgets its counts. The install cap is read from the database and
// does not depend on it. See devices/registrationLimits.js.
const registrationLimiter = createRegistrationLimiter();

router.post(
  "/register",
  requireAuth,
  loadArea,
  asyncHandler(
    createRegisterHandler({
      pool,
      limiter: registrationLimiter,
      drawPrefix: () => randomPrefix(crypto.randomInt),
    })
  )
);

export default router;
