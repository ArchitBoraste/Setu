import { COMPRESSION, chooseMime, encodeWithinBudget, scaledSize } from "./compressionRules.js";

// The browser half of photo compression: decode the camera's file, draw it
// smaller on a canvas, encode. No library. The decisions (how small, which
// quality, when to give up) are compressionRules.js.
//
// createImageBitmap with imageOrientation "from-image" applies the EXIF
// rotation while decoding, so a portrait photo stays upright once the EXIF is
// gone. Drawing on a canvas keeps only pixels: EXIF, GPS included, does not
// survive, which is what we want (see compressionRules.js).
//
// MEMORY. The decoded bitmap of a 12 MP photo is about 48 MB. It is held only
// for the length of this function and closed in finally. A phone that cannot
// decode it throws, and the screen says the photo could not be saved; the
// record itself is never affected.

/** A photo the browser cannot read: HEIC on a browser without it, a damaged file. */
export class PhotoReadError extends Error {
  constructor(message = "This photo could not be read. Try taking it again.", options) {
    super(message, options);
    this.name = "PhotoReadError";
  }
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function toBlob(canvas, type, quality) {
  if (typeof canvas.convertToBlob === "function") return canvas.convertToBlob({ type, quality });
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The photo could not be encoded"))), type, quality)
  );
}

function encoderFor(bitmap, type) {
  return async (width, height, quality) => {
    const canvas = makeCanvas(width, height);
    const context = canvas.getContext("2d");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await toBlob(canvas, type, quality);
    // Drop the canvas's backing store now rather than at the next collection.
    canvas.width = 0;
    canvas.height = 0;
    return blob;
  };
}

/**
 * The camera's (or the gallery's) file, compressed.
 *
 * @param {Blob} file
 * @returns {Promise<{ full, thumb, original }>}  full and thumb are
 *   { bytes: Uint8Array, mime, width, height, quality }; original is
 *   { width, height, size } for the record of what was saved.
 */
export async function compressPhoto(file, rules = COMPRESSION) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (error) {
    throw new PhotoReadError(undefined, { cause: error });
  }

  try {
    // Ask once for the preferred type and see what comes back: a browser
    // that cannot write WebP answers with PNG rather than failing.
    const probe = await encoderFor(bitmap, rules.preferredMime)(1, 1, rules.startQuality);
    const mime = chooseMime(probe.type, rules);
    const encode = encoderFor(bitmap, mime);

    const encodeFile = async (maxEdge, budget) => {
      const size = scaledSize(bitmap.width, bitmap.height, maxEdge);
      const outcome = await encodeWithinBudget({ ...size, encode, budget, rules });
      return {
        bytes: new Uint8Array(await outcome.result.arrayBuffer()),
        mime,
        width: outcome.width,
        height: outcome.height,
        quality: outcome.quality,
        overBudget: outcome.overBudget,
      };
    };

    const full = await encodeFile(rules.maxEdge, rules.budgetBytes);
    const thumb = await encodeFile(rules.thumbEdge, rules.thumbBudgetBytes);
    return { full, thumb, original: { width: bitmap.width, height: bitmap.height, size: file.size } };
  } finally {
    bitmap.close();
  }
}
