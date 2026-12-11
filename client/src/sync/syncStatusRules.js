// What the sync banner says, decided from plain data.
//
// A worker in a village with one bar of signal cannot read a sync summary's
// twenty counters, and must not be alarmed by the ordinary state of the job
// (offline, nothing waiting). So every sync outcome is sorted into one of a few
// states, each with one sentence and one thing to do, and the banner stays
// quiet when nothing needs a person.
//
// Pure: no Dexie, no window, no clock but the one passed in. Tested in
// client/test/syncStatusRules.test.js.

import { jitteredBackoff } from "./backoff.js";

export const SYNC_HEALTH = Object.freeze({
  OK: "ok",
  // The browser has no network at all.
  OFFLINE: "offline",
  // The browser has a network, and our server did not answer (or answered 5xx).
  SERVER_UNREACHABLE: "server_unreachable",
  // Signed in offline, or the session ended: needs an online sign-in.
  SIGN_IN_EXPIRED: "sign_in_expired",
  // No key in memory: nothing can be read or sent until Unlock.
  LOCKED: "locked",
  // The browser refused to store what the sync brought or made.
  STORAGE_FULL: "storage_full",
  // The server refused records outright (sync state "rejected").
  RECORDS_REJECTED: "records_rejected",
  // Records held back because their photos did not all go up.
  PHOTOS_STUCK: "photos_stuck",
  // Reached the server, but some records failed or could not be opened.
  PARTIAL: "partial",
});

export const BANNER_TONE = Object.freeze({ INFO: "info", AMBER: "amber", RED: "red" });

export const BANNER_ACTION = Object.freeze({
  SIGN_IN: "sign_in",
  UNLOCK: "unlock",
  FREE_SPACE: "free_space",
  OPEN_REJECTED: "open_rejected",
  RETRY: "retry",
});

const ACTION_LABEL = Object.freeze({
  [BANNER_ACTION.SIGN_IN]: "Sign in",
  [BANNER_ACTION.UNLOCK]: "Unlock",
  [BANNER_ACTION.FREE_SPACE]: "Free space",
  [BANNER_ACTION.OPEN_REJECTED]: "Open rejected records",
  [BANNER_ACTION.RETRY]: "Retry",
});

const HOUR_MS = 60 * 60 * 1000;

// Unsent work older than warnHours is amber, older than alertHours red.
// VITE_UNSENT_WARN_HOURS and VITE_UNSENT_ALERT_HOURS override them at build
// time (fractions allowed, for a demo: 0.01 is 36 seconds).
export const AGEING_DEFAULTS = Object.freeze({ warnHours: 24, alertHours: 72 });

function positiveHours(text, fallback) {
  const value = Number(text);
  return typeof text === "string" && text.trim() !== "" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** { warnMs, alertMs } from the build's env values, alert never below warn. */
export function ageingThresholds(env = {}) {
  const warnHours = positiveHours(env.VITE_UNSENT_WARN_HOURS, AGEING_DEFAULTS.warnHours);
  const alertHours = Math.max(warnHours, positiveHours(env.VITE_UNSENT_ALERT_HOURS, AGEING_DEFAULTS.alertHours));
  return { warnMs: warnHours * HOUR_MS, alertMs: alertHours * HOUR_MS };
}

/**
 * Whether an error is the browser refusing to store more. Dexie throws its
 * own QuotaExceededError, or an AbortError whose `inner` is one; photos may
 * wrap it as a cause.
 */
export function isQuotaError(error) {
  for (let e = error, depth = 0; e && depth < 4; e = e.inner ?? e.cause, depth += 1) {
    if (e.name === "QuotaExceededError" || e.name === "NS_ERROR_DOM_QUOTA_REACHED" || e.code === 22) return true;
  }
  return false;
}

/**
 * One sync's summary (see emptySummary in syncEngine.js) as one state, or null
 * for a run that had nobody signed in.
 *
 * Order matters: a run that needed a person stops there, so its later
 * counters are zero and say nothing.
 */
export function classifySyncOutcome(summary, { browserOnline = true } = {}) {
  if (!summary || summary.signedOut) return null;
  if (summary.locked) return SYNC_HEALTH.LOCKED;
  if (summary.needsOnlineSignIn) return SYNC_HEALTH.SIGN_IN_EXPIRED;
  if (summary.storageFull) return SYNC_HEALTH.STORAGE_FULL;
  if (summary.transportError) {
    // navigator.onLine === false is reliable; true is not (a dead uplink), so
    // "online" with no answer is the server's side, as far as the phone knows.
    return browserOnline ? SYNC_HEALTH.SERVER_UNREACHABLE : SYNC_HEALTH.OFFLINE;
  }
  if (summary.rejected > 0) return SYNC_HEALTH.RECORDS_REJECTED;
  if (summary.photosWaiting > 0 || summary.photosFailed > 0 || summary.photoError) return SYNC_HEALTH.PHOTOS_STUCK;
  if (summary.failed > 0 || summary.unreadable > 0 || summary.scopeChanged) return SYNC_HEALTH.PARTIAL;
  return SYNC_HEALTH.OK;
}

// States in which trying again by itself can help, while the app is open
// and the browser has a network. Not a sign-in or an unlock (a person), not a
// full disk (a person), not offline (the "online" event already syncs).
const AUTO_RETRY = new Set([SYNC_HEALTH.SERVER_UNREACHABLE, SYNC_HEALTH.PARTIAL, SYNC_HEALTH.PHOTOS_STUCK]);
// A run in which the server answered and nothing was left for a retry to do.
const SUCCESS = new Set([SYNC_HEALTH.OK, SYNC_HEALTH.RECORDS_REJECTED]);

export const RETRY_BACKOFF = Object.freeze({ baseMs: 30 * 1000, maxMs: 30 * 60 * 1000 });

/**
 * The health kept between syncs (Dexie meta, per user): how many runs in a
 * row failed, the last state, when the last success was by this phone's clock.
 */
export function emptyHealth() {
  return { consecutiveFailures: 0, lastState: null, lastAttemptAt: null, lastSuccessAt: null };
}

export function nextHealth(previous, state, now) {
  const health = { ...emptyHealth(), ...previous };
  if (state === null) return health;
  health.lastState = state;
  health.lastAttemptAt = now;
  if (SUCCESS.has(state)) {
    health.consecutiveFailures = 0;
    health.lastSuccessAt = now;
  } else if (state !== SYNC_HEALTH.LOCKED) {
    // Locked is not a failure of sync: nothing was tried.
    health.consecutiveFailures += 1;
  }
  return health;
}

/**
 * How long to wait before syncing again by itself, or null for "don't".
 * The same full-jitter doubling the sync engine uses between requests, with a
 * longer floor and ceiling: this spaces whole syncs, not one request's tries.
 */
export function autoRetryDelay(health, { browserOnline = true } = {}, random = Math.random) {
  if (!browserOnline || !AUTO_RETRY.has(health?.lastState)) return null;
  return jitteredBackoff(Math.max(1, health.consecutiveFailures), RETRY_BACKOFF, random);
}

/** The longest autoRetryDelay can be for this health (no jitter), or null. */
export function autoRetryCeiling(health, { browserOnline = true } = {}) {
  return autoRetryDelay(health, { browserOnline }, () => 1);
}

/** The ageing level of the oldest unsent work: null, amber or red. */
export function ageingLevel(oldestUnsentAt, now, { warnMs, alertMs }) {
  if (!Number.isFinite(oldestUnsentAt)) return null;
  const age = now - oldestUnsentAt;
  if (age >= alertMs) return BANNER_TONE.RED;
  if (age >= warnMs) return BANNER_TONE.AMBER;
  return null;
}

/** "2 days", "5 hours", "1 minute". Rounded down: never says older than it is. */
export function formatAge(ms) {
  const units = [
    ["day", 24 * HOUR_MS],
    ["hour", HOUR_MS],
    ["minute", 60 * 1000],
  ];
  for (const [name, size] of units) {
    const n = Math.floor(ms / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? "" : "s"}`;
  }
  return "under a minute";
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function unsentPhrase({ pendingRecords, pendingPhotos }) {
  const parts = [];
  if (pendingRecords > 0) parts.push(plural(pendingRecords, "record", "records"));
  if (pendingPhotos > 0) parts.push(plural(pendingPhotos, "photo", "photos"));
  return parts.join(" and ");
}

const TONE_RANK = { [BANNER_TONE.INFO]: 0, [BANNER_TONE.AMBER]: 1, [BANNER_TONE.RED]: 2 };
const louder = (a, b) => (TONE_RANK[b] > TONE_RANK[a] ? b : a);

/**
 * The banner, or null to show nothing.
 *
 * @param {object} input
 * @param {string|null} input.state    the last run's state (classifySyncOutcome)
 * @param {object} input.facts         from the phone now: { pendingRecords,
 *        pendingPhotos, rejectedRecords, oldestUnsentAt }
 * @param {boolean} input.browserOnline
 * @param {number} input.now
 * @param {{ warnMs, alertMs }} input.thresholds
 *
 * Returns { state, tone, title, ageing, action: { kind, label } | null }.
 * The last-sync line is the component's: it is a time to format, not a rule.
 */
export function selectBanner({ state, facts, browserOnline, now, thresholds }) {
  const pendingRecords = facts?.pendingRecords ?? 0;
  const pendingPhotos = facts?.pendingPhotos ?? 0;
  const rejectedRecords = facts?.rejectedRecords ?? 0;
  const hasUnsent = pendingRecords > 0 || pendingPhotos > 0;
  const unsent = unsentPhrase({ pendingRecords, pendingPhotos });

  const level = hasUnsent ? ageingLevel(facts?.oldestUnsentAt, now, thresholds) : null;
  const ageing =
    level === null ? null : `${unsent} not sent for ${formatAge(now - facts.oldestUnsentAt)}.`;

  const action = (kind) => ({ kind, label: ACTION_LABEL[kind] });
  const make = (issueState, tone, title, kind) => ({
    state: issueState,
    tone: louder(tone, level ?? BANNER_TONE.INFO),
    title,
    ageing,
    action: kind ? action(kind) : null,
  });

  // A person is needed, whatever else is true.
  if (state === SYNC_HEALTH.LOCKED) {
    return make(state, BANNER_TONE.AMBER, "Setu is locked. Unlock to sync.", BANNER_ACTION.UNLOCK);
  }
  if (state === SYNC_HEALTH.SIGN_IN_EXPIRED) {
    return make(
      state,
      hasUnsent ? BANNER_TONE.RED : BANNER_TONE.AMBER,
      "Sign in online to sync. Your records are safe on this phone.",
      BANNER_ACTION.SIGN_IN
    );
  }
  if (state === SYNC_HEALTH.STORAGE_FULL) {
    return make(state, BANNER_TONE.RED, "This phone is out of storage space, so sync stopped.", BANNER_ACTION.FREE_SPACE);
  }
  // Live from the phone, not the last run: a refused record stays refused
  // until someone opens it.
  if (rejectedRecords > 0) {
    return make(
      SYNC_HEALTH.RECORDS_REJECTED,
      BANNER_TONE.RED,
      `The server refused ${plural(rejectedRecords, "record", "records")}. Open ${rejectedRecords === 1 ? "it" : "them"} to see why.`,
      BANNER_ACTION.OPEN_REJECTED
    );
  }
  const retry = browserOnline ? BANNER_ACTION.RETRY : null;
  if (state === SYNC_HEALTH.SERVER_UNREACHABLE && browserOnline) {
    return make(
      state,
      BANNER_TONE.AMBER,
      hasUnsent
        ? `Server unreachable. ${unsent} waiting; nothing is lost.`
        : "Server unreachable. You may not have the latest records.",
      retry
    );
  }
  if (state === SYNC_HEALTH.PHOTOS_STUCK && pendingPhotos > 0) {
    return make(state, BANNER_TONE.AMBER, `${plural(pendingPhotos, "photo is", "photos are")} still waiting to upload.`, retry);
  }
  if (state === SYNC_HEALTH.PARTIAL && hasUnsent) {
    return make(state, BANNER_TONE.AMBER, `Some records did not go through. ${unsent} waiting.`, retry);
  }
  // Offline, or nothing in particular went wrong: say something only when
  // work has been waiting long enough to matter.
  if (level !== null) {
    return make(
      browserOnline ? state ?? SYNC_HEALTH.OK : SYNC_HEALTH.OFFLINE,
      level,
      browserOnline ? "Sync to send them." : "Offline. They will go when you have signal.",
      retry
    );
  }
  return null;
}
