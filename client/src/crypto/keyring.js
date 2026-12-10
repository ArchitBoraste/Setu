import {
  PBKDF2_ITERATIONS,
  deriveFromPassword,
  importDataKey,
  importRecoveryKey,
  newDataKeyBytes,
  newSalt,
  unwrapKeyBytes,
  verifiersMatch,
  wrapKeyBytes,
} from "./cipher.js";
import { newUuid } from "../lib/uuid.js";

// How a user's data key (DEK) is made, found again and re-wrapped. Pure
// decisions over the rows the caller hands in; authService.js reads and writes
// them.
//
// KEY SCOPE: ONE DEK PER USER PER INSTALL. A phone can be shared, and records
// from several users sit side by side in one IndexedDB. Each row says which key
// sealed it (`sealedWith`, a random key id, nothing personal), and a user opens
// only rows sealed with theirs. See CLAUDE.md, "Encrypted local storage".
//
// The DEK is stored only wrapped, in two ways:
//
//   password  in authCache (wrappedDek), with the PBKDF2 salt and the offline
//             verifier. authCache holds one row, the user signed in now, so
//             this wrapping exists only for them: the next person's online
//             sign-in replaces it. Like the old bcrypt hash, it is a thing a
//             thief could guess passwords against, and the one-row rule keeps
//             that to one person per phone.
//   recovery  in keyring (recoveryWrapped), one row per user per install,
//             under the per-user recovery key the server sends with each
//             online sign-in. Nothing on the phone can open it, so keeping it
//             for every user who has used the phone exposes nobody. It is how a
//             phone gets its data back after an admin resets a password, and
//             how a worker gets their own rows back after a colleague used the
//             phone.

export class WrongPasswordError extends Error {
  constructor() {
    super("Incorrect phone number or password.");
    this.name = "WrongPasswordError";
  }
}

// Bound to the user and the key id, so a wrapped DEK copied onto another user's
// row, or into the other slot, does not open.
const passwordAad = (userId, keyId) => `setu:dek:password:v1:${userId}:${keyId}`;
const recoveryAad = (userId, keyId) => `setu:dek:recovery:v1:${userId}:${keyId}`;

async function tryUnwrap(envelope, key, aad) {
  if (!envelope || !key) return null;
  try {
    return await unwrapKeyBytes(envelope, key, aad);
  } catch {
    return null;
  }
}

/**
 * At an ONLINE sign-in: find this user's DEK on this phone, or make one, and
 * wrap it under the password just accepted by the server and under the
 * recovery key it sent.
 *
 * PBKDF2 runs once. The salt is kept across sign-ins of the same user on the
 * same phone (a salt only has to differ between users and installs), so the
 * derivation that checks the old password wrapping is also the one that makes
 * the new one, whether or not the password changed.
 *
 * Finding the DEK, in order:
 *   1. the password wrapping in authCache, when it is this user's and the
 *      password is unchanged
 *   2. the recovery wrapping in keyring — the path after a password reset,
 *      and after another user signed in online on this phone
 *   3. neither: a new DEK. `outcome` is "replaced" when this user had one here
 *      that could not be opened: rows sealed with it are unreadable from now
 *      on (synced ones come back with the next pull; unsent ones are lost)
 *
 * @returns {{ keyId, key, authFields, keyringRow, outcome }}
 *   authFields  kdf, offlineVerifier, keyId, wrappedDek for the authCache row
 *   keyringRow  { userId, keyId, recoveryWrapped } for keyring
 *   outcome     "unchanged" | "recovered" | "new" | "replaced"
 */
export async function establishOnlineKey({ userId, password, recoveryKey, previousAuth, keyringRow }) {
  const sameUser = previousAuth?.userId === userId;
  const salt = sameUser && previousAuth.kdf?.salt ? previousAuth.kdf.salt : newSalt();
  const iterations = PBKDF2_ITERATIONS;
  const { wrappingKey, verifier } = await deriveFromPassword(password, salt, iterations);
  const recovery = recoveryKey ? await importRecoveryKey(recoveryKey) : null;

  let raw = null;
  let keyId = null;
  let outcome = "new";

  if (sameUser && previousAuth.wrappedDek && previousAuth.keyId && previousAuth.kdf?.iterations === iterations) {
    raw = await tryUnwrap(previousAuth.wrappedDek, wrappingKey, passwordAad(userId, previousAuth.keyId));
    if (raw) {
      keyId = previousAuth.keyId;
      outcome = "unchanged";
    }
  }

  if (!raw && keyringRow?.recoveryWrapped && keyringRow.keyId) {
    raw = await tryUnwrap(keyringRow.recoveryWrapped, recovery, recoveryAad(userId, keyringRow.keyId));
    if (raw) {
      keyId = keyringRow.keyId;
      outcome = "recovered";
    }
  }

  if (!raw) {
    const hadKey = Boolean(keyringRow?.keyId || (sameUser && previousAuth.wrappedDek));
    raw = newDataKeyBytes();
    keyId = newUuid();
    outcome = hadKey ? "replaced" : "new";
  }

  try {
    const wrappedDek = await wrapKeyBytes(raw, wrappingKey, passwordAad(userId, keyId));
    // Without a recovery key (a server from before them) the old recovery
    // wrapping is kept if it is for this same DEK; otherwise there is none
    // until the next online sign-in brings one.
    const recoveryWrapped = recovery
      ? await wrapKeyBytes(raw, recovery, recoveryAad(userId, keyId))
      : keyringRow?.keyId === keyId
        ? keyringRow.recoveryWrapped
        : null;
    const key = await importDataKey(raw);

    return {
      keyId,
      key,
      outcome,
      authFields: { kdf: { salt, iterations }, offlineVerifier: verifier, keyId, wrappedDek },
      keyringRow: { userId, keyId, recoveryWrapped },
    };
  } finally {
    // The raw bytes existed only to be wrapped and imported.
    raw.fill(0);
  }
}

/**
 * At an offline sign-in or an Unlock: checks the password against the stored
 * verifier and unwraps the DEK. Throws WrongPasswordError on a wrong password.
 */
export async function unlockWithPassword({ authRow, password }) {
  if (!authRow?.offlineVerifier || !authRow.kdf?.salt || !authRow.wrappedDek || !authRow.keyId) {
    throw new Error("No key on this phone for this user");
  }
  const { wrappingKey, verifier } = await deriveFromPassword(password, authRow.kdf.salt, authRow.kdf.iterations);
  if (!verifiersMatch(verifier, authRow.offlineVerifier)) throw new WrongPasswordError();

  const raw = await tryUnwrap(authRow.wrappedDek, wrappingKey, passwordAad(authRow.userId, authRow.keyId));
  // The verifier matched, so the password is right and the wrapping is
  // damaged. Not a wrong password: do not count it against the lockout.
  if (!raw) throw new Error("The key stored on this phone could not be opened");
  try {
    return { keyId: authRow.keyId, key: await importDataKey(raw) };
  } finally {
    raw.fill(0);
  }
}

/**
 * The first unlock of a row from before encrypted storage (a bcrypt
 * offlineHash, no DEK), once the caller has checked the password against that
 * hash: a new DEK, wrapped under the password, with the new verifier. There is
 * no recovery wrapping yet — no server answered — so the next online sign-in
 * adds it.
 */
export async function createKeyFromLegacy({ userId, password }) {
  const salt = newSalt();
  const { wrappingKey, verifier } = await deriveFromPassword(password, salt, PBKDF2_ITERATIONS);
  const raw = newDataKeyBytes();
  const keyId = newUuid();
  try {
    const wrappedDek = await wrapKeyBytes(raw, wrappingKey, passwordAad(userId, keyId));
    return {
      keyId,
      key: await importDataKey(raw),
      authFields: { kdf: { salt, iterations: PBKDF2_ITERATIONS }, offlineVerifier: verifier, keyId, wrappedDek },
      keyringRow: { userId, keyId, recoveryWrapped: null },
    };
  } finally {
    raw.fill(0);
  }
}
