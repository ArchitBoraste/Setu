import { describe, test } from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import { Buffer } from "node:buffer";
import {
  PBKDF2_ITERATIONS,
  deriveFromPassword,
  fromBase64,
  importDataKey,
  isEnvelope,
  newDataKeyBytes,
  newSalt,
  open,
  seal,
  toBase64,
  unwrapKeyBytes,
  verifiersMatch,
  wrapKeyBytes,
} from "../src/crypto/cipher.js";
import { WrongPasswordError, createKeyFromLegacy, establishOnlineKey, unlockWithPassword } from "../src/crypto/keyring.js";

// The one module that touches WebCrypto: envelope format, AAD binding, the
// password KDF and the separation of verifier and wrapping key. Node's
// globalThis.crypto.subtle is the same WebCrypto the browser has.

const USER = "44444444-4444-4444-8444-444444444444";

async function freshKey() {
  return importDataKey(newDataKeyBytes());
}

describe("seal / open", () => {
  test("round trip of household answers, Devanagari included", async () => {
    const key = await freshKey();
    const value = { head_name: "सुनीता पाटील", phone: "9876543210", members: 5, visited: true, note: null };
    const envelope = await seal(key, value, "setu:records:r1:payload");
    assert.deepEqual(Object.keys(envelope).sort(), ["ct", "iv", "v"]);
    assert.equal(envelope.v, 1);
    assert.equal(fromBase64(envelope.iv).length, 12);
    assert.ok(isEnvelope(envelope));
    assert.deepEqual(await open(key, envelope, "setu:records:r1:payload"), value);
  });

  test("a fresh IV for every write: the same value never seals the same way twice", async () => {
    const key = await freshKey();
    const a = await seal(key, "Sunita Patil", "setu:records:r1:payload");
    const b = await seal(key, "Sunita Patil", "setu:records:r1:payload");
    assert.notEqual(a.iv, b.iv);
    assert.notEqual(a.ct, b.ct);
  });

  test("AAD: a ciphertext copied into another record or another field does not open", async () => {
    const key = await freshKey();
    const envelope = await seal(key, { head_name: "Sunita Patil" }, "setu:records:r1:payload");
    await assert.rejects(open(key, envelope, "setu:records:r2:payload"));
    await assert.rejects(open(key, envelope, "setu:records:r1:serverConflict"));
    await assert.rejects(open(key, envelope, "setu:reviews:r1:remarks"));
  });

  test("another key, or a flipped byte, does not open", async () => {
    const key = await freshKey();
    const envelope = await seal(key, "Sunita Patil", "a");
    await assert.rejects(open(await freshKey(), envelope, "a"));
    const bytes = fromBase64(envelope.ct);
    bytes[0] ^= 1;
    await assert.rejects(open(key, { ...envelope, ct: toBase64(bytes) }, "a"));
  });

  test("the data key cannot be exported", async () => {
    const key = await freshKey();
    assert.equal(key.extractable, false);
    await assert.rejects(globalThis.crypto.subtle.exportKey("raw", key));
  });

  test("base64 survives a payload larger than one chunk", () => {
    const bytes = nodeCrypto.randomBytes(200_000);
    assert.deepEqual(Buffer.from(fromBase64(toBase64(new Uint8Array(bytes)))), bytes);
  });
});

describe("password -> wrapping key and verifier", () => {
  test("600,000 iterations of PBKDF2-SHA-256 and a 16-byte salt", () => {
    assert.equal(PBKDF2_ITERATIONS, 600_000);
    assert.equal(fromBase64(newSalt()).length, 16);
  });

  test("the verifier is HKDF output, independent of the wrapping key, and cannot unwrap the DEK", async () => {
    const salt = newSalt();
    const iterations = 1000; // the derivation is the same at any cost; kept quick here
    const { wrappingKey, verifier } = await deriveFromPassword("correct horse", salt, iterations);

    // Recomputed with Node's own crypto: PBKDF2, then HKDF with the two info
    // strings. The stored verifier is the second, never the PBKDF2 output.
    const stretched = nodeCrypto.pbkdf2Sync("correct horse", Buffer.from(salt, "base64"), iterations, 32, "sha256");
    const hkdf = (info) => Buffer.from(nodeCrypto.hkdfSync("sha256", stretched, Buffer.alloc(0), info, 32));
    const expectedVerifier = hkdf("setu/v1/offline-verifier");
    const wrapBytes = hkdf("setu/v1/dek-wrapping-key");
    assert.equal(verifier, expectedVerifier.toString("base64"));
    assert.notDeepEqual(expectedVerifier, wrapBytes);
    assert.notDeepEqual(expectedVerifier, stretched);

    // The wrapping key is not exportable, and the verifier used as a key
    // opens nothing it wrapped.
    assert.equal(wrappingKey.extractable, false);
    const raw = newDataKeyBytes();
    const wrapped = await wrapKeyBytes(raw, wrappingKey, "aad");
    const verifierAsKey = await importDataKey(fromBase64(verifier));
    await assert.rejects(unwrapKeyBytes(wrapped, verifierAsKey, "aad"));
    assert.deepEqual(await unwrapKeyBytes(wrapped, wrappingKey, "aad"), raw);
  });

  test("verifiersMatch compares whole strings only", () => {
    assert.equal(verifiersMatch("abc=", "abc="), true);
    assert.equal(verifiersMatch("abc=", "abd="), false);
    assert.equal(verifiersMatch("abc=", "abc"), false);
    assert.equal(verifiersMatch(undefined, "abc"), false);
  });
});

describe("keyring", () => {
  test("wrong password is refused by the verifier; the right one unwraps the DEK", async () => {
    const created = await createKeyFromLegacy({ userId: USER, password: "correct horse" });
    const authRow = { userId: USER, ...created.authFields };

    await assert.rejects(unlockWithPassword({ authRow, password: "wrong horse" }), WrongPasswordError);

    const unlocked = await unlockWithPassword({ authRow, password: "correct horse" });
    assert.equal(unlocked.keyId, created.keyId);
    const envelope = await seal(created.key, "Sunita Patil", "x");
    assert.equal(await open(unlocked.key, envelope, "x"), "Sunita Patil");
  });

  test("after a reset, the recovery key opens the same DEK and the new password wraps it", async () => {
    const recoveryKey = nodeCrypto.randomBytes(32).toString("base64");
    const first = await establishOnlineKey({ userId: USER, password: "old password", recoveryKey, previousAuth: null, keyringRow: null });
    assert.equal(first.outcome, "new");
    const previousAuth = { userId: USER, ...first.authFields };
    const envelope = await seal(first.key, "Sunita Patil", "x");

    const second = await establishOnlineKey({
      userId: USER,
      password: "new password",
      recoveryKey,
      previousAuth,
      keyringRow: first.keyringRow,
    });
    assert.equal(second.outcome, "recovered");
    assert.equal(second.keyId, first.keyId);
    assert.equal(await open(second.key, envelope, "x"), "Sunita Patil");

    // The old password no longer unlocks; the new one does.
    const authRow = { userId: USER, ...second.authFields };
    await assert.rejects(unlockWithPassword({ authRow, password: "old password" }), WrongPasswordError);
    assert.equal((await unlockWithPassword({ authRow, password: "new password" })).keyId, first.keyId);
  });

  test("without the recovery key a changed password cannot open the old DEK: a new one replaces it", async () => {
    const recoveryKey = nodeCrypto.randomBytes(32).toString("base64");
    const first = await establishOnlineKey({ userId: USER, password: "old", recoveryKey, previousAuth: null, keyringRow: null });
    const second = await establishOnlineKey({
      userId: USER,
      password: "new",
      recoveryKey: nodeCrypto.randomBytes(32).toString("base64"), // not this user's
      previousAuth: { userId: USER, ...first.authFields },
      keyringRow: first.keyringRow,
    });
    assert.equal(second.outcome, "replaced");
    assert.notEqual(second.keyId, first.keyId);
  });

  test("the same password at the next online sign-in keeps the key and the salt", async () => {
    const recoveryKey = nodeCrypto.randomBytes(32).toString("base64");
    const first = await establishOnlineKey({ userId: USER, password: "pw", recoveryKey, previousAuth: null, keyringRow: null });
    const again = await establishOnlineKey({
      userId: USER,
      password: "pw",
      recoveryKey,
      previousAuth: { userId: USER, ...first.authFields },
      keyringRow: first.keyringRow,
    });
    assert.equal(again.outcome, "unchanged");
    assert.equal(again.keyId, first.keyId);
    assert.equal(again.authFields.kdf.salt, first.authFields.kdf.salt);
  });
});
