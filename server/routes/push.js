import express from "express";
import { config } from "../config/env.js";
import { pool } from "../db/index.js";
import { requireAuth } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { createPushHandlers } from "../push/pushHandlers.js";
import { createSubscriptionLimiter } from "../push/subscriptionLimits.js";

// Web Push opt-in. Any signed-in user may subscribe their own install; the
// public key needs no sign-in. Push is a hint outside sync: nothing on the
// phone waits on it, and no household data is ever sent (push/pushTemplates.js).

const router = express.Router();

const handlers = createPushHandlers({
  pool,
  enabled: config.push.enabled,
  publicKey: config.push.vapid?.publicKey ?? null,
  limiter: createSubscriptionLimiter(),
});

router.get("/public-key", asyncHandler(handlers.getPublicKey));
router.post("/subscription", requireAuth, asyncHandler(handlers.subscribe));
router.delete("/subscription", requireAuth, asyncHandler(handlers.unsubscribe));

export default router;
