import { findDefinition } from "../forms/formRules.js";
import { ROUGH_ACCURACY_M, isLocationAnswer } from "../forms/location.js";
import { sensitiveFieldsOf } from "../masking/maskRules.js";
import { canSeeRecord } from "../records/scope.js";
import { VISIT_GROUP, followUpFieldOf, relativeDay, visitGroup } from "../records/visitsDue.js";

// Which households go on the map, where, and how each is drawn.
//
// Pure, no Leaflet, no browser globals: client/test/markerRules.test.js. The
// Map screen calls this on every render with the records the list already
// holds (opened in memory, see recordService.listRecords) and hands the result
// to Leaflet, which keeps it in memory only.
//
// NOTHING HERE IS EVER STORED. Markers and coordinates are worked out from the
// decrypted rows each time the map is drawn and dropped with the screen. No
// marker cache, no "last position" in localStorage, no coordinate in a URL or
// in Cache Storage (client/test/atRest.test.js holds that).
//
// MASKED LOCATIONS GET NO MARKER. A supervisor's phone holds a sensitive
// location as "≈ 18.48, 73.86" (two decimals, server/masking). A pin at that
// rounded point would sit up to about 550 m from the house on each axis, often
// on top of other households rounded to the same corner, and a pin reads as a
// doorstep: in a small village it would point at the wrong family. So the map
// counts them instead ("2 households have a hidden location"), and the logged
// reveal on the record stays the only way to the real place.
//
// On a worker's own phone a sensitive location is whole in storage but hidden
// on screen until asked, as in the list (masking/deviceMasking.js): the map
// leaves it off until "Show sensitive locations" is pressed. A courtesy for
// whoever stands beside the worker, not a control.

/** The visit states a marker can show, in the legend's order. */
export const MARKER_STATUS = Object.freeze({
  OVERDUE: VISIT_GROUP.OVERDUE,
  TODAY: VISIT_GROUP.TODAY,
  NEXT_7_DAYS: VISIT_GROUP.NEXT_7_DAYS,
  NONE: "none",
});

// Colour is never the only signal: each status also has its own symbol inside
// the marker, a name in the legend, and a spoken label. Colours chosen to stay
// apart for the common colour-vision deficiencies, and dark enough for white
// symbols on them.
export const MARKER_STYLES = Object.freeze({
  [MARKER_STATUS.OVERDUE]: { color: "#b91c1c", symbol: "!", label: "Overdue" },
  [MARKER_STATUS.TODAY]: { color: "#a16207", symbol: "T", label: "Due today" },
  [MARKER_STATUS.NEXT_7_DAYS]: { color: "#1d4ed8", symbol: "7", label: "Due in the next 7 days" },
  [MARKER_STATUS.NONE]: { color: "#4b5563", symbol: "•", label: "No visit due soon" },
});

export const MARKER_STATUS_ORDER = Object.freeze([
  MARKER_STATUS.OVERDUE,
  MARKER_STATUS.TODAY,
  MARKER_STATUS.NEXT_7_DAYS,
  MARKER_STATUS.NONE,
]);

// A fix this rough gets its accuracy drawn as a circle: the house is somewhere
// in it, not at the dot. A good GPS fix outdoors is 3 to 20 m.
export const ACCURACY_CIRCLE_M = 20;

/** The first location question of a form version, or null. */
export function locationFieldOf(definition) {
  return definition?.fields?.find((field) => field.type === "location") ?? null;
}

function statusOf(record, definition, today) {
  const field = followUpFieldOf(definition);
  const dueDate = field ? record.payload?.[field.key] ?? null : null;
  const group = visitGroup(dueDate, today);
  if (group === VISIT_GROUP.OVERDUE || group === VISIT_GROUP.TODAY || group === VISIT_GROUP.NEXT_7_DAYS) {
    return { status: group, due: relativeDay(dueDate, today) };
  }
  return { status: MARKER_STATUS.NONE, due: null };
}

/**
 * @param {object}  args
 * @param {Array}   args.records        the user's visible, opened rows
 * @param {Array}   args.catalog        form versions on this phone
 * @param {object}  args.user           the signed-in user
 * @param {string}  args.today          "YYYY-MM-DD" on this phone
 * @param {Map}     args.sensitive      deviceSensitiveFields(catalog)
 * @param {boolean} [args.showSensitive]  the worker asked to see sensitive locations
 * @returns {{ markers: Array, counts: { shown, maskedByServer, hiddenOnDevice, noLocation } }}
 */
export function buildMarkers({ records, catalog, user, today, sensitive, showSensitive = false }) {
  const markers = [];
  const counts = { shown: 0, maskedByServer: 0, hiddenOnDevice: 0, noLocation: 0 };

  for (const record of records ?? []) {
    if (record.deletedAt != null) continue;
    if (user && !canSeeRecord(record, user)) continue;

    const definition = findDefinition(catalog ?? [], record.formType, record.formVersion);
    const field = locationFieldOf(definition);
    if (!field) continue;

    const value = record.payload?.[field.key];
    const maskedHere = Array.isArray(record.maskedFields) && record.maskedFields.includes(field.key);
    if (maskedHere || typeof value === "string") {
      counts.maskedByServer += 1;
      continue;
    }
    if (!isLocationAnswer(value)) {
      counts.noLocation += 1;
      continue;
    }
    if (sensitiveFieldsOf(sensitive, record.formType).has(field.key) && !showSensitive) {
      counts.hiddenOnDevice += 1;
      continue;
    }

    const { status, due } = statusOf(record, definition, today);
    const style = MARKER_STYLES[status];
    const name = record.shortCode ?? "Record not yet numbered";
    markers.push({
      recordId: record.id,
      shortCode: record.shortCode ?? null,
      lat: value.lat,
      lng: value.lng,
      accuracyM: value.accuracyM,
      status,
      color: style.color,
      symbol: style.symbol,
      showAccuracy: value.accuracyM >= ACCURACY_CIRCLE_M,
      rough: value.accuracyM > ROUGH_ACCURACY_M,
      label: `${name}: ${style.label}${due ? ` (${due})` : ""}${
        value.accuracyM > ROUGH_ACCURACY_M ? `, location rough (±${Math.round(value.accuracyM)} m)` : ""
      }`,
    });
  }

  // Most urgent drawn last, so it sits on top where markers overlap.
  const rank = (status) => MARKER_STATUS_ORDER.length - MARKER_STATUS_ORDER.indexOf(status);
  markers.sort((a, b) => rank(a.status) - rank(b.status) || a.recordId.localeCompare(b.recordId));
  counts.shown = markers.length;
  return { markers, counts };
}

/**
 * Where the map opens: the markers' extent, else the area's box, else the
 * pack's bounds, else null (the screen then shows the whole pack, or a
 * default view of nowhere in particular). [[south, west], [north, east]].
 */
export function initialBounds({ markers, bbox, packBounds }) {
  if (markers?.length) {
    let south = Infinity;
    let west = Infinity;
    let north = -Infinity;
    let east = -Infinity;
    for (const { lat, lng } of markers) {
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      west = Math.min(west, lng);
      east = Math.max(east, lng);
    }
    return [
      [south, west],
      [north, east],
    ];
  }
  const box = bbox ?? packBounds ?? null;
  if (!box) return null;
  return [
    [box.south, box.west],
    [box.north, box.east],
  ];
}
