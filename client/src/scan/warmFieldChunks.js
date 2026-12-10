import { apiFetch } from "../lib/api.js";
import { saveAreaDirectory } from "../maps/packCache.js";
import { hasNativeQrDetector } from "./scanRules.js";

// Fetches, once and in the background, the lazy chunks a field worker may need
// with no network later: the scanner, the household card and, on phones with
// no native QR detector, the fallback decoder. Called after an online sign-in
// and after an unlock while online (App.jsx).
//
// WHY NOT THE PRECACHE. These chunks are lazy so they stay out of every
// phone's app shell (the precache grows by a few hundred bytes, not ~45 KB).
// But a chunk that is only cached on first use is missing offline on a phone
// that never used it online, and a worker discovers that at a household. So
// it is fetched here instead; the service worker's CacheFirst rule
// (vite.config.js, the field-screen family) keeps it. An Android phone with a
// native detector never downloads the decoder at all.
//
// The Map screen is deliberately NOT warmed (about 80 KB): it says on screen
// that it must be opened once online, and its pack is a separate, explicit
// download anyway.
//
// Also refreshes the stored area directory (maps/packCache.js), so a
// supervisor's household card can print the name of any area offline.
//
// Every failure is swallowed, and nothing is fetched unless the server just
// answered: this is a convenience that must never stand in the way of signing
// in or of anything offline.

let warming = null;

export function warmFieldChunks(user) {
  warming ??= warm(user).finally(() => {
    warming = null;
  });
  return warming;
}

async function warm(user) {
  // The server first. A dynamic import() that fails for want of a network is
  // remembered by the browser for the life of the page, so warming offline
  // would make the scanner fail to open even after the connection came back.
  // A server that answers says the chunks can be fetched now.
  try {
    const answer = await apiFetch("/api/maps");
    if (user?.organizationId) {
      await saveAreaDirectory({ organizationId: user.organizationId, areas: answer?.areas }).catch(() => {});
    }
  } catch {
    return;
  }
  await Promise.allSettled([
    import("./ScanScreen.jsx"),
    import("../records/HouseholdCard.jsx"),
    hasNativeQrDetector().then((native) => (native ? null : import("./qrDecoder.js"))),
  ]);
}
