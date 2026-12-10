// Photos for tests: what compressPhoto() would hand savePhoto(), without a
// canvas. The bytes start with a JPEG header and carry a readable marker, so a
// test can search IndexedDB for them.

export const PHOTO_MARKER = "SUNITA-PATIL-RATION-CARD";

/** `size` bytes: a JPEG start, then the marker repeated, tagged with `tag`. */
export function fakeImageBytes(size, tag = "") {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  const text = new TextEncoder().encode(`${PHOTO_MARKER}${tag}|`);
  for (let i = 4; i < size; i += 1) bytes[i] = text[(i - 4) % text.length];
  return bytes;
}

/** compressPhoto()'s answer for a photo of these sizes. */
export function fakeCompressed({ fullSize = 3000, thumbSize = 600, tag = "" } = {}) {
  return {
    full: { bytes: fakeImageBytes(fullSize, `${tag}F`), mime: "image/jpeg", width: 1600, height: 1200, quality: 0.7 },
    thumb: { bytes: fakeImageBytes(thumbSize, `${tag}T`), mime: "image/jpeg", width: 320, height: 240, quality: 0.7 },
  };
}

/** Whether `haystack` (bytes) contains `needle` (bytes). */
export function containsBytes(haystack, needle) {
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * Every binary value anywhere in a stored value (ArrayBuffer, typed array,
 * Blob-free by design), as Uint8Arrays, so a dump can be searched byte by byte.
 */
export function binariesIn(value, found = []) {
  if (value instanceof ArrayBuffer) found.push(new Uint8Array(value));
  else if (ArrayBuffer.isView(value)) found.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  else if (Array.isArray(value)) value.forEach((item) => binariesIn(item, found));
  else if (value !== null && typeof value === "object") Object.values(value).forEach((item) => binariesIn(item, found));
  return found;
}
