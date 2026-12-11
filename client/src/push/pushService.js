// Turning Web Push on and off for this install, and keeping the subscription
// with the right user on a shared phone.
//
// A notification is a hint outside sync: it never carries household data
// (server/push/pushTemplates.js), and nothing here is on the capture or sync
// path. Every call that reaches the server is best effort.

import { db } from "../db/index.js";
import { apiFetch } from "../lib/api.js";
import { getDeviceId } from "../lib/device.js";
import { PUSH_STATE, base64UrlToBytes, isIosDevice, pushState, rebindDecision, sameKey } from "./pushRules.js";

const PUBLIC_KEY_PATH = "/api/push/public-key";
const SUBSCRIPTION_PATH = "/api/push/subscription";
// Sign-out waits at most this long for the server to forget the subscription.
const RELEASE_TIMEOUT_MS = 4_000;

// Whether this user turned notifications on here and has not signed out since.
// Dexie meta, plaintext: a flag, nothing personal. Cleared with meta by
// removeAccountFromDevice().
const optInKey = (userId) => `pushOptIn:${userId}`;

export function pushSupported() {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function environment() {
  return {
    supported: pushSupported(),
    ios: isIosDevice({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }),
    standalone: window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true,
    permission: "Notification" in window ? Notification.permission : "default",
  };
}

async function browserSubscription() {
  if (!pushSupported()) return null;
  // Not .ready: that waits forever where no worker is registered (dev with
  // the worker off). getRegistration answers at once.
  const registration = await navigator.serviceWorker.getRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}

async function isOptedIn(userId) {
  return (await db.meta.get(optInKey(userId)))?.value === true;
}

async function serverKey() {
  try {
    const answer = await apiFetch(PUBLIC_KEY_PATH, { auth: false });
    return answer?.enabled ? answer.publicKey : false;
  } catch {
    return null; // Not reachable now: unknown, not "off".
  }
}

/** { state, text } for the settings line, without asking for anything. */
export async function readPushState(userId, { askServer = true } = {}) {
  const env = environment();
  const [subscription, optedIn, key] = await Promise.all([
    browserSubscription().catch(() => null),
    isOptedIn(userId),
    askServer && navigator.onLine ? serverKey() : Promise.resolve(null),
  ]);
  return pushState({
    ...env,
    serverEnabled: key === null ? null : Boolean(key),
    subscribed: Boolean(subscription) && optedIn,
  });
}

async function sendSubscription(subscription) {
  const json = subscription.toJSON();
  await apiFetch(SUBSCRIPTION_PATH, {
    method: "POST",
    body: { deviceId: await getDeviceId(), endpoint: json.endpoint, keys: json.keys },
  });
}

/**
 * From the "Turn on notifications" click, and only from it: the browser's
 * permission prompt is asked here and nowhere else. Returns the new state.
 */
export async function turnOnNotifications(userId) {
  if (!pushSupported()) return PUSH_STATE.UNSUPPORTED;
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? PUSH_STATE.BLOCKED : PUSH_STATE.OFF;

  const key = await serverKey();
  if (!key) return key === false ? PUSH_STATE.SERVER_OFF : PUSH_STATE.OFF;
  const keyBytes = base64UrlToBytes(key);

  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return PUSH_STATE.UNSUPPORTED;
  let subscription = await registration.pushManager.getSubscription();
  // Made under another key (the server's keys were changed): useless now.
  if (subscription && !sameKey(subscription.options?.applicationServerKey, keyBytes)) {
    await subscription.unsubscribe().catch(() => {});
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });

  await sendSubscription(subscription);
  await db.meta.put({ key: optInKey(userId), value: true });
  return PUSH_STATE.ON;
}

/** The "Turn off" button. The server is told if it can be; the browser always forgets. */
export async function turnOffNotifications(userId) {
  await releasePushSubscription(userId);
  return PUSH_STATE.OFF;
}

/**
 * Sign-out and Remove account, before the tokens go: the server is asked to
 * forget this install's subscription (at most RELEASE_TIMEOUT_MS, and only if
 * the browser thinks it is online), then the browser's subscription is
 * removed whatever happened. If the server was not told, its next send to
 * the dead endpoint answers 404/410 and the row is deleted then.
 */
export async function releasePushSubscription(userId) {
  try {
    await db.meta.delete(optInKey(userId));
  } catch {
    // Remove account clears meta anyway.
  }
  const subscription = await browserSubscription().catch(() => null);
  if (navigator.onLine) {
    try {
      await apiFetch(SUBSCRIPTION_PATH, {
        method: "DELETE",
        body: { deviceId: await getDeviceId(), endpoint: subscription?.endpoint ?? null },
        timeoutMs: RELEASE_TIMEOUT_MS,
      });
    } catch {
      // Locked, offline, signed in offline, server down: the browser side below
      // is what makes sure nothing more arrives.
    }
  }
  if (subscription) await subscription.unsubscribe().catch(() => {});
}

/**
 * After an online sign-in: a subscription the browser still holds is moved
 * to this user if they had turned notifications on here, else removed. Never
 * asks for permission. Best effort, not awaited by sign-in.
 */
export async function reconcilePushAfterSignIn(userId) {
  const subscription = await browserSubscription().catch(() => null);
  const decision = rebindDecision({
    browserHasSubscription: Boolean(subscription),
    userOptedIn: await isOptedIn(userId),
  });
  if (decision === "rebind" && Notification.permission === "granted") await sendSubscription(subscription);
  else if (decision !== "none") await subscription.unsubscribe().catch(() => {});
}
