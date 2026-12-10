-- ============================================================
-- 015 — an optional bounding box per area, for offline map packs.
--
-- An admin draws the box an area's map should cover (admin panel, Areas). The
-- box decides two things: the extent an admin cuts the area's map pack to
-- (scripts/build-map-pack.ps1 runs `pmtiles extract` with it), and where the
-- phone's Map screen opens when no household on it has a location yet.
--
-- Degrees, WGS 84, six decimals (about 11 cm): DECIMAL(9,6) holds -180 to 180.
-- All four NULL means "no box"; the CHECK refuses half a box and a box drawn
-- inside out. The rules an API request must meet first, including the size
-- limit that keeps a pack phone-sized, are in server/maps/mapRules.js.
--
-- No household data: a box is drawn around a village, not a house.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE (after 014), then ship the
-- client. Not re-runnable as written: MySQL has no ADD COLUMN IF NOT EXISTS.
-- ============================================================

ALTER TABLE areas
  ADD COLUMN bbox_west  DECIMAL(9,6) NULL AFTER name,
  ADD COLUMN bbox_south DECIMAL(9,6) NULL AFTER bbox_west,
  ADD COLUMN bbox_east  DECIMAL(9,6) NULL AFTER bbox_south,
  ADD COLUMN bbox_north DECIMAL(9,6) NULL AFTER bbox_east,
  ADD CONSTRAINT chk_areas_bbox CHECK (
    (bbox_west IS NULL AND bbox_south IS NULL AND bbox_east IS NULL AND bbox_north IS NULL)
    OR (bbox_west IS NOT NULL AND bbox_south IS NOT NULL
        AND bbox_east IS NOT NULL AND bbox_north IS NOT NULL
        AND bbox_west < bbox_east AND bbox_south < bbox_north
        AND bbox_west >= -180 AND bbox_east <= 180
        AND bbox_south >= -85.051129 AND bbox_north <= 85.051129)
  );
