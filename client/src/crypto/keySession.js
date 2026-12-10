// The unlocked data key, and nothing else that outlives a function call.
//
// While someone is signed in and unlocked, this module holds their DEK as a
// non-extractable CryptoKey, plus a cache of the values opened with it. That is
// the ONLY place either exists: never IndexedDB, localStorage, sessionStorage
// or a cookie. A page reload loses both, which is the point — the app then asks
// for the password again (the Unlock screen) before it reads a record or
// touches the network.
//
// Locking drops the key and empties the cache. It happens on sign-out, on
// "Remove account", and after AUTO_LOCK idle time.

export const LOCK_EVENT = "setu:locked";

// 15 minutes unless VITE_AUTO_LOCK_MINUTES says otherwise. Read defensively:
// import.meta.env is Vite's, and the same module runs under node --test.
function configuredAutoLockMs() {
  const minutes = Number(import.meta.env?.VITE_AUTO_LOCK_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 15 * 60_000;
}
export const DEFAULT_AUTO_LOCK_MS = configuredAutoLockMs();

export class LockedError extends Error {
  constructor(message = "Setu is locked. Enter your password to continue.") {
    super(message);
    this.name = "LockedError";
  }
}

// { userId, keyId, key, cache: Map<string, { iv, value }> } or null.
let session = null;

const clock = { now: () => Date.now(), setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (t) => globalThis.clearTimeout(t) };
let autoLockMs = DEFAULT_AUTO_LOCK_MS;
let lastActivity = 0;
let timer = null;

/** Starts an unlocked session. Replaces (and so locks) any earlier one. */
export function startSession({ userId, keyId, key }) {
  if (!userId || !keyId || !key) throw new Error("startSession needs userId, keyId and key");
  clearSession();
  session = { userId, keyId, key, cache: new Map() };
  noteActivity();
}

/** The unlocked session, or null. */
export function currentSession() {
  return session;
}

export function isUnlocked() {
  return session !== null;
}

/** The unlocked session, or throws LockedError (also when it is someone else's). */
export function requireSession(userId = null) {
  if (!session) throw new LockedError();
  if (userId !== null && session.userId !== userId) throw new LockedError();
  return session;
}

function clearSession() {
  if (timer !== null) clock.clearTimeout(timer);
  timer = null;
  if (session) {
    // Emptied, not only dropped: anything still holding the Map (a closure
    // mid-flight) sees nothing either.
    session.cache.clear();
    session.key = null;
  }
  session = null;
}

/**
 * Locks: forgets the key and every opened value. `reason` is told to whoever
 * listens (App.jsx), so the Unlock screen can say why it appeared.
 */
export function lockSession(reason = "manual") {
  const wasUnlocked = session !== null;
  clearSession();
  if (wasUnlocked && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(LOCK_EVENT, { detail: { reason } }));
  }
}

// ---------------------------------------------------------------------------
// The cache of opened values
// ---------------------------------------------------------------------------
//
// Keyed by where a value lives (table, id, field) and checked against the IV
// of the envelope it came from: every write has a fresh IV, so a stored value
// that changed since it was cached simply misses. Values are cloned in and
// out, so nothing outside can change what the next reader gets.

export function cacheGet(cacheKey, envelope) {
  const hit = session?.cache.get(cacheKey);
  if (!hit || hit.iv !== envelope.iv) return undefined;
  return structuredClone(hit.value);
}

export function cachePut(cacheKey, envelope, value) {
  session?.cache.set(cacheKey, { iv: envelope.iv, value: structuredClone(value) });
}

export function cacheSize() {
  return session?.cache.size ?? 0;
}

// ---------------------------------------------------------------------------
// Auto-lock
// ---------------------------------------------------------------------------

function schedule() {
  if (timer !== null) clock.clearTimeout(timer);
  timer = null;
  if (!session) return;
  const remaining = lastActivity + autoLockMs - clock.now();
  if (remaining <= 0) {
    lockSession("idle");
    return;
  }
  timer = clock.setTimeout(schedule, remaining);
  // Under Node (tests, the timing script) a pending auto-lock must not keep
  // the process alive. A browser's timer is a number and has no unref.
  timer?.unref?.();
}

/** The person did something. Pushes the auto-lock back by the full idle time. */
export function noteActivity() {
  lastActivity = clock.now();
  schedule();
}

/**
 * Checks the deadline now. Timers in a background tab or a sleeping phone fire
 * late or not at all, so the app calls this when the page becomes visible
 * again: a phone left in a pocket for an hour must not show household data for
 * even a moment when it is picked up.
 */
export function checkIdle() {
  if (session && clock.now() - lastActivity >= autoLockMs) lockSession("idle");
}

/** Idle time before locking, in ms. Tests and settings use this. */
export function setAutoLockMs(ms) {
  autoLockMs = ms;
  schedule();
}

/** Tests only: a controllable clock. */
export function setClockForTests(replacement) {
  Object.assign(clock, replacement);
}

/**
 * Watches for activity on the page. Returns a function that stops watching.
 * Throttled to one reschedule a second: pointermove fires constantly.
 */
export function watchActivity(target = window, doc = document) {
  let last = 0;
  const onActivity = () => {
    const now = clock.now();
    if (now - last < 1000) return;
    last = now;
    if (session) noteActivity();
  };
  const onVisibility = () => {
    if (doc.visibilityState === "visible") checkIdle();
  };
  const events = ["pointerdown", "pointermove", "keydown", "touchstart", "scroll"];
  for (const name of events) target.addEventListener(name, onActivity, { passive: true });
  doc.addEventListener("visibilitychange", onVisibility);
  return () => {
    for (const name of events) target.removeEventListener(name, onActivity);
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}
