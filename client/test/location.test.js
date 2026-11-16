import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  GEOLOCATION_ERROR,
  GEOLOCATION_OPTIONS,
  LOCATION_KEYS,
  MAX_LOCATION_ACCURACY_M,
  checkLocation,
  describeGeolocationError,
  deviceTimeLabel,
  formatLocation,
  geolocationProblem,
  isLocationAnswer,
  isRough,
  mapLink,
  toLocationAnswer,
} from "../src/forms/location.js";
// The server's rule for the same answer. Imported across workspaces only here,
// as a drift guard: a fix the phone accepts must be one the server accepts.
import {
  LOCATION_KEYS as SERVER_LOCATION_KEYS,
  MAX_LOCATION_ACCURACY_M as SERVER_MAX_ACCURACY_M,
} from "../../server/forms/formRules.js";

const PUNE = { lat: 18.520431, lng: 73.856743, accuracyM: 12, capturedAt: "2026-11-11T05:42:10.123Z" };
const at = (overrides) => ({ ...PUNE, ...overrides });

// A GeolocationPosition as a browser hands it over.
function position({ latitude = 18.5204312345, longitude = 73.8567431999, accuracy = 11.2, timestamp } = {}) {
  return { coords: { latitude, longitude, accuracy }, timestamp };
}

describe("the location rule matches the server's", () => {
  test("same keys and the same accuracy bound", () => {
    assert.deepEqual([...LOCATION_KEYS], [...SERVER_LOCATION_KEYS]);
    assert.equal(MAX_LOCATION_ACCURACY_M, SERVER_MAX_ACCURACY_M);
  });
});

describe("checkLocation", () => {
  test("a fix from the phone is valid", () => {
    assert.equal(checkLocation(PUNE), null);
    assert.equal(isLocationAnswer(PUNE), true);
  });

  test("coordinates are bounded, inclusive at the poles and the antimeridian", () => {
    for (const valid of [at({ lat: -90 }), at({ lat: 90 }), at({ lng: -180 }), at({ lng: 180 })]) {
      assert.equal(checkLocation(valid), null, JSON.stringify(valid));
    }
    for (const bad of [at({ lat: 90.000001 }), at({ lat: -91 }), at({ lng: 180.5 }), at({ lng: -181 })]) {
      assert.match(checkLocation(bad), /Capture it again/, JSON.stringify(bad));
    }
  });

  test("accuracy from 0 to the bound; beyond it the worker is told to move, with the size", () => {
    assert.equal(checkLocation(at({ accuracyM: 0 })), null);
    assert.equal(checkLocation(at({ accuracyM: MAX_LOCATION_ACCURACY_M })), null);
    assert.match(checkLocation(at({ accuracyM: -1 })), /Capture it again/);
    const rough = checkLocation(at({ accuracyM: 150_000 }));
    assert.match(rough, /too rough/);
    assert.match(rough, /150\.0 km/);
  });

  test("numbers only, and finite ones", () => {
    for (const bad of ["18.5", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.notEqual(checkLocation(at({ lat: bad })), null);
      assert.notEqual(checkLocation(at({ accuracyM: bad })), null);
    }
  });

  test("capturedAt exactly as toISOString writes it, and a real instant", () => {
    for (const capturedAt of [
      "2026-11-11T05:42:10Z",
      "2026-11-11T11:12:10.123+05:30",
      "2026-02-30T05:42:10.123Z",
      "2026-11-11",
      1_794_384_130_123,
    ]) {
      assert.notEqual(checkLocation(at({ capturedAt })), null, String(capturedAt));
    }
  });

  test("exactly the four properties", () => {
    const missing = { ...PUNE };
    delete missing.accuracyM;
    assert.notEqual(checkLocation(missing), null);
    assert.notEqual(checkLocation(at({ altitude: 560 })), null);
  });

  test("anything that is not one object is not a location", () => {
    for (const bad of [null, undefined, "", "18.52,73.85", [18.52, 73.85], 18.52]) {
      assert.notEqual(checkLocation(bad), null, JSON.stringify(bad));
      assert.equal(isLocationAnswer(bad), false);
    }
  });
});

describe("toLocationAnswer", () => {
  const NOW = Date.parse("2026-11-11T05:42:40.000Z");

  test("rounds coordinates to six decimals and accuracy UP to whole metres", () => {
    const answer = toLocationAnswer(position({ timestamp: NOW - 30_000 }), NOW);
    assert.deepEqual(answer, {
      lat: 18.520431,
      lng: 73.856743,
      accuracyM: 12,
      capturedAt: "2026-11-11T05:42:10.000Z",
    });
    assert.equal(checkLocation(answer), null);
  });

  test("an exact metre is not rounded up to the next one", () => {
    assert.equal(toLocationAnswer(position({ accuracy: 5, timestamp: NOW }), NOW).accuracyM, 5);
  });

  test("uses the fix's own time, which may be older than the button press", () => {
    const fixedAt = NOW - 59_000;
    assert.equal(
      toLocationAnswer(position({ timestamp: fixedAt }), NOW).capturedAt,
      new Date(fixedAt).toISOString()
    );
  });

  test("falls back to the device clock when the fix has no usable time", () => {
    const expected = new Date(NOW).toISOString();
    for (const timestamp of [undefined, Number.NaN, 0, NOW - 400 * 24 * 3600 * 1000, 8.7e15]) {
      assert.equal(toLocationAnswer(position({ timestamp }), NOW).capturedAt, expected, String(timestamp));
    }
  });

  test("the answer has exactly the keys the server expects", () => {
    assert.deepEqual(Object.keys(toLocationAnswer(position({ timestamp: NOW }), NOW)), [...LOCATION_KEYS]);
  });
});

describe("reading a location", () => {
  test("coordinates to four decimals, accuracy in metres", () => {
    assert.equal(formatLocation(PUNE), "18.5204, 73.8567 (±12 m)");
    assert.equal(formatLocation(at({ lat: -33.8688, lng: 151.2093, accuracyM: 4 })), "-33.8688, 151.2093 (±4 m)");
  });

  test("a rough fix reads in kilometres", () => {
    assert.equal(formatLocation(at({ accuracyM: 2500 })), "18.5204, 73.8567 (±2.5 km)");
  });

  test("something that is not a location says so rather than printing [object Object]", () => {
    assert.equal(formatLocation({ lat: "x" }), "(location unreadable)");
    assert.equal(formatLocation(null), "(location unreadable)");
  });

  test("a fix worse than 100 m is rough; 100 m is not", () => {
    assert.equal(isRough(at({ accuracyM: 100 })), false);
    assert.equal(isRough(at({ accuracyM: 101 })), true);
  });

  test("the map link is a plain OpenStreetMap URL with a marker at the point", () => {
    assert.equal(
      mapLink(PUNE),
      "https://www.openstreetmap.org/?mlat=18.520431&mlon=73.856743#map=17/18.520431/73.856743"
    );
  });

  test("a coordinate near zero is written as a decimal, never in exponent form", () => {
    const link = mapLink(at({ lat: 0.0000001, lng: -0.000002 }));
    assert.doesNotMatch(link, /e-/);
    assert.match(link, /mlat=0\.000000&mlon=-0\.000002/);
  });

  test("the capture time is shown in this phone's own time zone, to the minute", () => {
    const capturedAt = "2026-11-11T05:42:10.123Z";
    const local = new Date(capturedAt);
    const pad = (n) => String(n).padStart(2, "0");
    assert.equal(
      deviceTimeLabel(capturedAt),
      `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())} ` +
        `${pad(local.getHours())}:${pad(local.getMinutes())}`
    );
    assert.equal(deviceTimeLabel("not a time"), null);
  });
});

describe("asking the browser", () => {
  test("high accuracy, a 20 second timeout and fixes up to a minute old", () => {
    assert.deepEqual({ ...GEOLOCATION_OPTIONS }, { enableHighAccuracy: true, timeout: 20_000, maximumAge: 60_000 });
  });

  test("each failure gets its own advice", () => {
    const denied = describeGeolocationError({ code: GEOLOCATION_ERROR.PERMISSION_DENIED });
    const unavailable = describeGeolocationError({ code: GEOLOCATION_ERROR.POSITION_UNAVAILABLE });
    const timeout = describeGeolocationError({ code: GEOLOCATION_ERROR.TIMEOUT });
    assert.match(denied, /blocked/);
    assert.match(denied, /site settings/);
    assert.match(unavailable, /GPS\) is switched on/);
    assert.match(timeout, /20 seconds/);
    assert.equal(new Set([denied, unavailable, timeout]).size, 3);
    assert.match(describeGeolocationError({ code: 99 }), /Try again/);
    assert.match(describeGeolocationError(undefined), /Try again/);
  });

  test("an insecure page is told it needs https, not that permission is denied", () => {
    const geolocation = { getCurrentPosition() {} };
    const problem = geolocationProblem({ isSecureContext: false, geolocation });
    assert.match(problem, /secure connection/);
    assert.doesNotMatch(problem, /blocked|permission/i);
  });

  test("a browser with no geolocation says it cannot answer", () => {
    assert.match(geolocationProblem({ isSecureContext: true, geolocation: undefined }), /cannot share/);
    assert.match(geolocationProblem({ isSecureContext: true, geolocation: {} }), /cannot share/);
  });

  test("a secure page with geolocation may ask", () => {
    assert.equal(geolocationProblem({ isSecureContext: true, geolocation: { getCurrentPosition() {} } }), null);
  });
});
