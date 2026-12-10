import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { PMTiles } from "pmtiles";
import { leafletLayer } from "protomaps-leaflet";

// Leaflet and the Protomaps basemap, set up the way Setu needs them. Only the
// lazy Map screen imports this, so Leaflet, protomaps-leaflet and pmtiles
// (about 80 KB gzipped together) stay out of the app shell.
//
// WHY THESE. protomaps-leaflet draws vector tiles from a PMTiles file onto a
// canvas with the browser's own text engine and system fonts, so Devanagari
// place names are shaped correctly and nothing (no glyph server, no sprite
// sheet) is needed beyond the one pack file. MapLibre GL would need WebGL,
// three times the code, and glyphs and sprites hosted and cached too.
//
// Markers are Leaflet divIcons and circles: no image files, so nothing for the
// service worker to miss offline.

// protomaps-leaflet extends the global L when its layer is created.
globalThis.L ??= L;

// Required by the OpenStreetMap licence (ODbL) and Protomaps' terms: on the
// map, always, whatever is drawn.
export const MAP_ATTRIBUTION =
  '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors · ' +
  '<a href="https://protomaps.com" target="_blank" rel="noopener">Protomaps</a>';

// Pack tiles stop at 15; above it Leaflet scales the last tiles up, which is
// enough to tell two houses on one lane apart.
const MAX_ZOOM = 19;
const DEFAULT_MAX_DATA_ZOOM = 15;

/** A Leaflet map in `container`, with the attribution control on. */
export function createMap(container) {
  const map = L.map(container, {
    zoomControl: true,
    attributionControl: true,
    maxZoom: MAX_ZOOM,
    // Nothing on the map should be a link to a tile server.
    worldCopyJump: false,
  });
  map.attributionControl.setPrefix(false);
  map.attributionControl.addAttribution(MAP_ATTRIBUTION);
  return map;
}

/** The basemap from a pmtiles Source (the phone's copy or the server's). */
export function basemapLayer(source, { maxDataZoom = DEFAULT_MAX_DATA_ZOOM } = {}) {
  return leafletLayer({
    url: new PMTiles(source),
    flavor: "light",
    lang: "en",
    maxDataZoom,
    maxZoom: MAX_ZOOM,
    attribution: MAP_ATTRIBUTION,
  });
}

/**
 * With no pack: a plain grid, so the households still appear in their places
 * relative to each other, and the screen says a map can be downloaded. Drawn
 * on canvases here, no tiles fetched.
 */
export function blankGridLayer() {
  const Grid = L.GridLayer.extend({
    createTile(coords) {
      const tile = document.createElement("canvas");
      const size = this.getTileSize();
      tile.width = size.x;
      tile.height = size.y;
      const context = tile.getContext("2d");
      context.fillStyle = "#f4f4f5";
      context.fillRect(0, 0, size.x, size.y);
      context.strokeStyle = "#d4d4d8";
      context.lineWidth = 1;
      context.strokeRect(0.5, 0.5, size.x - 1, size.y - 1);
      tile.setAttribute("data-z", String(coords.z));
      return tile;
    },
  });
  return new Grid({ maxZoom: MAX_ZOOM });
}

/**
 * One household's marker: its status symbol on its status colour, a spoken
 * label, and a tap that opens the record. Built from memory, never stored.
 */
export function householdMarker(marker, onOpen) {
  const icon = L.divIcon({
    className: "setu-map-marker",
    html: "",
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
  const layer = L.marker([marker.lat, marker.lng], {
    icon,
    title: marker.label,
    alt: marker.label,
    keyboard: true,
    riseOnHover: true,
  });
  // The symbol and colour are set on the element, not in an HTML string:
  // nothing from a record is ever parsed as markup.
  layer.on("add", () => {
    const element = layer.getElement();
    if (!element) return;
    element.style.background = marker.color;
    element.textContent = marker.symbol;
    element.setAttribute("role", "button");
    element.setAttribute("aria-label", `${marker.label}. Open the record.`);
  });
  layer.on("click", () => onOpen(marker.recordId));
  layer.on("keypress", (event) => {
    if (event.originalEvent?.key === "Enter") onOpen(marker.recordId);
  });
  return layer;
}

/** The area a rough fix may be anywhere in. */
export function accuracyCircle(marker) {
  return L.circle([marker.lat, marker.lng], {
    radius: marker.accuracyM,
    color: marker.color,
    weight: 1,
    opacity: 0.6,
    fillOpacity: 0.08,
    interactive: false,
  });
}

/** The person holding the phone: a dot and its accuracy. Never stored. */
export function myLocationLayers({ lat, lng, accuracyM }) {
  return [
    L.circle([lat, lng], { radius: accuracyM, color: "#0f766e", weight: 1, fillOpacity: 0.12, interactive: false }),
    L.circleMarker([lat, lng], {
      radius: 7,
      color: "#ffffff",
      weight: 2,
      fillColor: "#0f766e",
      fillOpacity: 1,
      interactive: false,
    }),
  ];
}

export function layerGroup() {
  return L.layerGroup();
}

export function boundsOf(pairs) {
  return L.latLngBounds(pairs);
}
