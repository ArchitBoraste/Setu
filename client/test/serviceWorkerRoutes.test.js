import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { RUNTIME_CACHING } from "../vite.config.js";

// No /api answer is ever kept by the service worker. For photos above all: a
// response in the Cache API is plaintext on disk, outside the sealed IndexedDB
// cache and outside everything Remove account wipes, and a revealed sensitive
// photo kept there would outlive its five-minute grant. Workbox tries routes
// in order and the first match answers, so the first route an /api URL
// matches must be NetworkOnly, and no caching route may match one at all.

const PHOTO = "0f8e2a1c-3b4d-4e5f-8a6b-7c8d9e0f1a2b";
const API_GETS = [
  `/api/attachments/${PHOTO}/thumb`,
  `/api/attachments/${PHOTO}/full`,
  `/api/attachments/${PHOTO}/status`,
  "/api/sync/pull",
  "/api/records/abc/review",
  // Map packs: the phone keeps its own copy in Cache Storage under
  // /map-packs/ (maps/packStore.js), written by the app after checking it.
  // The service worker must never keep a second one, nor a partial 206.
  "/api/maps",
  `/api/maps/${PHOTO}`,
  `/api/maps/${PHOTO}/pack`,
];

const matches = (route, pathname) =>
  route.urlPattern({ url: new URL(pathname, "https://setu.invalid"), sameOrigin: true, request: { method: "GET" } });

describe("service worker runtime routes", () => {
  for (const pathname of API_GETS) {
    test(`${pathname} goes to the network, never to a cache`, () => {
      const first = RUNTIME_CACHING.find((route) => matches(route, pathname));
      assert.ok(first, "a route answers it");
      assert.equal(first.handler, "NetworkOnly");
      const caching = RUNTIME_CACHING.filter((route) => route.handler !== "NetworkOnly" && matches(route, pathname));
      assert.deepEqual(caching, []);
    });
  }

  test("the lazy screens are still cached at runtime (the rule above did not swallow them)", () => {
    const screen = RUNTIME_CACHING.find((route) => matches(route, "/assets/DashboardScreen-abc123.js"));
    assert.equal(screen?.handler, "CacheFirst");
  });

  test("the field screens (map, scanner, card, QR codec) are cached at runtime too", () => {
    for (const chunk of [
      "/assets/MapScreen-abc123.js",
      "/assets/MapScreen-abc123.css",
      "/assets/ScanScreen-abc123.js",
      "/assets/HouseholdCard-abc123.js",
      "/assets/qrDecoder-abc123.js",
      "/assets/qrCodec-abc123.js",
    ]) {
      const route = RUNTIME_CACHING.find((r) => matches(r, chunk));
      assert.equal(route?.handler, "CacheFirst", chunk);
    }
  });

  test("no route answers the app's own pack cache URLs: only the app reads them", () => {
    for (const pathname of ["/map-packs/22222222-2222-4222-8222-222222222222.pmtiles", "/map-packs/areas.json"]) {
      assert.deepEqual(
        RUNTIME_CACHING.filter((route) => matches(route, pathname)),
        [],
        pathname
      );
    }
  });
});
