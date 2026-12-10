// THE ONLY FILE IN client/src THAT TOUCHES WEBCRYPTO.
//
// Everything Setu encrypts on a phone goes through here: deriving keys from a
// password, wrapping and unwrapping the data key (DEK), and sealing and opening
// individual stored fields. Keeping it in one place keeps the choices in one
// place too — algorithm, IV size, envelope format, KDF cost — and lets one test
// file hold all of them.
//
// THREAT MODEL. This protects household data on a lost or stolen phone, or a
// copied browser profile: what is on disk is ciphertext, and the key to it
// exists only in memory, only while the app is unlocked. It does NOT protect
// against someone using an unlocked app, or against XSS or malware running in
// the page — both see what the app sees.
//
// crypto.subtle exists only in a secure context (HTTPS or localhost). Over
// plain http on a LAN address it is undefined, and nothing here can work; the
// app refuses to sign in or capture there (see hasWebCrypto and App.jsx)
// rather than store anything in the clear.

// PBKDF2-SHA-256 at OWASP's 2023 figure. Run once per sign-in or unlock; the
// two keys a password is needed for are then split off it with HKDF.
export const PBKDF2_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

// The one stored shape: { v: 1, iv, ct }. iv and ct are base64; ct includes the
// GCM tag. A fresh random IV for every write.
export const ENVELOPE_VERSION = 1;

// HKDF info strings. Distinct, so the verifier stored on the phone and the key
// that wraps the DEK are independent outputs: knowing one says nothing about
// the other, and the verifier cannot unwrap anything.
const INFO_WRAP = "setu/v1/dek-wrapping-key";
const INFO_VERIFIER = "setu/v1/offline-verifier";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class CryptoUnavailableError extends Error {
  constructor() {
    super("This app needs a secure connection (HTTPS or localhost).");
    this.name = "CryptoUnavailableError";
  }
}

/** Whether this page can encrypt at all: false over plain http on a LAN. */
export function hasWebCrypto() {
  return Boolean(globalThis.crypto?.subtle && typeof globalThis.crypto.getRandomValues === "function");
}

function subtle() {
  if (!hasWebCrypto()) throw new CryptoUnavailableError();
  return globalThis.crypto.subtle;
}

export function randomBytes(length) {
  if (!hasWebCrypto()) throw new CryptoUnavailableError();
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

// ---------------------------------------------------------------------------
// base64, chunked so a large payload does not overflow the argument list
// ---------------------------------------------------------------------------

export function toBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (let i = 0; i < view.length; i += 0x8000) {
    text += String.fromCharCode.apply(null, view.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

export function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function newSalt() {
  return toBase64(randomBytes(SALT_BYTES));
}

// ---------------------------------------------------------------------------
// Password -> wrapping key + offline verifier
// ---------------------------------------------------------------------------

/**
 * One PBKDF2 run, split by HKDF into:
 *   wrappingKey  AES-GCM, non-extractable: wraps and unwraps the DEK
 *   verifier     32 bytes as base64: stored, and compared on offline sign-in
 *
 * HKDF with different info strings makes the two independent. The verifier is
 * what a stolen phone holds, and it neither is nor leads to the wrapping key.
 */
export async function deriveFromPassword(password, salt, iterations = PBKDF2_ITERATIONS) {
  const s = subtle();
  const passwordKey = await s.importKey("raw", encoder.encode(String(password)), "PBKDF2", false, ["deriveBits"]);
  const stretched = await s.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromBase64(salt), iterations },
    passwordKey,
    KEY_BYTES * 8
  );
  const base = await s.importKey("raw", stretched, "HKDF", false, ["deriveKey", "deriveBits"]);
  new Uint8Array(stretched).fill(0);

  const hkdf = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) });
  const wrappingKey = await s.deriveKey(hkdf(INFO_WRAP), base, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const verifier = toBase64(await s.deriveBits(hkdf(INFO_VERIFIER), base, KEY_BYTES * 8));
  return { wrappingKey, verifier };
}

/** Constant-time comparison of two verifiers (base64 strings). */
export function verifiersMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** 32 random bytes for a new DEK. The caller zeroes them once wrapped and imported. */
export function newDataKeyBytes() {
  return randomBytes(KEY_BYTES);
}

/**
 * The DEK as the app holds it: AES-GCM, NON-EXTRACTABLE. Held in memory only
 * (crypto/keySession.js), never written anywhere — not even as a CryptoKey in
 * IndexedDB, which the browser would still put on disk.
 */
export function importDataKey(raw) {
  return subtle().importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** The server's per-user recovery key (base64), non-extractable. */
export function importRecoveryKey(base64) {
  const raw = fromBase64(base64);
  if (raw.length !== KEY_BYTES) throw new Error("Recovery key has the wrong length");
  return subtle().importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

export function isEnvelope(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.v === ENVELOPE_VERSION &&
    typeof value.iv === "string" &&
    typeof value.ct === "string"
  );
}

async function sealBytes(key, bytes, aad) {
  const iv = randomBytes(IV_BYTES);
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, bytes);
  return { v: ENVELOPE_VERSION, iv: toBase64(iv), ct: toBase64(ct) };
}

async function openBytes(key, envelope, aad) {
  if (!isEnvelope(envelope)) throw new Error("Not an encrypted value");
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: encoder.encode(aad) },
    key,
    fromBase64(envelope.ct)
  );
  return new Uint8Array(plain);
}

/** Wraps raw key bytes (a DEK) under a wrapping or recovery key. */
export function wrapKeyBytes(raw, wrappingKey, aad) {
  return sealBytes(wrappingKey, raw, aad);
}

/** The raw key bytes, or throws: wrong password, wrong recovery key, wrong aad. */
export function unwrapKeyBytes(envelope, wrappingKey, aad) {
  return openBytes(wrappingKey, envelope, aad);
}

/**
 * Encrypts any JSON value. `aad` names where the ciphertext belongs (record id
 * and field name), so one copied into another record or field fails to open.
 */
export function seal(key, value, aad) {
  return sealBytes(key, encoder.encode(JSON.stringify(value)), aad);
}

/** The JSON value back, or throws if the key, the aad or the bytes are wrong. */
export async function open(key, envelope, aad) {
  return JSON.parse(decoder.decode(await openBytes(key, envelope, aad)));
}

// ---------------------------------------------------------------------------
// Binary envelopes, for photos
// ---------------------------------------------------------------------------
//
// { v: 1, iv, bin }: the same AES-GCM with a fresh IV and the same additional
// data rule as a field, but the ciphertext kept as an ArrayBuffer, which
// IndexedDB stores as bytes. base64 would make a 400 KB photo 533 KB, and
// JSON-encoding the bytes first (seal) would make it several times that.

export function isBinaryEnvelope(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.v === ENVELOPE_VERSION &&
    typeof value.iv === "string" &&
    value.bin instanceof ArrayBuffer
  );
}

/** Encrypts raw bytes. `aad` names the photo and which of its files this is. */
export async function sealBinary(key, bytes, aad) {
  const iv = randomBytes(IV_BYTES);
  const bin = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, bytes);
  return { v: ENVELOPE_VERSION, iv: toBase64(iv), bin };
}

/** The bytes back, or throws if the key, the aad or the ciphertext are wrong. */
export async function openBinary(key, envelope, aad) {
  if (!isBinaryEnvelope(envelope)) throw new Error("Not an encrypted photo");
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv: fromBase64(envelope.iv), additionalData: encoder.encode(aad) },
    key,
    envelope.bin
  );
  return new Uint8Array(plain);
}

/**
 * SHA-256 of some bytes, lower-case hex. A photo upload declares the hash of
 * each file and of each chunk, and the server checks both. Here because it is
 * crypto.subtle; lib/sha256.js is the synchronous one for short text.
 */
export async function digestHex(bytes) {
  const digest = new Uint8Array(await subtle().digest("SHA-256", bytes));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}
