// What the notifications opt-in shows and decides, from plain data.
//
// Pure: no navigator, no Dexie. Tested in client/test/pushRules.test.js.

export const PUSH_STATE = Object.freeze({
  // The browser has no service worker, PushManager or Notification.
  UNSUPPORTED: "unsupported",
  // An iPhone or iPad in a browser tab: Web Push needs the app added to the
  // Home Screen (iOS 16.4 and later).
  NEEDS_INSTALL: "needs_install",
  // The server has no VAPID keys, or cannot be asked right now.
  SERVER_OFF: "server_off",
  // The person (or the browser) said no. Only the browser's settings undo it.
  BLOCKED: "blocked",
  ON: "on",
  OFF: "off",
});

/**
 * An iPhone, iPod or iPad. iPadOS reports itself as a Mac, so a "Macintosh"
 * with a touch screen counts too.
 */
export function isIosDevice({ userAgent = "", maxTouchPoints = 0 } = {}) {
  if (/iPhone|iPad|iPod/.test(userAgent)) return true;
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}

/**
 * @param {object} env
 *   supported      service worker + PushManager + Notification all present
 *   ios, standalone   from isIosDevice and display-mode
 *   permission     Notification.permission
 *   serverEnabled  GET /api/push/public-key said enabled (null: not asked yet)
 *   subscribed     the browser holds a subscription AND this user opted in
 */
export function pushState({ supported, ios, standalone, permission, serverEnabled, subscribed }) {
  if (ios && !standalone) return PUSH_STATE.NEEDS_INSTALL;
  if (!supported) return PUSH_STATE.UNSUPPORTED;
  if (permission === "denied") return PUSH_STATE.BLOCKED;
  if (subscribed && permission === "granted") return PUSH_STATE.ON;
  if (serverEnabled === false) return PUSH_STATE.SERVER_OFF;
  return PUSH_STATE.OFF;
}

export const PUSH_STATE_TEXT = Object.freeze({
  [PUSH_STATE.UNSUPPORTED]: "This browser cannot show notifications.",
  [PUSH_STATE.NEEDS_INSTALL]:
    "On iPhone and iPad, notifications work only when Setu is added to the Home Screen (iOS 16.4 or later): tap Share, then Add to Home Screen, and open Setu from there.",
  [PUSH_STATE.SERVER_OFF]: "Notifications are not available from this server.",
  [PUSH_STATE.BLOCKED]:
    "Notifications are blocked for Setu in this browser. Allow them in the browser's site settings, then turn them on here.",
  [PUSH_STATE.ON]: "Notifications are on for this phone.",
  [PUSH_STATE.OFF]: "Notifications are off.",
});

/**
 * At an online sign-in, what to do with a subscription the browser still
 * holds. A browser has one per site, so it may be left from whoever used the
 * phone before. It is kept (and moved to this user on the server) only if this
 * user turned notifications on here and has not signed out since; otherwise
 * it is removed, so nobody gets notices they did not ask for.
 */
export function rebindDecision({ browserHasSubscription, userOptedIn }) {
  if (!browserHasSubscription) return "none";
  return userOptedIn ? "rebind" : "unsubscribe";
}

/** A VAPID public key (base64url) as the bytes PushManager.subscribe wants. */
export function base64UrlToBytes(text) {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Whether an existing subscription was made with this server key. */
export function sameKey(subscriptionKey, serverKeyBytes) {
  if (!subscriptionKey) return true; // Some browsers do not report it; keep it.
  const a = new Uint8Array(subscriptionKey);
  if (a.length !== serverKeyBytes.length) return false;
  return a.every((byte, i) => byte === serverKeyBytes[i]);
}

// The screens a notification may open. The same list is in
// client/public/push-sw.js and server/push/pushTemplates.js (SCREEN); a test
// holds the three together. A name, never an id: the URL is in history.
export const NOTIFICATION_SCREENS = Object.freeze(["records", "needs-fixing", "reviews", "conflicts", "duplicates"]);
export const OPEN_PARAM = "open";

/** The screen named in the page's query string, or null. */
export function screenFromSearch(search) {
  const value = new URLSearchParams(search).get(OPEN_PARAM);
  return NOTIFICATION_SCREENS.includes(value) ? value : null;
}
