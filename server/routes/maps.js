import express from "express";
import { pool } from "../db/index.js";
import { config } from "../config/env.js";
import { loadArea, requireAuth } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { createMapPackStore } from "../maps/mapPackStore.js";
import { createMapHandlers } from "../maps/mapHandlers.js";

// Offline map packs, one PMTiles file per area under MAP_PACK_DIR.
//
//   GET /api/maps                 areas this user may map, with pack metadata
//   GET /api/maps/:areaId         one area's metadata (size, version, zooms)
//   GET /api/maps/:areaId/pack    the file, with HTTP Range
//
// Every signed-in user, scoped like their records: a field worker gets their
// own area's map, supervisors and admins every area in the organisation. The
// area is read from the database per request (loadArea), like sync, so a
// worker moved to another village gets that village's map at once.
//
// Not privileged and not household data, so no requireLiveRole: a map is
// public data cut to a box. It is still behind sign-in, because which areas an
// organisation works in is the organisation's business.

const router = express.Router();

export const mapPackStore = createMapPackStore(config.maps.dir);

const handlers = createMapHandlers({ db: pool, store: mapPackStore });

router.use(requireAuth, loadArea);

router.get("/", asyncHandler(handlers.list));
router.get("/:areaId", asyncHandler(handlers.meta));
router.get("/:areaId/pack", asyncHandler(handlers.pack));

export default router;
