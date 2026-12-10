import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPRESSION,
  chooseMime,
  encodeWithinBudget,
  qualitySteps,
  scaledSize,
} from "../src/photos/compressionRules.js";

// How a camera photo is made small: the size it is drawn at, the qualities
// tried, and when the picture itself shrinks. The encoder is a fake whose
// output grows with pixels and quality, so each step is predictable.

const KB = 1024;

/** A fake encoder: bytes = pixels x quality x bytesPerPixel. Logs each call. */
function fakeEncoder(bytesPerPixel) {
  const calls = [];
  const encode = async (width, height, quality) => {
    calls.push({ width, height, quality });
    return { size: Math.round(width * height * quality * bytesPerPixel), type: "image/jpeg" };
  };
  return { encode, calls };
}

describe("scaledSize", () => {
  test("a 12 MP photo (4000 x 3000) is drawn at 1600 x 1200, its thumbnail at 320 x 240", () => {
    assert.deepEqual(scaledSize(4000, 3000, COMPRESSION.maxEdge), { width: 1600, height: 1200 });
    assert.deepEqual(scaledSize(4000, 3000, COMPRESSION.thumbEdge), { width: 320, height: 240 });
  });

  test("a portrait photo keeps its shape: the long edge is the height", () => {
    assert.deepEqual(scaledSize(3000, 4000, 1600), { width: 1200, height: 1600 });
  });

  test("a photo already small is never enlarged", () => {
    assert.deepEqual(scaledSize(800, 600, 1600), { width: 800, height: 600 });
  });

  test("a very thin image is never drawn below 1 px", () => {
    assert.deepEqual(scaledSize(10000, 2, 320), { width: 320, height: 1 });
  });

  test("an image with no size is refused", () => {
    assert.throws(() => scaledSize(0, 100, 1600));
    assert.throws(() => scaledSize(100, Number.NaN, 1600));
  });
});

describe("qualitySteps", () => {
  test("the defaults step from 0.7 down to 0.4 by 0.1, with no float drift", () => {
    assert.deepEqual(qualitySteps(), [0.7, 0.6, 0.5, 0.4]);
  });

  test("a start below the minimum still tries the minimum once", () => {
    assert.deepEqual(qualitySteps({ startQuality: 0.3, minQuality: 0.4, qualityStep: 0.1 }), [0.4]);
  });
});

describe("encodeWithinBudget", () => {
  test("a photo that fits at the starting quality is encoded once", async () => {
    // 1600 x 1200 x 0.7 x 0.25 = 336,000 bytes, under 400 KB.
    const { encode, calls } = fakeEncoder(0.25);
    const outcome = await encodeWithinBudget({ width: 1600, height: 1200, encode, budget: COMPRESSION.budgetBytes });
    assert.equal(outcome.quality, 0.7);
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.overBudget, false);
    assert.deepEqual(calls, [{ width: 1600, height: 1200, quality: 0.7 }]);
  });

  test("too big at 0.7: quality steps down until it fits, at the same size", async () => {
    // 1,920,000 px x q x 0.5: 0.7 -> 672,000, 0.6 -> 576,000, 0.5 -> 480,000,
    // 0.4 -> 384,000, the first under 409,600.
    const { encode, calls } = fakeEncoder(0.5);
    const outcome = await encodeWithinBudget({ width: 1600, height: 1200, encode, budget: 400 * KB });
    assert.deepEqual(
      calls.map((call) => call.quality),
      [0.7, 0.6, 0.5, 0.4]
    );
    assert.equal(outcome.quality, 0.4);
    assert.equal(outcome.width, 1600);
    assert.equal(outcome.result.size, 384_000);
    assert.equal(outcome.overBudget, false);
  });

  test("still too big at the lowest quality: the picture shrinks to 80% and quality starts again", async () => {
    // At 1 byte per pixel-quality: 1600 x 1200 never fits; 1280 x 960 at 0.4
    // is 491,520, still over; 1024 x 768 at 0.5 is 393,216, which fits.
    const { encode, calls } = fakeEncoder(1);
    const outcome = await encodeWithinBudget({ width: 1600, height: 1200, encode, budget: 400 * KB });
    assert.deepEqual(
      calls.map(({ width, quality }) => `${width}@${quality}`),
      ["1600@0.7", "1600@0.6", "1600@0.5", "1600@0.4", "1280@0.7", "1280@0.6", "1280@0.5", "1280@0.4", "1024@0.7", "1024@0.6", "1024@0.5"]
    );
    assert.deepEqual({ width: outcome.width, height: outcome.height, quality: outcome.quality }, { width: 1024, height: 768, quality: 0.5 });
    assert.equal(outcome.attempts, 11);
    assert.equal(outcome.overBudget, false);
  });

  test("nothing fits: after four shrinks it gives up with the smallest result, marked over budget", async () => {
    const encode = async (width, height, quality) => ({ size: 10 * 1024 * 1024 + width * height * quality });
    const outcome = await encodeWithinBudget({ width: 1600, height: 1200, encode, budget: 400 * KB });
    assert.equal(outcome.overBudget, true);
    assert.equal(outcome.attempts, (COMPRESSION.maxShrinks + 1) * 4);
    // The smallest: the narrowest picture (1600 x 0.8^4 = 655) at the lowest quality.
    assert.equal(outcome.width, 655);
    assert.equal(outcome.quality, 0.4);
  });

  test("the thumbnail has its own, smaller budget", async () => {
    const { encode } = fakeEncoder(0.5);
    const size = scaledSize(4000, 3000, COMPRESSION.thumbEdge);
    const outcome = await encodeWithinBudget({ ...size, encode, budget: COMPRESSION.thumbBudgetBytes });
    assert.ok(outcome.result.size <= COMPRESSION.thumbBudgetBytes);
    assert.equal(outcome.quality, 0.7);
  });

  test("the budget sits under the server's 1 MiB per-file limit", () => {
    assert.ok(COMPRESSION.budgetBytes < 1024 * 1024);
    assert.ok(COMPRESSION.thumbBudgetBytes <= 128 * 1024);
  });
});

describe("chooseMime", () => {
  test("WebP when the browser wrote WebP; JPEG when it silently wrote something else", () => {
    assert.equal(chooseMime("image/webp"), "image/webp");
    assert.equal(chooseMime("image/png"), "image/jpeg");
    assert.equal(chooseMime(undefined), "image/jpeg");
  });
});
