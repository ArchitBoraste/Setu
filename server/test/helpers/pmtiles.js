// A PMTiles v3 header as `pmtiles extract` writes one, for tests that need a
// pack without the CLI. Only the fields maps/mapRules.js reads are filled in.

export const WADGAON_BBOX = Object.freeze({ west: 73.8, south: 18.44, east: 73.88, north: 18.49 });

export function pmtilesHeader({ minZoom = 0, maxZoom = 15, bounds = WADGAON_BBOX, tileType = 1, version = 3 } = {}) {
  const bytes = new Uint8Array(127);
  bytes.set(new TextEncoder().encode("PMTiles"), 0);
  bytes[7] = version;
  bytes[99] = tileType;
  bytes[100] = minZoom;
  bytes[101] = maxZoom;
  const view = new DataView(bytes.buffer);
  view.setInt32(102, Math.round(bounds.west * 1e7), true);
  view.setInt32(106, Math.round(bounds.south * 1e7), true);
  view.setInt32(110, Math.round(bounds.east * 1e7), true);
  view.setInt32(114, Math.round(bounds.north * 1e7), true);
  return bytes;
}
