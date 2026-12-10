// How a photo is made small enough to keep on a phone and send over 2G.
//
// Pure, with no imports: the encoder is passed in, so the sizing and the
// quality stepping are tested under Node with a fake one
// (client/test/compressionRules.test.js). compress.js is the browser half that
// decodes the camera's file and draws it on a canvas.
//
// A 12 MP camera JPEG is 3-5 MB. Scaled to 1600 px on its long edge it is a
// little over 2 MP, which still shows a ration card's print or a house's
// state; at quality 0.7 that is typically 150-350 KB. If it is still over the
// budget, quality steps down, and only after the lowest quality does the
// picture itself shrink.
//
// RE-ENCODING STRIPS EXIF, GPS INCLUDED, AND THAT IS INTENDED. A canvas has no
// metadata to copy: what leaves the phone is pixels. The camera app's location
// tag, the phone's make and serial-like fields and the original time are all
// dropped. A location the form wants is asked for as its own question.

export const COMPRESSION = Object.freeze({
  maxEdge: 1600,
  thumbEdge: 320,
  startQuality: 0.7,
  minQuality: 0.4,
  qualityStep: 0.1,
  // Under the server's per-file limit (1 MiB, ATTACHMENT_MAX_BYTES) with room.
  budgetBytes: 400 * 1024,
  // The server takes up to 128 KiB; a 320 px thumbnail is usually 15-30 KB.
  thumbBudgetBytes: 64 * 1024,
  // When the lowest quality is still too big: 80% of the edge, up to four
  // times (about 40% of the edge, 1600 -> 655 px), before giving up.
  shrinkFactor: 0.8,
  maxShrinks: 4,
  // JPEG always works; WebP is smaller where the browser can encode it.
  preferredMime: "image/webp",
  fallbackMime: "image/jpeg",
});

/**
 * The size to draw at: the long edge at most `maxEdge`, the shape kept, never
 * enlarged, never below 1 px.
 */
export function scaledSize(width, height, maxEdge) {
  if (!(width > 0) || !(height > 0)) throw new Error("An image needs a width and a height");
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** [0.7, 0.6, 0.5, 0.4] for the defaults: start, then down by step to min. */
export function qualitySteps({ startQuality, minQuality, qualityStep } = COMPRESSION) {
  const steps = [];
  // Counted in hundredths, so 0.7 - 0.1 - 0.1 is 0.5 and not 0.49999.
  const start = Math.round(startQuality * 100);
  const min = Math.round(minQuality * 100);
  const step = Math.max(1, Math.round(qualityStep * 100));
  for (let q = start; q >= min; q -= step) steps.push(q / 100);
  if (steps.length === 0) steps.push(min / 100);
  return steps;
}

/**
 * Encodes at falling quality, then at falling size, until the result fits the
 * budget. Returns the first that fits, or the smallest tried with
 * overBudget: true (the caller decides whether that is still acceptable).
 *
 * @param {object}   args
 * @param {number}   args.width, args.height   the size to start at
 * @param {Function} args.encode  async (width, height, quality) => { size, ... }
 * @param {number}   args.budget  bytes
 * @param {object}   [args.rules] COMPRESSION
 * @returns {Promise<{ result, width, height, quality, attempts, overBudget }>}
 */
export async function encodeWithinBudget({ width, height, encode, budget, rules = COMPRESSION }) {
  const qualities = qualitySteps(rules);
  let best = null;
  let attempts = 0;
  let size = { width, height };

  for (let shrink = 0; shrink <= rules.maxShrinks; shrink += 1) {
    for (const quality of qualities) {
      const result = await encode(size.width, size.height, quality);
      attempts += 1;
      const outcome = { result, ...size, quality, attempts, overBudget: false };
      if (result.size <= budget) return outcome;
      if (best === null || result.size < best.result.size) best = outcome;
    }
    const next = {
      width: Math.max(1, Math.round(size.width * rules.shrinkFactor)),
      height: Math.max(1, Math.round(size.height * rules.shrinkFactor)),
    };
    if (next.width === size.width && next.height === size.height) break;
    size = next;
  }
  return { ...best, attempts, overBudget: true };
}

/**
 * Which type to encode in, given what the browser produced when asked for the
 * preferred one. A canvas that cannot write WebP silently writes PNG instead
 * (Safari), which would be larger than the JPEG and refused by the server.
 */
export function chooseMime(producedType, rules = COMPRESSION) {
  return producedType === rules.preferredMime ? rules.preferredMime : rules.fallbackMime;
}
