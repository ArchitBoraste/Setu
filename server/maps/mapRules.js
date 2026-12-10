// Offline map packs: one PMTiles file per area, served by our own server.
//
// Pure functions, no Express, no MySQL, no file system, so every rule is
// tested with literals (server/test/mapRules.test.js). The routes are
// routes/maps.js, the handlers maps/mapHandlers.js, the files on disk
// maps/mapPackStore.js.
//
// WHY OUR OWN FILE AND NOT A TILE SERVER. A phone that must show a map with no
// network has to hold every tile it may need. Fetching those in bulk from
// tile.openstreetmap.org (or any free third-party tile server) breaks their
// usage policies, which forbid prefetching. An admin instead cuts the area out
// of the Protomaps basemap build once (scripts/build-map-pack.ps1), places the
// file under MAP_PACK_DIR, and every phone in the area downloads it from us.
//
// A pack holds streets, buildings and place names: public map data, no
// household data. That is why the phone keeps it unsealed in Cache Storage.

import { ORGANISATION_ROLES } from "../sync/scopeRules.js";

// Street level. Each zoom above roughly quadruples a pack, and 15 already
// shows building outlines and lanes, which is what a worker walking a village
// needs.
export const MAP_PACK_MAX_ZOOM = 15;

// The largest box an admin may set, in degrees on each side: about 55 km at
// Pune's latitude. A box this size cut to zoom 15 is already a few hundred MB,
// more than a field worker's phone should be asked to hold; an area is a
// village or a ward, and a box much larger than that is a typo.
export const MAX_BBOX_SPAN_DEG = 0.5;

// Web Mercator stops here; a tile pyramid has nothing beyond it.
export const MAX_MERCATOR_LAT = 85.051129;

// DECIMAL(9,6), and about 11 cm: more digits would be noise.
const BBOX_DECIMALS = 6;

export const BBOX_KEYS = Object.freeze(["west", "south", "east", "north"]);

export const PACK_FILE_EXTENSION = ".pmtiles";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAreaId(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

function fail(message) {
  return { error: { reason: "invalid", message, field: "bbox" } };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function round(value) {
  const factor = 10 ** BBOX_DECIMALS;
  return Math.round(value * factor) / factor;
}

/**
 * An area's bounding box as an admin sends it: { west, south, east, north } in
 * degrees, or null to clear it. Returns { value } or { error }.
 */
export function validateBbox(input) {
  if (input === null) return { value: null };
  if (!isPlainObject(input)) return fail("Give the box as west, south, east and north in degrees.");

  const extra = Object.keys(input).filter((key) => !BBOX_KEYS.includes(key));
  if (extra.length) return fail(`Unknown part of the box: ${extra.join(", ")}.`);

  const box = {};
  for (const key of BBOX_KEYS) {
    const raw = input[key];
    const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return fail(`The box's ${key} edge must be a number of degrees.`);
    }
    box[key] = round(value);
  }

  if (box.west < -180 || box.east > 180) {
    return fail("Longitudes run from -180 to 180.");
  }
  if (box.south < -MAX_MERCATOR_LAT || box.north > MAX_MERCATOR_LAT) {
    return fail(`Latitudes run from -${MAX_MERCATOR_LAT} to ${MAX_MERCATOR_LAT} on a map.`);
  }
  if (box.west >= box.east) return fail("West must be less than east.");
  if (box.south >= box.north) return fail("South must be less than north.");
  if (box.east - box.west > MAX_BBOX_SPAN_DEG || box.north - box.south > MAX_BBOX_SPAN_DEG) {
    return fail(
      `A box may span at most ${MAX_BBOX_SPAN_DEG}° each way (about 55 km). Draw it around the village or ward.`
    );
  }
  return { value: box };
}

/** The four DECIMAL columns as mysql2 returns them (strings, or NULL). */
export function bboxFromRow(row) {
  if (row.bboxWest == null) return null;
  return {
    west: Number(row.bboxWest),
    south: Number(row.bboxSouth),
    east: Number(row.bboxEast),
    north: Number(row.bboxNorth),
  };
}

/**
 * May this actor download this area's map? The scope rule (sync/scopeRules.js)
 * one level up: a field worker gets their own area's map, supervisors and
 * admins every area in their organisation. A worker with no area gets none.
 *
 * @param {object} actor  { role, organizationId, areaId } from the token and loadArea
 * @param {object} area   { id, organizationId }
 */
export function mayReadAreaMap(actor, area) {
  if (!area || area.organizationId !== actor.organizationId) return false;
  if (ORGANISATION_ROLES.has(actor.role)) return true;
  return actor.areaId != null && area.id === actor.areaId;
}

/**
 * A pack's version: its size and modification time, which change whenever an
 * admin replaces the file. Not a hash: hashing a 10 MB file on every metadata
 * request costs more than it saves, and a copy that keeps both size and mtime
 * identical while changing content is not something an admin does by accident.
 */
export function packVersion({ size, mtimeMs }) {
  return `${Math.trunc(size).toString(36)}-${Math.trunc(mtimeMs).toString(36)}`;
}

export function packEtag(version) {
  return `"${version}"`;
}

/** If-None-Match against our one strong ETag (a list, or "*", is allowed). */
export function etagMatches(header, etag) {
  if (typeof header !== "string" || !header.trim()) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

/**
 * The Range header, read the way RFC 9110 lets a server read it.
 *
 *   { kind: "full" }                    no Range, or one we choose to ignore
 *   { kind: "partial", start, end }     one satisfiable range, end inclusive
 *   { kind: "unsatisfiable" }           a valid range wholly past the end: 416
 *
 * Ignored, so answered with the whole file: a malformed header, a unit other
 * than bytes, and several ranges at once. The standard allows ignoring Range,
 * and pmtiles only ever asks for one range at a time, so multipart responses
 * would be code nobody calls.
 *
 * @param {string|undefined} header
 * @param {number} size  the file's length in bytes
 */
export function parseRange(header, size) {
  if (typeof header !== "string") return { kind: "full" };
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!match) return { kind: "full" };
  const [, first, last] = match;
  if (first === "" && last === "") return { kind: "full" };

  if (first === "") {
    // A suffix: the last N bytes.
    const length = Number(last);
    if (!Number.isSafeInteger(length)) return { kind: "full" };
    if (length === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, size - length), end: size - 1 };
  }

  const start = Number(first);
  if (!Number.isSafeInteger(start)) return { kind: "full" };
  if (last !== "" && !Number.isSafeInteger(Number(last))) return { kind: "full" };
  // "500-100" is invalid and ignored; "2000-" on a 1000-byte file is valid
  // but past the end, so it is checked before an open end becomes size - 1.
  if (last !== "" && Number(last) < start) return { kind: "full" };
  if (start >= size) return { kind: "unsatisfiable" };
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return { kind: "partial", start, end };
}

/**
 * If-Range: serve the range only while the file is the one the client began
 * with. Our ETag is strong, so a date or a weak tag never matches, which makes
 * the client get the whole new file rather than a slice of it glued to a slice
 * of the old one.
 */
export function ifRangeAllows(header, etag) {
  if (typeof header !== "string" || !header.trim()) return true;
  return header.trim() === etag;
}

// --------------------------------------------------------------------------
// The PMTiles v3 header
// --------------------------------------------------------------------------

export const PMTILES_HEADER_BYTES = 127;
const PMTILES_MAGIC = "PMTiles";
const TILE_TYPE_MVT = 1;

/**
 * Reads what the metadata route reports from a pack's first 127 bytes: zoom
 * range and bounds. Returns null for anything that is not a PMTiles v3 file of
 * vector tiles, so a wrong file under MAP_PACK_DIR is "no map" on the phone,
 * not a download that then fails to draw.
 *
 * @param {Buffer|Uint8Array} bytes
 */
export function readPackHeader(bytes) {
  if (!bytes || bytes.length < PMTILES_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(...bytes.subarray(0, 7));
  if (magic !== PMTILES_MAGIC || bytes[7] !== 3) return null;
  if (bytes[99] !== TILE_TYPE_MVT) return null;

  const e7 = (offset) => view.getInt32(offset, true) / 1e7;
  return {
    minZoom: bytes[100],
    maxZoom: bytes[101],
    bounds: { west: e7(102), south: e7(106), east: e7(110), north: e7(114) },
  };
}

/**
 * What GET /api/maps and /api/maps/:areaId answer for one area.
 *
 * @param {object} area    { id, name, bbox }
 * @param {object|null} file  { size, mtimeMs, header } or null when no pack is placed
 */
export function areaMapView(area, file) {
  const header = file?.header ?? null;
  return {
    areaId: area.id,
    areaName: area.name,
    bbox: area.bbox,
    pack:
      file && header
        ? {
            bytes: file.size,
            version: packVersion(file),
            minZoom: header.minZoom,
            maxZoom: header.maxZoom,
            bounds: header.bounds,
          }
        : null,
  };
}
