// The one push service the server process holds, built from .env. Routes
// import it; tests build their own with createPushService.

import { config } from "../config/env.js";
import { pool } from "../db/index.js";
import { createPushService } from "./pushService.js";

export const push = createPushService({
  db: pool,
  vapid: config.push.vapid,
  subject: config.push.subject,
  rules: config.push.rules,
});
