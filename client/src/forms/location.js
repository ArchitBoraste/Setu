// A GPS location as a form answer: { lat, lng, accuracyM, capturedAt }.
//
// Pure functions, no React and no browser globals, so every rule is tested in
// Node. The one component that talks to navigator.geolocation is
// LocationField.jsx, and it passes the browser's answers in here.
//
// WHY THIS WORKS OFFLINE. A phone's GPS receiver listens to satellites; it
// needs no network at all. Asking for high accuracy is what makes the browser
// use it: the low-accuracy answer is a Wi-Fi / cell-tower guess that most
// phones resolve through a network lookup, which fails exactly where field
// workers are. Without a network the first fix can be slower (no assisted
// GPS), which the timeout message says.
//
// WHAT capturedAt IS. The phone's own clock at the fix, as an ISO instant. It
// is shown, labelled as this phone's clock, and never used to order or sync
// anything: phone clocks run fast, slow and sometimes years off, and the sync
// layer only ever trusts the server's time (see lib/time.js).
//
// The server checks the same shape again (server/forms/formRules.js); a client
// test holds the keys and the accuracy bound here to the server's.

export const LOCATION_KEYS = Object.freeze(["lat", "lng", "accuracyM", "capturedAt"]);

// Same bound and reason as the server's MAX_LOCATION_ACCURACY_M: a sanity
// limit that refuses garbage, not a judgement of a fix's quality.
export const MAX_LOCATION_ACCURACY_M = 100_000;

// Above this a fix is recorded, but the worker is told it is rough and how to
// get a better one. A GPS fix outdoors is usually 3–20 m; hundreds of metres
// means the phone fell back to a guess, which can put a household in the next
// village.
export const ROUGH_ACCURACY_M = 100;

const TIMEOUT_MS = 20_000;

export const GEOLOCATION_OPTIONS = Object.freeze({
  enableHighAccuracy: true,
  // Long enough for a fix from a cold receiver under open sky; short enough
  // that a worker indoors is told to move rather than left watching a spinner.
  timeout: TIMEOUT_MS,
  // A fix up to a minute old is the same doorstep for someone on foot, and
  // reusing it answers instantly instead of waking the receiver again.
  maximumAge: 60_000,
});

// Six decimals of a degree is about 11 cm. Receivers report fifteen digits,
// and the rest is noise that would only make two copies of the same fix
// differ in the last place.
const COORDINATE_DECIMALS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isIsoTimestamp(text) {
  if (typeof text !== "string" || !ISO_TIMESTAMP_RE.test(text)) return false;
  const parsed = new Date(text);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === text;
}

/**
 * Why this is not a location the server would accept, in words for the worker
 * at the household, or null. Every structural problem gets one sentence —
 * "capture it again" is the only remedy a worker has for any of them.
 */
export function checkLocation(value) {
  const again = "This location is not valid. Capture it again.";
  if (!isPlainObject(value)) return again;
  const keys = Object.keys(value);
  if (keys.length !== LOCATION_KEYS.length || !LOCATION_KEYS.every((key) => Object.hasOwn(value, key))) {
    return again;
  }
  const { lat, lng, accuracyM, capturedAt } = value;
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) return again;
  if (!isFiniteNumber(lng) || lng < -180 || lng > 180) return again;
  if (!isFiniteNumber(accuracyM) || accuracyM < 0) return again;
  if (accuracyM > MAX_LOCATION_ACCURACY_M) {
    return (
      `This fix is too rough to record (±${formatDistance(accuracyM)}). ` +
      "Move outdoors, away from buildings, and capture again."
    );
  }
  if (!isIsoTimestamp(capturedAt)) return again;
  return null;
}

export function isLocationAnswer(value) {
  return checkLocation(value) === null;
}

/**
 * A browser GeolocationPosition as the answer that is stored.
 *
 * @param {GeolocationPosition} position
 * @param {number} [now]  the device clock, for a position without a usable time
 */
export function toLocationAnswer(position, now = Date.now()) {
  const { latitude, longitude, accuracy } = position.coords;
  // A fix carries the time it was taken, which with maximumAge can be up to a
  // minute before the button was pressed. Some older WebKit builds reported
  // timestamps from a different epoch; anything a day away from the clock is
  // that, not a real fix time, and the clock is the better answer.
  const stamp =
    isFiniteNumber(position.timestamp) && Math.abs(position.timestamp - now) <= DAY_MS
      ? position.timestamp
      : now;
  return {
    lat: roundTo(latitude, COORDINATE_DECIMALS),
    lng: roundTo(longitude, COORDINATE_DECIMALS),
    // Rounded up, never down: the record must not claim a better fix than the
    // phone reported.
    accuracyM: Math.ceil(accuracy),
    capturedAt: new Date(stamp).toISOString(),
  };
}

function formatDistance(metres) {
  if (metres < 1000) return `${Math.round(metres)} m`;
  return `${(metres / 1000).toFixed(1)} km`;
}

/**
 * "18.5204, 73.8567 (±12 m)". Four decimals is about 11 m, which is what a
 * reader can use; the stored answer keeps six.
 */
export function formatLocation(value) {
  if (!isPlainObject(value) || !isFiniteNumber(value.lat) || !isFiniteNumber(value.lng)) {
    return "(location unreadable)";
  }
  const where = `${value.lat.toFixed(4)}, ${value.lng.toFixed(4)}`;
  return isFiniteNumber(value.accuracyM) ? `${where} (±${formatDistance(value.accuracyM)})` : where;
}

export function isRough(value) {
  return isPlainObject(value) && isFiniteNumber(value.accuracyM) && value.accuracyM > ROUGH_ACCURACY_M;
}

/**
 * A plain link to the point on openstreetmap.org. A link rather than a map in
 * the app: tiles would be network requests from every screen that shows a
 * record, and they fail offline. The link costs nothing until someone with a
 * connection chooses to open it.
 *
 * toFixed, not String(): a coordinate near zero would otherwise be written as
 * "1e-7", which the map reads as something else entirely.
 */
export function mapLink(value) {
  const lat = value.lat.toFixed(COORDINATE_DECIMALS);
  const lng = value.lng.toFixed(COORDINATE_DECIMALS);
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=17/${lat}/${lng}`;
}

const pad = (value) => String(value).padStart(2, "0");

/**
 * When the fix was taken, by this phone's clock and in its time zone:
 * "2026-11-11 11:12". The zone is the phone's on purpose — this is the phone's
 * own reading, shown back to the person holding it, and says so on screen.
 */
export function deviceTimeLabel(capturedAt) {
  if (!isIsoTimestamp(capturedAt)) return null;
  const at = new Date(capturedAt);
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}

// GeolocationPositionError codes, from the spec. Named here because the
// browser's own constants live on an object Node does not have.
export const GEOLOCATION_ERROR = { PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 };

/** What to tell a worker when the browser could not give a position. */
export function describeGeolocationError(error) {
  switch (error?.code) {
    case GEOLOCATION_ERROR.PERMISSION_DENIED:
      return (
        "Location is blocked for Setu. Allow location for this site in the browser's " +
        "site settings, then press Capture location again."
      );
    case GEOLOCATION_ERROR.POSITION_UNAVAILABLE:
      return (
        "The phone could not find its position. Check that location (GPS) is switched " +
        "on, move into the open, and try again."
      );
    case GEOLOCATION_ERROR.TIMEOUT:
      return (
        `No GPS fix within ${TIMEOUT_MS / 1000} seconds. Move outdoors or to a window and ` +
        "try again — the first fix without signal can take a minute."
      );
    default:
      return "Could not get the location. Try again.";
  }
}

/**
 * Why this browser cannot be asked for a position at all, or null.
 *
 * The secure-context check comes first and is not folded into "denied":
 * browsers expose navigator.geolocation on plain http but refuse every request
 * with a permission error, and telling a worker to change a permission that is
 * not the problem sends them hunting through settings for nothing.
 *
 * @param {object} env  { isSecureContext, geolocation } from window / navigator
 */
export function geolocationProblem({ isSecureContext, geolocation }) {
  if (isSecureContext === false) {
    return (
      "Location needs a secure connection. Open Setu through its https:// address " +
      "(or, on this computer, through localhost)."
    );
  }
  if (!geolocation || typeof geolocation.getCurrentPosition !== "function") {
    return "This browser cannot share its location, so this question cannot be answered here.";
  }
  return null;
}
