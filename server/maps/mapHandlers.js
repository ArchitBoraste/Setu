import { ORGANISATION_ROLES } from "../sync/scopeRules.js";
import {
  areaMapView,
  bboxFromRow,
  etagMatches,
  ifRangeAllows,
  isAreaId,
  mayReadAreaMap,
  packEtag,
  packVersion,
  parseRange,
} from "./mapRules.js";

// The handlers behind routes/maps.js, built over a database and a pack store
// so server/test/mapRoutes.test.js can drive them with fakes, as the photo
// handlers are.
//
//   GET /api/maps                 the areas this user may map, with pack metadata
//   GET /api/maps/:areaId         one area's metadata
//   GET /api/maps/:areaId/pack    the PMTiles file, with Range
//
// Every answer is Cache-Control: private, no-store, and the service worker's
// /api route is NetworkOnly (client/test/serviceWorkerRoutes.test.js): the
// phone keeps a pack only where packStore.js puts it, which Remove account
// clears. A stray copy in the browser's HTTP cache would be one it cannot.

const AREA_COLUMNS = `
  id,
  organization_id AS organizationId,
  name,
  bbox_west  AS bboxWest,
  bbox_south AS bboxSouth,
  bbox_east  AS bboxEast,
  bbox_north AS bboxNorth`;

const SELECT_AREA = `SELECT ${AREA_COLUMNS} FROM areas WHERE id = ?`;

const SELECT_ORG_AREAS = `
  SELECT ${AREA_COLUMNS} FROM areas
   WHERE organization_id = ?
   ORDER BY name ASC, id ASC`;

const SELECT_OWN_AREA = `
  SELECT ${AREA_COLUMNS} FROM areas
   WHERE organization_id = ? AND id = ?`;

const NO_STORE = "private, no-store";

function toArea(row) {
  return { id: row.id, organizationId: row.organizationId, name: row.name, bbox: bboxFromRow(row) };
}

function actorOf(req) {
  return {
    id: req.user.id,
    role: req.user.role,
    organizationId: req.user.organizationId,
    areaId: req.user.areaId ?? null,
  };
}

// Another organisation's area, an area outside a worker's scope and an id
// that names nothing all answer the same, so the route says nothing about
// which areas exist.
function notFound(res) {
  return res.status(404).set("Cache-Control", NO_STORE).json({ error: "Map not found." });
}

export function createMapHandlers({ db, store }) {
  async function loadVisibleArea(req) {
    const { areaId } = req.params;
    if (!isAreaId(String(areaId ?? ""))) return null;
    const [[row]] = await db.query(SELECT_AREA, [areaId]);
    if (!row) return null;
    const area = toArea(row);
    return mayReadAreaMap(actorOf(req), area) ? area : null;
  }

  // -----------------------------------------------------------------------
  // GET /api/maps
  // -----------------------------------------------------------------------
  // Also how a phone learns the names of the areas it may map, which a
  // supervisor's household card prints (an area name is organisational, not
  // a household's).
  async function list(req, res) {
    const actor = actorOf(req);
    let rows = [];
    if (ORGANISATION_ROLES.has(actor.role)) {
      [rows] = await db.query(SELECT_ORG_AREAS, [actor.organizationId]);
    } else if (actor.areaId) {
      [rows] = await db.query(SELECT_OWN_AREA, [actor.organizationId, actor.areaId]);
    }
    const areas = await Promise.all(
      rows.map(toArea).map(async (area) => areaMapView(area, await store.describe(area.id)))
    );
    res.set("Cache-Control", NO_STORE).json({ areas });
  }

  // -----------------------------------------------------------------------
  // GET /api/maps/:areaId
  // -----------------------------------------------------------------------
  async function meta(req, res) {
    const area = await loadVisibleArea(req);
    if (!area) return notFound(res);
    res.set("Cache-Control", NO_STORE).json(areaMapView(area, await store.describe(area.id)));
  }

  // -----------------------------------------------------------------------
  // GET /api/maps/:areaId/pack
  // -----------------------------------------------------------------------
  // Range is what lets the Map screen draw the area online before it is
  // downloaded (pmtiles reads a header, a directory and then single tiles),
  // without fetching the whole file. The download itself is one plain GET.
  async function pack(req, res) {
    const area = await loadVisibleArea(req);
    if (!area) return notFound(res);
    const file = await store.describe(area.id);
    if (!file) {
      return res
        .status(404)
        .set("Cache-Control", NO_STORE)
        .json({ error: "No map has been placed for this area yet.", reason: "no_pack" });
    }

    const etag = packEtag(packVersion(file));
    res.set({
      ETag: etag,
      "Cache-Control": NO_STORE,
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
    });
    if (etagMatches(req.get("if-none-match"), etag)) return res.status(304).end();

    let range = parseRange(req.get("range"), file.size);
    if (!ifRangeAllows(req.get("if-range"), etag)) range = { kind: "full" };
    if (range.kind === "unsatisfiable") {
      return res.status(416).set("Content-Range", `bytes */${file.size}`).end();
    }

    const partial = range.kind === "partial";
    const start = partial ? range.start : 0;
    const end = partial ? range.end : file.size - 1;
    const stream = store.open(area.id, { start, end });

    stream.on("error", (error) => {
      if (!res.headersSent) {
        console.error(`[maps] pack for ${area.id} could not be read`, error.code ?? error);
        notFound(res);
      } else {
        res.destroy(error);
      }
    });
    stream.once("open", () => {
      res.status(partial ? 206 : 200);
      res.type("application/octet-stream");
      res.set("Content-Length", String(end - start + 1));
      if (partial) res.set("Content-Range", `bytes ${start}-${end}/${file.size}`);
      stream.pipe(res);
    });
    // A phone that walks out of coverage mid-download leaves the socket; stop
    // reading the file for it.
    res.on("close", () => stream.destroy());
  }

  return { list, meta, pack };
}
