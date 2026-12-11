import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { PUSH_RULES, addCount, classifySendStatus, createUserState, dueAt, isIdle, takeDue } from "../push/pushRules.js";
import { PUSH_KIND } from "../push/pushTemplates.js";
import { createPushService } from "../push/pushService.js";
import { b64urlEncode, generateVapidKeys, parseVapidKeys } from "../push/webPushCrypto.js";

// The queue: counts merged per user, at most one notice per coalescing
// window, supervisor kinds in an hourly digest, sends only on a timer (never
// inside the caller), 404/410 deleting the subscription, failures swallowed.

const MINUTE = 60 * 1000;
const RULES = { ...PUSH_RULES, coalesceMs: 3 * MINUTE, settleMs: 5000, digestMs: 60 * MINUTE };
const T0 = 1_700_000_000_000;

const WORKER = "4a5b6c7d-8e9f-4a0b-8c1d-2e3f4a5b6c7d";
const SUPERVISOR = "5b6c7d8e-9fa0-4b1c-8d2e-3f4a5b6c7d8e";

describe("coalescing and digest rules", () => {
  test("a worker kind waits the settle time, then the coalescing window after a send", () => {
    const state = createUserState();
    addCount(state, PUSH_KIND.SENT_BACK, 1, T0);
    assert.equal(dueAt(state, RULES), T0 + RULES.settleMs);
    assert.equal(takeDue(state, T0 + 1000, RULES), null, "not before the settle time");
    assert.deepEqual(takeDue(state, T0 + RULES.settleMs, RULES), { [PUSH_KIND.SENT_BACK]: 1 });

    const sentAt = T0 + RULES.settleMs;
    addCount(state, PUSH_KIND.SENT_BACK, 2, sentAt + 1000);
    addCount(state, PUSH_KIND.CONFLICT_RESOLVED, 1, sentAt + 2000);
    assert.equal(dueAt(state, RULES), sentAt + RULES.coalesceMs);
    assert.deepEqual(takeDue(state, sentAt + RULES.coalesceMs, RULES), {
      [PUSH_KIND.SENT_BACK]: 2,
      [PUSH_KIND.CONFLICT_RESOLVED]: 1,
    });
  });

  test("supervisor kinds go out at most once an hour, merged", () => {
    const state = createUserState();
    addCount(state, PUSH_KIND.CONFLICTS_OPEN, 1, T0);
    const first = takeDue(state, T0 + RULES.settleMs, RULES);
    assert.deepEqual(first, { [PUSH_KIND.CONFLICTS_OPEN]: 1 }, "the first digest goes after the settle time");

    const digestAt = T0 + RULES.settleMs;
    addCount(state, PUSH_KIND.REVIEWS_WAITING, 4, digestAt + MINUTE);
    addCount(state, PUSH_KIND.REVIEWS_WAITING, 3, digestAt + 10 * MINUTE);
    addCount(state, PUSH_KIND.DUPLICATES_FLAGGED, 1, digestAt + 20 * MINUTE);
    assert.equal(dueAt(state, RULES), digestAt + RULES.digestMs);
    assert.equal(takeDue(state, digestAt + 30 * MINUTE, RULES), null);
    assert.deepEqual(takeDue(state, digestAt + RULES.digestMs, RULES), {
      [PUSH_KIND.REVIEWS_WAITING]: 7,
      [PUSH_KIND.DUPLICATES_FLAGGED]: 1,
    });
  });

  test("a worker notice does not drag a digest out early; the digest keeps waiting", () => {
    const state = createUserState();
    addCount(state, PUSH_KIND.CONFLICTS_OPEN, 1, T0);
    takeDue(state, T0 + RULES.settleMs, RULES);
    addCount(state, PUSH_KIND.REVIEWS_WAITING, 2, T0 + MINUTE);
    addCount(state, PUSH_KIND.SENT_BACK, 1, T0 + 2 * MINUTE);
    const at = T0 + RULES.settleMs + RULES.coalesceMs;
    assert.deepEqual(takeDue(state, at, RULES), { [PUSH_KIND.SENT_BACK]: 1 });
    assert.deepEqual(state.counts, { [PUSH_KIND.REVIEWS_WAITING]: 2 });
    assert.equal(dueAt(state, RULES), T0 + RULES.settleMs + RULES.digestMs);
  });

  test("unknown kinds and non-integer counts are not counted", () => {
    const state = createUserState();
    addCount(state, "householdName", 1, T0);
    addCount(state, PUSH_KIND.SENT_BACK, "Sunita", T0);
    addCount(state, PUSH_KIND.SENT_BACK, 1.5, T0);
    assert.deepEqual(state.counts, {});
    assert.equal(dueAt(state, RULES), null);
  });

  test("a user's state is forgotten only once every window has closed", () => {
    const state = createUserState();
    addCount(state, PUSH_KIND.CONFLICTS_OPEN, 1, T0);
    takeDue(state, T0 + RULES.settleMs, RULES);
    assert.equal(isIdle(state, T0 + RULES.coalesceMs + RULES.settleMs, RULES), false, "the digest hour is still open");
    assert.equal(isIdle(state, T0 + RULES.settleMs + RULES.digestMs, RULES), true);
  });

  test("what a push service's answer means", () => {
    assert.equal(classifySendStatus(201), "ok");
    assert.equal(classifySendStatus(404), "gone");
    assert.equal(classifySendStatus(410), "gone");
    assert.equal(classifySendStatus(429), "failed");
    assert.equal(classifySendStatus(500), "failed");
  });
});

// A manual clock and timer list, so nothing waits on real time.
function harness({ status = 201, fetchThrows = false, storeThrows = false, enabled = true } = {}) {
  let clock = T0;
  const timers = [];
  const sent = [];
  const deleted = [];
  const succeeded = [];
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  const subscription = (id) => ({
    id,
    endpoint: `https://fcm.googleapis.com/fcm/send/${id}`,
    p256dh: b64urlEncode(ua.getPublicKey()),
    auth: b64urlEncode(crypto.randomBytes(16)),
  });
  const store = {
    subscriptionsForUser: async (db, userId) => {
      if (storeThrows) throw new Error("database down");
      return [subscription(`sub-${userId.slice(0, 4)}`)];
    },
    subscribedUsersInOrganization: async () => [WORKER, SUPERVISOR],
    deleteById: async (db, id) => deleted.push(id),
    markSuccess: async (db, id) => succeeded.push(id),
    staleSubscriptions: async () => [{ ...subscription("stale"), userId: WORKER, days: 4 }],
    markStaleNotified: async () => {},
  };
  const logs = [];
  const push = createPushService({
    db: {},
    vapid: enabled ? parseVapidKeys(generateVapidKeys()).value : null,
    subject: "mailto:admin@example.org",
    rules: RULES,
    store,
    fetchImpl: async (url, init) => {
      if (fetchThrows) throw new Error("connect ECONNREFUSED");
      sent.push({ url, init });
      return { status };
    },
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { fn, at: clock + ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timer.cleared = true;
    },
    log: { error: (...a) => logs.push(a), warn: (...a) => logs.push(a) },
  });
  // Moves the clock and runs every timer now due, awaiting what they start.
  async function advance(ms) {
    clock += ms;
    for (;;) {
      const due = timers.find((t) => !t.cleared && t.at <= clock);
      if (!due) break;
      due.cleared = true;
      await due.fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { push, sent, deleted, succeeded, logs, advance };
}

describe("push service", () => {
  test("notify() never sends by itself: sends happen later, on the timer", async () => {
    const h = harness();
    h.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    assert.equal(h.sent.length, 0, "nothing sent inside the caller");
    await h.advance(RULES.settleMs);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].init.redirect, "error");
  });

  test("a burst becomes one notice with the counts merged", async () => {
    const h = harness();
    for (let i = 0; i < 5; i += 1) h.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    assert.deepEqual(h.push.pending(WORKER), { [PUSH_KIND.SENT_BACK]: 5 });
    await h.advance(RULES.settleMs);
    assert.equal(h.sent.length, 1);
    await h.advance(RULES.coalesceMs);
    assert.equal(h.sent.length, 1, "nothing more was waiting");
  });

  test("a second event inside the window waits for it", async () => {
    const h = harness();
    h.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    await h.advance(RULES.settleMs);
    h.push.notify([WORKER], PUSH_KIND.CONFLICT_RESOLVED);
    await h.advance(MINUTE);
    assert.equal(h.sent.length, 1);
    await h.advance(RULES.coalesceMs);
    assert.equal(h.sent.length, 2);
  });

  test("404 and 410 delete the subscription; 2xx marks success", async () => {
    for (const status of [404, 410]) {
      const h = harness({ status });
      h.push.notify([WORKER], PUSH_KIND.SENT_BACK);
      await h.advance(RULES.settleMs);
      assert.deepEqual(h.deleted, ["sub-4a5b"]);
    }
    const ok = harness({ status: 201 });
    ok.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    await ok.advance(RULES.settleMs);
    assert.deepEqual(ok.succeeded, ["sub-4a5b"]);
    assert.deepEqual(ok.deleted, []);
  });

  test("a failed send or a failed database read is logged, never thrown", async () => {
    const network = harness({ fetchThrows: true });
    network.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    await assert.doesNotReject(network.advance(RULES.settleMs));
    assert.equal(network.deleted.length, 0, "a network failure is not 'gone'");
    assert.ok(network.logs.length > 0);

    const database = harness({ storeThrows: true });
    database.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    await assert.doesNotReject(database.advance(RULES.settleMs));
    assert.ok(database.logs.length > 0);
  });

  test("with no VAPID keys every method is a no-op", async () => {
    const h = harness({ enabled: false });
    assert.equal(h.push.enabled, false);
    h.push.notify([WORKER], PUSH_KIND.SENT_BACK);
    await h.push.notifyOrganization("org", ["field_worker"], PUSH_KIND.FORM_PUBLISHED);
    assert.equal(await h.push.notifyStaleInstalls(3), 0);
    await h.advance(RULES.digestMs);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.push.pending(WORKER), {});
  });

  test("notifyOrganization leaves out the user who caused it", async () => {
    const h = harness();
    await h.push.notifyOrganization("org", ["supervisor"], PUSH_KIND.CONFLICTS_OPEN, 2, { exceptUserId: WORKER });
    assert.deepEqual(h.push.pending(WORKER), {});
    assert.deepEqual(h.push.pending(SUPERVISOR), { [PUSH_KIND.CONFLICTS_OPEN]: 2 });
  });

  test("the stale check sends to the one install, straight away", async () => {
    const h = harness();
    assert.equal(await h.push.notifyStaleInstalls(3), 1);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].init.headers.Topic, "setu-stale");
  });
});
