// The decisions behind Web Push, kept free of I/O: which subscriptions the
// server accepts, where it will send, what a push service's answer means, and
// when a user's waiting notices go out.
//
// No imports beyond node:crypto and the templates, so this is tested without
// .env, a database or real time passing.

import crypto from "node:crypto";
import { DIGEST_KINDS, KNOWN_KINDS } from "./pushTemplates.js";

const MINUTE_MS = 60 * 1000;

export const PUSH_RULES = Object.freeze({
  // At most one notice per user per this long; what arrives meanwhile is
  // merged into the next one. PUSH_COALESCE_SECONDS overrides it.
  coalesceMs: 3 * MINUTE_MS,
  // A short wait even for the first notice, so a burst (one push of fifty
  // records, a form published to the whole organisation) becomes one notice.
  settleMs: 5 * 1000,
  // Supervisor notices go out at most once an hour per user.
  digestMs: 60 * MINUTE_MS,
  // How long a push service keeps an undelivered notice for a phone that is
  // off. A day: an older "something changed" is still true when it arrives,
  // and the topic keeps it to one.
  ttlSeconds: 24 * 60 * 60,
  // The daily check's threshold. PUSH_STALE_SYNC_DAYS overrides it.
  staleSyncDays: 3,
  // How often the check runs.
  staleCheckEveryMs: 24 * 60 * MINUTE_MS,
});

// ------------------------------------------------------------------
// Where the server will send.
//
// SSRF. The endpoint is a URL the phone hands us, and the server then POSTs to
// it. Unchecked, any signed-in user could make the server send requests into
// its own network (the database host, a cloud metadata address) or anywhere
// else. So only the browsers' push services are accepted, over https on the
// default port, and fetch() is told never to follow a redirect.
// ------------------------------------------------------------------

// Exact hosts, and suffixes that must follow a dot (so evil-push.apple.com.example
// and xpush.apple.com are refused).
const PUSH_HOSTS = Object.freeze(["fcm.googleapis.com", "updates.push.services.mozilla.com"]);
const PUSH_HOST_SUFFIXES = Object.freeze([".push.apple.com", ".notify.windows.com"]);

export const MAX_ENDPOINT_LENGTH = 1024;

export function isAllowedPushEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.port !== "") return false;
  if (url.username || url.password) return false;
  // The parser lower-cases the host and turns IDNs into punycode, so this
  // compares what fetch() will actually connect to.
  const host = url.hostname;
  if (PUSH_HOSTS.includes(host)) return true;
  return PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

export function endpointHash(endpoint) {
  return crypto.createHash("sha256").update(endpoint).digest("hex");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function decodedLength(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(text)) return -1;
  return Buffer.from(text.replace(/=+$/, ""), "base64url").length;
}

export const SUBSCRIPTION_ERROR = Object.freeze({
  INVALID: "invalid_subscription",
  ENDPOINT: "endpoint_not_allowed",
});

/**
 * POST /api/push/subscription's body: { deviceId, endpoint, keys: { p256dh, auth } },
 * the shape PushSubscription.toJSON() gives plus the install's id.
 * { value } or { error: { code, message } }.
 */
export function validateSubscription(body) {
  const invalid = (message) => ({ error: { code: SUBSCRIPTION_ERROR.INVALID, message } });
  if (!body || typeof body !== "object") return invalid("Send the browser's push subscription.");
  const { deviceId, endpoint, keys } = body;
  if (typeof deviceId !== "string" || !UUID_RE.test(deviceId)) return invalid("deviceId must be a UUID.");
  if (!isAllowedPushEndpoint(endpoint)) {
    return {
      error: {
        code: SUBSCRIPTION_ERROR.ENDPOINT,
        message: "This browser's push service is not one Setu sends to.",
      },
    };
  }
  const p256dh = keys?.p256dh;
  const auth = keys?.auth;
  if (decodedLength(p256dh) !== 65 || Buffer.from(p256dh.replace(/=+$/, ""), "base64url")[0] !== 0x04) {
    return invalid("keys.p256dh must be an uncompressed P-256 public key.");
  }
  if (decodedLength(auth) !== 16) return invalid("keys.auth must be 16 bytes.");
  return {
    value: {
      deviceId: deviceId.toLowerCase(),
      endpoint,
      p256dh: p256dh.replace(/=+$/, ""),
      auth: auth.replace(/=+$/, ""),
    },
  };
}

/** DELETE /api/push/subscription's body: { deviceId, endpoint? }. */
export function validateUnsubscribe(body) {
  const deviceId = body?.deviceId;
  if (typeof deviceId !== "string" || !UUID_RE.test(deviceId)) {
    return { error: { code: SUBSCRIPTION_ERROR.INVALID, message: "deviceId must be a UUID." } };
  }
  const endpoint = typeof body.endpoint === "string" && body.endpoint.length <= MAX_ENDPOINT_LENGTH ? body.endpoint : null;
  return { value: { deviceId: deviceId.toLowerCase(), endpoint } };
}

// ------------------------------------------------------------------
// What a push service's answer means.
// ------------------------------------------------------------------

export const SEND_OUTCOME = Object.freeze({
  OK: "ok",
  // 404/410: the subscription is gone (unsubscribed, app uninstalled, browser
  // data cleared). The row is deleted.
  GONE: "gone",
  // Anything else: logged, and the notice dropped. Not retried: the next event
  // makes a new one, and the app syncs when opened whatever happens here.
  FAILED: "failed",
});

export function classifySendStatus(status) {
  if (status >= 200 && status < 300) return SEND_OUTCOME.OK;
  if (status === 404 || status === 410) return SEND_OUTCOME.GONE;
  return SEND_OUTCOME.FAILED;
}

// ------------------------------------------------------------------
// Coalescing and digests.
//
// Per user: { counts: { kind: n }, firstAt, lastSentAt, lastDigestAt }.
// Worker kinds go out once the settle wait has passed and the last notice is
// coalesceMs old. Digest kinds wait, in addition, for the last digest to be
// digestMs old. One send carries everything due, merged.
// ------------------------------------------------------------------

export function createUserState() {
  return { counts: {}, firstAt: null, lastSentAt: null, lastDigestAt: null };
}

/** Adds n of a kind. Unknown kinds and non-integer counts change nothing. */
export function addCount(state, kind, n, now) {
  if (!KNOWN_KINDS.has(kind) || !Number.isSafeInteger(n) || n <= 0) return state;
  state.counts[kind] = (state.counts[kind] ?? 0) + n;
  if (state.firstAt === null) state.firstAt = now;
  return state;
}

function splitCounts(counts) {
  const worker = {};
  const digest = {};
  for (const [kind, n] of Object.entries(counts)) {
    if (n > 0) (DIGEST_KINDS.has(kind) ? digest : worker)[kind] = n;
  }
  return { worker, digest };
}

const nonEmpty = (counts) => Object.keys(counts).length > 0;

/** When this user's waiting counts may next go out, or null for nothing waiting. */
export function dueAt(state, rules = PUSH_RULES) {
  const { worker, digest } = splitCounts(state.counts);
  if (!nonEmpty(worker) && !nonEmpty(digest)) return null;
  const notBefore = Math.max(
    (state.firstAt ?? 0) + rules.settleMs,
    state.lastSentAt === null ? 0 : state.lastSentAt + rules.coalesceMs
  );
  if (nonEmpty(worker)) return notBefore;
  return Math.max(notBefore, state.lastDigestAt === null ? 0 : state.lastDigestAt + rules.digestMs);
}

/**
 * Takes what is due at `now` out of the state. Returns the counts to send (or
 * null) and leaves anything not yet due waiting, with firstAt reset to now so
 * it does not count as settled forever.
 */
export function takeDue(state, now, rules = PUSH_RULES) {
  const at = dueAt(state, rules);
  if (at === null || now < at) return null;

  const { worker, digest } = splitCounts(state.counts);
  const digestDue = nonEmpty(digest) && (state.lastDigestAt === null || now >= state.lastDigestAt + rules.digestMs);
  const send = { ...worker, ...(digestDue ? digest : {}) };
  if (!nonEmpty(send)) return null;

  state.counts = digestDue ? {} : digest;
  state.firstAt = nonEmpty(state.counts) ? now : null;
  state.lastSentAt = now;
  if (digestDue) state.lastDigestAt = now;
  return send;
}

/** Whether a user's state can be forgotten: nothing waiting and no window still open. */
export function isIdle(state, now, rules = PUSH_RULES) {
  if (nonEmpty(state.counts)) return false;
  const windowEnd = Math.max(
    state.lastSentAt === null ? 0 : state.lastSentAt + rules.coalesceMs,
    state.lastDigestAt === null ? 0 : state.lastDigestAt + rules.digestMs
  );
  return now >= windowEnd;
}
