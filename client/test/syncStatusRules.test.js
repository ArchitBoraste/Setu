import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  AGEING_DEFAULTS,
  BANNER_ACTION,
  BANNER_TONE,
  RETRY_BACKOFF,
  SYNC_HEALTH,
  ageingLevel,
  ageingThresholds,
  autoRetryCeiling,
  autoRetryDelay,
  classifySyncOutcome,
  emptyHealth,
  formatAge,
  isQuotaError,
  nextHealth,
  selectBanner,
} from "../src/sync/syncStatusRules.js";
import { jitteredBackoff } from "../src/sync/backoff.js";

// The sync banner's decisions: what a sync's outcome was, how old unsent work
// is, which banner (if any) to show, and when to try again by itself.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 1_765_000_000_000;
const THRESHOLDS = ageingThresholds({});

// A summary as emptySummary() in syncEngine.js makes it, plus overrides.
function summary(overrides = {}) {
  return {
    attempted: 0,
    accepted: 0,
    conflicts: 0,
    rejected: 0,
    failed: 0,
    photosUploaded: 0,
    photosFailed: 0,
    photosWaiting: 0,
    photoError: null,
    unreadable: 0,
    needsOnlineSignIn: false,
    locked: false,
    transportError: null,
    transportKind: null,
    storageFull: false,
    signedOut: false,
    scopeChanged: false,
    ...overrides,
  };
}

const facts = (overrides = {}) => ({
  pendingRecords: 0,
  pendingPhotos: 0,
  rejectedRecords: 0,
  oldestUnsentAt: null,
  ...overrides,
});

describe("classifySyncOutcome", () => {
  test("each failure becomes its state", () => {
    assert.equal(classifySyncOutcome(summary({ locked: true })), SYNC_HEALTH.LOCKED);
    assert.equal(classifySyncOutcome(summary({ needsOnlineSignIn: true })), SYNC_HEALTH.SIGN_IN_EXPIRED);
    assert.equal(classifySyncOutcome(summary({ storageFull: true })), SYNC_HEALTH.STORAGE_FULL);
    assert.equal(classifySyncOutcome(summary({ rejected: 2, attempted: 3, accepted: 1 })), SYNC_HEALTH.RECORDS_REJECTED);
    assert.equal(classifySyncOutcome(summary({ photosWaiting: 1 })), SYNC_HEALTH.PHOTOS_STUCK);
    assert.equal(classifySyncOutcome(summary({ photoError: "daily limit" })), SYNC_HEALTH.PHOTOS_STUCK);
    assert.equal(classifySyncOutcome(summary({ failed: 1 })), SYNC_HEALTH.PARTIAL);
    assert.equal(classifySyncOutcome(summary({ unreadable: 1 })), SYNC_HEALTH.PARTIAL);
    assert.equal(classifySyncOutcome(summary({ attempted: 2, accepted: 2 })), SYNC_HEALTH.OK);
  });

  test("no answer is offline when the browser says so, server unreachable when it does not", () => {
    const noAnswer = summary({ transportError: "Could not reach the server", transportKind: "network" });
    assert.equal(classifySyncOutcome(noAnswer, { browserOnline: false }), SYNC_HEALTH.OFFLINE);
    assert.equal(classifySyncOutcome(noAnswer, { browserOnline: true }), SYNC_HEALTH.SERVER_UNREACHABLE);
    const serverError = summary({ transportError: "Internal server error", transportKind: "server" });
    assert.equal(classifySyncOutcome(serverError, { browserOnline: true }), SYNC_HEALTH.SERVER_UNREACHABLE);
  });

  test("a run that needed a person is that, whatever else it says", () => {
    assert.equal(
      classifySyncOutcome(summary({ needsOnlineSignIn: true, transportError: "x" }), { browserOnline: false }),
      SYNC_HEALTH.SIGN_IN_EXPIRED
    );
  });

  test("nobody signed in is no state", () => {
    assert.equal(classifySyncOutcome(summary({ signedOut: true })), null);
    assert.equal(classifySyncOutcome(null), null);
  });
});

describe("isQuotaError", () => {
  test("Dexie's own, an AbortError wrapping one, and a cause chain", () => {
    assert.equal(isQuotaError({ name: "QuotaExceededError" }), true);
    assert.equal(isQuotaError({ name: "AbortError", inner: { name: "QuotaExceededError" } }), true);
    assert.equal(isQuotaError({ name: "Error", cause: { name: "NS_ERROR_DOM_QUOTA_REACHED" } }), true);
    assert.equal(isQuotaError({ name: "TypeError" }), false);
    assert.equal(isQuotaError(null), false);
  });
});

describe("ageing thresholds", () => {
  test("24 h amber and 72 h red by default", () => {
    assert.deepEqual(AGEING_DEFAULTS, { warnHours: 24, alertHours: 72 });
    assert.equal(ageingLevel(NOW - 23 * HOUR, NOW, THRESHOLDS), null);
    assert.equal(ageingLevel(NOW - 24 * HOUR, NOW, THRESHOLDS), BANNER_TONE.AMBER);
    assert.equal(ageingLevel(NOW - 71 * HOUR, NOW, THRESHOLDS), BANNER_TONE.AMBER);
    assert.equal(ageingLevel(NOW - 72 * HOUR, NOW, THRESHOLDS), BANNER_TONE.RED);
    assert.equal(ageingLevel(null, NOW, THRESHOLDS), null);
  });

  test("configurable, fractions allowed for a demo, red never below amber, junk ignored", () => {
    const demo = ageingThresholds({ VITE_UNSENT_WARN_HOURS: "0.01", VITE_UNSENT_ALERT_HOURS: "0.02" });
    assert.equal(demo.warnMs, 36_000);
    assert.equal(demo.alertMs, 72_000);
    const upsideDown = ageingThresholds({ VITE_UNSENT_WARN_HOURS: "48", VITE_UNSENT_ALERT_HOURS: "12" });
    assert.equal(upsideDown.alertMs, upsideDown.warnMs);
    const junk = ageingThresholds({ VITE_UNSENT_WARN_HOURS: "soon", VITE_UNSENT_ALERT_HOURS: "-1" });
    assert.deepEqual(junk, THRESHOLDS);
  });

  test("ages are rounded down, never older than they are", () => {
    assert.equal(formatAge(2 * DAY + 23 * HOUR), "2 days");
    assert.equal(formatAge(DAY), "1 day");
    assert.equal(formatAge(5 * HOUR + 59 * 60 * 1000), "5 hours");
    assert.equal(formatAge(61 * 1000), "1 minute");
    assert.equal(formatAge(10 * 1000), "under a minute");
  });
});

describe("selectBanner", () => {
  const base = { browserOnline: true, now: NOW, thresholds: THRESHOLDS };

  test("quiet when all is well", () => {
    assert.equal(selectBanner({ ...base, state: SYNC_HEALTH.OK, facts: facts() }), null);
    assert.equal(selectBanner({ ...base, state: null, facts: facts() }), null);
  });

  test("never alarms on a plain offline state with nothing pending", () => {
    assert.equal(selectBanner({ ...base, browserOnline: false, state: SYNC_HEALTH.OFFLINE, facts: facts() }), null);
    assert.equal(
      selectBanner({ ...base, browserOnline: false, state: SYNC_HEALTH.SERVER_UNREACHABLE, facts: facts() }),
      null,
      "an old unreachable result read while offline says nothing either"
    );
  });

  test("offline with fresh unsent work stays quiet; old work is amber, then red", () => {
    const offline = { ...base, browserOnline: false, state: SYNC_HEALTH.OFFLINE };
    assert.equal(selectBanner({ ...offline, facts: facts({ pendingRecords: 3, oldestUnsentAt: NOW - HOUR }) }), null);

    const amber = selectBanner({ ...offline, facts: facts({ pendingRecords: 3, oldestUnsentAt: NOW - 2 * DAY }) });
    assert.equal(amber.tone, BANNER_TONE.AMBER);
    assert.equal(amber.ageing, "3 records not sent for 2 days.");
    assert.equal(amber.action, null, "nothing to press while offline");

    const red = selectBanner({ ...offline, facts: facts({ pendingRecords: 1, pendingPhotos: 2, oldestUnsentAt: NOW - 4 * DAY }) });
    assert.equal(red.tone, BANNER_TONE.RED);
    assert.equal(red.ageing, "1 record and 2 photos not sent for 4 days.");
  });

  test("online and old: Retry", () => {
    const banner = selectBanner({ ...base, state: SYNC_HEALTH.OK, facts: facts({ pendingRecords: 1, oldestUnsentAt: NOW - 2 * DAY }) });
    assert.equal(banner.action.kind, BANNER_ACTION.RETRY);
  });

  test("server unreachable says so, with Retry", () => {
    const banner = selectBanner({
      ...base,
      state: SYNC_HEALTH.SERVER_UNREACHABLE,
      facts: facts({ pendingRecords: 2, oldestUnsentAt: NOW - HOUR }),
    });
    assert.equal(banner.state, SYNC_HEALTH.SERVER_UNREACHABLE);
    assert.match(banner.title, /^Server unreachable\. 2 records waiting/);
    assert.deepEqual(banner.action, { kind: BANNER_ACTION.RETRY, label: "Retry" });
    assert.equal(banner.tone, BANNER_TONE.AMBER);
  });

  test("ageing makes any banner louder, never quieter", () => {
    const banner = selectBanner({
      ...base,
      state: SYNC_HEALTH.SERVER_UNREACHABLE,
      facts: facts({ pendingRecords: 2, oldestUnsentAt: NOW - 5 * DAY }),
    });
    assert.equal(banner.tone, BANNER_TONE.RED);
    assert.equal(banner.ageing, "2 records not sent for 5 days.");
  });

  test("each state that needs a person gets its one action", () => {
    const cases = [
      [SYNC_HEALTH.SIGN_IN_EXPIRED, BANNER_ACTION.SIGN_IN, "Sign in"],
      [SYNC_HEALTH.LOCKED, BANNER_ACTION.UNLOCK, "Unlock"],
      [SYNC_HEALTH.STORAGE_FULL, BANNER_ACTION.FREE_SPACE, "Free space"],
    ];
    for (const [state, kind, label] of cases) {
      const banner = selectBanner({ ...base, state, facts: facts() });
      assert.deepEqual(banner.action, { kind, label }, state);
    }
  });

  test("sign-in expired with unsent work is red", () => {
    const banner = selectBanner({ ...base, state: SYNC_HEALTH.SIGN_IN_EXPIRED, facts: facts({ pendingRecords: 1, oldestUnsentAt: NOW }) });
    assert.equal(banner.tone, BANNER_TONE.RED);
  });

  test("refused records come from the phone, not the last run, and open the list", () => {
    const banner = selectBanner({ ...base, state: SYNC_HEALTH.OK, facts: facts({ rejectedRecords: 2 }) });
    assert.equal(banner.state, SYNC_HEALTH.RECORDS_REJECTED);
    assert.deepEqual(banner.action, { kind: BANNER_ACTION.OPEN_REJECTED, label: "Open rejected records" });
    assert.equal(selectBanner({ ...base, state: SYNC_HEALTH.RECORDS_REJECTED, facts: facts() }), null, "fixed since");
  });

  test("photos stuck only while photos are still waiting", () => {
    const stuck = selectBanner({ ...base, state: SYNC_HEALTH.PHOTOS_STUCK, facts: facts({ pendingPhotos: 2, pendingRecords: 1, oldestUnsentAt: NOW }) });
    assert.equal(stuck.state, SYNC_HEALTH.PHOTOS_STUCK);
    assert.equal(selectBanner({ ...base, state: SYNC_HEALTH.PHOTOS_STUCK, facts: facts() }), null);
  });

  test("partial success with work left says so", () => {
    const banner = selectBanner({ ...base, state: SYNC_HEALTH.PARTIAL, facts: facts({ pendingRecords: 1, oldestUnsentAt: NOW }) });
    assert.equal(banner.state, SYNC_HEALTH.PARTIAL);
    assert.equal(banner.action.kind, BANNER_ACTION.RETRY);
  });
});

describe("consecutive failures and backoff", () => {
  test("failures count up, a success resets, locked counts neither way", () => {
    let health = emptyHealth();
    health = nextHealth(health, SYNC_HEALTH.SERVER_UNREACHABLE, NOW);
    health = nextHealth(health, SYNC_HEALTH.OFFLINE, NOW + 1);
    assert.equal(health.consecutiveFailures, 2);
    health = nextHealth(health, SYNC_HEALTH.LOCKED, NOW + 2);
    assert.equal(health.consecutiveFailures, 2);
    assert.equal(health.lastSuccessAt, null);
    health = nextHealth(health, SYNC_HEALTH.OK, NOW + 3);
    assert.equal(health.consecutiveFailures, 0);
    assert.equal(health.lastSuccessAt, NOW + 3);
    health = nextHealth(health, SYNC_HEALTH.RECORDS_REJECTED, NOW + 4);
    assert.equal(health.consecutiveFailures, 0, "the server answered: not a failure to retry");
  });

  test("retries back off with the engine's full-jitter doubling, capped", () => {
    const low = () => 0;
    const high = () => 1;
    const at = (n, random) => autoRetryDelay({ lastState: SYNC_HEALTH.SERVER_UNREACHABLE, consecutiveFailures: n }, {}, random);
    assert.equal(at(1, high), RETRY_BACKOFF.baseMs);
    assert.equal(at(2, high), 2 * RETRY_BACKOFF.baseMs);
    assert.equal(at(1, low), RETRY_BACKOFF.baseMs / 2);
    assert.equal(at(20, high), RETRY_BACKOFF.maxMs);
    assert.equal(at(3, () => 0.5), jitteredBackoff(3, RETRY_BACKOFF, () => 0.5));
    const health = { lastState: SYNC_HEALTH.PARTIAL, consecutiveFailures: 3 };
    assert.equal(autoRetryCeiling(health), 4 * RETRY_BACKOFF.baseMs, "what the banner says is the longest wait");
    assert.ok(autoRetryDelay(health) <= autoRetryCeiling(health));
  });

  test("no retry by itself for what needs a person, or while offline", () => {
    for (const state of [SYNC_HEALTH.SIGN_IN_EXPIRED, SYNC_HEALTH.LOCKED, SYNC_HEALTH.STORAGE_FULL, SYNC_HEALTH.OK, SYNC_HEALTH.OFFLINE]) {
      assert.equal(autoRetryDelay({ lastState: state, consecutiveFailures: 1 }), null, state);
    }
    assert.equal(
      autoRetryDelay({ lastState: SYNC_HEALTH.SERVER_UNREACHABLE, consecutiveFailures: 1 }, { browserOnline: false }),
      null
    );
  });
});
