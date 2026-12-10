import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { importDataKey, newDataKeyBytes } from "../src/crypto/cipher.js";
import {
  LOCK_EVENT,
  LockedError,
  cacheGet,
  cachePut,
  cacheSize,
  checkIdle,
  currentSession,
  isUnlocked,
  lockSession,
  noteActivity,
  requireSession,
  setAutoLockMs,
  startSession,
  setClockForTests,
} from "../src/crypto/keySession.js";

// The key lives only here, and auto-lock takes it away. A controllable clock
// stands in for time; timers are recorded and fired by hand.

const clock = { t: 0, timers: [] };
setClockForTests({
  now: () => clock.t,
  setTimeout: (fn, ms) => {
    const timer = { fn, at: clock.t + ms };
    clock.timers.push(timer);
    return timer;
  },
  clearTimeout: (timer) => {
    clock.timers = clock.timers.filter((t) => t !== timer);
  },
});

function advance(ms) {
  clock.t += ms;
  for (const timer of [...clock.timers]) {
    if (timer.at <= clock.t && clock.timers.includes(timer)) {
      clock.timers = clock.timers.filter((t) => t !== timer);
      timer.fn();
    }
  }
}

globalThis.window ??= new EventTarget();
const locks = [];
window.addEventListener(LOCK_EVENT, (event) => locks.push(event.detail.reason));

async function unlockFor(userId = "u1") {
  startSession({ userId, keyId: "k1", key: await importDataKey(newDataKeyBytes()) });
}

beforeEach(() => {
  lockSession("test");
  locks.length = 0;
  clock.timers = [];
  setAutoLockMs(15 * 60_000);
});

describe("key session", () => {
  test("15 minutes idle by default", async () => {
    const { DEFAULT_AUTO_LOCK_MS } = await import("../src/crypto/keySession.js");
    assert.equal(DEFAULT_AUTO_LOCK_MS, 15 * 60_000);
  });

  test("auto-lock after the idle time clears the key and the cache", async () => {
    await unlockFor();
    const session = currentSession();
    cachePut("setu:records:r1:payload", { iv: "iv1" }, { head_name: "Sunita Patil" });
    assert.equal(cacheSize(), 1);

    advance(15 * 60_000 - 1);
    assert.equal(isUnlocked(), true);

    advance(1);
    assert.equal(isUnlocked(), false);
    assert.equal(currentSession(), null);
    assert.equal(session.key, null, "the key reference is dropped, not just the session");
    assert.equal(session.cache.size, 0, "the cache map itself is emptied");
    assert.equal(cacheSize(), 0);
    assert.equal(cacheGet("setu:records:r1:payload", { iv: "iv1" }), undefined);
    assert.deepEqual(locks, ["idle"]);
    assert.throws(() => requireSession(), LockedError);
  });

  test("activity pushes the deadline back by the full idle time", async () => {
    await unlockFor();
    advance(10 * 60_000);
    noteActivity();
    advance(10 * 60_000);
    assert.equal(isUnlocked(), true);
    advance(5 * 60_000);
    assert.equal(isUnlocked(), false);
  });

  test("a timer that never fired (a sleeping phone) still locks when the page is looked at again", async () => {
    await unlockFor();
    clock.timers = []; // the browser dropped it
    clock.t += 60 * 60_000;
    assert.equal(isUnlocked(), true);
    checkIdle();
    assert.equal(isUnlocked(), false);
  });

  test("the idle time is configurable", async () => {
    await unlockFor();
    setAutoLockMs(60_000);
    advance(60_000);
    assert.equal(isUnlocked(), false);
  });

  test("the cache hands out copies, and misses for a different write of the same field", async () => {
    await unlockFor();
    cachePut("k", { iv: "a" }, { name: "Sunita" });
    const copy = cacheGet("k", { iv: "a" });
    copy.name = "changed";
    assert.deepEqual(cacheGet("k", { iv: "a" }), { name: "Sunita" });
    assert.equal(cacheGet("k", { iv: "b" }), undefined);
  });

  test("requireSession refuses another user's session", async () => {
    await unlockFor("u1");
    assert.equal(requireSession("u1").userId, "u1");
    assert.throws(() => requireSession("u2"), LockedError);
  });
});
