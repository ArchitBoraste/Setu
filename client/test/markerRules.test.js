import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  ACCURACY_CIRCLE_M,
  MARKER_STATUS,
  MARKER_STATUS_ORDER,
  MARKER_STYLES,
  buildMarkers,
  initialBounds,
} from "../src/maps/markerRules.js";
import { deviceSensitiveFields } from "../src/masking/deviceMasking.js";
import { maskValue, MASK_KIND } from "../src/masking/maskRules.js";

// Which households go on the map and how each is drawn: by visit status, with
// a symbol and a label beside the colour; masked locations never get a pin;
// sensitive ones on a worker's phone only when asked; nothing out of scope.

const ORG = "11111111-1111-4111-8111-111111111111";
const AREA = "22222222-2222-4222-8222-222222222222";
const OTHER_AREA = "33333333-3333-4333-8333-333333333333";
const TODAY = "2026-12-11";

const WORKER = { userId: "w1", role: "field_worker", organizationId: ORG, areaId: AREA };
const SUPERVISOR = { userId: "s1", role: "supervisor", organizationId: ORG, areaId: null };

const FIELDS = [
  { key: "householdName", label: "Household name", type: "text" },
  { key: "householdLocation", label: "Household location", type: "location" },
  { key: "nextVisit", label: "Next visit", type: "date" },
];
const CATALOG = [
  { formType: "household_survey", version: 2, title: "Survey", fields: FIELDS, followUpField: "nextVisit" },
  {
    formType: "household_survey",
    version: 3,
    title: "Survey",
    fields: FIELDS.map((f) => (f.key === "householdLocation" ? { ...f, sensitive: true } : f)),
    followUpField: "nextVisit",
  },
  // A version with no location question at all.
  { formType: "household_survey", version: 9, title: "Survey", fields: FIELDS.slice(0, 1), followUpField: null },
];

const at = (lat, lng, accuracyM = 8) => ({ lat, lng, accuracyM, capturedAt: "2026-11-27T10:00:00.000Z" });

let n = 0;
function record(overrides = {}) {
  n += 1;
  return {
    id: `rec-${String(n).padStart(3, "0")}`,
    shortCode: `K7QM-${String(n).padStart(5, "0")}`,
    organizationId: ORG,
    areaId: AREA,
    createdBy: "w1",
    formType: "household_survey",
    formVersion: 2,
    deletedAt: null,
    payload: { householdName: `House ${n}`, householdLocation: at(18.46 + n / 1000, 73.82) },
    ...overrides,
  };
}

const build = (records, extra = {}) =>
  buildMarkers({
    records,
    catalog: CATALOG,
    user: WORKER,
    today: TODAY,
    sensitive: deviceSensitiveFields(CATALOG.filter((d) => d.version !== 3)),
    ...extra,
  });

describe("status, colour and label", () => {
  test("overdue, today, next 7 days and none each get their own colour, symbol and words", () => {
    const records = [
      record({ payload: { householdLocation: at(18.461, 73.82), nextVisit: "2026-12-08" } }),
      record({ payload: { householdLocation: at(18.462, 73.82), nextVisit: TODAY } }),
      record({ payload: { householdLocation: at(18.463, 73.82), nextVisit: "2026-12-16" } }),
      record({ payload: { householdLocation: at(18.464, 73.82), nextVisit: "2027-01-30" } }),
      record({ payload: { householdLocation: at(18.465, 73.82) } }),
    ];
    const { markers, counts } = build(records);
    const byId = new Map(markers.map((m) => [m.recordId, m]));
    const expect = [
      [records[0], MARKER_STATUS.OVERDUE, "(3 days ago)"],
      [records[1], MARKER_STATUS.TODAY, "(today)"],
      [records[2], MARKER_STATUS.NEXT_7_DAYS, "(in 5 days)"],
      [records[3], MARKER_STATUS.NONE, null],
      [records[4], MARKER_STATUS.NONE, null],
    ];
    for (const [row, status, due] of expect) {
      const marker = byId.get(row.id);
      assert.equal(marker.status, status, row.id);
      assert.equal(marker.color, MARKER_STYLES[status].color);
      assert.equal(marker.symbol, MARKER_STYLES[status].symbol);
      assert.ok(marker.label.startsWith(`${row.shortCode}: ${MARKER_STYLES[status].label}`));
      if (due) assert.ok(marker.label.includes(due), marker.label);
    }
    assert.equal(counts.shown, 5);
  });

  test("colour is never the only signal: every status has a distinct colour, symbol and label", () => {
    const styles = MARKER_STATUS_ORDER.map((status) => MARKER_STYLES[status]);
    for (const prop of ["color", "symbol", "label"]) {
      assert.equal(new Set(styles.map((s) => s[prop])).size, styles.length, prop);
    }
  });

  test("the most urgent is drawn last, on top", () => {
    const { markers } = build([
      record({ payload: { householdLocation: at(18.461, 73.82), nextVisit: "2026-12-08" } }),
      record({ payload: { householdLocation: at(18.462, 73.82) } }),
    ]);
    assert.equal(markers.at(-1).status, MARKER_STATUS.OVERDUE);
  });

  test("rough fixes get an accuracy circle and say so", () => {
    const { markers } = build([
      record({ payload: { householdLocation: at(18.461, 73.82, ACCURACY_CIRCLE_M - 1) } }),
      record({ payload: { householdLocation: at(18.462, 73.82, ACCURACY_CIRCLE_M) } }),
      record({ payload: { householdLocation: at(18.463, 73.82, 250) } }),
    ]);
    const [good, circled, rough] = [...markers].sort((a, b) => a.lat - b.lat);
    assert.equal(good.showAccuracy, false);
    assert.equal(circled.showAccuracy, true);
    assert.equal(circled.rough, false);
    assert.equal(rough.showAccuracy, true);
    assert.equal(rough.rough, true);
    assert.match(rough.label, /location rough \(±250 m\)/);
  });

  test("a record not yet numbered still has a marker and says so", () => {
    const { markers } = build([record({ shortCode: null })]);
    assert.equal(markers[0].shortCode, null);
    assert.match(markers[0].label, /^Record not yet numbered/);
  });
});

describe("what is left off the map", () => {
  test("deleted records, records out of scope and records without a location", () => {
    const { markers, counts } = build([
      record({ deletedAt: "2026-12-01 10:00:00.000" }),
      record({ areaId: OTHER_AREA }),
      record({ organizationId: "99999999-9999-4999-8999-999999999999" }),
      record({ payload: { householdName: "No fix yet" } }),
      record({ formVersion: 9, payload: { householdName: "Old form" } }),
      record(),
    ]);
    assert.equal(markers.length, 1);
    assert.equal(counts.noLocation, 1);
    assert.equal(counts.maskedByServer, 0);
  });

  test("a supervisor's masked location gets no marker, only a count", () => {
    const masked = maskValue(MASK_KIND.LOCATION, at(18.4642, 73.8213));
    assert.match(masked, /^≈ 18\.46, 73\.82$/);
    const { markers, counts } = buildMarkers({
      records: [
        record({ payload: { householdLocation: masked }, maskedFields: ["householdLocation"], formVersion: 3 }),
        // Masked by the server even though this phone's forms do not say so.
        record({ payload: { householdLocation: "•••" } }),
        record({ formVersion: 3, maskedFields: ["householdLocation"] }),
        record(),
      ],
      catalog: CATALOG,
      user: SUPERVISOR,
      today: TODAY,
      sensitive: deviceSensitiveFields(CATALOG),
      showSensitive: true,
    });
    assert.equal(markers.length, 1);
    assert.equal(counts.maskedByServer, 3);
    // Not even at the rounded point: no marker anywhere near 18.46, 73.82
    // came from a masked row.
    assert.ok(markers.every((m) => !(m.lat === 18.46 && m.lng === 73.82)));
  });

  test("on a worker's phone a sensitive location stays off until they ask", () => {
    const sensitive = deviceSensitiveFields(CATALOG);
    const rows = [record({ formVersion: 3 }), record({ formVersion: 3 }), record()];
    const hidden = buildMarkers({ records: rows, catalog: CATALOG, user: WORKER, today: TODAY, sensitive });
    // The key is sensitive for the form (any version marks it), so all three.
    assert.equal(hidden.markers.length, 0);
    assert.equal(hidden.counts.hiddenOnDevice, 3);

    const shown = buildMarkers({ records: rows, catalog: CATALOG, user: WORKER, today: TODAY, sensitive, showSensitive: true });
    assert.equal(shown.markers.length, 3);
    assert.equal(shown.counts.hiddenOnDevice, 0);
  });
});

describe("initialBounds", () => {
  test("the markers' extent first, then the area's box, then the pack's", () => {
    const markers = [
      { lat: 18.46, lng: 73.82 },
      { lat: 18.47, lng: 73.86 },
    ];
    assert.deepEqual(initialBounds({ markers, bbox: null }), [
      [18.46, 73.82],
      [18.47, 73.86],
    ]);
    const bbox = { west: 73.8, south: 18.44, east: 73.88, north: 18.49 };
    assert.deepEqual(initialBounds({ markers: [], bbox }), [
      [18.44, 73.8],
      [18.49, 73.88],
    ]);
    assert.deepEqual(initialBounds({ markers: [], bbox: null, packBounds: bbox }), [
      [18.44, 73.8],
      [18.49, 73.88],
    ]);
    assert.equal(initialBounds({ markers: [], bbox: null, packBounds: null }), null);
  });
});

describe("no plaintext persistence from the map", () => {
  // Markers are built in memory and handed to Leaflet; nothing in the map's
  // code may write them, or the coordinates they come from, anywhere.
  const SRC = new URL("../src/maps/", import.meta.url);
  const STORAGE = [
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bindexedDB\b/,
    /document\.cookie/,
    /history\.(?:push|replace)State/,
    /location\.hash\s*=/,
    /from\s+["']\.\.\/db\//,
  ];

  for (const name of readdirSync(SRC).filter((file) => /\.jsx?$/.test(file))) {
    test(`maps/${name} touches no storage but the pack cache`, () => {
      const source = readFileSync(new URL(name, SRC), "utf8").replace(/\/\/.*$/gm, "");
      for (const pattern of STORAGE) assert.doesNotMatch(source, pattern, `${name}: ${pattern}`);
    });
  }

  test("the only cache writes are packs, their metadata and the area list", () => {
    const store = readFileSync(new URL("packStore.js", SRC), "utf8");
    const cache = readFileSync(new URL("packCache.js", SRC), "utf8");
    const puts = [...`${store}\n${cache}`.matchAll(/cache\.put\(\s*([^,]+),/g)].map((m) => m[1].trim());
    assert.deepEqual(puts.sort(), ["AREA_DIRECTORY_URL", "packMetaUrl(area.areaId)", "packUrl(area.areaId)"]);
  });
});
