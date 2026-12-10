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
});
