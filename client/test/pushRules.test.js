import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  NOTIFICATION_SCREENS,
  PUSH_STATE,
  base64UrlToBytes,
  isIosDevice,
  pushState,
  rebindDecision,
  sameKey,
  screenFromSearch,
} from "../src/push/pushRules.js";

// The opt-in's states, the iPhone rule, rebinding on a shared phone, and the
// screens a tapped notification may open.

const base = { supported: true, ios: false, standalone: false, permission: "default", serverEnabled: true, subscribed: false };

describe("pushState", () => {
  test("off until turned on; on only with permission and a subscription this user made", () => {
    assert.equal(pushState(base), PUSH_STATE.OFF);
    assert.equal(pushState({ ...base, permission: "granted", subscribed: true }), PUSH_STATE.ON);
    assert.equal(pushState({ ...base, permission: "granted", subscribed: false }), PUSH_STATE.OFF);
    assert.equal(pushState({ ...base, permission: "default", subscribed: true }), PUSH_STATE.OFF);
  });

  test("blocked, unsupported and server-off say so", () => {
    assert.equal(pushState({ ...base, permission: "denied" }), PUSH_STATE.BLOCKED);
    assert.equal(pushState({ ...base, supported: false }), PUSH_STATE.UNSUPPORTED);
    assert.equal(pushState({ ...base, serverEnabled: false }), PUSH_STATE.SERVER_OFF);
    assert.equal(pushState({ ...base, serverEnabled: null }), PUSH_STATE.OFF, "server not asked yet is not 'off'");
  });

  test("an iPhone in a browser tab is told to add Setu to the Home Screen", () => {
    assert.equal(pushState({ ...base, ios: true, standalone: false, supported: false }), PUSH_STATE.NEEDS_INSTALL);
    assert.equal(pushState({ ...base, ios: true, standalone: true }), PUSH_STATE.OFF);
  });
});

describe("isIosDevice", () => {
  test("iPhone, and an iPad that calls itself a Mac", () => {
    assert.equal(isIosDevice({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)" }), true);
    assert.equal(isIosDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 }), true);
    assert.equal(isIosDevice({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 }), false);
    assert.equal(isIosDevice({ userAgent: "Mozilla/5.0 (Linux; Android 14)" }), false);
  });
});

describe("rebindDecision (a shared phone at sign-in)", () => {
  test("kept for a user who turned it on here, removed for anyone else", () => {
    assert.equal(rebindDecision({ browserHasSubscription: false, userOptedIn: true }), "none");
    assert.equal(rebindDecision({ browserHasSubscription: true, userOptedIn: true }), "rebind");
    assert.equal(rebindDecision({ browserHasSubscription: true, userOptedIn: false }), "unsubscribe");
  });
});

describe("keys", () => {
  test("base64url to bytes, and comparing a subscription's key", () => {
    const bytes = base64UrlToBytes("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
    assert.equal(bytes.length, 65);
    assert.equal(bytes[0], 4);
    assert.equal(sameKey(bytes.buffer.slice(0), bytes), true);
    const other = new Uint8Array(bytes);
    other[10] ^= 1;
    assert.equal(sameKey(other.buffer, bytes), false);
    assert.equal(sameKey(null, bytes), true, "a browser that does not report the key keeps it");
  });
});

describe("screenFromSearch", () => {
  test("only a known screen name is read from the URL", () => {
    assert.equal(screenFromSearch("?open=needs-fixing"), "needs-fixing");
    assert.equal(screenFromSearch("?open=reviews&x=1"), "reviews");
    assert.equal(screenFromSearch("?open=record%3Ak7qm-00042"), null);
    assert.equal(screenFromSearch("?open=javascript:alert(1)"), null);
    assert.equal(screenFromSearch(""), null);
    assert.deepEqual(NOTIFICATION_SCREENS, ["records", "needs-fixing", "reviews", "conflicts", "duplicates"]);
  });
});
