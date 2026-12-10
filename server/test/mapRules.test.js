import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_BBOX_SPAN_DEG,
  areaMapView,
  bboxFromRow,
  etagMatches,
  ifRangeAllows,
  mayReadAreaMap,
  packEtag,
  packVersion,
  parseRange,
  readPackHeader,
  validateBbox,
} from "../maps/mapRules.js";
import { validateAreaPatch } from "../admin/adminRules.js";
import { WADGAON_BBOX, pmtilesHeader } from "./helpers/pmtiles.js";

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0";
const AREA = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const OTHER_AREA = "6f5e4d3c-2b1a-4098-a7b6-c5d4e3f2a1b0";

// Wadgaon Budruk and VIT Bibwewadi, the demo area.
const WADGAON = WADGAON_BBOX;

describe("validateBbox", () => {
  test("accepts the demo box and rounds to six decimals", () => {
    assert.deepEqual(validateBbox(WADGAON), { value: WADGAON });
    const { value } = validateBbox({ west: 73.80000004, south: "18.44", east: 73.88, north: 18.49 });
    assert.deepEqual(value, WADGAON);
  });

  test("null clears the box", () => {
    assert.deepEqual(validateBbox(null), { value: null });
  });

  test("refuses missing, extra, non-numeric and inside-out edges", () => {
    for (const bad of [
      undefined,
      [],
      "73.8,18.44,73.88,18.49",
      { west: 73.8, south: 18.44, east: 73.88 },
      { ...WADGAON, zoom: 15 },
      { ...WADGAON, north: "north" },
      { ...WADGAON, west: Number.NaN },
      { ...WADGAON, west: 73.9 },
      { ...WADGAON, south: 18.5 },
      { ...WADGAON, west: -181 },
      { ...WADGAON, north: 86 },
    ]) {
      assert.ok(validateBbox(bad).error, JSON.stringify(bad));
    }
  });

  test("refuses a box too big for a phone", () => {
    const wide = { west: 73.0, south: 18.44, east: 73.0 + MAX_BBOX_SPAN_DEG + 0.01, north: 18.49 };
    assert.match(validateBbox(wide).error.message, /at most/);
    const tall = { west: 73.8, south: 18.0, east: 73.88, north: 18.0 + MAX_BBOX_SPAN_DEG + 0.01 };
    assert.ok(validateBbox(tall).error);
  });

  test("an area patch takes a name, a box, or both, and nothing else", () => {
    assert.deepEqual(validateAreaPatch({ bbox: WADGAON }), { value: { bbox: WADGAON } });
    assert.deepEqual(validateAreaPatch({ bbox: null }), { value: { bbox: null } });
    assert.deepEqual(validateAreaPatch({ name: "Wadgaon", bbox: WADGAON }).value.name, "Wadgaon");
    assert.ok(validateAreaPatch({}).error);
    assert.ok(validateAreaPatch({ organizationId: ORG }).error);
    assert.ok(validateAreaPatch({ bbox: { west: 1 } }).error);
  });

  test("reads DECIMAL columns as mysql2 returns them", () => {
    assert.equal(bboxFromRow({ bboxWest: null }), null);
    assert.deepEqual(
      bboxFromRow({ bboxWest: "73.800000", bboxSouth: "18.440000", bboxEast: "73.880000", bboxNorth: "18.490000" }),
      WADGAON
    );
  });
});

describe("mayReadAreaMap", () => {
  const area = { id: AREA, organizationId: ORG };

  test("a field worker reads their own area's map only", () => {
    assert.equal(mayReadAreaMap({ role: "field_worker", organizationId: ORG, areaId: AREA }, area), true);
    assert.equal(mayReadAreaMap({ role: "field_worker", organizationId: ORG, areaId: OTHER_AREA }, area), false);
    assert.equal(mayReadAreaMap({ role: "field_worker", organizationId: ORG, areaId: null }, area), false);
  });

  test("supervisors and admins read every area of their organisation, never another's", () => {
    for (const role of ["supervisor", "admin"]) {
      assert.equal(mayReadAreaMap({ role, organizationId: ORG, areaId: null }, area), true);
      assert.equal(mayReadAreaMap({ role, organizationId: OTHER_ORG, areaId: null }, area), false);
    }
  });

  test("no area, no map", () => {
    assert.equal(mayReadAreaMap({ role: "admin", organizationId: ORG }, null), false);
  });
});

describe("pack versions", () => {
  test("change with the size or the modification time", () => {
    const a = packVersion({ size: 1000, mtimeMs: 1_765_000_000_000.25 });
    assert.equal(a, packVersion({ size: 1000, mtimeMs: 1_765_000_000_000.9 }));
    assert.notEqual(a, packVersion({ size: 1001, mtimeMs: 1_765_000_000_000 }));
    assert.notEqual(a, packVersion({ size: 1000, mtimeMs: 1_765_000_000_001 }));
    assert.match(a, /^[0-9a-z]+-[0-9a-z]+$/);
  });

  test("If-None-Match and If-Range compare against the strong tag", () => {
    const etag = packEtag("rs-abc");
    assert.equal(etag, '"rs-abc"');
    assert.equal(etagMatches('"rs-abc"', etag), true);
    assert.equal(etagMatches('"x", W/"rs-abc"', etag), true);
    assert.equal(etagMatches("*", etag), true);
    assert.equal(etagMatches('"other"', etag), false);
    assert.equal(etagMatches(undefined, etag), false);

    assert.equal(ifRangeAllows(undefined, etag), true);
    assert.equal(ifRangeAllows('"rs-abc"', etag), true);
    // A changed file, a weak tag or a date: send the whole file instead.
    assert.equal(ifRangeAllows('"rs-old"', etag), false);
    assert.equal(ifRangeAllows('W/"rs-abc"', etag), false);
    assert.equal(ifRangeAllows("Wed, 10 Dec 2026 10:00:00 GMT", etag), false);
  });
});

describe("parseRange", () => {
  const size = 1000;

  test("no header, or one we ignore, is the whole file", () => {
    for (const header of [undefined, "", "bytes=", "bytes=-", "items=0-10", "bytes=0-10,20-30", "bytes=a-b", "bytes=10-5"]) {
      assert.deepEqual(parseRange(header, size), { kind: "full" }, String(header));
    }
  });

  test("one range, end inclusive and clamped to the file", () => {
    assert.deepEqual(parseRange("bytes=0-126", size), { kind: "partial", start: 0, end: 126 });
    assert.deepEqual(parseRange("bytes=500-", size), { kind: "partial", start: 500, end: 999 });
    assert.deepEqual(parseRange("bytes=900-5000", size), { kind: "partial", start: 900, end: 999 });
    assert.deepEqual(parseRange(" Bytes = 1 - 1 ", size), { kind: "partial", start: 1, end: 1 });
  });

  test("a suffix is the last N bytes", () => {
    assert.deepEqual(parseRange("bytes=-100", size), { kind: "partial", start: 900, end: 999 });
    assert.deepEqual(parseRange("bytes=-5000", size), { kind: "partial", start: 0, end: 999 });
  });

  test("a range wholly past the end is unsatisfiable", () => {
    assert.deepEqual(parseRange("bytes=1000-", size), { kind: "unsatisfiable" });
    assert.deepEqual(parseRange("bytes=1000-1001", size), { kind: "unsatisfiable" });
    assert.deepEqual(parseRange("bytes=-0", size), { kind: "unsatisfiable" });
    assert.deepEqual(parseRange("bytes=0-0", 0), { kind: "unsatisfiable" });
  });
});

describe("readPackHeader", () => {
  test("reads zooms and bounds from a PMTiles v3 vector header", () => {
    const header = readPackHeader(pmtilesHeader({ minZoom: 0, maxZoom: 15 }));
    assert.equal(header.minZoom, 0);
    assert.equal(header.maxZoom, 15);
    assert.deepEqual(header.bounds, WADGAON);
  });

  test("anything else is not a pack", () => {
    assert.equal(readPackHeader(new Uint8Array(10)), null);
    assert.equal(readPackHeader(new Uint8Array(127)), null);
    assert.equal(readPackHeader(pmtilesHeader({ version: 2 })), null);
    // Raster (PNG) tiles: protomaps-leaflet draws vector tiles only.
    assert.equal(readPackHeader(pmtilesHeader({ tileType: 2 })), null);
  });

  test("the metadata names no pack until one is placed", () => {
    const area = { id: AREA, name: "Wadgaon", bbox: WADGAON };
    assert.deepEqual(areaMapView(area, null), { areaId: AREA, areaName: "Wadgaon", bbox: WADGAON, pack: null });
    const view = areaMapView(area, {
      size: 7_000_000,
      mtimeMs: 1_765_000_000_000,
      header: readPackHeader(pmtilesHeader()),
    });
    assert.equal(view.pack.bytes, 7_000_000);
    assert.equal(view.pack.version, packVersion({ size: 7_000_000, mtimeMs: 1_765_000_000_000 }));
    assert.equal(view.pack.maxZoom, 15);
  });
});
