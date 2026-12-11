import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";
import { config } from "../config/env.js";
import { requireAuth } from "../middleware/auth.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { endpointHash, isAllowedPushEndpoint, validateSubscription, validateUnsubscribe } from "../push/pushRules.js";
import { createPushHandlers } from "../push/pushHandlers.js";
import { deleteSubscription, saveSubscription } from "../push/pushStore.js";
import { createSubscriptionLimiter } from "../push/subscriptionLimits.js";

// Subscriptions: where the server will send (SSRF), what it accepts, the
// row moving between users on a shared phone, the rate limit, and push off.

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const ASHA = { id: "4a5b6c7d-8e9f-4a0b-8c1d-2e3f4a5b6c7d", role: "field_worker", organizationId: ORG };
const RAVI = { id: "5b6c7d8e-9fa0-4b1c-8d2e-3f4a5b6c7d8e", role: "field_worker", organizationId: ORG };
const DEVICE = "0f8e2a1c-3b4d-4e5f-8a6b-7c8d9e0f1a2b";
const OTHER_DEVICE = "1f8e2a1c-3b4d-4e5f-8a6b-7c8d9e0f1a2b";

function browserKeys() {
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  return { p256dh: ua.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") };
}

const FCM = "https://fcm.googleapis.com/fcm/send/dXNlcjpBc2hh";
const body = (overrides = {}) => ({ deviceId: DEVICE, endpoint: FCM, keys: browserKeys(), ...overrides });

describe("push endpoint allowlist (SSRF)", () => {
  test("the browsers' push services are accepted", () => {
    for (const url of [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com/wp/abc",
      "https://web.push.apple.com/QGuQyavXutnMH",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
    ]) {
      assert.equal(isAllowedPushEndpoint(url), true, url);
    }
  });

  test("anything else is refused", () => {
    for (const url of [
      "http://fcm.googleapis.com/fcm/send/abc", // not https
      "https://fcm.googleapis.com:8443/fcm/send/abc", // another port
      "https://user:pass@fcm.googleapis.com/fcm/send/abc", // credentials
      "https://localhost/push",
      "https://127.0.0.1/push",
      "https://[::1]/push",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/push",
      "https://192.168.1.10/push",
      "https://evil.example.com/push",
      "https://fcm.googleapis.com.evil.example/push", // suffix trick
      "https://evilpush.apple.com/push", // no dot before the suffix
      "https://push.apple.com/push", // the bare suffix
      "https://xnotify.windows.com/w",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
      "",
      null,
      `https://fcm.googleapis.com/${"a".repeat(1100)}`,
    ]) {
      assert.equal(isAllowedPushEndpoint(url), false, String(url));
    }
  });
});

describe("validateSubscription", () => {
  test("accepts PushSubscription.toJSON() plus the install id", () => {
    const parsed = validateSubscription(body());
    assert.ok(parsed.value);
    assert.equal(parsed.value.deviceId, DEVICE);
  });

  test("an endpoint off the allowlist is its own error", () => {
    const parsed = validateSubscription(body({ endpoint: "https://169.254.169.254/latest" }));
    assert.equal(parsed.error.code, "endpoint_not_allowed");
  });

  test("keys of the wrong shape, or no install id, are refused", () => {
    assert.ok(validateSubscription(body({ keys: { p256dh: "AAAA", auth: browserKeys().auth } })).error);
    assert.ok(validateSubscription(body({ keys: { p256dh: browserKeys().p256dh, auth: "AAAA" } })).error);
    assert.ok(validateSubscription(body({ deviceId: "phone-1" })).error);
    assert.ok(validateSubscription(null).error);
    assert.ok(validateUnsubscribe({}).error);
    assert.equal(validateUnsubscribe({ deviceId: DEVICE }).value.endpoint, null);
  });
});

// push_subscriptions in memory, answering exactly the statements pushStore.js
// sends, so the store's own logic is what is tested.
function fakeTable() {
  const rows = [];
  const conn = {
    rows,
    async query(sql, params) {
      const text = sql.replace(/\s+/g, " ").trim();
      if (text.startsWith("SELECT user_id AS userId FROM push_subscriptions WHERE endpoint_hash = ? OR")) {
        const [hash, userId, deviceId] = params;
        return [rows.filter((r) => r.endpointHash === hash || (r.userId === userId && r.deviceId === deviceId))];
      }
      if (text.startsWith("DELETE FROM push_subscriptions WHERE endpoint_hash = ? OR")) {
        const [hash, userId, deviceId] = params;
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (rows[i].endpointHash === hash || (rows[i].userId === userId && rows[i].deviceId === deviceId)) rows.splice(i, 1);
        }
        return [{ affectedRows: before - rows.length }];
      }
      if (text.startsWith("INSERT INTO push_subscriptions")) {
        const [id, userId, organizationId, deviceId, endpoint, endpointHash] = params;
        if (rows.some((r) => r.endpointHash === endpointHash)) throw new Error("ER_DUP_ENTRY endpoint");
        if (rows.some((r) => r.userId === userId && r.deviceId === deviceId)) throw new Error("ER_DUP_ENTRY user device");
        rows.push({ id, userId, organizationId, deviceId, endpoint, endpointHash });
        return [{ affectedRows: 1 }];
      }
      if (text.startsWith("DELETE FROM push_subscriptions WHERE user_id = ? AND (device_id = ? OR endpoint_hash = ?)")) {
        const [userId, deviceId, hash] = params;
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (rows[i].userId === userId && (rows[i].deviceId === deviceId || rows[i].endpointHash === hash)) rows.splice(i, 1);
        }
        return [{ affectedRows: before - rows.length }];
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return conn;
}

describe("subscription rebinding on a shared phone", () => {
  test("the same endpoint from another user moves to them; it is never copied", async () => {
    const table = fakeTable();
    const keys = browserKeys();
    const first = await saveSubscription(table, { userId: ASHA.id, organizationId: ORG, deviceId: DEVICE, endpoint: FCM, ...keys });
    assert.equal(first.previousUserId, null);

    const second = await saveSubscription(table, { userId: RAVI.id, organizationId: ORG, deviceId: DEVICE, endpoint: FCM, ...keys });
    assert.equal(second.previousUserId, ASHA.id);
    assert.equal(table.rows.length, 1);
    assert.equal(table.rows[0].userId, RAVI.id, "Asha no longer gets this phone's notices");
  });

  test("a new endpoint for the same user and install replaces the old row", async () => {
    const table = fakeTable();
    await saveSubscription(table, { userId: ASHA.id, organizationId: ORG, deviceId: DEVICE, endpoint: FCM, ...browserKeys() });
    const fresh = "https://fcm.googleapis.com/fcm/send/bmV3";
    await saveSubscription(table, { userId: ASHA.id, organizationId: ORG, deviceId: DEVICE, endpoint: fresh, ...browserKeys() });
    assert.equal(table.rows.length, 1);
    assert.equal(table.rows[0].endpointHash, endpointHash(fresh));
  });

  test("one user on two installs keeps both", async () => {
    const table = fakeTable();
    await saveSubscription(table, { userId: ASHA.id, organizationId: ORG, deviceId: DEVICE, endpoint: FCM, ...browserKeys() });
    await saveSubscription(table, {
      userId: ASHA.id,
      organizationId: ORG,
      deviceId: OTHER_DEVICE,
      endpoint: "https://web.push.apple.com/b3RoZXI",
      ...browserKeys(),
    });
    assert.equal(table.rows.length, 2);
  });

  test("unsubscribing deletes only the caller's own row, never a colleague's by endpoint", async () => {
    const table = fakeTable();
    await saveSubscription(table, { userId: RAVI.id, organizationId: ORG, deviceId: DEVICE, endpoint: FCM, ...browserKeys() });
    assert.equal(await deleteSubscription(table, { userId: ASHA.id, deviceId: DEVICE, endpoint: FCM }), 0);
    assert.equal(table.rows.length, 1);
    assert.equal(await deleteSubscription(table, { userId: RAVI.id, deviceId: DEVICE, endpoint: null }), 1);
    assert.equal(table.rows.length, 0);
  });
});

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function fakePool({ active = true } = {}) {
  const table = fakeTable();
  const log = [];
  const conn = {
    ...table,
    query: table.query,
    beginTransaction: async () => log.push("begin"),
    commit: async () => log.push("commit"),
    rollback: async () => log.push("rollback"),
    release: () => log.push("release"),
  };
  const store = {
    isActiveUser: async () => active,
    saveSubscription,
    deleteSubscription,
  };
  return { pool: { getConnection: async () => conn, query: table.query }, table, log, store };
}

describe("push handlers", () => {
  test("push off: the key says so, and subscribing answers 503", async () => {
    const { pool, store } = fakePool();
    const handlers = createPushHandlers({ pool, enabled: false, publicKey: null, limiter: createSubscriptionLimiter(), store });
    const key = fakeRes();
    await handlers.getPublicKey({}, key);
    assert.deepEqual(key.body, { enabled: false, publicKey: null });
    const res = fakeRes();
    await handlers.subscribe({ user: ASHA, body: body() }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.reason, "push_disabled");
  });

  test("subscribe saves under the verified user, inside a transaction", async () => {
    const { pool, table, log, store } = fakePool();
    const handlers = createPushHandlers({ pool, enabled: true, publicKey: "BPk", limiter: createSubscriptionLimiter(), store });
    const res = fakeRes();
    await handlers.subscribe({ user: ASHA, body: { ...body(), userId: RAVI.id } }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(table.rows[0].userId, ASHA.id, "a userId in the body is not read");
    assert.deepEqual(log, ["begin", "commit", "release"]);
  });

  test("an endpoint off the allowlist is 400, and nothing is written", async () => {
    const { pool, table, store } = fakePool();
    const handlers = createPushHandlers({ pool, enabled: true, publicKey: "BPk", limiter: createSubscriptionLimiter(), store });
    const res = fakeRes();
    await handlers.subscribe({ user: ASHA, body: body({ endpoint: "https://10.0.0.5/push" }) }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.reason, "endpoint_not_allowed");
    assert.equal(table.rows.length, 0);
  });

  test("a deactivated account cannot subscribe", async () => {
    const { pool, table, log, store } = fakePool({ active: false });
    const handlers = createPushHandlers({ pool, enabled: true, publicKey: "BPk", limiter: createSubscriptionLimiter(), store });
    const res = fakeRes();
    await handlers.subscribe({ user: ASHA, body: body() }, res);
    assert.equal(res.statusCode, 401);
    assert.equal(table.rows.length, 0);
    assert.ok(log.includes("rollback"));
  });

  test("subscribe and unsubscribe share a per-user rate limit, 429 with Retry-After", async () => {
    const { pool, store } = fakePool();
    let clock = 0;
    const limiter = createSubscriptionLimiter({
      limits: { perUser: { max: 3, windowMs: 60_000 }, sweepEveryMs: 60_000 },
      now: () => clock,
    });
    const handlers = createPushHandlers({ pool, enabled: true, publicKey: "BPk", limiter, store });
    for (let i = 0; i < 2; i += 1) await handlers.subscribe({ user: ASHA, body: body() }, fakeRes());
    await handlers.unsubscribe({ user: ASHA, body: { deviceId: DEVICE } }, fakeRes());
    const refused = fakeRes();
    await handlers.subscribe({ user: ASHA, body: body() }, refused);
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.body.reason, "rate_limited");
    assert.ok(Number(refused.headers["Retry-After"]) >= 1);
    const other = fakeRes();
    await handlers.subscribe({ user: RAVI, body: body() }, other);
    assert.equal(other.statusCode, 201, "per user, not global");
    clock += 60_000;
    const later = fakeRes();
    await handlers.subscribe({ user: ASHA, body: body() }, later);
    assert.equal(later.statusCode, 201);
  });

  test("unsubscribe works with push off, so a sign-out still cleans up", async () => {
    const { pool, table, store } = fakePool();
    await saveSubscription(table, { userId: ASHA.id, organizationId: ORG, deviceId: DEVICE, endpoint: FCM, ...browserKeys() });
    const handlers = createPushHandlers({ pool, enabled: false, publicKey: null, limiter: createSubscriptionLimiter(), store });
    const res = fakeRes();
    await handlers.unsubscribe({ user: ASHA, body: { deviceId: DEVICE, endpoint: FCM } }, res);
    assert.deepEqual(res.body, { removed: 1 });
  });
});

describe("routes behind requireAuth", () => {
  test("the public key needs no sign-in; the subscription does", async () => {
    const { pool, store } = fakePool();
    const handlers = createPushHandlers({ pool, enabled: true, publicKey: "BPk", limiter: createSubscriptionLimiter(), store });
    const app = express();
    app.use(express.json());
    app.get("/api/push/public-key", asyncHandler(handlers.getPublicKey));
    app.post("/api/push/subscription", requireAuth, asyncHandler(handlers.subscribe));
    app.delete("/api/push/subscription", requireAuth, asyncHandler(handlers.unsubscribe));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const key = await fetch(`${base}/api/push/public-key`);
      assert.deepEqual(await key.json(), { enabled: true, publicKey: "BPk" });

      const anonymous = await fetch(`${base}/api/push/subscription`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body()),
      });
      assert.equal(anonymous.status, 401);

      const token = jwt.sign({ sub: ASHA.id, role: ASHA.role, org: ORG }, config.jwt.secret, { expiresIn: "5m" });
      const signedIn = await fetch(`${base}/api/push/subscription`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body()),
      });
      assert.equal(signedIn.status, 201);
    } finally {
      server.close();
    }
  });
});
