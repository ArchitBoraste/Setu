import express from "express";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { attachmentStore } from "./attachments.js";
import { requireAuth, requireLiveRole, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { createRevealLimiter } from "../masking/revealLimits.js";
import { createRevealHandler } from "../masking/reveal.js";
import { createWithdrawHandler } from "../consent/withdrawConsent.js";

// Two decisions about one household's data, both privileged and online only:
//
//   POST /api/records/:id/reveal            { field, reason }
//        One masked answer, in full, for a supervisor or admin who says why.
//        sensitive_access_log is written BEFORE the value is sent: an answer
//        nobody logged never leaves the server. Rate-limited per account.
//        Handler: masking/reveal.js; limits: masking/revealLimits.js.
//
//   POST /api/records/:id/withdraw-consent  { reason }
//        The household withdrew consent. The record is erased everywhere the
//        server keeps it, and every phone that holds it deletes its copy at
//        its next sync. Handler and transaction: consent/withdrawConsent.js.
//
// Supervisors and admins, from the verified token and then the database on
// every request (requireLiveRole), like reviews and conflicts. Neither is on a
// field worker's path to capture or sync, and neither may become one.
//
// No router.use(), like routes/reviews.js: this router shares /api/records
// with the review routes, and a check mounted on the prefix would land in
// front of theirs too.

const requireSupervisor = [
  requireAuth,
  requireRole("supervisor", "admin"),
  requireLiveRole("supervisor", "admin"),
];

const router = express.Router();
const revealLimiter = createRevealLimiter();

router.post(
  "/:id/reveal",
  requireSupervisor,
  asyncHandler(createRevealHandler({ db: pool, limiter: revealLimiter, grantKey: config.attachments.grantKey }))
);

router.post(
  "/:id/withdraw-consent",
  requireSupervisor,
  asyncHandler(createWithdrawHandler({ db: pool, store: attachmentStore }))
);

export default router;
