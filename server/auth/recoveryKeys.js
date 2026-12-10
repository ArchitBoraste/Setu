import crypto from "crypto";

// Per-user recovery keys: how a phone gets its household data back after an
// admin resets the worker's password.
//
// The phone keeps its data key (DEK) wrapped twice: under a key derived from
// the worker's password, and under this per-user recovery key. A reset makes
// the first wrapping useless (nobody knows the old password any more, or the
// person who does should not), so the worker signs in ONLINE with the new
// password, the server answers with the recovery key, the phone unwraps its DEK
// with it and wraps it again under the new password. Nothing is re-encrypted.
//
// The recovery key is 32 random bytes, made the first time it is needed and
// never changed: changing it would strand every phone still holding a DEK
// wrapped under the old one. It is stored encrypted under RECOVERY_MASTER_KEY,
// so a copy of the database alone does not open any phone.
//
// It leaves the server in exactly one place: the answer to a successful online
// sign-in by an ACTIVE user. A deactivated user gets no recovery key, so a
// phone whose password wrapping they can no longer use stays locked.

export const RECOVERY_KEY_BYTES = 32;
const MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;
const FORMAT = "v1";

// Binds a stored ciphertext to its user, so a row's recovery key copied onto
// another user's row does not decrypt.
const aadFor = (userId) => Buffer.from(`setu:recovery-key:v1:${userId}`, "utf8");

/**
 * RECOVERY_MASTER_KEY as 32 bytes, or null if it is not 32 bytes of base64
 * (or 64 hex digits). Whitespace around it is ignored.
 */
export function parseMasterKey(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
  const bytes = Buffer.from(trimmed, "base64");
  return bytes.length === MASTER_KEY_BYTES ? bytes : null;
}

/**
 * A development stand-in for RECOVERY_MASTER_KEY, derived from JWT_SECRET so
 * it stays the same across restarts (a random one would make every stored
 * recovery key unreadable after the next restart, and every phone
 * unrecoverable). Never used in production: config/env.js refuses to boot
 * there without the real variable.
 */
export function developmentMasterKey(jwtSecret) {
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(String(jwtSecret), "utf8"), Buffer.alloc(0), "setu dev recovery master key", MASTER_KEY_BYTES)
  );
}

/** Encrypts a recovery key for storage in users.recovery_key_enc. */
export function sealRecoveryKey(masterKey, userId, rawKey) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(aadFor(userId));
  const ct = Buffer.concat([cipher.update(rawKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [FORMAT, iv.toString("base64"), ct.toString("base64"), tag.toString("base64")].join(":");
}

/** The raw recovery key, or throws if the stored text is not one for this user. */
export function openRecoveryKey(masterKey, userId, stored) {
  const parts = typeof stored === "string" ? stored.split(":") : [];
  if (parts.length !== 4 || parts[0] !== FORMAT) throw new Error("Unreadable recovery key");
  const [, iv, ct, tag] = parts.map((part, i) => (i === 0 ? part : Buffer.from(part, "base64")));
  const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
  decipher.setAAD(aadFor(userId));
  decipher.setAuthTag(tag);
  const raw = Buffer.concat([decipher.update(ct), decipher.final()]);
  if (raw.length !== RECOVERY_KEY_BYTES) throw new Error("Unreadable recovery key");
  return raw;
}

// Same rule as liveRoleRefusal: anything but a clear "active" is not active.
function isActiveAccount(user) {
  return Boolean(user) && (user.isActive === 1 || user.isActive === true);
}

/**
 * The recovery key to send with a successful online sign-in, as base64, or
 * null for an account that is not active.
 *
 * The login route only calls this after it has accepted the password and the
 * account, so the check here is a second line: whoever calls it, an inactive
 * account never gets a key, and nothing is read or written for one.
 *
 * Made on first use. Two sign-ins racing to make it both run the guarded
 * UPDATE; one wins, and the loser reads the winner's back, so a user never has
 * two recovery keys handed out.
 */
export async function recoveryKeyFor(db, masterKey, user) {
  if (!isActiveAccount(user)) return null;

  const read = async () => {
    const [[row]] = await db.query(
      `SELECT recovery_key_enc AS recoveryKeyEnc FROM users WHERE id = ?`,
      [user.id]
    );
    return row?.recoveryKeyEnc ?? null;
  };

  let stored = await read();
  if (stored === null) {
    const candidate = sealRecoveryKey(masterKey, user.id, crypto.randomBytes(RECOVERY_KEY_BYTES));
    await db.query(
      `UPDATE users SET recovery_key_enc = ? WHERE id = ? AND recovery_key_enc IS NULL`,
      [candidate, user.id]
    );
    stored = await read();
  }
  if (stored === null) throw new Error("Recovery key was not stored");

  return openRecoveryKey(masterKey, user.id, stored).toString("base64");
}
