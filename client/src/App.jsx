import { lazy, useCallback, useEffect, useState } from "react";
import {
  getCachedUser,
  login,
  logout,
  prepareUnlockedData,
  removeAccountFromDevice,
  unlock,
} from "./auth/authService.js";
import { hasWebCrypto } from "./crypto/cipher.js";
import { DEFAULT_AUTO_LOCK_MS, LOCK_EVENT, isUnlocked, watchActivity } from "./crypto/keySession.js";
import UpdatePrompt from "./components/UpdatePrompt.jsx";
import LazyScreen from "./components/LazyScreen.jsx";
import ConsoleShell from "./console/ConsoleShell.jsx";
import { PageHeader } from "./console/ConsoleUi.jsx";
import CaptureScreen from "./records/CaptureScreen.jsx";
import RemoveAccountPanel from "./records/RemoveAccountPanel.jsx";
import { DATABASE_OUTDATED_EVENT } from "./db/index.js";
import { refreshForms } from "./sync/formSync.js";
import { registerInstall } from "./sync/deviceRegistration.js";
import { warmFieldChunks } from "./scan/warmFieldChunks.js";
import NotificationSettings from "./push/NotificationSettings.jsx";
import { reconcilePushAfterSignIn } from "./push/pushService.js";
import { NOTIFICATION_SCREENS, OPEN_PARAM, screenFromSearch } from "./push/pushRules.js";

// Every screen drawn only for supervisors or admins is loaded when first drawn,
// so none of them is in the app shell every field worker downloads. Each
// import() is one chunk named after its file (DashboardScreen-*.js and so on),
// which the service worker leaves out of the precache and caches on first use
// instead, as it does the dashboard's charts (vite.config.js). Nothing else may
// import these screens or the modules only they use statically, or they land
// back in every worker's shell (client/test/lazyChunks.test.js checks).
const DashboardScreen = lazy(() => import("./dashboard/DashboardScreen.jsx"));
const ReviewQueueScreen = lazy(() => import("./reviews/ReviewQueueScreen.jsx"));
const DuplicateQueueScreen = lazy(() => import("./duplicates/DuplicateQueueScreen.jsx"));
const ConflictReviewScreen = lazy(() => import("./conflicts/ConflictReviewScreen.jsx"));
const AdminScreen = lazy(() => import("./admin/AdminScreen.jsx"));
const AccessLogScreen = lazy(() => import("./admin/AccessLogScreen.jsx"));

// Temporary screen that proves the auth flow works. The real UI replaces it.

const styles = {
  page: { fontFamily: "system-ui", padding: "2rem", maxWidth: 420 },
  field: { display: "block", width: "100%", padding: "0.5rem", marginTop: 4 },
  label: { display: "block", marginBottom: "0.75rem" },
  error: { color: "crimson" },
  badge: (online) => ({
    display: "inline-block",
    padding: "0.15rem 0.6rem",
    borderRadius: 999,
    fontSize: 14,
    color: "#fff",
    background: online ? "seagreen" : "gray",
  }),
};

// Reflects the browser's "online"/"offline" events. This is only a display hint:
// the browser reports online whenever a network interface is up, even with no
// internet behind it, so authService never uses this to decide anything.
function useBrowserOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);

  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  return online;
}

function LoginForm({ onSubmit, busy, progress }) {
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    await onSubmit(phone, password);
    setPassword("");
  }

  return (
    <form onSubmit={handleSubmit}>
      <label style={styles.label}>
        Phone
        <input
          style={styles.field}
          type="tel"
          // A digits-only keypad on phones. Stored numbers carry no "+",
          // so nothing a worker needs is missing from it.
          inputMode="numeric"
          // "username", not "tel". The phone number is this app's sign-in
          // name, and "tel" asks the browser for the DEVICE OWNER's number:
          // on a shared phone it offers one person's number to everyone who
          // signs in, and a tap signs the next worker in as someone else.
          // "username" pairs with the password field for password managers.
          autoComplete="username"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
      </label>
      <label style={styles.label}>
        Password
        <input
          style={styles.field}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? progress || "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

// No WebCrypto: the page was opened over plain http on a LAN address. Nothing
// can be stored safely, so nothing is offered — not sign-in, not capture.
function SecureConnectionRequired() {
  return (
    <div>
      <h2>This app needs a secure connection (HTTPS or localhost).</h2>
      <p>
        Setu encrypts every household's answers on this phone, and the browser
        only allows that over HTTPS. Open Setu from its https:// address. Nothing
        has been saved here.
      </p>
    </div>
  );
}

const LOCK_REASONS = {
  idle: `Setu locked itself after ${Math.round(DEFAULT_AUTO_LOCK_MS / 60_000)} minutes without use.`,
  restored: "Setu was reopened.",
};

// A live session whose key is not in memory: after a reload, or the idle
// auto-lock. Records stay encrypted and sync does not run until the password
// is entered; nothing here touches the network.
function UnlockForm({ user, reason, onUnlock, onSignOut, busy, progress }) {
  const [password, setPassword] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    await onUnlock(password);
    setPassword("");
  }

  return (
    <form onSubmit={handleSubmit}>
      <h2>Setu is locked</h2>
      <p>
        {LOCK_REASONS[reason] ?? ""} Records on this phone are encrypted, and
        syncing is paused until you unlock.
      </p>
      <p>
        Signed in as <strong>{user.fullName}</strong> · Phone {user.phone}
      </p>
      <label style={styles.label}>
        Password
        <input
          style={styles.field}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? progress || "Unlocking…" : "Unlock"}
      </button>{" "}
      <button type="button" onClick={onSignOut} disabled={busy}>
        Sign out
      </button>
    </form>
  );
}

// "Securing 200 records…" while the first unlock after the upgrade seals what
// was stored in the clear.
function progressText(event) {
  return event?.table === "records" ? `Securing records… ${event.sealed}` : "Securing reviews…";
}

// One React bundle serves field workers, supervisors and admins, so the role
// decides what is DRAWN and nothing more. Every route the conflict screen calls
// re-checks the role from the verified JWT: a field worker who reached this
// component anyway would see an empty list and be refused on every action.
const CAN_REVIEW_CONFLICTS = new Set(["supervisor", "admin"]);

// The same rule for the admin section: drawn for the role cached at sign-in,
// enforced by /api/admin against the token and the database on every request.
const CAN_ADMINISTER = new Set(["admin"]);

// And for the dashboard and CSV export, enforced by /api/dashboard and
// /api/export the same way.
const CAN_SEE_DASHBOARD = new Set(["supervisor", "admin"]);

// And for record reviews, enforced by /api/reviews and /api/records/:id/review.
// A field worker is told about decisions by sync, never shown this queue.
const CAN_REVIEW_RECORDS = new Set(["supervisor", "admin"]);

// And for possible duplicates, enforced by /api/duplicates. A field worker
// meets duplicates only as the advisory prompt when saving a new record.
const CAN_DECIDE_DUPLICATES = new Set(["supervisor", "admin"]);

// Supervisors and admins work in the console: a laptop layout with a sidebar
// of screens (console/ConsoleShell.jsx). A field worker keeps the phone screen
// below, unchanged.
const USES_CONSOLE = new Set(["supervisor", "admin"]);

// The console's screens, in sidebar order, each shown only to the roles that
// may see it. "Users & areas" and "Forms" are two views of the one admin
// screen.
const CONSOLE_GROUPS = [
  {
    label: "Supervision",
    items: [
      { id: "dashboard", label: "Dashboard", icon: "dashboard", roles: CAN_SEE_DASHBOARD },
      { id: "reviews", label: "Review queue", icon: "reviews", roles: CAN_REVIEW_RECORDS },
      { id: "conflicts", label: "Conflicts", icon: "conflicts", roles: CAN_REVIEW_CONFLICTS },
      { id: "duplicates", label: "Duplicates", icon: "duplicates", roles: CAN_DECIDE_DUPLICATES },
    ],
  },
  {
    // Supervisors and admins capture and sync on their own device too.
    label: "Field work",
    items: [{ id: "records", label: "My records", icon: "records", roles: USES_CONSOLE }],
  },
  {
    label: "Admin",
    items: [
      { id: "people", label: "Users & areas", icon: "users", roles: CAN_ADMINISTER },
      { id: "forms", label: "Forms", icon: "forms", roles: CAN_ADMINISTER },
      { id: "access-log", label: "Access log", icon: "log", roles: CAN_ADMINISTER },
    ],
  },
];

const ADMIN_VIEWS = new Set(["people", "forms"]);

// A notification tapped opens the app at one of these, after unlock. The
// worker's two screens are inside CaptureScreen, under My records.
const NOTIFICATION_SECTION = {
  records: "records",
  "needs-fixing": "records",
  reviews: "reviews",
  conflicts: "conflicts",
  duplicates: "duplicates",
};

/** One screen of the console. Every screen stays mounted, hidden when not shown, as it was when they were stacked on one page. */
function ConsoleSection({ shown, children }) {
  return (
    <section className="console-section console-content" hidden={!shown}>
      {children}
    </section>
  );
}

function ConsoleHome({ user, mode, online, onSignOut, onRemove, busy, openRequest, onOpenHandled, notices }) {
  const isAdmin = CAN_ADMINISTER.has(user.role);
  const groups = CONSOLE_GROUPS.map((group) => ({
    label: group.label,
    items: group.items.filter((item) => item.roles.has(user.role)),
  })).filter((group) => group.items.length > 0);

  const [active, setActive] = useState(groups[0].items[0].id);
  // The admin screen's last view stays mounted while another screen is shown,
  // so a form draft is not thrown away by a look at the dashboard.
  const [adminView, setAdminView] = useState("people");

  function navigate(id) {
    setActive(id);
    if (ADMIN_VIEWS.has(id)) setAdminView(id);
  }

  // A tapped notification picks the screen while rendering, as CaptureScreen
  // adjusts its list; the request is forgotten once drawn (below).
  const [shownRequest, setShownRequest] = useState(null);
  if (openRequest && openRequest !== shownRequest) {
    setShownRequest(openRequest);
    const section = NOTIFICATION_SECTION[openRequest.screen];
    if (section) setActive(section);
  }
  useEffect(() => {
    if (openRequest) onOpenHandled();
  }, [openRequest, onOpenHandled]);

  return (
    <ConsoleShell
      groups={groups}
      active={active}
      onNavigate={navigate}
      user={user}
      mode={mode}
      online={online}
      onSignOut={onSignOut}
      busy={busy}
      account={<NotificationSettings userId={user.userId} online={online} />}
    >
      {notices}

      {CAN_SEE_DASHBOARD.has(user.role) && (
        <ConsoleSection shown={active === "dashboard"}>
          <LazyScreen title="Dashboard">
            <DashboardScreen online={online} isAdmin={isAdmin} />
          </LazyScreen>
        </ConsoleSection>
      )}

      {CAN_REVIEW_RECORDS.has(user.role) && (
        <ConsoleSection shown={active === "reviews"}>
          <LazyScreen title="Reviews">
            <ReviewQueueScreen online={online} />
          </LazyScreen>
        </ConsoleSection>
      )}

      {CAN_REVIEW_CONFLICTS.has(user.role) && (
        <ConsoleSection shown={active === "conflicts"}>
          <LazyScreen title="Conflicts">
            <ConflictReviewScreen />
          </LazyScreen>
        </ConsoleSection>
      )}

      {CAN_DECIDE_DUPLICATES.has(user.role) && (
        <ConsoleSection shown={active === "duplicates"}>
          <LazyScreen title="Possible duplicates">
            <DuplicateQueueScreen online={online} />
          </LazyScreen>
        </ConsoleSection>
      )}

      {/* The phone's own screen, exactly as a field worker has it, outside
          .console-content so the console's control styles leave it alone. */}
      <section className="console-section console-section--field" hidden={active !== "records"}>
        <div className="page">
          <PageHeader
            title="My records"
            description="Households you capture and edit on this device. They are saved here first and sent to the server when it syncs, as on a field worker's phone."
          />
          <div className="field-frame">
            {/* "Sign in" on the sync banner is a sign-out first: an offline
                session has no tokens to refresh, and signing out keeps every
                record on the phone. */}
            <CaptureScreen onSignIn={onSignOut} openRequest={openRequest} />
            <RemoveAccountPanel onRemove={onRemove} busy={busy} />
          </div>
        </div>
      </section>

      {isAdmin && (
        <ConsoleSection shown={ADMIN_VIEWS.has(active)}>
          <LazyScreen title="Admin">
            <AdminScreen currentUserId={user.userId} online={online} view={adminView} />
          </LazyScreen>
        </ConsoleSection>
      )}

      {/* Admins only, enforced by /api/admin against the token and the
          database. Who saw which household's sensitive answers, and why. */}
      {isAdmin && (
        <ConsoleSection shown={active === "access-log"}>
          <LazyScreen title="Sensitive data access log">
            <AccessLogScreen online={online} />
          </LazyScreen>
        </ConsoleSection>
      )}
    </ConsoleShell>
  );
}

// A field worker's home: the phone screen.
function SignedIn({ user, mode, online, onSignOut, onRemove, busy, openRequest, onOpenHandled }) {
  // CaptureScreen has drawn the request by the time this runs (it adjusts its
  // list while rendering); forget it so the next unlock does not jump there
  // again.
  useEffect(() => {
    if (openRequest) onOpenHandled();
  }, [openRequest, onOpenHandled]);

  return (
    <div>
      <p>
        Signed in as <strong>{user.fullName}</strong> ({user.role})
        <br />
        Phone {user.phone} · via {mode}
      </p>
      {/* Sign out stands alone. It is the safe, ordinary action — it deletes
          tokens and leaves every record on the phone — and it used to sit one
          button's width from the one that destroys them. Removing an account is
          now a separate section below the records it would delete, so the two
          can no longer be confused for variants of the same thing. */}
      <button onClick={onSignOut} disabled={busy}>
        Sign out
      </button>

      <NotificationSettings userId={user.userId} online={online} />

      {/* "Sign in" on the sync banner is a sign-out first: an offline
          session has no tokens to refresh, and signing out keeps every
          record on the phone. */}
      <CaptureScreen onSignIn={onSignOut} openRequest={openRequest} />

      <RemoveAccountPanel onRemove={onRemove} busy={busy} />
    </div>
  );
}

// The database was closed so another tab running newer code could upgrade the
// schema (see db/index.js). Every query fails until this tab reloads, so say so
// instead of letting the screen fill with read errors.
function DatabaseOutdatedBanner() {
  const [outdated, setOutdated] = useState(false);

  useEffect(() => {
    const onOutdated = () => setOutdated(true);
    window.addEventListener(DATABASE_OUTDATED_EVENT, onOutdated);
    return () => window.removeEventListener(DATABASE_OUTDATED_EVENT, onOutdated);
  }, []);

  if (!outdated) return null;

  return (
    <p style={{ background: "#b45309", color: "#fff", padding: "0.5rem 0.75rem" }}>
      Setu was updated in another tab.{" "}
      <button onClick={() => window.location.reload()}>Reload</button>
    </p>
  );
}

export default function App() {
  const online = useBrowserOnline();
  const [restoring, setRestoring] = useState(true);
  const [session, setSession] = useState(null); // { user, mode } | null
  // Why the key is not in memory, or null when unlocked. A reload always
  // starts locked: the key lived only in the page that was closed.
  const [lockReason, setLockReason] = useState(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const secure = hasWebCrypto();
  // The screen a tapped notification asked for: from the URL the service
  // worker opened (?open=reviews), or from its message to a window already
  // open. Acted on once the app is unlocked, which it never skips.
  const [openRequest, setOpenRequest] = useState(() => {
    const screen = screenFromSearch(window.location.search);
    return screen ? { screen, at: Date.now() } : null;
  });

  const clearOpenRequest = useCallback(() => setOpenRequest(null), []);

  // The parameter leaves the address bar at once, so a reload does not jump
  // there again. Only a screen name was ever in it.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(OPEN_PARAM)) return;
    url.searchParams.delete(OPEN_PARAM);
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return undefined;
    const onMessage = (event) => {
      if (event.data?.type === "setu:open" && NOTIFICATION_SCREENS.includes(event.data.screen)) {
        setOpenRequest({ screen: event.data.screen, at: Date.now() });
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    let cancelled = false;

    getCachedUser()
      .then((user) => {
        if (cancelled || !user) return;
        setSession({ user, mode: "restored session" });
        if (!isUnlocked()) setLockReason("restored");
      })
      .catch((err) => {
        if (!cancelled) setError(`Could not read local session: ${err.message}`);
      })
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Locked from anywhere — the idle timer, sign-out in this tab — shows the
  // Unlock screen in place of everything that reads records. Unmounting them
  // drops the opened rows they held, and stops their sync.
  useEffect(() => {
    const onLocked = (event) => setLockReason(event.detail?.reason ?? "idle");
    window.addEventListener(LOCK_EVENT, onLocked);
    return () => window.removeEventListener(LOCK_EVENT, onLocked);
  }, []);

  // Activity pushes the auto-lock back; only while unlocked.
  const unlocked = session !== null && lockReason === null;
  useEffect(() => {
    if (!unlocked) return undefined;
    return watchActivity(window, document);
  }, [unlocked]);

  // Seal what is still plaintext and warm the cache, before anything reads.
  async function prepare() {
    setProgress("Opening records…");
    try {
      await prepareUnlockedData((event) => setProgress(progressText(event)));
    } finally {
      setProgress("");
    }
  }

  // Runs an auth action with the busy flag set and the error shown on failure.
  async function run(action) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const handleLogin = (phone, password) =>
    run(async () => {
      const result = await login(phone, password);
      await prepare();
      setSession(result);
      setLockReason(null);
      // An online sign-in is a moment the server is reachable, so the forms
      // come down now rather than at the first sync. Not awaited: signing in
      // must not wait on it, and capture already works with whatever forms the
      // phone holds (or the built-in one).
      if (result.mode === "online") {
        void refreshForms().catch(() => {});
        // And this install's short-code prefix, so what is captured from now
        // on is numbered on the spot, offline. The same prefix every time;
        // a failure here only means the next sync asks instead.
        void registerInstall().catch(() => {});
        // And the scanner, the household card and (where the browser has no
        // QR detector) the decoder, so they open offline from the first time
        // a worker needs them. Not the map: that is opened once online.
        void warmFieldChunks(result.user);
        // A push subscription the browser still holds: this user's again, or
        // removed. Never asks for permission. See push/pushService.js.
        void reconcilePushAfterSignIn(result.user.userId).catch(() => {});
      }
    });

  const handleUnlock = (password) =>
    run(async () => {
      const user = await unlock(password);
      await prepare();
      setSession((current) => ({ ...current, user }));
      setLockReason(null);
      // Also here: after a deploy a worker unlocks rather than signs in, and
      // the new build's chunk names must be fetched while there is a network.
      // It asks the server first and fetches nothing if that fails.
      void warmFieldChunks(user);
    });

  const handleSignOut = () =>
    run(async () => {
      await logout();
      setSession(null);
      setLockReason(null);
    });

  // No window.confirm here any more. RemoveAccountPanel owns the confirmation,
  // because only it can count what is about to be destroyed — and a browser
  // dialog cannot show a number, cannot be worded by us, and is dismissed with a
  // single reflex click.
  const handleRemove = () =>
    run(async () => {
      await removeAccountFromDevice();
      setSession(null);
      setLockReason(null);
    });

  if (secure && !restoring && session && lockReason === null && USES_CONSOLE.has(session.user.role)) {
    return (
      <>
        <ConsoleHome
          user={session.user}
          mode={session.mode}
          online={online}
          onSignOut={handleSignOut}
          onRemove={handleRemove}
          busy={busy}
          openRequest={openRequest}
          onOpenHandled={clearOpenRequest}
          notices={
            <>
              <DatabaseOutdatedBanner />
              {error && (
                <p role="alert" className="notice notice--danger">
                  {error}
                </p>
              )}
            </>
          }
        />
        <UpdatePrompt />
      </>
    );
  }

  return (
    <div style={styles.page}>
      <h1>Setu</h1>
      <p>
        <span style={styles.badge(online)}>{online ? "Online" : "Offline"}</span>
      </p>

      <DatabaseOutdatedBanner />

      {error && <p style={styles.error}>{error}</p>}

      {!secure ? (
        <SecureConnectionRequired />
      ) : restoring ? (
        <p>Loading…</p>
      ) : session && lockReason !== null ? (
        <UnlockForm
          user={session.user}
          reason={lockReason}
          onUnlock={handleUnlock}
          onSignOut={handleSignOut}
          busy={busy}
          progress={progress}
        />
      ) : session ? (
        <SignedIn
          user={session.user}
          mode={session.mode}
          online={online}
          onSignOut={handleSignOut}
          onRemove={handleRemove}
          busy={busy}
          openRequest={openRequest}
          onOpenHandled={clearOpenRequest}
        />
      ) : (
        <LoginForm onSubmit={handleLogin} busy={busy} progress={progress} />
      )}

      <UpdatePrompt />
    </div>
  );
}
