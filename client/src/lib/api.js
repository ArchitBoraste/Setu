import { db, getAuthRow } from "../db/index.js";
import { openTokens, sealTokens } from "../db/sealed.js";
import { isEnvelope } from "../crypto/cipher.js";
import { LockedError, isUnlocked } from "../crypto/keySession.js";
import {
  REFRESH_DECISION,
  REFRESH_LOCK_NAME,
  decideTokenRefresh,
} from "./tokenRefresh.js";

// A dead uplink (wifi connected, internet not) often makes fetch() hang for
// minutes instead of failing, so we give up ourselves after this long.
const REQUEST_TIMEOUT_MS = 15_000;

const REFRESH_PATH = "/api/auth/refresh";

// What a reverse proxy answers when our server behind it is down: Vite's dev
// proxy sends 502, Nginx sends 502 or 504. None of these means the server
// looked at the request, so they count as "unreachable", not as a rejection.
const UPSTREAM_UNREACHABLE_STATUSES = new Set([502, 503, 504]);

// We never got an answer from the server. The only error callers may treat as
// "offline".
export class NetworkError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "NetworkError";
  }
}

// The server answered, and the answer was not 2xx. `body` is the parsed
// answer, for the screens that show more than its sentence — the form builder
// puts each of a definition's problems next to the field it concerns.
export class ApiError extends Error {
  constructor(status, message, body = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

// There is no usable token on this device (signed out, signed in offline only,
// or the refresh token was rejected). Needs a fresh online login.
export class NotAuthenticatedError extends Error {
  constructor(message = "Not signed in to the server") {
    super(message);
    this.name = "NotAuthenticatedError";
  }
}

async function parseBody(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

// A file download reads the whole body inside the request's time limit, so it
// gets longer than a JSON call. Still bounded, for the same dead-uplink reason.
export const DOWNLOAD_TIMEOUT_MS = 120_000;

// One HTTP round trip: no auth logic, just turns every failure into a typed error.
//
// responseType "json" (the default) resolves to the parsed body. "blob"
// resolves to { blob, headers } for a file download: the body read as bytes,
// untouched, and the headers so the caller can find the file name. Errors are
// read as JSON either way, because the server answers every refusal in JSON.
//
// `rawBody` sends bytes as they are (a photo chunk) instead of JSON, typed
// application/octet-stream. `headers` adds request headers: a chunk's hash,
// a reveal grant. Neither can replace Authorization or Content-Type.
async function send(
  path,
  {
    method = "GET",
    body,
    rawBody,
    headers: extraHeaders,
    accessToken,
    responseType = "json",
    timeoutMs = REQUEST_TIMEOUT_MS,
    signal,
  } = {}
) {
  // Relative /api paths only: the Vite dev proxy and production Nginx both route
  // on that prefix, and an absolute URL would bypass them.
  if (!path.startsWith("/api/")) {
    throw new Error(`apiFetch expects a relative /api/ path, got "${path}"`);
  }

  const headers = { ...extraHeaders };
  if (rawBody !== undefined) headers["Content-Type"] = "application/octet-stream";
  else if (body !== undefined) headers["Content-Type"] = "application/json";
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
      // The caller's signal (a Cancel button) as well as the timeout, when
      // there is one.
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // fetch() rejects with a TypeError when no connection could be made, and with
    // a TimeoutError when our timeout fires. Both mean we never heard back.
    // navigator.onLine is not consulted: it only knows whether a network
    // interface is up, not whether the internet is reachable through it.
    if (error instanceof TypeError || error.name === "TimeoutError") {
      throw new NetworkError("Could not reach the server", { cause: error });
    }
    throw error;
  }

  if (UPSTREAM_UNREACHABLE_STATUSES.has(response.status)) {
    throw new NetworkError(`Server unreachable (HTTP ${response.status})`);
  }

  // The Response itself, unread, for a download whose progress the caller
  // shows as the body streams in (a map pack). Reading it is the caller's job,
  // and a failure mid-body is the caller's to report.
  if (responseType === "response" && response.ok) return response;

  if (responseType === "blob" && response.ok) {
    try {
      return { blob: await response.blob(), headers: response.headers };
    } catch (error) {
      // The headers arrived and the body did not finish: the connection
      // dropped, the time limit fired, or the server ended the stream early
      // because it failed partway (routes/export.js does that on purpose).
      // A partial file must never be handed on as if it were the whole one.
      throw new NetworkError("The download did not finish", { cause: error });
    }
  }

  const data = await parseBody(response);
  if (!response.ok) {
    throw new ApiError(
      response.status,
      data?.error ?? `Request failed (HTTP ${response.status})`,
      data
    );
  }
  return data;
}

// Runs with the refresh lock held, where there is one (see withRefreshLock).
// `startedWith` is the auth row the rejected request was sent with.
// Whether two stored token values are the same write. Sealed tokens are
// envelopes with a fresh IV per write, so "the same" is the same IV; a token
// from before encryption is still a plain string.
function sameStoredToken(a, b) {
  if (isEnvelope(a) && isEnvelope(b)) return a.iv === b.iv;
  return a === b;
}

// The authCache row with its tokens opened — this user's own row only. Any
// other row is returned as stored: decideTokenRefresh refuses it on the user
// id before it looks at a token, and this user's key could not open it.
async function withOpenTokens(row, userId) {
  if (!row || row.userId !== userId) return row;
  return { ...row, ...(await openTokens(row)) };
}

async function requestNewTokens(startedWith) {
  // Re-read now, not before the lock. The tab ahead of this one in the queue
  // may have rotated the token this tab is holding.
  const stored = await db.authCache.get(startedWith.userId);
  const row = await withOpenTokens(stored, startedWith.userId);

  const decision = decideTokenRefresh(startedWith, row);
  if (decision === REFRESH_DECISION.SIGNED_OUT) throw new NotAuthenticatedError();
  if (decision === REFRESH_DECISION.ADOPT) return row.accessToken;

  let tokens;
  try {
    tokens = await send(REFRESH_PATH, {
      method: "POST",
      body: { refreshToken: row.refreshToken },
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      throw new NotAuthenticatedError("Session expired. Please sign in again.");
    }
    throw error;
  }

  // The server has already revoked the refresh token we just sent, so the new
  // pair has to be saved or this device loses its server session. Sealed
  // first, outside the transaction, which then waits on IndexedDB alone.
  const sealed = await sealTokens(row.userId, tokens);
  await db.transaction("rw", db.authCache, async () => {
    const current = await db.authCache.get(row.userId);
    // The user may have signed out while the request was in flight. Writing the
    // new tokens now would bring back credentials that sign-out deleted.
    if (!current?.sessionActive || !sameStoredToken(current.refreshToken, stored.refreshToken)) {
      throw new NotAuthenticatedError();
    }
    await db.authCache.update(row.userId, sealed);
  });

  return tokens.accessToken;
}

// One refresh at a time across every tab of this app on the device. The server
// takes a refresh token presented twice for a stolen one and revokes the whole
// session, so two tabs refreshing with the same token would sign the user out
// everywhere. Tabs queue here, and each re-reads authCache once it is its turn.
//
// The lock is held across the /refresh round trip and the authCache write, so
// the next tab in line sees the new tokens. send()'s timeout bounds how long
// that can take. A tab that closes mid-refresh releases the lock with it.
//
// Web Locks exist only in secure contexts: HTTPS, localhost and 127.0.0.1, so
// the dev servers, the preview and the HTTPS tunnel all have them. The app no
// longer runs anywhere else: without a secure context there is no WebCrypto,
// and it refuses to sign in (see crypto/cipher.js). The fallback below stays
// for a browser that has WebCrypto but not Web Locks: the refresh runs
// unlocked, and the re-read in requestNewTokens still catches a rotation
// another tab has already finished. Only two refreshes truly at the same
// moment can collide.
function withRefreshLock(task) {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return task();
  return locks.request(REFRESH_LOCK_NAME, task);
}

let refreshInFlight = null;

// Within one tab, requests that hit a 401 at the same time share one refresh
// rather than queueing for the lock one behind another. The first caller's
// auth row is the one the refresh starts from. Any later caller joining it was
// sent with the same tokens, because nothing in this tab rotates them while a
// refresh is in flight.
function refreshAccessToken(startedWith) {
  refreshInFlight ??= withRefreshLock(() => requestNewTokens(startedWith)).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

/**
 * Every server request goes through here.
 * Pass `auth: false` for endpoints that must not carry or refresh a token (login,
 * refresh, logout). For those a 401 means "credentials rejected", not "token
 * expired".
 *
 * Pass `responseType: "blob"` (and usually `timeoutMs: DOWNLOAD_TIMEOUT_MS`) for
 * a file download; see send(). A plain <a href> cannot do this job: it cannot
 * carry the Authorization header, and it would not refresh an expired token.
 * A photo is the same (an <img src> cannot either): it is fetched as a blob
 * and shown from an object URL.
 *
 * Pass `responseType: "response"` for the unread Response of a download whose
 * progress is shown while it streams, and `signal` to let the person cancel it.
 *
 * Pass `rawBody` (bytes) instead of `body` to upload a photo chunk, and
 * `headers` for the extra headers that needs.
 */
export async function apiFetch(
  path,
  { method, body, rawBody, headers, auth = true, responseType, timeoutMs, signal } = {}
) {
  const options = { method, body, rawBody, headers, responseType, timeoutMs, signal };
  if (!auth) return send(path, options);

  const stored = await getAuthRow();
  if (!stored?.sessionActive || !stored.accessToken) throw new NotAuthenticatedError();
  // The tokens are sealed with the data key (db/sealed.js), so a locked app
  // cannot reach the server as anybody: that is the point. Nothing falls back
  // to a request without them.
  if (!isUnlocked()) throw new LockedError();
  const row = { ...stored, ...(await openTokens(stored)) };

  try {
    return await send(path, { ...options, accessToken: row.accessToken });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) throw error;

    // Retry exactly once. If a freshly issued access token is also refused, the
    // problem is not expiry (the account was disabled or the token revoked), and
    // refreshing again would get the same answer forever.
    // The row this request was sent with. If authCache holds anything else by
    // the time the refresh lock is free, another tab got there first.
    const accessToken = await refreshAccessToken(row);
    return send(path, { ...options, accessToken });
  }
}
