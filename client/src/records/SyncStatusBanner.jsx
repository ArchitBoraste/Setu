import { useCallback, useEffect, useRef, useState } from "react";
import { getCachedUser } from "../auth/authService.js";
import { lockSession } from "../crypto/keySession.js";
import { SYNC_EVENT } from "../sync/syncEngine.js";
import { loadSyncFacts, readSyncHealth } from "../sync/syncHealth.js";
import {
  BANNER_ACTION,
  BANNER_TONE,
  ageingThresholds,
  autoRetryCeiling,
  autoRetryDelay,
  formatAge,
  selectBanner,
} from "../sync/syncStatusRules.js";

// The persistent sync banner on the main screen: one state, the last good
// sync, one thing to do. Quiet when nothing needs a person (see selectBanner).
//
// Everything it reads is on the phone. It also spaces out automatic retries
// while the app is open, unlocked and online: Background Sync cannot do it,
// because the data key exists only in this page's memory (CLAUDE.md, "Sync
// alerts and push notifications").

const THRESHOLDS = ageingThresholds(import.meta.env);
const TICK_MS = 60 * 1000;

const TONE_STYLE = {
  [BANNER_TONE.INFO]: { border: "#ccc", background: "#f6f6f6" },
  [BANNER_TONE.AMBER]: { border: "#b45309", background: "#fffbeb" },
  [BANNER_TONE.RED]: { border: "#b91c1c", background: "#fef2f2" },
};

const styles = {
  banner: (tone) => ({
    padding: "0.6rem 0.75rem",
    margin: "0.5rem 0",
    borderRadius: 4,
    borderLeft: `4px solid ${TONE_STYLE[tone].border}`,
    background: TONE_STYLE[tone].background,
    // Dark text on the light tint, always, as the other notices.
    color: "#111",
    fontSize: 14,
  }),
  line: { margin: "0.2rem 0" },
  muted: { margin: "0.2rem 0", color: "#555" },
};

function useBrowserOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
}

function lastSuccessLine(at) {
  if (!Number.isFinite(at)) return "No successful sync on this phone yet.";
  return `Last successful sync: ${new Date(at).toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })}.`;
}

/** What the banner shows, read from the phone; null with nobody signed in. */
async function readBannerData() {
  const user = await getCachedUser();
  if (!user) return null;
  const [health, facts] = await Promise.all([readSyncHealth(user.userId), loadSyncFacts(user.userId)]);
  return { health, facts };
}

async function storageLine() {
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  if (!estimate?.quota) return null;
  const mb = (bytes) => Math.round(bytes / (1024 * 1024));
  return `Setu is using ${mb(estimate.usage ?? 0)} MB of the ${mb(estimate.quota)} MB the browser allows.`;
}

export default function SyncStatusBanner({ pending, syncing, onRetry, onOpenRejected, onSignIn }) {
  const browserOnline = useBrowserOnline();
  const [health, setHealth] = useState(null);
  const [facts, setFacts] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [spaceHelp, setSpaceHelp] = useState(null);

  const apply = useCallback((loaded) => {
    if (!loaded) return;
    setHealth(loaded.health);
    setFacts(loaded.facts);
    setNow(Date.now());
  }, []);

  // On mount, after every sync, when the list's pending count moves (a save),
  // and once a minute so "2 days" becomes "3 days" on a phone left open.
  useEffect(() => {
    let cancelled = false;
    const refresh = () =>
      readBannerData()
        .then((loaded) => !cancelled && apply(loaded))
        .catch(() => {});
    refresh();
    window.addEventListener(SYNC_EVENT, refresh);
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => {
      cancelled = true;
      window.removeEventListener(SYNC_EVENT, refresh);
      window.clearInterval(timer);
    };
  }, [apply, pending]);

  // Retry by itself after a failure a retry can fix, spaced by the number of
  // failures in a row; a new sync result replaces the timer. The parent's
  // callback is read through a ref so a re-render cannot restart the wait.
  const retryRef = useRef(onRetry);
  useEffect(() => {
    retryRef.current = onRetry;
  });
  useEffect(() => {
    if (!health || syncing) return undefined;
    const delay = autoRetryDelay(health, { browserOnline });
    if (delay === null) return undefined;
    const timer = window.setTimeout(() => retryRef.current(), delay);
    return () => window.clearTimeout(timer);
  }, [health, syncing, browserOnline]);
  // What the line says: the longest the jittered wait can be.
  const retryWithin = health && !syncing ? autoRetryCeiling(health, { browserOnline }) : null;

  if (!health || !facts) return null;

  const banner = selectBanner({
    state: health.lastState,
    facts,
    browserOnline,
    now,
    thresholds: THRESHOLDS,
  });
  if (!banner) return null;

  const act = async () => {
    switch (banner.action?.kind) {
      case BANNER_ACTION.RETRY:
        return onRetry();
      case BANNER_ACTION.OPEN_REJECTED:
        return onOpenRejected();
      case BANNER_ACTION.SIGN_IN:
        return onSignIn();
      case BANNER_ACTION.UNLOCK:
        // The Unlock screen is the app's own: locking shows it.
        return lockSession("manual");
      case BANNER_ACTION.FREE_SPACE:
        return setSpaceHelp((await storageLine()) ?? "");
      default:
        return undefined;
    }
  };

  return (
    <div role="status" aria-live="polite" style={styles.banner(banner.tone)} data-sync-state={banner.state}>
      <p style={styles.line}>
        <strong>{banner.title}</strong>
      </p>
      {banner.ageing && <p style={styles.line}>{banner.ageing}</p>}
      <p style={styles.muted}>
        {lastSuccessLine(health.lastSuccessAt)}
        {health.consecutiveFailures >= 2 && ` ${health.consecutiveFailures} tries in a row did not finish.`}
        {retryWithin !== null && ` Trying again by itself within ${formatAge(Math.max(retryWithin, 60 * 1000))}.`}
      </p>
      {spaceHelp !== null && banner.action?.kind === BANNER_ACTION.FREE_SPACE && (
        <p style={styles.muted}>
          {spaceHelp} Delete the map pack on the Map tab, or free space on the phone (photos, videos, other
          apps), then sync. Setu never deletes unsent records to make room.
        </p>
      )}
      {banner.action && (
        <button type="button" onClick={() => void act()} disabled={syncing && banner.action.kind === BANNER_ACTION.RETRY}>
          {syncing && banner.action.kind === BANNER_ACTION.RETRY ? "Syncing…" : banner.action.label}
        </button>
      )}
    </div>
  );
}
