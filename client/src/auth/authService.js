import bcrypt from "bcryptjs";
import { db, getAuthRow } from "../db/index.js";
import { apiFetch, ApiError, NetworkError } from "../lib/api.js";
import { normalisePhoneInput } from "../lib/phone.js";
import { ensurePersistentStorage } from "../lib/storage.js";
import { hasWebCrypto } from "../crypto/cipher.js";
import {
  WrongPasswordError,
  createKeyFromLegacy,
  establishOnlineKey,
  unlockWithPassword,
} from "../crypto/keyring.js";
import { currentSession, lockSession, startSession } from "../crypto/keySession.js";
import { openTokens, sealPlaintextRows, sealTokens, warmCache } from "../db/sealed.js";
import { removeMapPacks } from "../maps/packCache.js";
import { releasePushSubscription } from "../push/pushService.js";

// Signing in now also unlocks: every path that accepts a password ends with
// this user's data key (DEK) in memory (crypto/keySession.js), and every path
// that ends a session drops it. See crypto/keyring.js for the keys, and
// db/sealed.js for what they protect.

// How long a hash cached from an online login keeps working offline. A lost or
// stolen phone should stop opening after this, whatever the thief tries.
export const OFFLINE_LOGIN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// No server enforces a lockout offline, so the device has to.
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 60 * 1000;

const LOGIN_PATH = "/api/auth/login";
const LOGOUT_PATH = "/api/auth/logout";

// A failure whose message is safe and meant to be shown to the user.
export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthError";
  }
}

// ---------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------

// The only view of the cached row that leaves this module. It never includes
// verifiers, wrapped keys or tokens.
function toUser(row) {
  return {
    userId: row.userId,
    phone: row.phone,
    fullName: row.fullName,
    role: row.role,
    organizationId: row.organizationId,
    // Undefined on rows cached before areas existed; null means "no area".
    // Both read the same everywhere they are used.
    areaId: row.areaId ?? null,
    areaName: row.areaName ?? null,
  };
}

function isExpired(row, now = Date.now()) {
  const age = now - row.cachedAt;
  // A negative age means the device clock was moved back past the login time.
  // Treat that as expired so the clock cannot be rewound to keep the hash valid.
  return age < 0 || age > OFFLINE_LOGIN_MAX_AGE_MS;
}

function lockRemainingMs(row, now = Date.now()) {
  return Math.max(0, (row.lockedUntil ?? 0) - now);
}

// Clear, then add, in one transaction. authCache holds one row for the device's
// current user (see db/index.js), so the previous user's hash, tokens and lockout
// state all go. The transaction means there is never a moment with zero rows or
// with two.
//
// Called inside the caller's transaction, which also writes this user's
// keyring row: the previous user's password wrapping and verifier go with
// their authCache row, and their keyring row (the recovery wrapping, which
// nothing on the phone can open) stays, so they can get their rows back.
async function replaceAuthRowInTransaction(row) {
  await db.authCache.clear();
  await db.authCache.add(row);
}

async function recordFailedAttempt(userId) {
  await db.transaction("rw", db.authCache, async () => {
    const row = await db.authCache.get(userId);
    if (!row) return;

    const failedAttempts = row.failedAttempts + 1;
    // Only a successful login resets the count. Once past the limit, every further
    // wrong guess locks the device again, so guessing stays at about one per minute.
    const lockedUntil =
      failedAttempts >= MAX_FAILED_ATTEMPTS
        ? Date.now() + LOCKOUT_DURATION_MS
        : row.lockedUntil;

    await db.authCache.update(userId, { failedAttempts, lockedUntil });
  });
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

async function loginOnline({ phone, password }) {
  // offlineHash is ignored: the device derives its own verifier from the
  // password (crypto/keyring.js). The server still sends it for older builds.
  const { accessToken, refreshToken, recoveryKey, profile } = await apiFetch(LOGIN_PATH, {
    method: "POST",
    body: { phone, password },
    auth: false,
  });
  const userId = profile.id;

  const previous = await getAuthRow();
  const keyringRow = await db.keyring.get(userId);

  // This user's DEK on this phone: unwrapped with the password, or with the
  // recovery key after a reset, or new. Wrapped again under this password and
  // this recovery key either way — which is all an online password change has
  // to do: nothing is re-encrypted.
  const established = await establishOnlineKey({ userId, password, recoveryKey, previousAuth: previous, keyringRow });
  if (established.outcome === "replaced") {
    // Rows sealed under the lost key cannot be opened again. Synced ones come
    // back with this user's next pull; unsent ones are gone.
    console.warn("[auth] this user's earlier key on this phone could not be opened; a new one was made");
  }

  startSession({ userId, keyId: established.keyId, key: established.key });
  try {
    const row = {
      userId,
      phone: profile.phone,
      fullName: profile.fullName,
      role: profile.role,
      organizationId: profile.organizationId,
      // What the list shows a field worker: records of this area. Only a display
      // decision — the server reads the area from its own database on every sync
      // — and kept current by each sync (see updateCachedArea) so a worker moved
      // to another village does not have to sign out to see it.
      areaId: profile.areaId ?? null,
      areaName: profile.areaName ?? null,
      // kdf, offlineVerifier, keyId, wrappedDek: see establishOnlineKey.
      ...established.authFields,
      // Sealed with the DEK, like the records: a copied profile must not carry
      // a working session.
      ...(await sealTokens(userId, { accessToken, refreshToken })),
      cachedAt: Date.now(),
      failedAttempts: 0,
      lockedUntil: 0,
      sessionActive: true,
    };

    await db.transaction("rw", db.authCache, db.keyring, async () => {
      await replaceAuthRowInTransaction(row);
      await db.keyring.put(established.keyringRow);
    });

    // Not awaited: signing in must not wait on a permission check, and a refusal
    // changes nothing about this login. See lib/storage.js for why the request
    // happens here rather than at startup.
    void ensurePersistentStorage();

    return toUser(row);
  } catch (error) {
    lockSession("failed");
    throw error;
  }
}

async function passwordMatchesLegacyHash(row, password) {
  // bcrypt.compare(), never a string comparison against a freshly made hash.
  // Every bcrypt hash has its own random salt built in, so hashing the same
  // password twice gives two different strings and an equality check would always
  // fail. compare() reads the salt out of the stored hash, hashes the attempt with
  // that same salt, and compares the results in constant time.
  return bcrypt.compare(password, row.offlineHash);
}

/**
 * Checks a password against the row this phone holds and unlocks: the DEK
 * goes into memory, and the attempt counter resets. Shared by offline sign-in
 * and the Unlock screen, so both count against the same lockout.
 *
 * A row from before encrypted storage holds a bcrypt hash and no key. The
 * first password it accepts makes this user's DEK, and replaces the hash with
 * the new verifier, then and there: waiting for the next online sign-in would
 * leave the records in the clear until then. The recovery wrapping follows at
 * that online sign-in.
 */
async function unlockLocally(row, password) {
  let unlocked;
  if (row.offlineVerifier) {
    try {
      unlocked = await unlockWithPassword({ authRow: row, password });
    } catch (error) {
      if (error instanceof WrongPasswordError) {
        await recordFailedAttempt(row.userId);
        throw new AuthError("Incorrect phone number or password.");
      }
      throw error;
    }
    startSession({ userId: row.userId, keyId: unlocked.keyId, key: unlocked.key });
  } else if (row.offlineHash) {
    if (!(await passwordMatchesLegacyHash(row, password))) {
      await recordFailedAttempt(row.userId);
      throw new AuthError("Incorrect phone number or password.");
    }
    unlocked = await createKeyFromLegacy({ userId: row.userId, password });
    startSession({ userId: row.userId, keyId: unlocked.keyId, key: unlocked.key });
    try {
      // The tokens of a session from before encryption are plain strings;
      // sealed now, like everything else.
      const tokens = await sealTokens(row.userId, {
        accessToken: row.accessToken ?? null,
        refreshToken: row.refreshToken ?? null,
      });
      await db.transaction("rw", db.authCache, db.keyring, async () => {
        // Dexie's update() removes a key set to undefined: the bcrypt hash goes.
        await db.authCache.update(row.userId, { ...unlocked.authFields, ...tokens, offlineHash: undefined });
        // Never over an existing recovery wrapping of another key.
        if (!(await db.keyring.get(row.userId))) await db.keyring.put(unlocked.keyringRow);
      });
    } catch (error) {
      lockSession("failed");
      throw error;
    }
  } else {
    throw new AuthError("Sign in once with an internet connection to use Setu on this device.");
  }

  await db.authCache.update(row.userId, {
    failedAttempts: 0,
    lockedUntil: 0,
    sessionActive: true,
  });
}

async function loginOffline({ phone, password }) {
  const row = await getAuthRow();

  if (!row) {
    throw new AuthError(
      "You're offline. Sign in once with an internet connection to enable offline sign-in on this device."
    );
  }

  const lockMs = lockRemainingMs(row);
  if (lockMs > 0) {
    throw new AuthError(
      `Too many failed attempts. Try again in ${Math.ceil(lockMs / 1000)} seconds.`
    );
  }

  if (row.phone !== phone) {
    throw new AuthError(
      "You're offline. Offline sign-in only works for the last person who signed in online on this device."
    );
  }

  if (isExpired(row)) {
    throw new AuthError(
      "Offline sign-in has expired. Connect to the internet and sign in again."
    );
  }

  // Tokens are left as they are (null after a sign-out): an offline login
  // unlocks local data only. The server session needs an online login.
  await unlockLocally(row, password);
  return toUser(row);
}

/**
 * The Unlock screen: a live session whose key is not in memory — after a page
 * reload, or the idle auto-lock. Only the password is asked; the phone number
 * is the session's. Nothing touches the network, before or after.
 */
export async function unlock(password) {
  const row = await getAuthRow();
  if (!row?.sessionActive || isExpired(row)) {
    throw new AuthError("This session has ended. Sign in again.");
  }
  if (!password) throw new AuthError("Enter your password.");

  const lockMs = lockRemainingMs(row);
  if (lockMs > 0) {
    throw new AuthError(`Too many failed attempts. Try again in ${Math.ceil(lockMs / 1000)} seconds.`);
  }

  await unlockLocally(row, password);
  return toUser(row);
}

/**
 * After any unlock: seals what is still plaintext from before encryption
 * (resuming where an interrupted pass stopped), then opens this user's rows
 * into the in-memory cache so the list, search and duplicate check read from
 * memory. `onProgress` hears about each batch.
 */
export async function prepareUnlockedData(onProgress) {
  const started = performance.now();
  const migration = await sealPlaintextRows({ onProgress });
  const warmed = await warmCache();
  return { ...migration, ...warmed, ms: Math.round(performance.now() - started) };
}

function toUserFacingError(error) {
  if (error instanceof ApiError && error.status === 401) {
    return new AuthError("Incorrect phone number or password.");
  }
  // Shown exactly as the server words it, because only the server knows how
  // long the wait is ("Try again in 12 minutes"). The message is written for
  // the person signing in and says nothing about the account.
  if (error instanceof ApiError && error.status === 429) {
    return new AuthError(error.message);
  }
  if (error instanceof ApiError) {
    return new AuthError(`Sign-in failed: ${error.message}`);
  }
  return error;
}

/**
 * Tries the server first and falls back to the cached hash only when the server
 * could not be reached. Resolves to { user, mode: "online" | "offline" }.
 */
export async function login(phone, password) {
  // Normalised once, here, so the online and offline paths below compare the
  // same string. See lib/phone.js.
  const credentials = { phone: normalisePhoneInput(phone), password };
  if (!credentials.phone || !credentials.password) {
    throw new AuthError("Enter your phone number and password.");
  }
  // Nothing can be stored safely without WebCrypto, which exists only over
  // HTTPS or on localhost. Refused before the server is asked, so no session
  // is started that the phone could not protect.
  if (!hasWebCrypto()) {
    throw new AuthError("This app needs a secure connection (HTTPS or localhost).");
  }

  try {
    return { user: await loginOnline(credentials), mode: "online" };
  } catch (error) {
    // Only "never reached the server" (NetworkError: a fetch TypeError, a timeout,
    // or a proxy reporting the server down) may fall back. A 401 is the server
    // actively rejecting these credentials, maybe because the account was
    // disabled or the password changed since this device cached its hash. The
    // stale hash would still accept the old password, so falling back would
    // override the server and let a removed worker back in.
    // A 429 must not fall back either. The server is up and refusing to check
    // any password for this number; checking it against the cached hash
    // instead would swap the server's five guesses per 15 minutes for the
    // device's own lockout, which allows five a minute.
    if (error instanceof NetworkError) {
      return { user: await loginOffline(credentials), mode: "offline" };
    }
    throw toUserFacingError(error);
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

async function revokeRefreshTokenQuietly(refreshToken) {
  try {
    await apiFetch(LOGOUT_PATH, {
      method: "POST",
      body: { refreshToken },
      auth: false,
    });
  } catch {
    // Deliberately ignored. The token is already gone from this device, and being
    // offline must never stop anyone from signing out. If the call fails, the
    // server copy simply expires on its own schedule.
  }
}

/**
 * Signs out. Tokens are deleted right away and the key leaves memory. The
 * offline verifier, the password-wrapped key, profile, cachedAt and lockout
 * state stay, so the same person can sign in again offline. cachedAt is left
 * alone on purpose: resetting it would give a stolen phone a fresh 7 days.
 */
export async function logout() {
  const row = await getAuthRow();
  if (!row) {
    lockSession("signed-out");
    return;
  }

  // The refresh token, opened while the key is still here, so the server can
  // be told. Locked already (signed out from the Unlock screen): it cannot be
  // read, and it is deleted below unsent; it expires on its own.
  const refreshToken = await readRefreshTokenQuietly(row);

  // Notifications stop for this phone: the server is asked to forget the
  // subscription while the tokens still exist (a few seconds at most, and
  // only if the browser thinks it is online), and the browser's own
  // subscription is removed whatever the answer. See push/pushService.js.
  await releasePushSubscription(row.userId).catch(() => {});

  // Delete locally first, before touching the network, so a slow or dead
  // connection can never leave tokens behind after sign-out.
  await db.authCache.update(row.userId, {
    accessToken: null,
    refreshToken: null,
    sessionActive: false,
  });
  // And the key: signing out ends the unlocked session too.
  lockSession("signed-out");

  if (refreshToken) {
    // Not awaited: on a dead uplink this could take the whole request timeout,
    // and sign-out is already complete locally.
    void revokeRefreshTokenQuietly(refreshToken);
  }
}

async function readRefreshTokenQuietly(row) {
  if (currentSession()?.userId !== row.userId || !row.refreshToken) return null;
  try {
    return (await openTokens(row)).refreshToken;
  } catch {
    return null;
  }
}

/**
 * Wipes every local table, not just authCache, so the next person to use a shared
 * phone cannot see the previous worker's data. This includes tables added in later
 * steps (collected records), because it goes through db.tables.
 *
 * Records and meta (which holds the device id) go in the same transaction, and
 * that is load-bearing: a pull leaves out rows this device id wrote, so wiping
 * the records while keeping the id would stop them ever coming back. See
 * getDeviceId() in lib/device.js.
 */
//
// The keyring goes with them (it is one of db.tables): every wrapped key on
// this phone, so nothing left behind could ever be opened again either.
export async function removeAccountFromDevice() {
  const row = await getAuthRow();
  const refreshToken = row ? await readRefreshTokenQuietly(row) : null;

  // As at sign-out, before everything that could tell the server is gone.
  if (row) await releasePushSubscription(row.userId).catch(() => {});

  await db.transaction("rw", db.tables, () =>
    Promise.all(db.tables.map((table) => table.clear()))
  );
  // Offline map packs and the area list. Not household data, but they say
  // which villages this phone served, and the next account may work elsewhere.
  await removeMapPacks().catch(() => {});
  lockSession("removed");

  if (refreshToken) void revokeRefreshTokenQuietly(refreshToken);
}

/**
 * Records the area the server says this user is in now.
 *
 * Called by the sync engine with the scope each pull reports. Guarded on the
 * user id, inside a transaction: authCache holds only the person signed in on
 * this device, and a sync that finishes after someone else has signed in must
 * not write the previous user's area onto the new user's row.
 */
export async function updateCachedArea(userId, { areaId, areaName }) {
  await db.transaction("rw", db.authCache, async () => {
    const row = await db.authCache.get(userId);
    if (!row) return;
    if (row.areaId === areaId && row.areaName === areaName) return;
    await db.authCache.update(userId, { areaId, areaName });
  });
}

/**
 * The signed-in user to restore on app start, or null. A signed-out or expired
 * row returns null, so the UI never renders a role that no one has signed in as.
 */
export async function getCachedUser() {
  const row = await getAuthRow();
  if (!row?.sessionActive || isExpired(row)) return null;
  return toUser(row);
}
