// Setu's Web Push handlers, loaded into the generated service worker with
// importScripts (workbox.importScripts in vite.config.js).
//
// A CLASSIC SCRIPT, NOT A MODULE, because the service worker vite-plugin-pwa
// builds is a classic worker and importScripts loads only classic scripts. It
// declares nothing global except __setuPush, for the test
// (client/test/pushSw.test.js runs this file in node:vm).
//
// WHAT IT DOES NOT DO. It never fetches, never touches a cache and never
// reads IndexedDB: the data key exists only in the page's memory, so a
// service worker cannot read or send a record (CLAUDE.md, "Sync alerts and
// push notifications"). A notice only says something is waiting. Tapping it
// focuses Setu (or opens it) at a screen; the app unlocks and syncs as it
// always does.
//
// WHAT IT SHOWS. The server's generic text (counts only, no household data,
// server/push/pushTemplates.js), checked here again: anything unexpected
// falls back to fixed text rather than being shown as sent.

(function (scope) {
  "use strict";

  // The same names as client/src/push/pushRules.js and the server's SCREEN.
  var SCREENS = ["records", "needs-fixing", "reviews", "conflicts", "duplicates"];
  var DEFAULTS = {
    title: "Setu",
    body: "Setu has updates. Open the app to sync.",
    tag: "setu-updates",
    screen: "records",
  };
  var TAG_RE = /^setu-[a-z]{1,20}$/;

  function readPayload(data) {
    if (!data) return null;
    try {
      return data.json();
    } catch {
      return null;
    }
  }

  function text(value, max, fallback) {
    return typeof value === "string" && value.length > 0 && value.length <= max ? value : fallback;
  }

  /** What to show for a push payload, whatever arrived. */
  function notificationFrom(payload) {
    var p = payload && typeof payload === "object" && payload.v === 1 ? payload : {};
    return {
      title: text(p.title, 60, DEFAULTS.title),
      body: text(p.body, 400, DEFAULTS.body),
      tag: typeof p.tag === "string" && TAG_RE.test(p.tag) ? p.tag : DEFAULTS.tag,
      screen: SCREENS.indexOf(p.screen) !== -1 ? p.screen : DEFAULTS.screen,
    };
  }

  /** The app at a screen. Only a screen's name is ever in the URL. */
  function urlFor(screen) {
    var name = SCREENS.indexOf(screen) !== -1 ? screen : DEFAULTS.screen;
    return new URL("/?open=" + encodeURIComponent(name), scope.location.origin).href;
  }

  function openApp(screen) {
    return scope.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (windows) {
      var open = windows.filter(function (client) {
        return new URL(client.url).origin === scope.location.origin;
      })[0];
      // A window already open is focused and told, never navigated: a reload
      // would drop the key from memory and lose a half-filled form.
      if (open) {
        return Promise.resolve(open.focus ? open.focus() : open).then(function () {
          open.postMessage({ type: "setu:open", screen: screen });
          return open;
        });
      }
      return scope.clients.openWindow(urlFor(screen));
    });
  }

  scope.addEventListener("push", function (event) {
    var shown = notificationFrom(readPayload(event.data));
    event.waitUntil(
      scope.registration.showNotification(shown.title, {
        body: shown.body,
        tag: shown.tag,
        // A newer notice replacing an unread one still makes a sound.
        renotify: true,
        icon: "/pwa-192x192.png",
        badge: "/badge-96x96.png",
        data: { screen: shown.screen },
      })
    );
  });

  scope.addEventListener("notificationclick", function (event) {
    event.notification.close();
    var data = event.notification.data || {};
    var screen = SCREENS.indexOf(data.screen) !== -1 ? data.screen : DEFAULTS.screen;
    event.waitUntil(openApp(screen));
  });

  scope.__setuPush = { SCREENS: SCREENS, notificationFrom: notificationFrom, urlFor: urlFor };
})(self);
