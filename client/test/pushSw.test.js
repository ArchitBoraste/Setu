import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { NOTIFICATION_SCREENS } from "../src/push/pushRules.js";
import { SCREEN } from "../../server/push/pushTemplates.js";

// public/push-sw.js, run in node:vm with a fake service-worker global: what a
// push shows, where a tap goes, and that it never fetches or caches.

const SOURCE_URL = new URL("../public/push-sw.js", import.meta.url);
const SOURCE = fs.readFileSync(SOURCE_URL, "utf8");
const ORIGIN = "https://setu.example.org";

function load({ windows = [] } = {}) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    registration: {
      showNotification: async (title, options) => {
        shown.push({ title, options });
      },
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url) => {
        opened.push(url);
        return { url };
      },
    },
  };
  vm.runInNewContext(SOURCE, { self, URL, Promise, JSON });
  return { self, listeners, shown, opened };
}

function pushEvent(json) {
  const waits = [];
  return {
    data: json === undefined ? null : { json: () => (typeof json === "string" ? JSON.parse(json) : json) },
    waitUntil: (p) => waits.push(p),
    done: () => Promise.all(waits),
  };
}

function clickEvent(data) {
  const waits = [];
  let closed = false;
  return {
    notification: { data, close: () => (closed = true) },
    waitUntil: (p) => waits.push(p),
    done: () => Promise.all(waits),
    get closed() {
      return closed;
    },
  };
}

describe("push-sw.js push handler", () => {
  test("shows the server's notice with icon, badge, tag and screen", async () => {
    const sw = load();
    const event = pushEvent({
      v: 1,
      title: "Setu",
      body: "2 records were sent back for fixing. Open Setu to see it.",
      tag: "setu-updates",
      screen: "needs-fixing",
    });
    sw.listeners.push(event);
    await event.done();
    assert.equal(sw.shown.length, 1);
    const { title, options } = sw.shown[0];
    assert.equal(title, "Setu");
    assert.equal(options.body, "2 records were sent back for fixing. Open Setu to see it.");
    assert.equal(options.tag, "setu-updates");
    assert.equal(options.icon, "/pwa-192x192.png");
    assert.equal(options.badge, "/badge-96x96.png");
    assert.equal(options.data.screen, "needs-fixing");
  });

  test("no payload, broken JSON or an unknown shape still shows the fixed generic notice", async () => {
    for (const data of [undefined, "{not json", { v: 2, body: "x" }, { v: 1, title: 42, tag: "../../evil", screen: "admin" }]) {
      const sw = load();
      const event = pushEvent(data);
      if (data === "{not json") event.data = { json: () => JSON.parse("{not json") };
      sw.listeners.push(event);
      await event.done();
      assert.equal(sw.shown[0].title, "Setu");
      assert.equal(sw.shown[0].options.tag, "setu-updates");
      assert.equal(sw.shown[0].options.data.screen, "records");
    }
  });

  test("an over-long body is not shown as sent", async () => {
    const sw = load();
    const event = pushEvent({ v: 1, title: "Setu", body: "x".repeat(1000), tag: "setu-digest", screen: "reviews" });
    sw.listeners.push(event);
    await event.done();
    assert.equal(sw.shown[0].options.body, "Setu has updates. Open the app to sync.");
  });
});

describe("push-sw.js notificationclick handler (route mapping)", () => {
  test("with no window open, opens the app at the screen's URL", async () => {
    for (const screen of NOTIFICATION_SCREENS) {
      const sw = load();
      const event = clickEvent({ screen });
      sw.listeners.notificationclick(event);
      await event.done();
      assert.equal(event.closed, true);
      assert.deepEqual(sw.opened, [`${ORIGIN}/?open=${screen}`]);
    }
  });

  test("an unknown screen opens the record list", async () => {
    const sw = load();
    const event = clickEvent({ screen: "record/K7QM-00042" });
    sw.listeners.notificationclick(event);
    await event.done();
    assert.deepEqual(sw.opened, [`${ORIGIN}/?open=records`]);
  });

  test("an open Setu window is focused and told, never navigated (a reload would lock it)", async () => {
    const messages = [];
    let focused = false;
    const win = {
      url: `${ORIGIN}/`,
      focus: async () => {
        focused = true;
      },
      postMessage: (message) => messages.push(message),
      navigate: () => assert.fail("must not navigate an open window"),
    };
    const other = { url: "https://elsewhere.example/", focus: () => assert.fail("not ours") };
    const sw = load({ windows: [other, win] });
    const event = clickEvent({ screen: "reviews" });
    sw.listeners.notificationclick(event);
    await event.done();
    assert.equal(focused, true);
    // Made inside the vm's realm, so compared as data.
    assert.deepEqual(JSON.parse(JSON.stringify(messages)), [{ type: "setu:open", screen: "reviews" }]);
    assert.deepEqual(sw.opened, []);
  });
});

describe("push-sw.js stays small and offline-safe", () => {
  test("no fetch listener, no fetch, no Cache API, no IndexedDB", () => {
    const sw = load();
    assert.deepEqual(Object.keys(sw.listeners).sort(), ["notificationclick", "push"]);
    for (const forbidden of [/\bfetch\s*\(/, /\bcaches\b/, /indexedDB/, /addEventListener\(\s*["']fetch/]) {
      assert.doesNotMatch(SOURCE, forbidden);
    }
  });

  test("the screens match the app's list and the server's", () => {
    const sw = load();
    assert.deepEqual([...sw.self.__setuPush.SCREENS], NOTIFICATION_SCREENS);
    assert.deepEqual([...Object.values(SCREEN)].sort(), [...NOTIFICATION_SCREENS].sort());
  });
});
