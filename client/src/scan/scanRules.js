import { parseQrPayload } from "../records/qrPayload.js";

// What a scan means, decided over the records already on screen.
//
// Pure, no browser globals: client/test/scanRules.test.js. The camera and the
// decoders are ScanScreen.jsx's business; this only reads their text.
//
// The list passed in is the worker's own list (recordService.listRecords):
// already filtered to what this user may see on this phone, and opened. So a
// record that is on the phone but outside the user's scope is "not on this
// phone" here, as it is in the search box: whether it exists is none of this
// user's business.

export const SCAN_OUTCOME = Object.freeze({
  OPEN: "open",
  NOT_ON_PHONE: "not_on_phone",
  INVALID: "invalid",
});

export const SCAN_MESSAGES = Object.freeze({
  [SCAN_OUTCOME.NOT_ON_PHONE]: "Not on this phone: not in your area, or not synced yet",
  [SCAN_OUTCOME.INVALID]: "This is not a Setu household card.",
});

/**
 * @param {string} text      what the decoder read
 * @param {Array}  records   the user's visible rows
 * @returns {{ kind: string, code?: string, record?: object, message?: string }}
 */
export function scanOutcome(text, records) {
  const code = parseQrPayload(text);
  if (!code) return { kind: SCAN_OUTCOME.INVALID, message: SCAN_MESSAGES[SCAN_OUTCOME.INVALID] };
  return lookupCode(code, records);
}

/** A canonical short code against the user's visible rows. */
export function lookupCode(code, records) {
  const record = (records ?? []).find((row) => row.shortCode === code) ?? null;
  if (!record) {
    return { kind: SCAN_OUTCOME.NOT_ON_PHONE, code, message: SCAN_MESSAGES[SCAN_OUTCOME.NOT_ON_PHONE] };
  }
  return { kind: SCAN_OUTCOME.OPEN, code, record };
}

/**
 * Whether this browser has a native QR detector, so the fallback decoder never
 * has to be downloaded. Android Chrome has one; iPhones and desktop Windows
 * Chrome do not.
 *
 * @param {object} scope  globalThis, or a stand-in in tests
 */
export async function hasNativeQrDetector(scope = globalThis) {
  const Detector = scope?.BarcodeDetector;
  if (typeof Detector !== "function") return false;
  try {
    const formats = await Detector.getSupportedFormats();
    return Array.isArray(formats) && formats.includes("qr_code");
  } catch {
    return false;
  }
}
