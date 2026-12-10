import express from "express";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { loadArea, requireAuth } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { createAttachmentStore } from "../attachments/attachmentStore.js";
import { createAttachmentHandlers } from "../attachments/attachmentHandlers.js";
import { createUploadLimiter } from "../attachments/uploadLimits.js";

// Photos: chunked, resumable upload, and viewing.
//
//   POST /api/attachments                           init (idempotent)
//   GET  /api/attachments/:id/status                chunks received so far
//   PUT  /api/attachments/:id/:variant/chunks/:n    one chunk (idempotent)
//   POST /api/attachments/:id/complete              check and assemble
//   GET  /api/attachments/:id/thumb                 the 320 px thumbnail
//   GET  /api/attachments/:id/full                  the full image
//
// Every signed-in user: a field worker uploads the photos of the records they
// capture before the sync pushes those records, and sees the photos of the
// records they may see. The area is read from the database per request
// (loadArea), like sync, because it decides which photos a worker may see.
//
// Never public, never cached by the browser: see attachments/attachmentHandlers.js.
// The rules are in attachments/attachmentRules.js, the files on disk in
// attachments/attachmentStore.js. No answers are read here: the reference
// check runs inside MySQL (JSON_CONTAINS), and sensitive photos are refused to
// supervisors and admins until revealed, through masking/sensitiveFields.js.

const router = express.Router();

export const attachmentStore = createAttachmentStore(config.attachments.dir);

const handlers = createAttachmentHandlers({
  db: pool,
  store: attachmentStore,
  limits: config.attachments.limits,
  limiter: createUploadLimiter(),
  grantKey: config.attachments.grantKey,
});

// The chunk body, raw. Parsed on this route only: the global JSON parser
// leaves an octet-stream alone, and the limit is one chunk plus nothing.
const rawChunk = express.raw({
  type: "application/octet-stream",
  limit: config.attachments.limits.chunkBytes,
});

router.use(requireAuth, loadArea);

router.post("/", asyncHandler(handlers.init));
router.get("/:id/status", asyncHandler(handlers.status));
router.put("/:id/:variant/chunks/:n", rawChunk, asyncHandler(handlers.chunk));
router.post("/:id/complete", asyncHandler(handlers.complete));
router.get("/:id/thumb", asyncHandler(handlers.viewThumb));
router.get("/:id/full", asyncHandler(handlers.viewFull));

export default router;
