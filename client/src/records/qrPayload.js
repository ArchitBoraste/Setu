import { isShortCode } from "./shortCode.js";

// What a household card's QR code says: "SETU:K7QM-00042". Nothing else.
//
// Only the short code, behind a prefix that says whose card it is. No URL: a
// URL would send a phone's ordinary camera app to a web address, online, and
// make a printed card depend on that address never changing. No name, no
// phone number, no record id: a card is pinned to a door and photographed by
// anyone, and the code alone means nothing without a phone that holds the
// record (and the record is only on phones in its area).
//
// The text is all upper case, digits, ":" and "-", which is QR's alphanumeric
// mode: a small, coarse symbol that a low-end phone camera reads from a
// smudged card.
//
// Pure, no browser globals: client/test/qrPayload.test.js.

export const QR_PREFIX = "SETU:";

// The longest a valid payload can be: the prefix, a 4-character prefix, a
// dash and a 15-digit counter. Anything longer is refused before any regex.
export const MAX_QR_PAYLOAD_LENGTH = QR_PREFIX.length + 4 + 1 + 15;

/** The payload for a record's short code, or null when it has no valid one yet. */
export function buildQrPayload(shortCode) {
  return isShortCode(shortCode) ? `${QR_PREFIX}${shortCode}` : null;
}

/**
 * A scanned QR's text as a short code, or null when it is not a Setu card.
 *
 * Strict on purpose. The search box forgives typing (readCodeQuery); a
 * scanner reads exactly what was printed, and our cards print exactly one
 * spelling. So lower case, spaces, a missing dash, a URL around the code or
 * anything after it are refused: they are some other QR code, and opening a
 * record because a poster's QR contained "K7QM00042" somewhere would be worse
 * than saying "not a Setu card".
 */
export function parseQrPayload(text) {
  if (typeof text !== "string") return null;
  if (text.length > MAX_QR_PAYLOAD_LENGTH || !text.startsWith(QR_PREFIX)) return null;
  const code = text.slice(QR_PREFIX.length);
  return isShortCode(code) ? code : null;
}
