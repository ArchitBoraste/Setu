// Its own module, with no database import, so the key code
// (crypto/keyring.js) can mint key ids without pulling Dexie in.

/**
 * crypto.randomUUID() only exists in a secure context (https or localhost),
 * and in browsers newer than some field phones run. The app now needs a
 * secure context anyway (encrypted storage, crypto/cipher.js), so the
 * fallback is for older browsers: a v4 UUID built from getRandomValues is just
 * as collision-safe.
 */
export function newUuid() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
