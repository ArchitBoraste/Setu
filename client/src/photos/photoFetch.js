import { ApiError, DOWNLOAD_TIMEOUT_MS, NetworkError, NotAuthenticatedError, apiFetch } from "../lib/api.js";
import { LockedError } from "../crypto/keySession.js";
import { cachePhoto, localPhotoBytes } from "./photoStore.js";

// A photo for the screen: from this phone if it holds it, from the server if
// not and it can be reached, otherwise a placeholder that says why.
//
// THE ONE READ OF THE NETWORK OUTSIDE SYNC THAT A WORKER'S SCREEN MAKES, AND IT
// NEVER STANDS IN THE WAY OF ANYTHING. Capture never fetches: a photo taken on
// the phone is shown from the phone. Viewing a colleague's photo needs it from
// the server once; offline, the record still opens, edits and syncs, and the
// thumbnail says "offline" until it can be fetched.
//
// What is fetched is kept, sealed (photoStore.cachePhoto), under a size cap,
// so it is there offline next time. NOT the browser's HTTP cache: the server
// answers no-store, because that cache is plaintext on disk.
//
// A photo revealed with a grant (a sensitive photo, a supervisor who gave a
// reason) is never kept: a supervisor's phone holds no sensitive photo, as
// its sync never sends one. It lives in an object URL until the screen closes.

export const PHOTO_UNAVAILABLE = Object.freeze({
  OFFLINE: "offline",
  MASKED: "masked",
  GONE: "gone",
  LOCKED: "locked",
});

const inFlight = new Map();

function classify(error) {
  if (error instanceof NetworkError || error instanceof NotAuthenticatedError) return PHOTO_UNAVAILABLE.OFFLINE;
  if (error instanceof LockedError) return PHOTO_UNAVAILABLE.LOCKED;
  if (error instanceof ApiError && error.status === 403) return PHOTO_UNAVAILABLE.MASKED;
  if (error instanceof ApiError) return PHOTO_UNAVAILABLE.GONE;
  throw error;
}

async function load({ id, variant, recordId, fieldKey, grant }) {
  if (!grant) {
    const local = await localPhotoBytes(id, variant);
    if (local) return { blob: new Blob([local]) };
  }
  try {
    const { blob } = await apiFetch(`/api/attachments/${encodeURIComponent(id)}/${variant}`, {
      responseType: "blob",
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      headers: grant ? { "X-Reveal-Grant": grant } : undefined,
    });
    if (!grant) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // Kept for next time. A copy that cannot be kept is still shown.
      await cachePhoto({ id, recordId, fieldKey, variant, bytes, mime: blob.type || null }).catch((error) =>
        console.warn("[photos] not kept", id, error)
      );
    }
    return { blob };
  } catch (error) {
    return { unavailable: classify(error) };
  }
}

/**
 * { url } (an object URL the caller must revoke) or { unavailable }.
 * Concurrent asks for the same file share one read.
 *
 * @param {object} args
 * @param {string} args.id
 * @param {"thumb"|"full"} args.variant
 * @param {string} args.recordId   for the cache, so the consent purge finds it
 * @param {string} args.fieldKey
 * @param {string} [args.grant]    a reveal grant: fetched, never kept
 */
export async function photoUrl(args) {
  const key = `${args.id}:${args.variant}:${args.grant ? "grant" : "plain"}`;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = load(args).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  const result = await pending;
  if (result.unavailable) return result;
  return { url: URL.createObjectURL(result.blob) };
}

/** What a placeholder says. */
export function unavailableText(reason) {
  switch (reason) {
    case PHOTO_UNAVAILABLE.OFFLINE:
      return "Photo not on this phone. It shows when you are online.";
    case PHOTO_UNAVAILABLE.MASKED:
      return "Sensitive photo. Reveal it to see it.";
    case PHOTO_UNAVAILABLE.LOCKED:
      return "Locked.";
    default:
      return "Photo no longer available.";
  }
}
